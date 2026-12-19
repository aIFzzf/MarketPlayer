(function () {
  'use strict';

  const CATEGORIES = [
    { id: 'labor', icon: '👷', label: '劳动力', title: '劳动力市场（Labor Market）', desc: '就业与工时是经济拐点最敏感的先行与同步锚' },
    { id: 'consumption', icon: '🛒', label: '消费与预期', title: '消费与经济预期（Consumption & Expectations）', desc: '占美国 GDP 约 70%，决定需求韧性与盈利前景' },
    { id: 'investment', icon: '🏗️', label: '投资与信贷', title: '投资、地产与信贷（Investment & Credit）', desc: '资本开支、制造业新订单、地产开工与金融条件' },
    { id: 'market', icon: '📈', label: '利差与股市', title: '利率预期与权益市场（Rates & Equities）', desc: '收益率曲线定价未来政策路径，股市领先基本面 3–6 个月' },
    { id: 'global_liquidity', icon: '🌏', label: '跨境利差与港股', title: '跨境利差与港股流动性（FX Rate Spreads & HK Liquidity）', desc: '美日/美欧/中美利差驱动汇率与套息资金，香港银行总结余锚定港股流动性' },
  ];

  function sourceLabel(source, verbose) {
    if (source === 'FRED') return verbose ? 'FRED 实测' : 'FRED';
    if (source === 'HKMA') return verbose ? 'HKMA 官方实测' : 'HKMA';
    if (source === 'Eastmoney') return verbose ? '东财/中债实测' : 'Eastmoney';
    return verbose ? '基准参考' : '参考基线';
  }

  function primaryLinkLabel(url, verbose) {
    if (String(url || '').includes('hkma.gov.hk')) {
      return verbose ? '在 HKMA 金管局查看官方日度货币统计 ↗' : 'HKMA 官方数据 ↗';
    }
    return verbose ? '在 TradingEconomics 查看官方历史发布日历 ↗' : 'TradingEconomics ↗';
  }

  function secondaryLinkLabel(ind, verbose) {
    if (ind.id === 'rate_spread') {
      return verbose ? '联邦基金利率 ↗' : '利率 ↗';
    }
    return verbose ? '美国 10Y 国债收益率 ↗' : '美债 10Y ↗';
  }

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function statusColor(status) {
    return status === 'pos' ? '#38d39f' : status === 'neg' ? '#ff6b7d' : '#f5b942';
  }

  function sparkSvg(series, status) {
    const ptsArr = Array.isArray(series) && series.length ? series : [0, 0];
    const min = Math.min(...ptsArr);
    const max = Math.max(...ptsArr);
    const span = max - min || 1;
    const denom = Math.max(1, ptsArr.length - 1);
    const pts = ptsArr
      .map((v, i) => `${((i / denom) * 106 + 3).toFixed(1)},${(30 - ((v - min) / span) * 24).toFixed(1)}`)
      .join(' ');
    return `<svg class="lei-sparkline" viewBox="0 0 112 34" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${statusColor(status)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  function renderDotPlotSvg(svg, tooltip, dotPlot, key) {
    const d = dotPlot[key] || dotPlot.latest;
    if (!d) return;
    const allRates = [...d.dots.flat(), ...d.medians, dotPlot.currentFedFunds].filter(Number.isFinite);
    const minY = Math.min(2.0, Math.floor((Math.min(...allRates) - 0.25) * 2) / 2);
    const maxY = Math.max(4.5, Math.ceil((Math.max(...allRates) + 0.25) * 2) / 2);
    const toY = v => 230 - ((v - minY) / (maxY - minY || 1)) * 195;
    const xs = [110, 250, 390, 535];
    let html = '';

    for (let r = minY; r <= maxY + 0.001; r += 0.5) {
      const y = toY(r);
      html += `<line x1="48" y1="${y.toFixed(1)}" x2="615" y2="${y.toFixed(1)}" stroke="#1b2840" stroke-width="1"/>`;
      html += `<text x="40" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#7c8fa9" font-size="10.5">${r.toFixed(1)}%</text>`;
    }

    const curRate = Number(dotPlot.currentFedFunds);
    if (Number.isFinite(curRate)) {
      const curY = toY(curRate);
      html += `<line x1="48" y1="${curY.toFixed(1)}" x2="615" y2="${curY.toFixed(1)}" stroke="#38d39f" stroke-dasharray="4 4" stroke-width="1.3" opacity="0.8"/>`;
      html += `<text x="612" y="${(curY - 5).toFixed(1)}" text-anchor="end" fill="#38d39f" font-size="10">当前 ${curRate.toFixed(2)}%</text>`;
    }

    const medPts = d.medians.map((m, i) => `${xs[i]},${toY(m).toFixed(1)}`).join(' ');
    html += `<polyline points="${medPts}" fill="none" stroke="#f5b942" stroke-width="2" stroke-dasharray="3 2"/>`;

    d.dots.forEach((arr, colIdx) => {
      const counts = {};
      arr.forEach(v => { counts[v] = (counts[v] || 0) + 1; });
      const cx = xs[colIdx];
      html += `<text x="${cx}" y="255" text-anchor="middle" fill="#b7c7de" font-size="12" font-weight="600">${esc(d.years[colIdx])}</text>`;
      Object.entries(counts).forEach(([rateStr, cnt]) => {
        const rate = Number(rateStr);
        const y = toY(rate);
        const spacing = 10;
        const startX = cx - ((cnt - 1) * spacing) / 2;
        for (let k = 0; k < cnt; k++) {
          const x = startX + k * spacing;
          html += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.8" fill="#5b9bff" stroke="#0c1320" stroke-width="1" data-year="${esc(d.years[colIdx])}" data-rate="${rate.toFixed(3)}" data-cnt="${cnt}" style="cursor:pointer"/>`;
        }
      });
      const my = toY(d.medians[colIdx]);
      html += `<rect x="${cx - 5}" y="${(my - 5).toFixed(1)}" width="10" height="10" rx="2" fill="#f5b942" stroke="#0c1320" stroke-width="1.5"/>`;
    });

    svg.innerHTML = html;
    svg.querySelectorAll('circle').forEach(circle => {
      circle.addEventListener('mouseenter', () => {
        const year = circle.dataset.year;
        const idx = d.years.indexOf(year);
        const medianText = idx >= 0 ? d.medians[idx].toFixed(3) + '%' : '—';
        tooltip.textContent = `${year} 年：${circle.dataset.cnt} 位委员预期利率落在 ${circle.dataset.rate}%（该年中位数 ${medianText}）`;
      });
    });
  }

  function renderSpreadSvg(svg, spreadSeries, range) {
    const rows = spreadSeries[range] || spreadSeries['3y'] || [];
    if (!rows.length) {
      svg.innerHTML = '<text x="280" y="135" text-anchor="middle" fill="#8a9bb5" font-size="12">暂无利差数据</text>';
      return;
    }
    const n = rows.length;
    const xStep = 480 / Math.max(1, n - 1);
    const toX = i => 52 + i * xStep;
    const maxRate = Math.max(6.0, Math.ceil(Math.max(...rows.flatMap(r => [r.t10, r.ff]))));
    const toRateY = v => 155 - (v / maxRate) * 135;
    const zeroSpreadY = 215;
    const maxAbsSpread = Math.max(2.0, ...rows.map(r => Math.abs(r.spread)));
    const toSpreadH = s => (s / maxAbsSpread) * 38;

    let html = '';
    [0, 2, 4, 6].forEach(r => {
      if (r > maxRate) return;
      const y = toRateY(r);
      html += `<line x1="48" y1="${y.toFixed(1)}" x2="545" y2="${y.toFixed(1)}" stroke="#1b2840" stroke-width="1"/>`;
      html += `<text x="40" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#7c8fa9" font-size="10">${r}%</text>`;
    });
    html += `<line x1="48" y1="${zeroSpreadY}" x2="545" y2="${zeroSpreadY}" stroke="#334766" stroke-dasharray="3 3" stroke-width="1"/>`;
    html += `<text x="40" y="${zeroSpreadY + 3}" text-anchor="end" fill="#7c8fa9" font-size="9.5">0bp</text>`;

    const barW = Math.max(8, Math.min(18, Math.floor(340 / Math.max(1, n))));
    rows.forEach((row, i) => {
      const sp = Number(row.spread);
      const h = Math.abs(toSpreadH(sp));
      const y = sp >= 0 ? zeroSpreadY - h : zeroSpreadY;
      const color = sp >= 0 ? 'rgba(56, 211, 159, 0.55)' : 'rgba(255, 107, 125, 0.65)';
      const cx = toX(i);
      html += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${Math.max(2, h).toFixed(1)}" rx="2" fill="${color}"><title>${esc(row.label)}: 10Y ${row.t10.toFixed(2)}% / FF ${row.ff.toFixed(2)}% / 利差 ${sp >= 0 ? '+' : ''}${Math.round(sp * 100)}bp</title></rect>`;
      if (n <= 12 || i % 2 === 0 || i === n - 1) {
        html += `<text x="${cx.toFixed(1)}" y="262" text-anchor="middle" fill="#8a9bb5" font-size="9.5">${esc(row.label)}</text>`;
      }
    });

    const p10 = rows.map((r, i) => `${toX(i).toFixed(1)},${toRateY(r.t10).toFixed(1)}`).join(' ');
    const pff = rows.map((r, i) => `${toX(i).toFixed(1)},${toRateY(r.ff).toFixed(1)}`).join(' ');
    html += `<polyline points="${p10}" fill="none" stroke="#5b9bff" stroke-width="2.2"/>`;
    html += `<polyline points="${pff}" fill="none" stroke="#c084fc" stroke-width="2.2"/>`;
    svg.innerHTML = html;
  }

  const STRATEGY_LABELS = {
    ema_cross: 'EMA 均线交叉 (ema_cross)',
    kdj_cross: 'KDJ 金叉波段 (kdj_cross)',
    macd_cross: 'MACD 动能交叉 (macd_cross)',
    rsi_range: 'RSI 均值回归 (rsi_range)',
    ema_kdj_and: 'EMA+KDJ 双确认 (ema_kdj_and)',
    macd_rsi_or: 'MACD/RSI 复合 (macd_rsi_or)',
  };

  function strategyLabel(key) {
    return STRATEGY_LABELS[key] || String(key || '—');
  }

  function stanceTone(stance) {
    if (stance === 'overweight') return 'pos';
    if (stance === 'underweight') return 'neg';
    return 'warn';
  }

  function formatSignedMetric(value, decimals, suffix) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '—';
    const sign = num > 0 ? '+' : '';
    return `${sign}${num.toFixed(decimals)}${suffix || ''}`;
  }

  function renderMacroAdviceHtml(advice) {
    const ro = advice.riskOverlay || {};
    const drivers = Array.isArray(advice.drivers) ? advice.drivers : [];
    const markets = Array.isArray(advice.marketAdvice) ? advice.marketAdvice : [];

    return `
      <div class="lei-advisor-summary">
        <div class="lei-advisor-regime">
          <span class="lei-pill ${esc(advice.tone || 'warn')}">${esc(advice.label || advice.regime)}</span>
          <span class="lei-advisor-summary-text">${esc(advice.summary || '')}</span>
        </div>
        <div class="lei-advisor-params">
          <div class="lei-param-chip"><span>动态仓位系数</span><strong>${Number(ro.positionScale ?? 1).toFixed(2)}x</strong></div>
          <div class="lei-param-chip"><span>建议总仓位上限</span><strong>${esc(ro.maxTotalPositionPct ?? 0)}%</strong></div>
          <div class="lei-param-chip"><span>动态止损 / 止盈</span><strong>-${esc(ro.stopLossPct ?? 5)}% / +${esc(ro.takeProfitPct ?? 10)}%</strong></div>
          <div class="lei-param-chip"><span>止损冷静期</span><strong>${esc(ro.cooldownBars ?? 5)} 根K线${ro.disableMeanReversion ? ' · 禁用均值回归' : ''}</strong></div>
        </div>
        ${drivers.length ? `
          <div class="lei-advisor-drivers">
            ${drivers.map(d => `<span class="lei-driver-tag">${esc(d)}</span>`).join('')}
          </div>
        ` : ''}
      </div>

      <div class="lei-advisor-grid">
        ${markets.map(item => {
          const tradeMarket = item.market === 'defensive' ? 'us' : item.market;
          const alloc = Math.max(0, Math.min(100, Number(item.suggestedAllocationPct || 0)));
          const avoidText = Array.isArray(item.avoidStrategies) && item.avoidStrategies.length
            ? item.avoidStrategies.map(s => esc(s)).join(', ')
            : '无';
          const symbols = Array.isArray(item.symbols) ? item.symbols : [];
          return `
            <article class="lei-advisor-card">
              <div class="lei-advisor-card-head">
                <div>
                  <div class="lei-advisor-market">${esc(item.marketLabel)}</div>
                  <span class="lei-pill ${stanceTone(item.stance)}">${esc(item.stanceLabel)}</span>
                </div>
                <div class="lei-advisor-alloc">
                  <strong>${alloc}%</strong>
                  <span>建议配比</span>
                </div>
              </div>
              <div class="lei-alloc-bar" aria-hidden="true"><span style="width:${alloc}%"></span></div>
              <div class="lei-advisor-meta">
                <div><span>推荐策略：</span><strong>${esc(strategyLabel(item.recommendedStrategy))}</strong></div>
                <div><span>规避策略：</span><span class="lei-avoid-text">${avoidText}</span></div>
              </div>
              <p class="lei-advisor-rationale">${esc(item.rationale)}</p>
              <div class="lei-symbol-chips">
                ${symbols.map(sym => `
                  <a class="lei-sym-chip" href="/dashboard/trade.html?symbol=${encodeURIComponent(sym)}&market=${encodeURIComponent(tradeMarket)}" title="前往交易工作台查看 ${esc(sym)}（需人工二次确认）">${esc(sym)} ↗</a>
                `).join('')}
              </div>
            </article>
          `;
        }).join('')}
      </div>

      <div class="lei-advisor-disclaimer">${esc(advice.disclaimer || '仅供量化研究与决策辅助，不构成投资建议；任何实盘委托均须在交易台二次确认。')}</div>
    `;
  }

  function renderBacktestComparisonHtml(result) {
    const base = result.baselineSummary;
    const guided = result.macroGuidedSummary;
    const cmp = result.comparison;
    const retCls = cmp.returnDeltaPct >= 0 ? 'pos' : 'neg';
    const sharpeCls = cmp.sharpeDelta >= 0 ? 'pos' : 'neg';
    const ddCls = cmp.drawdownDeltaPct <= 0 ? 'pos' : 'neg';

    return `
      <div class="lei-bt-head">
        <strong>⚡ 宏观联动回测对比结果（${esc(guided.rounds)} 轮滚动模拟盘 · 零实盘委托）</strong>
        <span class="lei-bt-mode">${guided.dataMode === 'market' ? '历史行情样本' : '离线确定性模拟盘基准'}</span>
      </div>
      <div class="lei-bt-deltas">
        <div class="lei-bt-delta-item">
          <span>收益变化 (Δ Return)</span>
          <strong class="lei-pill ${retCls}">${esc(formatSignedMetric(cmp.returnDeltaPct, 2, '%'))}</strong>
        </div>
        <div class="lei-bt-delta-item">
          <span>夏普变化 (Δ Sharpe)</span>
          <strong class="lei-pill ${sharpeCls}">${esc(formatSignedMetric(cmp.sharpeDelta, 3, ''))}</strong>
        </div>
        <div class="lei-bt-delta-item">
          <span>最大回撤变化 (Δ MaxDD)</span>
          <strong class="lei-pill ${ddCls}">${esc(formatSignedMetric(cmp.drawdownDeltaPct, 2, '%'))}</strong>
        </div>
      </div>
      <div class="lei-bt-table-wrap">
        <table class="lei-bt-table">
          <thead>
            <tr>
              <th>方案</th>
              <th>平均收益</th>
              <th>平均夏普</th>
              <th>最大回撤</th>
              <th>胜率</th>
              <th>仓位 / 止损 / 止盈</th>
              <th>策略组合</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>默认基线</td>
              <td>${esc(formatSignedMetric(base.avgReturnPct, 2, '%'))}</td>
              <td>${Number(base.avgSharpe).toFixed(3)}</td>
              <td>${Number(base.worstMaxDrawdownPct).toFixed(2)}%</td>
              <td>${Number(base.avgWinRatePct).toFixed(1)}%</td>
              <td>${Number(base.positionScale).toFixed(2)}x / -${esc(base.stopLossPct)}% / +${esc(base.takeProfitPct)}%</td>
              <td>${esc((base.strategiesUsed || []).join(', '))}</td>
            </tr>
            <tr class="guided">
              <td>宏观联动 (${esc(result.advice?.label || '')})</td>
              <td>${esc(formatSignedMetric(guided.avgReturnPct, 2, '%'))}</td>
              <td>${Number(guided.avgSharpe).toFixed(3)}</td>
              <td>${Number(guided.worstMaxDrawdownPct).toFixed(2)}%</td>
              <td>${Number(guided.avgWinRatePct).toFixed(1)}%</td>
              <td>${Number(guided.positionScale).toFixed(2)}x / -${esc(guided.stopLossPct)}% / +${esc(guided.takeProfitPct)}%</td>
              <td>${esc((guided.strategiesUsed || []).join(', '))}</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }

  function render(data, { view }) {
    if (!data || !Array.isArray(data.indicators)) {
      view.innerHTML = '<p class="panel empty">领先指标数据暂不可用，请稍后刷新重试。</p>';
      return () => {};
    }

    const { regimeSummary: r, dotPlot, spreadSeries, indicators } = data;
    const spreadPillClass = r.latestSpreadBp >= 25 ? 'pos' : r.latestSpreadBp >= 0 ? 'warn' : 'neg';
    const spreadPillText = r.latestSpreadBp >= 0 ? '已解除倒挂' : '收益率倒挂';
    const spreadSignedBp = `${r.latestSpreadBp >= 0 ? '+' : ''}${r.latestSpreadBp} bp`;

    const root = document.createElement('div');
    root.className = 'lei-root';

    const degradedBanner = data.degraded
      ? `<div class="lei-degraded-banner" role="alert" style="margin-bottom:12px;padding:10px 14px;border-radius:10px;border:1px solid rgba(245,185,66,0.45);background:rgba(245,185,66,0.10);color:#f5d07a;display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;">
          <span>⚠️ 当前仅获取 ${esc(data.liveCount)}/${esc(data.totalFredSeries)} 项实时指标（FRED 数据源拉取异常），已暂停“景气上行”判定并缩短缓存至 ${esc(data.cacheTtlSeconds || 30)} 秒，避免静态基线误导仓位。</span>
          <button type="button" id="lei-degraded-retry-btn" style="padding:5px 12px;border-radius:6px;border:1px solid rgba(245,185,66,0.6);background:rgba(245,185,66,0.18);color:#fff;cursor:pointer;white-space:nowrap;">🔄 立即重拉 FRED</button>
        </div>`
      : '';

    // 1. Regime Summary Bar
    root.innerHTML = `
      ${degradedBanner}
      <section class="lei-regime-bar" aria-label="宏观周期综合状态">
        <div class="lei-kpi highlight">
          <div class="lei-kpi-label"><span>美国领先经济综合状态（LEI）</span><span class="lei-pill ${esc(r.status)}">${esc(r.label)}</span></div>
          <div class="lei-kpi-val">${esc(r.score)} / 100 <span style="font-size:12px;font-weight:500;color:#8a9bb5;">综合扩散指数</span></div>
          <div class="lei-kpi-sub">${esc(r.summaryText)}</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>10Y 美债 - 联邦基金利差</span><span class="lei-pill ${spreadPillClass}">${spreadPillText}</span></div>
          <div class="lei-kpi-val">${esc(spreadSignedBp)}</div>
          <div class="lei-kpi-sub">10Y ${r.latest10Y.toFixed(2)}% vs 联邦基金 ${r.latestFedFunds.toFixed(2)}%</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>最新非农就业（NFP）</span><span class="lei-pill pos">月度</span></div>
          <div class="lei-kpi-val">${esc(r.latestNfp)}</div>
          <div class="lei-kpi-sub">失业率 ${esc(r.latestUnrate)}</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>初请失业金（周度）</span><span class="lei-pill pos">高频</span></div>
          <div class="lei-kpi-val">${esc(r.latestClaims)}</div>
          <div class="lei-kpi-sub">衰退警戒线 30 万</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>点阵图 2027 中位数</span><span class="lei-pill warn">FOMC SEP</span></div>
          <div class="lei-kpi-val">${r.dot2027Median.toFixed(3)}%</div>
          <div class="lei-kpi-sub">当前联邦基金 ${dotPlot.currentFedFunds.toFixed(2)}%</div>
        </div>
      </section>

      <section class="lei-panel lei-advisor-panel" id="lei-macro-advisor" aria-label="宏观联动量化策略与资产配置建议">
        <div class="lei-panel-head">
          <h2>🤖 宏观联动量化策略与资产配置建议</h2>
          <div class="lei-advisor-actions">
            <button class="lei-advisor-btn" id="lei-run-backtest-btn" type="button" disabled>⚡ 运行宏观联动回测对比</button>
          </div>
        </div>
        <div id="lei-advisor-body" class="lei-advisor-loading">正在结合 LEI 周期状态生成量化配置建议…</div>
        <div id="lei-backtest-result" class="lei-backtest-result" hidden></div>
      </section>

      <section class="lei-hero-grid" aria-label="点阵图与利差图表">
        <div class="lei-panel">
          <div class="lei-panel-head">
            <h2>🎯 美联储点阵图（FOMC Dot Plot）</h2>
            <div class="lei-seg-tabs" id="lei-dot-meeting-tabs">
              <button class="active" data-meeting="latest" type="button">${esc(dotPlot.latest.label)}</button>
              <button data-meeting="prev" type="button">${esc(dotPlot.prev.label)}</button>
            </div>
          </div>
          <div class="lei-chart-box">
            <div class="lei-dot-tooltip" id="lei-dot-tooltip">悬停圆点查看各年份委员利率预期分布</div>
            <svg id="lei-dot-plot-svg" viewBox="0 0 640 270"></svg>
          </div>
          <div class="lei-panel-foot">
            <span>● 蓝点 = FOMC 委员预期 · 黄色折线 = 中位数 · 虚线 = 当前联邦基金利率 (${dotPlot.currentFedFunds.toFixed(2)}%)</span>
            <span>数据来源：Federal Reserve SEP</span>
          </div>
        </div>

        <div class="lei-panel">
          <div class="lei-panel-head">
            <h2>📉 利率差：10年期美债收益率 - 联邦基金利率</h2>
            <div class="lei-seg-tabs" id="lei-spread-range-tabs">
              <button type="button" data-range="1y">1Y</button>
              <button class="active" type="button" data-range="3y">3Y</button>
              <button type="button" data-range="5y">5Y</button>
            </div>
          </div>
          <div class="lei-chart-box">
            <svg id="lei-spread-svg" viewBox="0 0 560 270"></svg>
          </div>
          <div class="lei-panel-foot">
            <span>— 蓝色: 10Y 美债 (${r.latest10Y.toFixed(2)}%) · — 紫色: 联邦基金 (${r.latestFedFunds.toFixed(2)}%) · 柱状: 利差（红色为倒挂）</span>
            <span>
              <a href="https://tradingeconomics.com/united-states/government-bond-yield" target="_blank" rel="noopener">10Y ↗</a> ·
              <a href="https://tradingeconomics.com/united-states/interest-rate" target="_blank" rel="noopener">联邦基金 ↗</a>
            </span>
          </div>
        </div>
      </section>

      <section class="lei-panel lei-timeline-panel" aria-label="未来重大事件时间轴">
        <div class="lei-panel-head">
          <div>
            <h2>🗓️ 未来重大事件时间轴（宏观数据 · 核心财报 · 中美政治/选举）</h2>
            <p class="lei-timeline-sub">横向可视化时间轴 · 每周日 20:00 自动推送下周大事到手机/邮箱 · 支持滚轮左右滑动，点击标的直达 K 线</p>
          </div>
          <div class="lei-tl-toolbar">
            <div class="lei-seg-tabs" id="lei-timeline-tabs">
              <button class="active" type="button" data-tcat="all">全部</button>
              <button type="button" data-tcat="macro_data">📊 数据</button>
              <button type="button" data-tcat="earnings">💼 财报</button>
              <button type="button" data-tcat="politics">🏛️ 政治/选举</button>
            </div>
            <button id="lei-tl-push-btn" class="lei-tl-push-btn" type="button" title="立即将未来 10 天重大事件推送到已配置的 Bark / 邮箱 / 飞书">📨 推送下周大事</button>
            <div class="lei-tl-nav-btns">
              <button id="lei-tl-prev" type="button" aria-label="向左滚动时间轴">←</button>
              <button id="lei-tl-next" type="button" aria-label="向右滚动时间轴">→</button>
            </div>
          </div>
        </div>
        <div id="lei-tl-push-status" class="lei-tl-push-status" hidden></div>
        <div id="lei-timeline-scroll" class="lei-axis-scroll">
          <div id="lei-timeline-list" class="lei-axis-track"></div>
        </div>
      </section>

      <section class="lei-filter-bar" aria-label="指标分类筛选">
        <div class="lei-cat-tabs" id="lei-cat-tabs">
          <button class="lei-cat-tab active" data-cat="all" type="button">全部指标 (${indicators.length})</button>
          ${CATEGORIES.map(c => {
            const count = indicators.filter(i => i.cat === c.id).length;
            return `<button class="lei-cat-tab" data-cat="${c.id}" type="button">${c.icon} ${esc(c.label)} (${count})</button>`;
          }).join('')}
        </div>
        <span style="font-size:12px;color:#8a9bb5;">💡 点击任意卡片可展开 12 期历史趋势与交易信号解读</span>
      </section>

      <div class="lei-sections" id="lei-sections-root"></div>
    `;

    // Modal element
    const backdrop = document.createElement('div');
    backdrop.className = 'lei-modal-backdrop';
    backdrop.id = 'lei-detail-backdrop';
    backdrop.innerHTML = `
      <div class="lei-modal" role="dialog" aria-modal="true" aria-labelledby="lei-modal-title">
        <div class="lei-modal-head">
          <h3 id="lei-modal-title">指标详情</h3>
          <button class="lei-btn-close" id="lei-modal-close" type="button">✕ 关闭</button>
        </div>
        <div id="lei-modal-body"></div>
      </div>
    `;

    view.replaceChildren(root, backdrop);

    const dotSvg = root.querySelector('#lei-dot-plot-svg');
    const dotTooltip = root.querySelector('#lei-dot-tooltip');
    const spreadSvg = root.querySelector('#lei-spread-svg');
    const timelineRoot = root.querySelector('#lei-timeline-list');
    const sectionsRoot = root.querySelector('#lei-sections-root');
    const modalTitle = backdrop.querySelector('#lei-modal-title');
    const modalBody = backdrop.querySelector('#lei-modal-body');

    const timelineEvents = Array.isArray(data.timeline) ? data.timeline : [];

    function inferTradeMarket(sym) {
      if (/\.HK$/i.test(sym)) return 'hk';
      if (/\.(SH|SZ|SS)$/i.test(sym)) return 'a';
      if (/BTC|ETH/i.test(sym)) return 'btc';
      if (/=F$/i.test(sym)) return 'commodity';
      return 'us';
    }

    function countdownLabel(days) {
      if (days <= 0) return '今天';
      if (days === 1) return '明天';
      if (days <= 7) return `${days} 天后`;
      return `${days} 天后`;
    }

    function regionLabel(region) {
      if (region === 'US') return '美国';
      if (region === 'CN') return '中国';
      if (region === 'US-CN') return '中美';
      return '全球';
    }

    function renderTimeline(filterCat) {
      if (!timelineRoot) return;
      const list = filterCat === 'all'
        ? timelineEvents
        : timelineEvents.filter(ev => ev.category === filterCat);
      if (!list.length) {
        timelineRoot.innerHTML = '<div class="lei-timeline-empty">该分类下暂无未来 180 天内的排期事件</div>';
        return;
      }
      const todayIso = new Date().toISOString().slice(0, 10);
      const originHtml = `
        <div class="lei-axis-origin" aria-label="当前时间起点">
          <div class="lei-axis-origin-badge">📍 今天</div>
          <div class="lei-axis-origin-dot"></div>
          <div class="lei-axis-origin-date">${esc(todayIso)}</div>
        </div>
      `;
      const nodesHtml = list.map((ev, idx) => {
        const posCls = idx % 2 === 0 ? 'pos-top' : 'pos-bottom';
        const soonCls = ev.daysUntil <= 7 ? 'soon' : '';
        const impCls = ev.importance === 'high' ? 'high' : 'medium';
        const symChips = (ev.symbols || []).slice(0, 3).map(sym => `
          <a class="lei-sym-chip" href="/dashboard/trade.html?symbol=${encodeURIComponent(sym)}&market=${encodeURIComponent(inferTradeMarket(sym))}" title="查看 ${esc(sym)} K 线">${esc(sym)} ↗</a>
        `).join('');
        const cardHtml = `
          <article class="lei-axis-card ${impCls} cat-${esc(ev.category)}">
            <div class="lei-tl-tags">
              <span class="lei-tl-region">${esc(regionLabel(ev.region))}</span>
              <span class="lei-tl-cat cat-${esc(ev.category)}">${esc(ev.categoryLabel)}</span>
              ${ev.importance === 'high' ? '<span class="lei-tl-imp">高影响</span>' : ''}
            </div>
            <div class="lei-tl-title" title="${esc(ev.title)}">${esc(ev.title)}</div>
            <p class="lei-tl-detail">${esc(ev.detail)}</p>
            <div class="lei-symbol-chips">${symChips}</div>
          </article>
        `;
        const dateBadge = `
          <div class="lei-axis-date-pin">
            <strong>${esc(ev.date.slice(5))}</strong>
            <span class="lei-tl-countdown ${soonCls}">${esc(countdownLabel(ev.daysUntil))}</span>
          </div>
        `;
        return `
          <div class="lei-axis-item ${posCls} ${impCls} cat-${esc(ev.category)}">
            <div class="lei-axis-slot lei-axis-slot-top">${posCls === 'pos-top' ? cardHtml : dateBadge}</div>
            <div class="lei-axis-spine-cell">
              <span class="lei-axis-stem"></span>
              <span class="lei-axis-dot"></span>
            </div>
            <div class="lei-axis-slot lei-axis-slot-bottom">${posCls === 'pos-bottom' ? cardHtml : dateBadge}</div>
          </div>
        `;
      }).join('');
      timelineRoot.innerHTML = `<div class="lei-axis-line" aria-hidden="true"></div>${originHtml}${nodesHtml}`;
    }

    const timelineScroll = root.querySelector('#lei-timeline-scroll');
    root.querySelector('#lei-tl-prev')?.addEventListener('click', () => {
      timelineScroll?.scrollBy({ left: -460, behavior: 'smooth' });
    });
    root.querySelector('#lei-tl-next')?.addEventListener('click', () => {
      timelineScroll?.scrollBy({ left: 460, behavior: 'smooth' });
    });
    timelineScroll?.addEventListener('wheel', event => {
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault();
        timelineScroll.scrollLeft += event.deltaY;
      }
    }, { passive: false });

    const pushBtn = root.querySelector('#lei-tl-push-btn');
    const pushStatus = root.querySelector('#lei-tl-push-status');
    pushBtn?.addEventListener('click', async () => {
      pushBtn.disabled = true;
      pushBtn.textContent = '推送中…';
      if (pushStatus) {
        pushStatus.hidden = false;
        pushStatus.className = 'lei-tl-push-status';
        pushStatus.textContent = '正在汇总未来 10 天重大事件并发送到你的通知渠道…';
      }
      try {
        const res = await window.MarketAuth.fetch('/api/market/macro/timeline/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lookaheadDays: 10 }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload.error || '推送失败');
        if (pushStatus) {
          pushStatus.className = 'lei-tl-push-status ok';
          pushStatus.textContent = payload.sentUsers > 0
            ? `✅ 已推送「${payload.title}」（共 ${payload.eventCount} 项事件）到你的通知渠道`
            : `⚠️ 已生成「${payload.title}」，但未检测到已启用的外部推送渠道（请先在通知设置配置 Bark/邮箱）`;
        }
      } catch (err) {
        if (pushStatus) {
          pushStatus.className = 'lei-tl-push-status err';
          pushStatus.textContent = `❌ 推送失败：${err.message}`;
        }
      } finally {
        pushBtn.disabled = false;
        pushBtn.textContent = '📨 推送下周大事';
      }
    });

    root.querySelectorAll('#lei-timeline-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-timeline-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderTimeline(btn.dataset.tcat || 'all');
      });
    });
    renderTimeline('all');

    function openModal(ind) {
      modalTitle.textContent = `${ind.name}（${ind.en}）`;
      const ptsArr = Array.isArray(ind.series) && ind.series.length ? ind.series : [0, 0];
      const min = Math.min(...ptsArr);
      const max = Math.max(...ptsArr);
      const span = max - min || 1;
      const denom = Math.max(1, ptsArr.length - 1);
      const pts = ptsArr
        .map((v, i) => `${(20 + (i / denom) * 580).toFixed(1)},${(130 - ((v - min) / span) * 105).toFixed(1)}`)
        .join(' ');
      const firstDate = ind.dates?.[0] || '';
      const lastDate = ind.latestDate || ind.dates?.[ind.dates.length - 1] || '';
      const secondaryLinkHtml = ind.secondaryUrl
        ? ` · <a href="${esc(ind.secondaryUrl)}" target="_blank" rel="noopener" style="font-weight:600;">${esc(secondaryLinkLabel(ind, true))}</a>`
        : '';

      modalBody.innerHTML = `
        <div style="display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
          <strong style="font-size:26px;font-variant-numeric:tabular-nums;">${esc(ind.value)}</strong>
          <span style="color:#8a9bb5;">${esc(ind.prev)}</span>
          <span class="lei-pill ${esc(ind.status)}">${esc(ind.badge)}</span>
          <span style="margin-left:auto;font-size:11px;color:#8a9bb5;">${esc(sourceLabel(ind.source, true))} · ${esc(lastDate)}</span>
        </div>
        <div class="lei-chart-box lei-modal-chart" style="margin-bottom:12px;">
          <svg viewBox="0 0 620 150" aria-label="12期历史走势">
            <polyline points="${pts}" fill="none" stroke="${statusColor(ind.status)}" stroke-width="2.5"/>
            <text x="20" y="146" fill="#8a9bb5" font-size="10">${esc(firstDate)}</text>
            <text x="600" y="146" text-anchor="end" fill="#8a9bb5" font-size="10">${esc(lastDate)}</text>
            <text x="20" y="16" fill="#8a9bb5" font-size="10">区间 ${min.toFixed(2)} ~ ${max.toFixed(2)}</text>
          </svg>
        </div>
        <p style="margin:0 0 8px;color:#e6edf7;"><strong>核心逻辑：</strong>${esc(ind.note)}</p>
        <p style="margin:0 0 14px;color:#b8cbe6;"><strong>交易与资产配置启示：</strong>${esc(ind.implication)}</p>
        <div>
          <a href="${esc(ind.url)}" target="_blank" rel="noopener" style="font-weight:600;">${esc(primaryLinkLabel(ind.url, true))}</a>${secondaryLinkHtml}
        </div>
      `;
      backdrop.classList.add('open');
    }

    function closeModal() {
      backdrop.classList.remove('open');
    }

    function renderSections(filterCat) {
      sectionsRoot.innerHTML = '';
      CATEGORIES.filter(c => filterCat === 'all' || c.id === filterCat).forEach(cat => {
        const items = indicators.filter(i => i.cat === cat.id);
        if (!items.length) return;
        const sec = document.createElement('section');
        sec.className = 'lei-section-block';
        sec.innerHTML = `
          <div class="lei-section-title">
            <h3><span>${cat.icon}</span> ${esc(cat.title)}</h3>
            <span style="font-size:12px;color:#8a9bb5;">${esc(cat.desc)}</span>
          </div>
          <div class="lei-cards-grid">
            ${items.map(ind => `
              <article class="lei-ind-card" data-id="${esc(ind.id)}" tabindex="0" role="button">
                <div class="lei-ind-top">
                  <div>
                    <div class="lei-ind-name">${esc(ind.name)}</div>
                    <div class="lei-ind-en">${esc(ind.en)}</div>
                  </div>
                  <span class="lei-pill ${esc(ind.status)}">${esc(ind.badge)}</span>
                </div>
                <div class="lei-ind-mid">
                  <div>
                    <div class="lei-ind-value">${esc(ind.value)}</div>
                    <div class="lei-ind-prev">${esc(ind.prev)}</div>
                  </div>
                  ${sparkSvg(ind.series, ind.status)}
                </div>
                <div class="lei-ind-note">${esc(ind.note)}</div>
                <div class="lei-ind-foot">
                  <span>${esc(ind.latestDate)} · ${esc(sourceLabel(ind.source, false))}</span>
                  <span class="lei-ind-links">
                    <a href="${esc(ind.url)}" target="_blank" rel="noopener">${esc(primaryLinkLabel(ind.url, false))}</a>
                    ${ind.secondaryUrl ? `<a href="${esc(ind.secondaryUrl)}" target="_blank" rel="noopener">${esc(secondaryLinkLabel(ind, false))}</a>` : ''}
                  </span>
                </div>
              </article>
            `).join('')}
          </div>
        `;
        sectionsRoot.appendChild(sec);
      });

      sectionsRoot.querySelectorAll('.lei-ind-card a').forEach(link => {
        link.addEventListener('click', e => e.stopPropagation());
      });

      sectionsRoot.querySelectorAll('.lei-ind-card').forEach(card => {
        const trigger = () => {
          const ind = indicators.find(i => i.id === card.dataset.id);
          if (ind) openModal(ind);
        };
        card.addEventListener('click', trigger);
        card.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            trigger();
          }
        });
      });
    }

    root.querySelectorAll('#lei-dot-meeting-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-dot-meeting-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderDotPlotSvg(dotSvg, dotTooltip, dotPlot, btn.dataset.meeting);
      });
    });

    root.querySelectorAll('#lei-spread-range-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-spread-range-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderSpreadSvg(spreadSvg, spreadSeries, btn.dataset.range);
      });
    });

    root.querySelectorAll('#lei-cat-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-cat-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderSections(btn.dataset.cat);
      });
    });

    backdrop.querySelector('#lei-modal-close').addEventListener('click', closeModal);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closeModal();
    });

    const onKeyDown = e => {
      if (e.key === 'Escape' && backdrop.classList.contains('open')) closeModal();
    };
    window.addEventListener('keydown', onKeyDown);

    renderDotPlotSvg(dotSvg, dotTooltip, dotPlot, 'latest');
    renderSpreadSvg(spreadSvg, spreadSeries, '3y');
    renderSections('all');

    const degradedRetryBtn = root.querySelector('#lei-degraded-retry-btn');
    if (degradedRetryBtn) {
      degradedRetryBtn.addEventListener('click', () => {
        degradedRetryBtn.disabled = true;
        degradedRetryBtn.textContent = '⏳ 正在重新拉取…';
        document.querySelector('#reload')?.click();
      });
    }

    const advisorBody = root.querySelector('#lei-advisor-body');
    const backtestBtn = root.querySelector('#lei-run-backtest-btn');
    const backtestResult = root.querySelector('#lei-backtest-result');
    const advisorAbort = new AbortController();

    async function loadMacroAdvice() {
      if (!window.MarketAuth?.fetch) {
        advisorBody.textContent = '量化策略建议暂不可用，请先登录交易工作台。';
        return;
      }
      try {
        const res = await window.MarketAuth.fetch('/api/trade/quant/macro-advice', {
          signal: advisorAbort.signal,
        });
        if (advisorAbort.signal.aborted) return;
        if (!res.ok) throw new Error('advice unavailable');
        const advice = await res.json();
        if (advisorAbort.signal.aborted) return;
        advisorBody.className = 'lei-advisor-body';
        advisorBody.innerHTML = renderMacroAdviceHtml(advice);
        backtestBtn.disabled = false;
      } catch {
        if (advisorAbort.signal.aborted) return;
        advisorBody.className = 'lei-advisor-loading';
        advisorBody.textContent = '宏观联动量化建议暂不可用（不影响上方 LEI 指标浏览），请稍后刷新重试。';
      }
    }

    backtestBtn.addEventListener('click', async () => {
      if (!window.MarketAuth?.fetch) return;
      backtestBtn.disabled = true;
      const prevLabel = backtestBtn.textContent;
      backtestBtn.textContent = '⏳ 正在运行回测对比…';
      backtestResult.hidden = false;
      backtestResult.innerHTML = '<div class="lei-advisor-loading">正在执行基线 vs 宏观联动 5 轮隔离模拟盘对比回测…</div>';
      try {
        const res = await window.MarketAuth.fetch('/api/trade/quant/macro-backtest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rounds: 5 }),
          signal: advisorAbort.signal,
        });
        if (advisorAbort.signal.aborted) return;
        if (!res.ok) throw new Error('backtest failed');
        const result = await res.json();
        if (advisorAbort.signal.aborted) return;
        backtestResult.innerHTML = renderBacktestComparisonHtml(result);
      } catch {
        if (advisorAbort.signal.aborted) return;
        backtestResult.innerHTML = '<div class="lei-advisor-loading">回测对比暂不可用，请稍后重试。</div>';
      } finally {
        if (!advisorAbort.signal.aborted) {
          backtestBtn.disabled = false;
          backtestBtn.textContent = prevLabel;
        }
      }
    });

    void loadMacroAdvice();

    return () => {
      advisorAbort.abort();
      window.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
    };
  }

  window.MacroLei = { render };
})();
