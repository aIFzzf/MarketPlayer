"""Deterministic close-to-next-open simulation. No network, brokerage or file I/O."""
import bisect
import json
import math
import statistics
import sys
from datetime import date


def simulate(job):
    bars, params = job["bars"], job["params"]
    prices = [b["close"] * b["adjustment"] for b in bars]
    fast, slow = params["fast"], params["slow"]
    fee, slip = params["feeBps"] / 10000, params["slipBps"] / 10000
    macro = job["spread"]
    dates = sorted(macro)
    first = max(slow, 21)
    if params.get("from"):
        first = max(first, bisect.bisect_left([b["day"] for b in bars], params["from"]))
    cash, units, benchmark_units, peak = 100.0, 0.0, 0.0, 100.0
    ledger, curve = [], []
    held = missing = 0

    for i in range(first, len(bars)):
        day = bars[i]["day"]
        if params.get("to") and day > params["to"]:
            break
        # Signal inputs end at yesterday's close. Today's open is only a fill price.
        signal_day = bars[i - 1]["day"]
        fast_ma = statistics.fmean(prices[i - fast:i])
        slow_ma = statistics.fmean(prices[i - slow:i])
        momentum = prices[i - 1] / prices[i - 21] - 1
        volatility = statistics.stdev(math.log(prices[j] / prices[j - 1])
                                       for j in range(i - 20, i)) * math.sqrt(252)
        target = fast_ma > slow_ma if params["strategy"] == "trend" else momentum > 0
        # Strictly earlier observation for both US and Asian trading sessions.
        k = bisect.bisect_left(dates, signal_day) - 1
        ref = dates[k] if k >= 0 else None
        if ref and (date.fromisoformat(signal_day) - date.fromisoformat(ref)).days > 7:
            ref = None
        spread = macro[ref] if ref else None
        if params["gate"]:
            missing += int(spread is None)
            target = target and spread is not None and spread > 0

        opening = bars[i]["open"] * bars[i]["adjustment"]
        if not curve:
            benchmark_units = 100 / (opening * (1 + slip) * (1 + fee))
        if target != bool(units):
            fill = opening * (1 + slip if target else 1 - slip)
            if target:
                units = cash / (fill * (1 + fee))
                cash = 0.0
            else:
                cash = units * fill * (1 - fee)
                units = 0.0
            ledger.append(dict(day=day, signalDay=signal_day, side="buy" if target else "sell",
                               fill=fill, spread=spread, macroDay=ref))
        held += int(bool(units))
        equity = cash + units * prices[i]
        peak = max(peak, equity)
        curve.append(dict(day=day, signalDay=signal_day, equity=equity, benchmark=benchmark_units * prices[i],
                          drawdown=100 * (equity / peak - 1), held=bool(units), fast=fast_ma, slow=slow_ma,
                          momentum=momentum * 100, volatility=volatility * 100, spread=spread, macroDay=ref))

    if len(curve) < 2:
        return {"error": "日线不足，请延长日期区间或缩短均线周期"}
    if missing == len(curve):
        return {"error": "区间内没有可用的美债利差，请先同步宏观数据或关闭过滤"}
    last = curve[-1]
    return dict(curve=curve, trades=ledger, missing=missing, exposure=100 * held / len(curve),
                net=last["equity"] - 100, benchmark=last["benchmark"] - 100,
                maxDrawdown=min(r["drawdown"] for r in curve))


if __name__ == "__main__":
    print(json.dumps(simulate(json.load(sys.stdin)), allow_nan=False, separators=(",", ":")))
