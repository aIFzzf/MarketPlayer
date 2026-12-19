// Futu-style K-line interactive drawing engine (UMD: browser global + CommonJS for Jest).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TradeDrawings = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const TOOLS = Object.freeze({
    CURSOR: 'cursor',
    EXTENDED_LINE: 'extended_line',
    RAY: 'ray',
    HORIZONTAL_LINE: 'horizontal_line',
    SEGMENT: 'segment',
    FIB_RETRACEMENT: 'fib_retracement',
    FIB_EXTENSION: 'fib_extension',
  });

  const VALID_TOOLS = new Set(Object.values(TOOLS));

  const TOOL_ANCHOR_COUNTS = Object.freeze({
    [TOOLS.HORIZONTAL_LINE]: 1,
    [TOOLS.EXTENDED_LINE]: 2,
    [TOOLS.RAY]: 2,
    [TOOLS.SEGMENT]: 2,
    [TOOLS.FIB_RETRACEMENT]: 2,
    [TOOLS.FIB_EXTENSION]: 3,
  });

  const FIB_RETRACEMENT_RATIOS = Object.freeze([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
  const FIB_EXTENSION_RATIOS = Object.freeze([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618, 2.618]);
  const TIMEFRAMES = Object.freeze(['1d', '1w', '1m']);
  const VALID_TIMEFRAMES = new Set(TIMEFRAMES);

  const DEFAULT_COLORS = Object.freeze([
    '#f59e0b',
    '#38bdf8',
    '#4bd9ac',
    '#ff7c8b',
    '#a78bfa',
    '#e2e8f0',
  ]);

  const DEFAULT_STYLE = Object.freeze({
    color: '#f59e0b',
    lineWidth: 1.5,
    lineStyle: 'solid', // 'solid' | 'dashed'
  });

  const FIB_RATIO_COLORS = Object.freeze({
    0: '#94a3b8',
    0.236: '#ff7c8b',
    0.382: '#f59e0b',
    0.5: '#4bd9ac',
    0.618: '#38bdf8',
    0.786: '#a78bfa',
    1: '#94a3b8',
    1.272: '#fb923c',
    1.618: '#f472b6',
    2.618: '#e879f9',
  });

  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function hexToRgba(hex, alpha) {
    if (typeof hex !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
      return `rgba(245, 158, 11, ${alpha})`;
    }
    let clean = hex.slice(1);
    if (clean.length === 3) {
      clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    }
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function generateId() {
    return 'drw_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  // ---------------------------------------------------------------------------
  // Pure Geometry Utilities
  // ---------------------------------------------------------------------------
  const Geometry = {
    pointToSegmentDistance(px, py, x1, y1, x2, y2) {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-12) return Math.hypot(px - x1, py - y1);
      let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const projX = x1 + t * dx;
      const projY = y1 + t * dy;
      return Math.hypot(px - projX, py - projY);
    },

    _clipParametric(p1, p2, width, height, initialTMin, initialTMax) {
      if (!p1 || !p2 || !(width > 0) || !(height > 0)) return null;
      if (!Number.isFinite(p1.x) || !Number.isFinite(p1.y) || !Number.isFinite(p2.x) || !Number.isFinite(p2.y)) {
        return null;
      }
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      if (Math.hypot(dx, dy) < 1e-6) return null;

      let tMin = initialTMin;
      let tMax = initialTMax;
      const edges = [
        [-dx, p1.x],
        [dx, width - p1.x],
        [-dy, p1.y],
        [dy, height - p1.y],
      ];

      for (let i = 0; i < edges.length; i++) {
        const p = edges[i][0];
        const q = edges[i][1];
        if (Math.abs(p) < 1e-9) {
          if (q < 0) return null;
        } else {
          const r = q / p;
          if (p < 0) {
            if (r > tMin) tMin = r;
          } else {
            if (r < tMax) tMax = r;
          }
        }
        if (tMin > tMax) return null;
      }

      if (!Number.isFinite(tMin) || !Number.isFinite(tMax)) return null;
      return {
        x1: p1.x + tMin * dx,
        y1: p1.y + tMin * dy,
        x2: p1.x + tMax * dx,
        y2: p1.y + tMax * dy,
      };
    },

    clipInfiniteLine(p1, p2, width, height) {
      return Geometry._clipParametric(p1, p2, width, height, -Infinity, Infinity);
    },

    clipRay(p1, p2, width, height) {
      return Geometry._clipParametric(p1, p2, width, height, 0, Infinity);
    },

    clipSegment(p1, p2, width, height) {
      return Geometry._clipParametric(p1, p2, width, height, 0, 1);
    },

    horizontalLineSegment(y, width, height) {
      if (!Number.isFinite(y) || !(width > 0) || !(height > 0)) return null;
      if (y < 0 || y > height) return null;
      return { x1: 0, y1: y, x2: width, y2: y };
    },

    getFibRetracementXRange(p1, p2, width) {
      let x1 = Math.min(p1.x, p2.x);
      let x2 = Math.max(p1.x, p2.x);
      if (x2 - x1 < 4) x2 = width;
      return {
        x1: Math.max(0, Math.min(width, x1)),
        x2: Math.max(0, Math.min(width, x2)),
      };
    },

    getFibExtensionXRange(p1, p2, p3, width) {
      let x1 = p3.x;
      let x2 = width;
      if (x1 > width - 24) {
        x1 = Math.min(p1.x, p2.x, p3.x);
      }
      if (x2 - x1 < 4) {
        x1 = Math.min(p1.x, p2.x, p3.x);
        x2 = Math.max(p1.x, p2.x, p3.x, width);
      }
      return {
        x1: Math.max(0, Math.min(width, x1)),
        x2: Math.max(0, Math.min(width, x2)),
      };
    },
  };

  // ---------------------------------------------------------------------------
  // Fibonacci Math
  // ---------------------------------------------------------------------------
  const FibMath = {
    formatPrice(price) {
      if (!Number.isFinite(price)) return '—';
      const abs = Math.abs(price);
      if (abs >= 10) return price.toFixed(2);
      if (abs >= 1) return price.toFixed(3);
      if (abs >= 0.01) return price.toFixed(4);
      return price.toFixed(6);
    },

    formatRatio(ratio) {
      return String(ratio);
    },

    formatLevelLabel(ratio, price) {
      return `${FibMath.formatRatio(ratio)} (${FibMath.formatPrice(price)})`;
    },

    computeRetracementLevels(p1, p2, ratios) {
      const list = Array.isArray(ratios) && ratios.length ? ratios : FIB_RETRACEMENT_RATIOS;
      const diff = p1.price - p2.price;
      return list.map(ratio => {
        const price = p2.price + diff * ratio;
        return {
          ratio,
          price,
          label: FibMath.formatLevelLabel(ratio, price),
          color: FIB_RATIO_COLORS[ratio] || DEFAULT_STYLE.color,
        };
      });
    },

    computeExtensionLevels(p1, p2, p3, ratios) {
      const list = Array.isArray(ratios) && ratios.length ? ratios : FIB_EXTENSION_RATIOS;
      const trend = p2.price - p1.price;
      return list.map(ratio => {
        const price = p3.price + trend * ratio;
        return {
          ratio,
          price,
          label: FibMath.formatLevelLabel(ratio, price),
          color: FIB_RATIO_COLORS[ratio] || DEFAULT_STYLE.color,
        };
      });
    },
  };

  // ---------------------------------------------------------------------------
  // Coordinate Mapping Helpers (Data Space <-> Screen Space, Cross-Timeframe)
  // ---------------------------------------------------------------------------
  function normalizeTimeMs(time) {
    if (time == null) return null;
    if (typeof time === 'number') {
      if (!Number.isFinite(time)) return null;
      return Math.abs(time) < 1e11 ? time * 1000 : time;
    }
    if (typeof time === 'string') {
      const trimmed = time.trim();
      if (!trimmed) return null;
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isFinite(num) ? (Math.abs(num) < 1e11 ? num * 1000 : num) : null;
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (typeof time === 'object' && Number.isFinite(time.year) && Number.isFinite(time.month) && Number.isFinite(time.day)) {
      return Date.UTC(Number(time.year), Number(time.month) - 1, Number(time.day));
    }
    return null;
  }

  function barTimeMs(bar) {
    if (!bar) return null;
    return normalizeTimeMs(bar.timestamp != null ? bar.timestamp : bar.time);
  }

  function barsUseSeconds(bars) {
    if (!Array.isArray(bars) || !bars.length) return true;
    const raw = bars[0]?.timestamp != null ? bars[0].timestamp : bars[0]?.time;
    return typeof raw === 'number' && Math.abs(raw) < 1e11;
  }

  function getMedianIntervalMs(bars) {
    if (!Array.isArray(bars) || bars.length < 2) return 86400000;
    const diffs = [];
    const step = Math.max(1, Math.floor((bars.length - 1) / 30));
    for (let i = step; i < bars.length; i += step) {
      const tCur = barTimeMs(bars[i]);
      const tPrev = barTimeMs(bars[i - step]);
      if (tCur == null || tPrev == null) continue;
      const d = tCur - tPrev;
      if (Number.isFinite(d) && d > 0) diffs.push(d / step);
    }
    if (!diffs.length) return 86400000;
    diffs.sort((a, b) => a - b);
    return diffs[Math.floor(diffs.length / 2)];
  }

  function timeToLogical(time, bars) {
    const targetMs = normalizeTimeMs(time);
    if (!Array.isArray(bars) || !bars.length || targetMs == null) return null;
    const firstMs = barTimeMs(bars[0]);
    const lastIdx = bars.length - 1;
    const lastMs = barTimeMs(bars[lastIdx]);
    if (firstMs == null || lastMs == null) return null;

    if (targetMs <= firstMs) {
      const interval = getMedianIntervalMs(bars);
      return (targetMs - firstMs) / interval;
    }
    if (targetMs >= lastMs) {
      const interval = getMedianIntervalMs(bars);
      return lastIdx + (targetMs - lastMs) / interval;
    }
    let lo = 0;
    let hi = lastIdx;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = barTimeMs(bars[mid]);
      if (t === targetMs) return mid;
      if (t < targetMs) lo = mid + 1;
      else hi = mid - 1;
    }
    const leftIdx = Math.max(0, hi);
    const rightIdx = Math.min(lastIdx, lo);
    const t0 = barTimeMs(bars[leftIdx]);
    const t1 = barTimeMs(bars[rightIdx]);
    if (t0 == null || t1 == null || t1 === t0) return leftIdx;
    return leftIdx + (targetMs - t0) / (t1 - t0);
  }

  function logicalToTime(logical, bars) {
    if (!Array.isArray(bars) || !bars.length || !Number.isFinite(logical)) return null;
    const lastIdx = bars.length - 1;
    let ms;
    if (logical <= 0) {
      const firstMs = barTimeMs(bars[0]);
      if (firstMs == null) return null;
      ms = firstMs + logical * getMedianIntervalMs(bars);
    } else if (logical >= lastIdx) {
      const lastMs = barTimeMs(bars[lastIdx]);
      if (lastMs == null) return null;
      ms = lastMs + (logical - lastIdx) * getMedianIntervalMs(bars);
    } else {
      const lo = Math.floor(logical);
      const hi = Math.ceil(logical);
      const frac = logical - lo;
      const t0 = barTimeMs(bars[lo]);
      const t1 = barTimeMs(bars[hi]);
      if (t0 == null || t1 == null) return null;
      ms = t0 + frac * (t1 - t0);
    }
    return barsUseSeconds(bars) ? ms / 1000 : ms;
  }

  function sanitizeVisibleTimeframes(raw) {
    if (raw === 'all' || raw == null) return 'all';
    if (Array.isArray(raw)) {
      const filtered = [];
      for (let i = 0; i < raw.length; i++) {
        const tf = String(raw[i] || '').trim().toLowerCase();
        if (VALID_TIMEFRAMES.has(tf) && !filtered.includes(tf)) filtered.push(tf);
      }
      if (!filtered.length || filtered.length === TIMEFRAMES.length) return 'all';
      return filtered;
    }
    return 'all';
  }

  function isDrawingVisibleInTimeframe(drawing, timeframe) {
    if (!drawing) return false;
    const vt = drawing.visibleTimeframes;
    if (!vt || vt === 'all') return true;
    if (!timeframe) return true;
    if (Array.isArray(vt)) return vt.includes(timeframe);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Magnet (OHLC Snap)
  // ---------------------------------------------------------------------------
  const OHLC_FIELDS = ['open', 'high', 'low', 'close'];

  const Magnet = {
    snapToBarOHLC({ x, y, bars, timeToX, priceToY, thresholdPx = 20 }) {
      if (!Array.isArray(bars) || !bars.length) return null;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      if (typeof timeToX !== 'function' || typeof priceToY !== 'function') return null;

      let best = null;
      let bestDist = thresholdPx;

      for (let i = 0; i < bars.length; i++) {
        const bar = bars[i];
        const barTime = bar ? (bar.timestamp != null ? bar.timestamp : bar.time) : null;
        if (barTime == null) continue;
        const bx = timeToX(barTime);
        if (bx == null || !Number.isFinite(bx)) continue;
        const dx = Math.abs(bx - x);
        if (dx > thresholdPx) continue;

        for (let f = 0; f < OHLC_FIELDS.length; f++) {
          const field = OHLC_FIELDS[f];
          const price = Number(bar[field]);
          if (!Number.isFinite(price)) continue;
          const by = priceToY(price);
          if (by == null || !Number.isFinite(by)) continue;
          const dy = Math.abs(by - y);
          if (dy > thresholdPx) continue;
          const dist = Math.hypot(dx, dy);
          if (dist <= bestDist) {
            bestDist = dist;
            best = {
              time: barTime,
              price,
              x: bx,
              y: by,
              field,
            };
          }
        }
      }
      return best;
    },
  };

  // ---------------------------------------------------------------------------
  // Hit Testing
  // ---------------------------------------------------------------------------
  const HitTest = {
    HANDLE_RADIUS: 8,
    LINE_TOLERANCE: 6,

    hitTestAnchor(px, py, screenAnchors, radius = 8) {
      if (!Array.isArray(screenAnchors) || !screenAnchors.length) return -1;
      let bestIdx = -1;
      let bestDist = radius;
      for (let i = 0; i < screenAnchors.length; i++) {
        const pt = screenAnchors[i];
        if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
        const d = Math.hypot(px - pt.x, py - pt.y);
        if (d <= bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    },

    hitTestDrawing(px, py, drawing, screenAnchors, viewport, tolerance = 6, priceToY = null) {
      if (!drawing || !Array.isArray(screenAnchors) || !viewport) {
        return { hit: false, handleIndex: -1 };
      }
      const width = viewport.width;
      const height = viewport.height;

      const handleIndex = HitTest.hitTestAnchor(px, py, screenAnchors, HitTest.HANDLE_RADIUS);
      if (handleIndex >= 0) {
        return { hit: true, handleIndex };
      }

      if (drawing.type === TOOLS.HORIZONTAL_LINE) {
        const p1 = screenAnchors[0];
        if (!p1 || !Number.isFinite(p1.y)) return { hit: false, handleIndex: -1 };
        const hit = px >= 0 && px <= width && Math.abs(py - p1.y) <= tolerance;
        return { hit, handleIndex: -1 };
      }

      if (drawing.type === TOOLS.SEGMENT) {
        if (screenAnchors.length < 2 || !screenAnchors[0] || !screenAnchors[1]) {
          return { hit: false, handleIndex: -1 };
        }
        const d = Geometry.pointToSegmentDistance(
          px, py,
          screenAnchors[0].x, screenAnchors[0].y,
          screenAnchors[1].x, screenAnchors[1].y
        );
        return { hit: d <= tolerance, handleIndex: -1 };
      }

      if (drawing.type === TOOLS.EXTENDED_LINE) {
        if (screenAnchors.length < 2 || !screenAnchors[0] || !screenAnchors[1]) {
          return { hit: false, handleIndex: -1 };
        }
        const clipped = Geometry.clipInfiniteLine(screenAnchors[0], screenAnchors[1], width, height);
        if (!clipped) return { hit: false, handleIndex: -1 };
        const d = Geometry.pointToSegmentDistance(px, py, clipped.x1, clipped.y1, clipped.x2, clipped.y2);
        return { hit: d <= tolerance, handleIndex: -1 };
      }

      if (drawing.type === TOOLS.RAY) {
        if (screenAnchors.length < 2 || !screenAnchors[0] || !screenAnchors[1]) {
          return { hit: false, handleIndex: -1 };
        }
        const clipped = Geometry.clipRay(screenAnchors[0], screenAnchors[1], width, height);
        if (!clipped) return { hit: false, handleIndex: -1 };
        const d = Geometry.pointToSegmentDistance(px, py, clipped.x1, clipped.y1, clipped.x2, clipped.y2);
        return { hit: d <= tolerance, handleIndex: -1 };
      }

      if (drawing.type === TOOLS.FIB_RETRACEMENT) {
        if (screenAnchors.length < 2 || !screenAnchors[0] || !screenAnchors[1]) {
          return { hit: false, handleIndex: -1 };
        }
        const p1 = screenAnchors[0];
        const p2 = screenAnchors[1];
        if (Geometry.pointToSegmentDistance(px, py, p1.x, p1.y, p2.x, p2.y) <= tolerance) {
          return { hit: true, handleIndex: -1 };
        }
        if (typeof priceToY === 'function' && drawing.anchors && drawing.anchors.length >= 2) {
          const { x1, x2 } = Geometry.getFibRetracementXRange(p1, p2, width);
          const levels = FibMath.computeRetracementLevels(drawing.anchors[0], drawing.anchors[1]);
          for (let i = 0; i < levels.length; i++) {
            const ly = priceToY(levels[i].price);
            if (ly == null || !Number.isFinite(ly)) continue;
            if (Geometry.pointToSegmentDistance(px, py, x1, ly, x2, ly) <= tolerance) {
              return { hit: true, handleIndex: -1 };
            }
          }
        }
        return { hit: false, handleIndex: -1 };
      }

      if (drawing.type === TOOLS.FIB_EXTENSION) {
        if (screenAnchors.length < 3 || !screenAnchors[0] || !screenAnchors[1] || !screenAnchors[2]) {
          return { hit: false, handleIndex: -1 };
        }
        const p1 = screenAnchors[0];
        const p2 = screenAnchors[1];
        const p3 = screenAnchors[2];
        if (
          Geometry.pointToSegmentDistance(px, py, p1.x, p1.y, p2.x, p2.y) <= tolerance ||
          Geometry.pointToSegmentDistance(px, py, p2.x, p2.y, p3.x, p3.y) <= tolerance
        ) {
          return { hit: true, handleIndex: -1 };
        }
        if (typeof priceToY === 'function' && drawing.anchors && drawing.anchors.length >= 3) {
          const { x1, x2 } = Geometry.getFibExtensionXRange(p1, p2, p3, width);
          const levels = FibMath.computeExtensionLevels(drawing.anchors[0], drawing.anchors[1], drawing.anchors[2]);
          for (let i = 0; i < levels.length; i++) {
            const ly = priceToY(levels[i].price);
            if (ly == null || !Number.isFinite(ly)) continue;
            if (Geometry.pointToSegmentDistance(px, py, x1, ly, x2, ly) <= tolerance) {
              return { hit: true, handleIndex: -1 };
            }
          }
        }
        return { hit: false, handleIndex: -1 };
      }

      return { hit: false, handleIndex: -1 };
    },
  };

  // ---------------------------------------------------------------------------
  // Undo / Redo History Store
  // ---------------------------------------------------------------------------
  class HistoryStore {
    constructor(limit = 50) {
      this.limit = Math.max(1, Number(limit) || 50);
      this.past = [];
      this.present = [];
      this.future = [];
    }

    reset(initialState = []) {
      this.past = [];
      this.present = cloneJson(Array.isArray(initialState) ? initialState : []);
      this.future = [];
    }

    push(nextState) {
      this.past.push(cloneJson(this.present));
      if (this.past.length > this.limit) {
        this.past.shift();
      }
      this.present = cloneJson(Array.isArray(nextState) ? nextState : []);
      this.future = [];
    }

    undo() {
      if (!this.past.length) return null;
      this.future.push(cloneJson(this.present));
      this.present = this.past.pop();
      return cloneJson(this.present);
    }

    redo() {
      if (!this.future.length) return null;
      this.past.push(cloneJson(this.present));
      this.present = this.future.pop();
      return cloneJson(this.present);
    }

    canUndo() {
      return this.past.length > 0;
    }

    canRedo() {
      return this.future.length > 0;
    }

    getCurrent() {
      return cloneJson(this.present);
    }
  }

  // ---------------------------------------------------------------------------
  // Per-Symbol localStorage Persistence
  // ---------------------------------------------------------------------------
  function sanitizeDrawing(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!VALID_TOOLS.has(raw.type) || raw.type === TOOLS.CURSOR) return null;
    const expectedCount = TOOL_ANCHOR_COUNTS[raw.type];
    if (!Array.isArray(raw.anchors) || raw.anchors.length !== expectedCount) return null;
    const anchors = [];
    for (let i = 0; i < raw.anchors.length; i++) {
      const a = raw.anchors[i];
      if (!a || normalizeTimeMs(a.time) == null || !Number.isFinite(Number(a.price))) return null;
      anchors.push({ time: typeof a.time === 'number' ? a.time : a.time, price: Number(a.price) });
    }
    const style = raw.style && typeof raw.style === 'object' ? raw.style : {};
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id : generateId(),
      type: raw.type,
      anchors,
      visibleTimeframes: sanitizeVisibleTimeframes(raw.visibleTimeframes),
      style: {
        color: typeof style.color === 'string' && style.color.trim() ? style.color : DEFAULT_STYLE.color,
        lineWidth: Number.isFinite(Number(style.lineWidth)) && Number(style.lineWidth) > 0
          ? Number(style.lineWidth)
          : DEFAULT_STYLE.lineWidth,
        lineStyle: style.lineStyle === 'dashed' ? 'dashed' : 'solid',
        customColor: Boolean(style.customColor),
      },
    };
  }

  const Storage = {
    PREFIX: 'mp:drawings:v1:',

    storageKey(symbolKey) {
      return Storage.PREFIX + (symbolKey || 'default');
    },

    _resolve(storageObj) {
      if (storageObj) return storageObj;
      try {
        if (typeof localStorage !== 'undefined') return localStorage;
      } catch (_err) {
        return null;
      }
      return null;
    },

    save(symbolKey, drawings, storageObj) {
      const store = Storage._resolve(storageObj);
      if (!store || !symbolKey) return false;
      try {
        const clean = (Array.isArray(drawings) ? drawings : [])
          .map(sanitizeDrawing)
          .filter(Boolean);
        store.setItem(Storage.storageKey(symbolKey), JSON.stringify({ version: 1, drawings: clean }));
        return true;
      } catch (_err) {
        return false;
      }
    },

    load(symbolKey, storageObj) {
      const store = Storage._resolve(storageObj);
      if (!store || !symbolKey) return [];
      try {
        const raw = store.getItem(Storage.storageKey(symbolKey));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.drawings) ? parsed.drawings : []);
        return list.map(sanitizeDrawing).filter(Boolean);
      } catch (_err) {
        return [];
      }
    },

    clear(symbolKey, storageObj) {
      const store = Storage._resolve(storageObj);
      if (!store || !symbolKey) return false;
      try {
        store.removeItem(Storage.storageKey(symbolKey));
        return true;
      } catch (_err) {
        return false;
      }
    },
  };

  // ---------------------------------------------------------------------------
  // Interactive Drawing Controller
  // ---------------------------------------------------------------------------
  class DrawingController {
    constructor(options) {
      const opts = options || {};
      this.priceChart = opts.priceChart;
      this.candles = opts.candles;
      this.host = opts.host;
      this.wrap = opts.wrap || opts.host?.parentElement || null;
      this.canvas = opts.canvas || null;
      this.toolbar = opts.toolbar || null;
      this.toggleBtn = opts.toggleBtn || null;
      this.floatBar = opts.floatBar || null;
      this.getBars = typeof opts.getBars === 'function' ? opts.getBars : () => [];
      this.onRequestRedraw = typeof opts.onRequestRedraw === 'function' ? opts.onRequestRedraw : () => this.draw();
      this.storage = opts.storage || null;

      this.symbolKey = '';
      this.timeframe = '1d';
      this.activeTool = TOOLS.CURSOR;
      this.continuous = false;
      this.magnet = false;
      this.visible = true;

      this.drawings = [];
      this.history = new HistoryStore(50);
      this.selectedId = null;
      this.hoverId = null;
      this.hoverHandleIndex = -1;

      this.draft = null;       // { type, anchors: [{time, price}], style }
      this.previewPoint = null; // { time, price, x, y, snapped }
      this.drag = null;         // { id, mode: 'handle'|'move', handleIndex, startX, startY, origAnchors, origScreen, moved }
      this.blockClickUntil = 0;
      this.destroyed = false;

      this._listeners = [];
      this._dragListeners = [];

      this._initFloatBar();
      this._bindEvents();
      this._syncCanvasInteraction();
      this._syncToolbarState();
    }

    // -- Coordinate conversions --
    _getPlotMetrics() {
      const width = this.host?.clientWidth || this.canvas?.clientWidth || 0;
      const height = this.host?.clientHeight || this.canvas?.clientHeight || 0;
      let axisWidth = 0;
      try {
        if (typeof this.priceChart?.priceScale === 'function') {
          axisWidth = Number(this.priceChart.priceScale('right')?.width?.()) || 0;
        }
      } catch (_err) {
        axisWidth = 0;
      }
      const plotWidth = Math.max(0, width - axisWidth);
      return { width, height, axisWidth, plotWidth };
    }

    timeToX(time) {
      if (normalizeTimeMs(time) == null || !this.priceChart) return null;
      const timeScale = this.priceChart.timeScale?.();
      if (!timeScale) return null;
      if (typeof timeScale.timeToCoordinate === 'function') {
        const direct = timeScale.timeToCoordinate(time);
        if (direct != null && Number.isFinite(direct)) return direct;
      }
      const bars = this.getBars() || [];
      const logical = timeToLogical(time, bars);
      if (logical != null && typeof timeScale.logicalToCoordinate === 'function') {
        const lo = Math.floor(logical);
        const hi = Math.ceil(logical);
        if (lo === hi) {
          const coord = timeScale.logicalToCoordinate(lo);
          if (coord != null && Number.isFinite(coord)) return coord;
        } else {
          const xLo = timeScale.logicalToCoordinate(lo);
          const xHi = timeScale.logicalToCoordinate(hi);
          if (xLo != null && Number.isFinite(xLo) && xHi != null && Number.isFinite(xHi)) {
            return xLo + (logical - lo) * (xHi - xLo);
          }
          if (xLo != null && Number.isFinite(xLo)) return xLo;
          if (xHi != null && Number.isFinite(xHi)) return xHi;
        }
      }
      return null;
    }

    xToTime(x) {
      if (!Number.isFinite(x) || !this.priceChart) return null;
      const timeScale = this.priceChart.timeScale?.();
      if (!timeScale) return null;
      if (typeof timeScale.coordinateToTime === 'function') {
        const direct = timeScale.coordinateToTime(x);
        if (direct != null && Number.isFinite(direct)) return direct;
      }
      const bars = this.getBars() || [];
      if (typeof timeScale.coordinateToLogical === 'function') {
        const logical = timeScale.coordinateToLogical(x);
        if (logical != null && Number.isFinite(logical)) {
          return logicalToTime(logical, bars);
        }
      }
      return null;
    }

    priceToY(price) {
      if (!Number.isFinite(price) || !this.candles || typeof this.candles.priceToCoordinate !== 'function') {
        return null;
      }
      const y = this.candles.priceToCoordinate(price);
      return y != null && Number.isFinite(y) ? y : null;
    }

    yToPrice(y) {
      if (!Number.isFinite(y) || !this.candles || typeof this.candles.coordinateToPrice !== 'function') {
        return null;
      }
      const p = this.candles.coordinateToPrice(y);
      return p != null && Number.isFinite(p) ? p : null;
    }

    _projectAnchors(anchors) {
      if (!Array.isArray(anchors)) return [];
      const result = [];
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        const x = this.timeToX(a.time);
        const y = this.priceToY(a.price);
        if (x == null || y == null) return null;
        result.push({ x, y });
      }
      return result;
    }

    _pointerToDataPoint(x, y) {
      if (this.magnet) {
        const snap = Magnet.snapToBarOHLC({
          x,
          y,
          bars: this.getBars() || [],
          timeToX: t => this.timeToX(t),
          priceToY: p => this.priceToY(p),
          thresholdPx: 20,
        });
        if (snap) {
          return { time: snap.time, price: snap.price, x: snap.x, y: snap.y, snapped: true };
        }
      }
      const time = this.xToTime(x);
      const price = this.yToPrice(y);
      if (time == null || price == null) return null;
      return { time, price, x, y, snapped: false };
    }

    _eventToLocalCoords(event) {
      const target = this.canvas || this.host || this.wrap;
      if (!target || typeof target.getBoundingClientRect !== 'function') return null;
      const rect = target.getBoundingClientRect();
      return {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
    }

    // -- Public Lifecycle & State API --
    setSymbolKey(key) {
      const normalized = String(key || '').trim();
      if (normalized === this.symbolKey) return;
      this.symbolKey = normalized;
      this.draft = null;
      this.previewPoint = null;
      this._endDrag();
      this.selectedId = null;
      this.hoverId = null;
      this.hoverHandleIndex = -1;
      this.drawings = normalized ? Storage.load(normalized, this.storage) : [];
      this.history.reset(this.drawings);
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    setTimeframe(tf) {
      const normalized = String(tf || '').trim().toLowerCase();
      if (!normalized || normalized === this.timeframe) return;
      this.timeframe = normalized;
      if (this.selectedId) {
        const selected = this.drawings.find(d => d.id === this.selectedId);
        if (!selected || !isDrawingVisibleInTimeframe(selected, this.timeframe)) {
          this.selectedId = null;
          this.hoverId = null;
        }
      }
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    getTimeframe() {
      return this.timeframe;
    }

    setDrawingVisibleTimeframes(id, visibleTimeframes) {
      const idx = this.drawings.findIndex(d => d.id === id);
      if (idx < 0) return false;
      const next = cloneJson(this.drawings);
      next[idx].visibleTimeframes = sanitizeVisibleTimeframes(visibleTimeframes);
      if (!isDrawingVisibleInTimeframe(next[idx], this.timeframe) && this.selectedId === id) {
        this.selectedId = null;
      }
      this._commitDrawings(next);
      return true;
    }

    toggleSelectedTimeframe(tf) {
      if (!this.selectedId) return false;
      const drawing = this.drawings.find(d => d.id === this.selectedId);
      if (!drawing) return false;
      if (tf === 'all') {
        return this.setDrawingVisibleTimeframes(drawing.id, 'all');
      }
      if (!VALID_TIMEFRAMES.has(tf)) return false;
      const current = drawing.visibleTimeframes;
      let nextList;
      if (!current || current === 'all') {
        nextList = [tf];
      } else if (Array.isArray(current)) {
        if (current.includes(tf)) {
          nextList = current.filter(item => item !== tf);
          if (!nextList.length) nextList = 'all';
        } else {
          nextList = [...current, tf];
        }
      } else {
        nextList = [tf];
      }
      return this.setDrawingVisibleTimeframes(drawing.id, nextList);
    }

    onDataChanged() {
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    shouldBlockChartClick() {
      if (this.activeTool !== TOOLS.CURSOR) return true;
      if (this.draft != null || this.drag != null) return true;
      if (Date.now() < this.blockClickUntil) return true;
      return false;
    }

    setTool(tool) {
      const next = VALID_TOOLS.has(tool) ? tool : TOOLS.CURSOR;
      this.activeTool = next;
      this.draft = null;
      this.previewPoint = null;
      if (next !== TOOLS.CURSOR) {
        this.selectedId = null;
        this.hoverId = null;
        this.hoverHandleIndex = -1;
        this._updateFloatBar();
      }
      this._syncCanvasInteraction();
      this._syncToolbarState();
      this.onRequestRedraw();
    }

    getTool() {
      return this.activeTool;
    }

    getDrawings() {
      return cloneJson(this.drawings);
    }

    setContinuous(enabled) {
      this.continuous = Boolean(enabled);
      this._syncToolbarState();
    }

    setMagnet(enabled) {
      this.magnet = Boolean(enabled);
      this._syncToolbarState();
      this.onRequestRedraw();
    }

    setVisible(visible) {
      this.visible = Boolean(visible);
      if (!this.visible) {
        this.selectedId = null;
        this.hoverId = null;
        this.draft = null;
        this.previewPoint = null;
      }
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    selectDrawing(id) {
      const exists = this.drawings.some(d => d.id === id);
      this.selectedId = exists ? id : null;
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    _commitDrawings(nextDrawings) {
      this.drawings = nextDrawings;
      this.history.push(this.drawings);
      if (this.symbolKey) Storage.save(this.symbolKey, this.drawings, this.storage);
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    deleteSelected() {
      if (!this.selectedId) return false;
      const next = this.drawings.filter(d => d.id !== this.selectedId);
      if (next.length === this.drawings.length) return false;
      this.selectedId = null;
      this.hoverId = null;
      this._commitDrawings(next);
      return true;
    }

    clearAll() {
      if (!this.drawings.length && !this.draft) return false;
      this.draft = null;
      this.previewPoint = null;
      this.selectedId = null;
      this.hoverId = null;
      this._commitDrawings([]);
      return true;
    }

    undo() {
      const prev = this.history.undo();
      if (!prev) return false;
      this.drawings = prev;
      if (this.selectedId && !this.drawings.some(d => d.id === this.selectedId)) {
        this.selectedId = null;
      }
      if (this.symbolKey) Storage.save(this.symbolKey, this.drawings, this.storage);
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
      return true;
    }

    redo() {
      const next = this.history.redo();
      if (!next) return false;
      this.drawings = next;
      if (this.selectedId && !this.drawings.some(d => d.id === this.selectedId)) {
        this.selectedId = null;
      }
      if (this.symbolKey) Storage.save(this.symbolKey, this.drawings, this.storage);
      this._syncToolbarState();
      this._updateFloatBar();
      this.onRequestRedraw();
      return true;
    }

    updateSelectedStyle(patch) {
      if (!this.selectedId || !patch) return false;
      const idx = this.drawings.findIndex(d => d.id === this.selectedId);
      if (idx < 0) return false;
      const next = cloneJson(this.drawings);
      next[idx].style = { ...next[idx].style, ...patch };
      if (patch.color) next[idx].style.customColor = true;
      this._commitDrawings(next);
      return true;
    }

    // -- Event Wiring --
    _listen(target, type, handler, options) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, options);
      this._listeners.push([target, type, handler, options]);
    }

    _listenDrag(target, type, handler, options) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, options);
      this._dragListeners.push([target, type, handler, options]);
    }

    _endDrag() {
      while (this._dragListeners.length) {
        const [target, type, handler, options] = this._dragListeners.pop();
        target.removeEventListener(type, handler, options);
      }
      this.drag = null;
    }

    _bindEvents() {
      if (this.toggleBtn && this.toolbar) {
        this._listen(this.toggleBtn, 'click', () => {
          const nextHidden = !this.toolbar.hidden;
          this.toolbar.hidden = nextHidden;
          this.toggleBtn.setAttribute('aria-pressed', String(!nextHidden));
          this.toggleBtn.setAttribute('aria-expanded', String(!nextHidden));
        });
      }

      if (this.toolbar) {
        this._listen(this.toolbar, 'click', event => {
          const toolBtn = event.target?.closest?.('[data-draw-tool]');
          if (toolBtn) {
            const tool = toolBtn.getAttribute('data-draw-tool');
            if (tool === this.activeTool && tool !== TOOLS.CURSOR) {
              this.setTool(TOOLS.CURSOR);
            } else {
              this.setTool(tool);
            }
            return;
          }
          const actionBtn = event.target?.closest?.('[data-draw-action]');
          if (actionBtn) {
            const action = actionBtn.getAttribute('data-draw-action');
            if (action === 'continuous') this.setContinuous(!this.continuous);
            else if (action === 'magnet') this.setMagnet(!this.magnet);
            else if (action === 'visibility') this.setVisible(!this.visible);
            else if (action === 'delete') this.deleteSelected();
            else if (action === 'clear') this.clearAll();
            else if (action === 'undo') this.undo();
            else if (action === 'redo') this.redo();
          }
        });
      }

      // Drawing mode events on #drawing-overlay canvas
      if (this.canvas) {
        this._listen(this.canvas, 'pointerdown', event => this._onCanvasPointerDown(event));
        this._listen(this.canvas, 'pointermove', event => this._onCanvasPointerMove(event));
        this._listen(this.canvas, 'pointerleave', () => {
          if (this.previewPoint) {
            this.previewPoint = null;
            this.onRequestRedraw();
          }
        });
        this._listen(this.canvas, 'contextmenu', event => {
          if (this.draft) {
            event.preventDefault();
            this.draft = null;
            this.previewPoint = null;
            this.onRequestRedraw();
          } else if (this.activeTool !== TOOLS.CURSOR) {
            event.preventDefault();
            this.setTool(TOOLS.CURSOR);
          }
        });
      }

      // Cursor/Select mode capture-phase events on wrap
      if (this.wrap) {
        this._listen(this.wrap, 'pointerdown', event => this._onWrapPointerDownCapture(event), { capture: true });
        this._listen(this.wrap, 'pointermove', event => this._onWrapPointerMove(event), { passive: true });
      }

      // Keyboard shortcuts
      const keyTarget = typeof document !== 'undefined' ? document : null;
      if (keyTarget) {
        this._listen(keyTarget, 'keydown', event => this._onKeyDown(event));
      }
    }

    _syncCanvasInteraction() {
      if (!this.canvas || !this.canvas.style) return;
      if (this.activeTool !== TOOLS.CURSOR) {
        this.canvas.style.pointerEvents = 'auto';
        this.canvas.style.cursor = 'crosshair';
      } else {
        this.canvas.style.pointerEvents = 'none';
        this.canvas.style.cursor = '';
      }
    }

    _syncToolbarState() {
      if (!this.toolbar || typeof this.toolbar.querySelectorAll !== 'function') return;
      const toolBtns = this.toolbar.querySelectorAll('[data-draw-tool]');
      toolBtns.forEach(btn => {
        const isActive = btn.getAttribute('data-draw-tool') === this.activeTool;
        btn.setAttribute('aria-pressed', String(isActive));
        if (btn.classList) btn.classList.toggle('active', isActive);
      });

      const setActionState = (action, { pressed, disabled } = {}) => {
        const btn = this.toolbar.querySelector(`[data-draw-action="${action}"]`);
        if (!btn) return;
        if (pressed !== undefined) {
          btn.setAttribute('aria-pressed', String(Boolean(pressed)));
          if (btn.classList) btn.classList.toggle('active', Boolean(pressed));
        }
        if (disabled !== undefined) {
          btn.disabled = Boolean(disabled);
        }
      };

      setActionState('continuous', { pressed: this.continuous });
      setActionState('magnet', { pressed: this.magnet });
      setActionState('visibility', { pressed: this.visible });
      setActionState('undo', { disabled: !this.history.canUndo() });
      setActionState('redo', { disabled: !this.history.canRedo() });
      setActionState('delete', { disabled: !this.selectedId });
      setActionState('clear', { disabled: this.drawings.length === 0 });
    }

    // -- Floating Style Bar --
    _initFloatBar() {
      if (!this.floatBar || typeof document === 'undefined') return;
      if (typeof this.floatBar.innerHTML === 'string' && !this.floatBar.innerHTML.trim()) {
        const swatches = DEFAULT_COLORS.map(
          color => `<button type="button" class="draw-swatch" data-float-color="${color}" style="background:${color}" title="颜色 ${color}" aria-label="颜色 ${color}"></button>`
        ).join('');
        this.floatBar.innerHTML =
          `<div class="draw-float-group">${swatches}</div>` +
          `<span class="draw-float-sep"></span>` +
          `<button type="button" class="draw-float-btn" data-float-style="solid" title="实线">实线</button>` +
          `<button type="button" class="draw-float-btn" data-float-style="dashed" title="虚线">虚线</button>` +
          `<span class="draw-float-sep"></span>` +
          `<button type="button" class="draw-float-btn" data-float-width="1" title="细线">1px</button>` +
          `<button type="button" class="draw-float-btn" data-float-width="2" title="中线">2px</button>` +
          `<button type="button" class="draw-float-btn" data-float-width="3" title="粗线">3px</button>` +
          `<span class="draw-float-sep"></span>` +
          `<div class="drawing-tf-group" role="group" aria-label="可见周期">` +
          `<button type="button" class="drawing-tf-btn" data-float-tf="all" title="全周期显示">全</button>` +
          `<button type="button" class="drawing-tf-btn" data-float-tf="1d" title="日线显示">日</button>` +
          `<button type="button" class="drawing-tf-btn" data-float-tf="1w" title="周线显示">周</button>` +
          `<button type="button" class="drawing-tf-btn" data-float-tf="1m" title="月线显示">月</button>` +
          `</div>` +
          `<span class="draw-float-sep"></span>` +
          `<button type="button" class="draw-float-btn danger" data-float-delete="1" title="删除画线">删除</button>`;
      }

      this._listen(this.floatBar, 'pointerdown', event => {
        event.stopPropagation();
      });
      this._listen(this.floatBar, 'click', event => {
        event.stopPropagation();
        const colorBtn = event.target?.closest?.('[data-float-color]');
        if (colorBtn) {
          this.updateSelectedStyle({ color: colorBtn.getAttribute('data-float-color') });
          return;
        }
        const styleBtn = event.target?.closest?.('[data-float-style]');
        if (styleBtn) {
          this.updateSelectedStyle({ lineStyle: styleBtn.getAttribute('data-float-style') });
          return;
        }
        const widthBtn = event.target?.closest?.('[data-float-width]');
        if (widthBtn) {
          this.updateSelectedStyle({ lineWidth: Number(widthBtn.getAttribute('data-float-width')) });
          return;
        }
        const tfBtn = event.target?.closest?.('[data-float-tf]');
        if (tfBtn) {
          this.toggleSelectedTimeframe(tfBtn.getAttribute('data-float-tf'));
          return;
        }
        const delBtn = event.target?.closest?.('[data-float-delete]');
        if (delBtn) {
          this.deleteSelected();
        }
      });
    }

    _updateFloatBar() {
      if (!this.floatBar) return;
      if (!this.visible || !this.selectedId || this.drag) {
        this.floatBar.hidden = true;
        return;
      }
      const drawing = this.drawings.find(d => d.id === this.selectedId);
      if (!drawing || !isDrawingVisibleInTimeframe(drawing, this.timeframe)) {
        this.floatBar.hidden = true;
        return;
      }
      const screenAnchors = this._projectAnchors(drawing.anchors);
      if (!screenAnchors || !screenAnchors.length) {
        this.floatBar.hidden = true;
        return;
      }

      // Sync active button states in float bar
      if (typeof this.floatBar.querySelectorAll === 'function') {
        this.floatBar.querySelectorAll('[data-float-color]').forEach(btn => {
          const active = btn.getAttribute('data-float-color') === drawing.style.color;
          btn.setAttribute('aria-pressed', String(active));
          if (btn.classList) btn.classList.toggle('active', active);
        });
        this.floatBar.querySelectorAll('[data-float-style]').forEach(btn => {
          const active = btn.getAttribute('data-float-style') === drawing.style.lineStyle;
          btn.setAttribute('aria-pressed', String(active));
          if (btn.classList) btn.classList.toggle('active', active);
        });
        this.floatBar.querySelectorAll('[data-float-width]').forEach(btn => {
          const active = Math.round(Number(btn.getAttribute('data-float-width'))) === Math.round(drawing.style.lineWidth);
          btn.setAttribute('aria-pressed', String(active));
          if (btn.classList) btn.classList.toggle('is-active', active);
        });
        const vt = drawing.visibleTimeframes || 'all';
        this.floatBar.querySelectorAll('[data-float-tf]').forEach(btn => {
          const tf = btn.getAttribute('data-float-tf');
          const active = tf === 'all' ? vt === 'all' : (vt !== 'all' && Array.isArray(vt) && vt.includes(tf));
          btn.setAttribute('aria-pressed', String(active));
          if (btn.classList) btn.classList.toggle('is-active', active);
        });
      }

      this.floatBar.hidden = false;
      const { plotWidth, height } = this._getPlotMetrics();
      const barW = this.floatBar.offsetWidth || 280;
      const barH = this.floatBar.offsetHeight || 34;

      let avgX = 0;
      let minY = Infinity;
      for (let i = 0; i < screenAnchors.length; i++) {
        avgX += screenAnchors[i].x;
        if (screenAnchors[i].y < minY) minY = screenAnchors[i].y;
      }
      avgX /= screenAnchors.length;
      if (drawing.type === TOOLS.HORIZONTAL_LINE) {
        avgX = Math.min(plotWidth * 0.5, Math.max(barW * 0.5 + 8, avgX));
      }

      const left = Math.max(8, Math.min(Math.max(8, plotWidth - barW - 8), avgX - barW / 2));
      let top = minY - barH - 12;
      if (top < 8) top = Math.min(Math.max(8, height - barH - 8), minY + 14);

      if (this.floatBar.style) {
        this.floatBar.style.left = Math.round(left) + 'px';
        this.floatBar.style.top = Math.round(top) + 'px';
      }
    }

    // -- Pointer Handlers --
    _onCanvasPointerDown(event) {
      if (this.activeTool === TOOLS.CURSOR) return;
      if (event.button === 2) {
        event.preventDefault();
        if (this.draft) {
          this.draft = null;
          this.previewPoint = null;
          this.onRequestRedraw();
        } else {
          this.setTool(TOOLS.CURSOR);
        }
        return;
      }
      if (event.button !== 0) return;

      const coords = this._eventToLocalCoords(event);
      if (!coords) return;
      const { plotWidth, height } = this._getPlotMetrics();
      if (coords.x < 0 || coords.x > plotWidth || coords.y < 0 || coords.y > height) return;

      const pt = this._pointerToDataPoint(coords.x, coords.y);
      if (!pt) return;

      event.preventDefault();
      event.stopPropagation();
      this.blockClickUntil = Date.now() + 300;

      if (!this.visible) this.visible = true;

      const required = TOOL_ANCHOR_COUNTS[this.activeTool] || 2;
      if (!this.draft || this.draft.type !== this.activeTool) {
        this.draft = {
          id: generateId(),
          type: this.activeTool,
          anchors: [{ time: pt.time, price: pt.price }],
          visibleTimeframes: 'all',
          style: { ...DEFAULT_STYLE, customColor: false },
        };
      } else {
        this.draft.anchors.push({ time: pt.time, price: pt.price });
      }

      if (this.draft.anchors.length >= required) {
        const completed = this.draft;
        this.draft = null;
        this.previewPoint = null;
        this.selectedId = completed.id;
        const next = [...this.drawings, completed];
        if (!this.continuous) {
          this.activeTool = TOOLS.CURSOR;
          this._syncCanvasInteraction();
        }
        this._commitDrawings(next);
      } else {
        this.previewPoint = pt;
        this.onRequestRedraw();
      }
    }

    _onCanvasPointerMove(event) {
      if (this.activeTool === TOOLS.CURSOR) return;
      const coords = this._eventToLocalCoords(event);
      if (!coords) return;
      const { plotWidth, height } = this._getPlotMetrics();
      if (coords.x < 0 || coords.x > plotWidth || coords.y < 0 || coords.y > height) {
        if (this.previewPoint) {
          this.previewPoint = null;
          this.onRequestRedraw();
        }
        return;
      }
      const pt = this._pointerToDataPoint(coords.x, coords.y);
      this.previewPoint = pt;
      this.onRequestRedraw();
    }

    _hitTestAll(x, y) {
      if (!this.visible || !this.drawings.length) return null;
      const { plotWidth, height } = this._getPlotMetrics();
      const viewport = { width: plotWidth, height };
      const p2y = price => this.priceToY(price);

      // Prioritize handles of the currently selected drawing
      if (this.selectedId) {
        const selected = this.drawings.find(d => d.id === this.selectedId);
        if (selected && isDrawingVisibleInTimeframe(selected, this.timeframe)) {
          const pts = this._projectAnchors(selected.anchors);
          if (pts) {
            const handleIndex = HitTest.hitTestAnchor(x, y, pts, HitTest.HANDLE_RADIUS);
            if (handleIndex >= 0) return { drawing: selected, handleIndex, screenAnchors: pts };
          }
        }
      }

      for (let i = this.drawings.length - 1; i >= 0; i--) {
        const drawing = this.drawings[i];
        if (!isDrawingVisibleInTimeframe(drawing, this.timeframe)) continue;
        const pts = this._projectAnchors(drawing.anchors);
        if (!pts) continue;
        const res = HitTest.hitTestDrawing(x, y, drawing, pts, viewport, HitTest.LINE_TOLERANCE, p2y);
        if (res.hit) {
          return { drawing, handleIndex: res.handleIndex, screenAnchors: pts };
        }
      }
      return null;
    }

    _isProtectedTarget(target) {
      if (!target || typeof target.closest !== 'function') return false;
      if (target.closest('#level-overlay')) return true;
      if (target.closest('#drawing-float-bar')) return true;
      if (target.closest('button, input, select, textarea, a')) return true;
      return false;
    }

    _onWrapPointerDownCapture(event) {
      if (this.activeTool !== TOOLS.CURSOR) return;
      if (event.button !== 0) return;
      if (this._isProtectedTarget(event.target)) return;

      const coords = this._eventToLocalCoords(event);
      if (!coords) return;
      const { plotWidth, height } = this._getPlotMetrics();
      if (coords.x < 0 || coords.x > plotWidth || coords.y < 0 || coords.y > height) return;

      const hit = this._hitTestAll(coords.x, coords.y);
      if (!hit) {
        if (this.selectedId) {
          this.selectedId = null;
          this._syncToolbarState();
          this._updateFloatBar();
          this.onRequestRedraw();
        }
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      this.blockClickUntil = Date.now() + 300;
      this.selectedId = hit.drawing.id;
      this._syncToolbarState();

      this.drag = {
        id: hit.drawing.id,
        mode: hit.handleIndex >= 0 ? 'handle' : 'move',
        handleIndex: hit.handleIndex,
        startX: coords.x,
        startY: coords.y,
        origAnchors: cloneJson(hit.drawing.anchors),
        origScreen: hit.screenAnchors.map(p => ({ x: p.x, y: p.y })),
        moved: false,
      };
      this._updateFloatBar();
      this.onRequestRedraw();

      const win = typeof window !== 'undefined' ? window : this.wrap;
      this._listenDrag(win, 'pointermove', e => this._onDragMove(e));
      this._listenDrag(win, 'pointerup', () => this._onDragEnd());
      this._listenDrag(win, 'pointercancel', () => this._onDragEnd());
    }

    _onDragMove(event) {
      if (!this.drag) return;
      const coords = this._eventToLocalCoords(event);
      if (!coords) return;
      const dx = coords.x - this.drag.startX;
      const dy = coords.y - this.drag.startY;
      if (!this.drag.moved && Math.hypot(dx, dy) < 2) return;
      this.drag.moved = true;

      const drawing = this.drawings.find(d => d.id === this.drag.id);
      if (!drawing) return;

      if (this.drag.mode === 'handle') {
        const pt = this._pointerToDataPoint(coords.x, coords.y);
        if (!pt) return;
        drawing.anchors[this.drag.handleIndex] = { time: pt.time, price: pt.price };
        this.previewPoint = pt.snapped ? pt : null;
      } else {
        const updated = [];
        for (let i = 0; i < this.drag.origScreen.length; i++) {
          const nx = this.drag.origScreen[i].x + dx;
          const ny = this.drag.origScreen[i].y + dy;
          const t = this.xToTime(nx);
          const p = this.yToPrice(ny);
          if (t == null || p == null) return;
          updated.push({ time: t, price: p });
        }
        drawing.anchors = updated;
      }

      this.blockClickUntil = Date.now() + 300;
      this.onRequestRedraw();
    }

    _onDragEnd() {
      const wasMoved = Boolean(this.drag?.moved);
      this._endDrag();
      this.previewPoint = null;
      if (wasMoved) {
        this.history.push(this.drawings);
        if (this.symbolKey) Storage.save(this.symbolKey, this.drawings, this.storage);
        this._syncToolbarState();
      }
      this._updateFloatBar();
      this.onRequestRedraw();
    }

    _onWrapPointerMove(event) {
      if (this.activeTool !== TOOLS.CURSOR || this.drag) return;
      if (!this.visible || !this.drawings.length) return;
      const coords = this._eventToLocalCoords(event);
      if (!coords) return;
      const { plotWidth, height } = this._getPlotMetrics();
      if (coords.x < 0 || coords.x > plotWidth || coords.y < 0 || coords.y > height) {
        if (this.hoverId != null) {
          this.hoverId = null;
          this.hoverHandleIndex = -1;
          this.onRequestRedraw();
        }
        return;
      }
      const hit = this._hitTestAll(coords.x, coords.y);
      const nextHoverId = hit ? hit.drawing.id : null;
      const nextHandle = hit ? hit.handleIndex : -1;
      if (nextHoverId !== this.hoverId || nextHandle !== this.hoverHandleIndex) {
        this.hoverId = nextHoverId;
        this.hoverHandleIndex = nextHandle;
        this.onRequestRedraw();
      }
    }

    _onKeyDown(event) {
      const target = event.target;
      const tag = target?.tagName?.toUpperCase?.() || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }

      if (event.key === 'Escape') {
        if (this.draft) {
          this.draft = null;
          this.previewPoint = null;
          this.onRequestRedraw();
        } else if (this.activeTool !== TOOLS.CURSOR) {
          this.setTool(TOOLS.CURSOR);
        } else if (this.selectedId) {
          this.selectedId = null;
          this._syncToolbarState();
          this._updateFloatBar();
          this.onRequestRedraw();
        }
        return;
      }

      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (this.selectedId) {
          event.preventDefault();
          this.deleteSelected();
        }
        return;
      }

      const mod = Boolean(event.metaKey || event.ctrlKey);
      if (!mod) return;
      const key = String(event.key || '').toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) this.redo();
        else this.undo();
      } else if (key === 'y') {
        event.preventDefault();
        this.redo();
      }
    }

    // -- Rendering --
    draw() {
      if (this.destroyed || !this.canvas) return;
      const { width, height, plotWidth } = this._getPlotMetrics();
      if (!(width > 0) || !(height > 0)) return;

      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (this.canvas.width !== targetW) this.canvas.width = targetW;
      if (this.canvas.height !== targetH) this.canvas.height = targetH;
      if (this.canvas.style) {
        this.canvas.style.width = width + 'px';
        this.canvas.style.height = height + 'px';
      }

      const ctx = this.canvas.getContext?.('2d');
      if (!ctx) return;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Clip drawing strokes to plot area so they never bleed into the right price axis
      ctx.beginPath();
      ctx.rect(0, 0, plotWidth, height);
      ctx.clip();

      if (this.visible) {
        for (let i = 0; i < this.drawings.length; i++) {
          const drawing = this.drawings[i];
          if (!isDrawingVisibleInTimeframe(drawing, this.timeframe)) continue;
          const isSelected = drawing.id === this.selectedId;
          const isHovered = drawing.id === this.hoverId;
          this._renderDrawing(ctx, drawing, plotWidth, height, { isSelected, isHovered, isDraft: false });
        }
      }

      // Render in-progress draft + live rubber-band preview
      if (this.draft) {
        const draftAnchors = this.previewPoint
          ? [...this.draft.anchors, { time: this.previewPoint.time, price: this.previewPoint.price }]
          : this.draft.anchors;
        this._renderDrawing(
          ctx,
          { ...this.draft, anchors: draftAnchors },
          plotWidth,
          height,
          { isSelected: false, isHovered: false, isDraft: true }
        );
      } else if (this.activeTool === TOOLS.HORIZONTAL_LINE && this.previewPoint) {
        // Live horizontal preview before placing 1-anchor line
        this._renderDrawing(
          ctx,
          {
            id: '__preview__',
            type: TOOLS.HORIZONTAL_LINE,
            anchors: [{ time: this.previewPoint.time, price: this.previewPoint.price }],
            style: { ...DEFAULT_STYLE, lineStyle: 'dashed' },
          },
          plotWidth,
          height,
          { isSelected: false, isHovered: false, isDraft: true }
        );
      }

      // Magnet snap ring indicator
      if (this.magnet && this.previewPoint && this.previewPoint.snapped) {
        this._renderSnapIndicator(ctx, this.previewPoint.x, this.previewPoint.y);
      }

      ctx.restore();

      if (this.selectedId && !this.drag) {
        this._updateFloatBar();
      }
    }

    _applyStrokeStyle(ctx, style, isHovered, isSelected) {
      ctx.strokeStyle = style.color || DEFAULT_STYLE.color;
      ctx.lineWidth = (style.lineWidth || DEFAULT_STYLE.lineWidth) + (isHovered || isSelected ? 0.6 : 0);
      ctx.setLineDash(style.lineStyle === 'dashed' ? [6, 4] : []);
    }

    _renderDrawing(ctx, drawing, plotWidth, height, state) {
      const pts = this._projectAnchors(drawing.anchors);
      if (!pts || !pts.length) return;

      const style = drawing.style || DEFAULT_STYLE;
      ctx.save();
      if (state.isDraft) ctx.globalAlpha = 0.85;

      if (drawing.type === TOOLS.HORIZONTAL_LINE) {
        const y = pts[0].y;
        const seg = Geometry.horizontalLineSegment(y, plotWidth, height);
        if (seg) {
          this._applyStrokeStyle(ctx, style, state.isHovered, state.isSelected);
          ctx.beginPath();
          ctx.moveTo(seg.x1, seg.y1);
          ctx.lineTo(seg.x2, seg.y2);
          ctx.stroke();
          this._renderPriceBadge(ctx, drawing.anchors[0].price, plotWidth, y, style.color || DEFAULT_STYLE.color);
        }
      } else if (drawing.type === TOOLS.SEGMENT) {
        if (pts.length >= 2) {
          this._applyStrokeStyle(ctx, style, state.isHovered, state.isSelected);
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.stroke();
        }
      } else if (drawing.type === TOOLS.EXTENDED_LINE) {
        if (pts.length >= 2) {
          const clipped = Geometry.clipInfiniteLine(pts[0], pts[1], plotWidth, height);
          if (clipped) {
            this._applyStrokeStyle(ctx, style, state.isHovered, state.isSelected);
            ctx.beginPath();
            ctx.moveTo(clipped.x1, clipped.y1);
            ctx.lineTo(clipped.x2, clipped.y2);
            ctx.stroke();
          }
        }
      } else if (drawing.type === TOOLS.RAY) {
        if (pts.length >= 2) {
          const clipped = Geometry.clipRay(pts[0], pts[1], plotWidth, height);
          if (clipped) {
            this._applyStrokeStyle(ctx, style, state.isHovered, state.isSelected);
            ctx.beginPath();
            ctx.moveTo(clipped.x1, clipped.y1);
            ctx.lineTo(clipped.x2, clipped.y2);
            ctx.stroke();
          }
        }
      } else if (drawing.type === TOOLS.FIB_RETRACEMENT) {
        if (pts.length >= 2) {
          this._renderFibRetracement(ctx, drawing, pts, plotWidth, height, state);
        }
      } else if (drawing.type === TOOLS.FIB_EXTENSION) {
        if (pts.length === 2) {
          // 1st leg preview P1 -> P2
          ctx.strokeStyle = style.color || DEFAULT_STYLE.color;
          ctx.lineWidth = 1.25;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.stroke();
        } else if (pts.length >= 3) {
          this._renderFibExtension(ctx, drawing, pts, plotWidth, height, state);
        }
      }

      if (state.isSelected || state.isDraft) {
        this._renderHandles(ctx, pts, style.color || DEFAULT_STYLE.color, state.isSelected ? this.hoverHandleIndex : -1);
      }

      ctx.restore();
    }

    _renderFibRetracement(ctx, drawing, pts, plotWidth, height, state) {
      const p1 = pts[0];
      const p2 = pts[1];
      const style = drawing.style || DEFAULT_STYLE;
      const { x1, x2 } = Geometry.getFibRetracementXRange(p1, p2, plotWidth);
      const levels = FibMath.computeRetracementLevels(drawing.anchors[0], drawing.anchors[1]);
      const projected = levels
        .map(lvl => ({ ...lvl, y: this.priceToY(lvl.price) }))
        .filter(lvl => lvl.y != null);

      // Shaded bands between adjacent levels
      for (let i = 0; i < projected.length - 1; i++) {
        const a = projected[i];
        const b = projected[i + 1];
        const top = Math.min(a.y, b.y);
        const bandH = Math.abs(b.y - a.y);
        if (top > height || top + bandH < 0) continue;
        const bandColor = style.customColor ? style.color : b.color;
        ctx.fillStyle = hexToRgba(bandColor, 0.07);
        ctx.fillRect(x1, top, Math.max(0, x2 - x1), bandH);
      }

      // Dashed diagonal P1 -> P2
      ctx.save();
      ctx.strokeStyle = hexToRgba(style.color || DEFAULT_STYLE.color, 0.75);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.restore();

      // Horizontal level lines and labels
      ctx.font = '11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
      ctx.textBaseline = 'bottom';
      for (let i = 0; i < projected.length; i++) {
        const lvl = projected[i];
        if (lvl.y < -16 || lvl.y > height + 16) continue;
        const color = style.customColor ? style.color : lvl.color;
        ctx.strokeStyle = color;
        ctx.lineWidth = (style.lineWidth || 1) + (state.isHovered ? 0.4 : 0) - 0.3;
        ctx.setLineDash(style.lineStyle === 'dashed' ? [5, 4] : []);
        ctx.beginPath();
        ctx.moveTo(x1, lvl.y);
        ctx.lineTo(x2, lvl.y);
        ctx.stroke();

        ctx.fillStyle = color;
        const labelX = Math.min(x1 + 4, Math.max(4, plotWidth - 110));
        ctx.fillText(lvl.label, labelX, lvl.y - 2);
      }
    }

    _renderFibExtension(ctx, drawing, pts, plotWidth, height, state) {
      const p1 = pts[0];
      const p2 = pts[1];
      const p3 = pts[2];
      const style = drawing.style || DEFAULT_STYLE;
      const { x1, x2 } = Geometry.getFibExtensionXRange(p1, p2, p3, plotWidth);
      const levels = FibMath.computeExtensionLevels(drawing.anchors[0], drawing.anchors[1], drawing.anchors[2]);
      const projected = levels
        .map(lvl => ({ ...lvl, y: this.priceToY(lvl.price) }))
        .filter(lvl => lvl.y != null);

      // Shaded bands
      for (let i = 0; i < projected.length - 1; i++) {
        const a = projected[i];
        const b = projected[i + 1];
        const top = Math.min(a.y, b.y);
        const bandH = Math.abs(b.y - a.y);
        if (top > height || top + bandH < 0) continue;
        const bandColor = style.customColor ? style.color : b.color;
        ctx.fillStyle = hexToRgba(bandColor, 0.065);
        ctx.fillRect(x1, top, Math.max(0, x2 - x1), bandH);
      }

      // Dashed guide lines P1 -> P2 -> P3
      ctx.save();
      ctx.strokeStyle = hexToRgba(style.color || DEFAULT_STYLE.color, 0.8);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.lineTo(p3.x, p3.y);
      ctx.stroke();
      ctx.restore();

      // Extension level lines and labels
      ctx.font = '11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
      ctx.textBaseline = 'bottom';
      for (let i = 0; i < projected.length; i++) {
        const lvl = projected[i];
        if (lvl.y < -16 || lvl.y > height + 16) continue;
        const color = style.customColor ? style.color : lvl.color;
        ctx.strokeStyle = color;
        ctx.lineWidth = (style.lineWidth || 1) + (state.isHovered ? 0.4 : 0) - 0.3;
        ctx.setLineDash(style.lineStyle === 'dashed' ? [5, 4] : []);
        ctx.beginPath();
        ctx.moveTo(x1, lvl.y);
        ctx.lineTo(x2, lvl.y);
        ctx.stroke();

        ctx.fillStyle = color;
        const labelX = Math.min(x1 + 4, Math.max(4, plotWidth - 115));
        ctx.fillText(lvl.label, labelX, lvl.y - 2);
      }
    }

    _renderPriceBadge(ctx, price, plotWidth, y, color) {
      const text = FibMath.formatPrice(price);
      ctx.save();
      ctx.setLineDash([]);
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
      const padX = 6;
      const badgeH = 18;
      const textW = ctx.measureText ? ctx.measureText(text).width : text.length * 6.5;
      const badgeW = Math.ceil(textW + padX * 2);
      const bx = Math.max(0, plotWidth - badgeW - 2);
      const by = Math.round(y - badgeH / 2);

      ctx.fillStyle = color;
      if (typeof ctx.roundRect === 'function') {
        ctx.beginPath();
        ctx.roundRect(bx, by, badgeW, badgeH, 3);
        ctx.fill();
      } else {
        ctx.fillRect(bx, by, badgeW, badgeH);
      }

      ctx.fillStyle = '#0f172a';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + padX, by + badgeH / 2 + 0.5);
      ctx.restore();
    }

    _renderHandles(ctx, pts, color, activeHandleIndex) {
      ctx.save();
      ctx.setLineDash([]);
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        const active = i === activeHandleIndex;
        const r = active ? 5.5 : 4.5;
        if (active) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, r + 3, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(color, 0.25);
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fillStyle = '#131d2b';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = color;
        ctx.stroke();
      }
      ctx.restore();
    }

    _renderSnapIndicator(ctx, x, y) {
      ctx.save();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
      ctx.restore();
    }

    destroy() {
      this.destroyed = true;
      this._endDrag();
      while (this._listeners.length) {
        const [target, type, handler, options] = this._listeners.pop();
        target.removeEventListener(type, handler, options);
      }
      if (this.floatBar) this.floatBar.hidden = true;
      this.draft = null;
      this.previewPoint = null;
      this.selectedId = null;
    }
  }

  return {
    TOOLS,
    TOOL_ANCHOR_COUNTS,
    TIMEFRAMES,
    FIB_RETRACEMENT_RATIOS,
    FIB_EXTENSION_RATIOS,
    DEFAULT_COLORS,
    DEFAULT_STYLE,
    Geometry,
    FibMath,
    Magnet,
    HitTest,
    HistoryStore,
    Storage,
    DrawingController,
    isDrawingVisibleInTimeframe,
    // Expose coordinate interpolation helpers for direct unit testing
    _coord: {
      normalizeTimeMs,
      getMedianIntervalMs,
      timeToLogical,
      logicalToTime,
    },
  };
});
