/* eslint-disable @typescript-eslint/no-var-requires */
const TradeDrawings = require('../public/js/trade-drawings.js');

const {
  TOOLS,
  FIB_RETRACEMENT_RATIOS,
  FIB_EXTENSION_RATIOS,
  Geometry,
  FibMath,
  Magnet,
  HitTest,
  HistoryStore,
  Storage,
  DrawingController,
  isDrawingVisibleInTimeframe,
  _coord,
} = TradeDrawings;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: jest.fn((k: string) => (map.has(k) ? map.get(k)! : null)),
    setItem: jest.fn((k: string, v: string) => {
      map.set(k, String(v));
    }),
    removeItem: jest.fn((k: string) => {
      map.delete(k);
    }),
    _map: map,
  };
}

function createMockElement(tag = 'DIV') {
  const listeners = new Map<string, Array<{ fn: Function; capture: boolean }>>();
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const el: any = {
    tagName: tag,
    hidden: false,
    disabled: false,
    innerHTML: '',
    clientWidth: 800,
    clientHeight: 400,
    offsetWidth: 260,
    offsetHeight: 32,
    width: 800,
    height: 400,
    style: {} as Record<string, string>,
    classList: {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) {
          classes.add(cls);
        } else {
          classes.delete(cls);
        }
      },
      contains: (cls: string) => classes.has(cls),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400 }),
    addEventListener: jest.fn((type: string, fn: Function, opts?: any) => {
      const capture = Boolean(typeof opts === 'boolean' ? opts : opts?.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push({ fn, capture });
    }),
    removeEventListener: jest.fn((type: string, fn: Function, opts?: any) => {
      const capture = Boolean(typeof opts === 'boolean' ? opts : opts?.capture);
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter(item => !(item.fn === fn && item.capture === capture)));
    }),
    dispatch(type: string, event: any = {}) {
      const list = [...(listeners.get(type) || [])];
      const evt = {
        button: 0,
        preventDefault: jest.fn(),
        stopPropagation: jest.fn(),
        target: el,
        ...event,
      };
      for (const item of list) item.fn(evt);
      return evt;
    },
    querySelectorAll: jest.fn(() => []),
    querySelector: jest.fn(() => null),
    closest: jest.fn(() => null),
    _listeners: listeners,
  };
  return el;
}

function createMockCanvas() {
  const ctx: any = {
    save: jest.fn(),
    restore: jest.fn(),
    setTransform: jest.fn(),
    clearRect: jest.fn(),
    beginPath: jest.fn(),
    rect: jest.fn(),
    clip: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    stroke: jest.fn(),
    fill: jest.fn(),
    fillRect: jest.fn(),
    fillText: jest.fn(),
    arc: jest.fn(),
    setLineDash: jest.fn(),
    roundRect: jest.fn(),
    measureText: jest.fn((text: string) => ({ width: text.length * 6.5 })),
  };
  const canvas = createMockElement('CANVAS');
  canvas.getContext = jest.fn(() => ctx);
  canvas._ctx = ctx;
  return canvas;
}

function createChartHarness(bars: Array<{ timestamp: number; open: number; high: number; low: number; close: number }>) {
  const timeToXMap = new Map<number, number>();
  bars.forEach((b, i) => timeToXMap.set(b.timestamp, 40 + i * 20));

  const timeScale = {
    timeToCoordinate: jest.fn((time: number) => (timeToXMap.has(time) ? timeToXMap.get(time)! : null)),
    coordinateToTime: jest.fn((x: number) => {
      const idx = Math.round((x - 40) / 20);
      return idx >= 0 && idx < bars.length ? bars[idx].timestamp : null;
    }),
    // Mimic LightweightCharts v4.2.0: logicalToCoordinate returns 0 for non-integer logical indices
    logicalToCoordinate: jest.fn((logical: number) => (Number.isInteger(logical) ? 40 + logical * 20 : 0)),
    coordinateToLogical: jest.fn((x: number) => (x - 40) / 20),
  };

  const candles = {
    priceToCoordinate: jest.fn((price: number) => 350 - (price - 100) * 5),
    coordinateToPrice: jest.fn((y: number) => 100 + (350 - y) / 5),
  };

  const priceChart = {
    timeScale: () => timeScale,
    priceScale: () => ({ width: () => 80 }),
  };

  const host = createMockElement('DIV');
  const wrap = createMockElement('DIV');
  const canvas = createMockCanvas();
  const floatBar = createMockElement('DIV');
  floatBar.hidden = true;
  const storage = createMockStorage();

  let currentBars = bars;
  const controller = new DrawingController({
    priceChart,
    candles,
    host,
    wrap,
    canvas,
    floatBar,
    getBars: () => currentBars,
    onRequestRedraw: () => controller.draw(),
    storage,
  });

  return {
    controller,
    timeScale,
    candles,
    priceChart,
    host,
    wrap,
    canvas,
    floatBar,
    storage,
    setBars: (nextBars: typeof bars) => {
      currentBars = nextBars;
      timeToXMap.clear();
      nextBars.forEach((b, i) => timeToXMap.set(b.timestamp, 40 + i * 20));
    },
  };
}

describe('TradeDrawings.Geometry', () => {
  it('clips infinite diagonal line cleanly to viewport edges', () => {
    const seg = Geometry.clipInfiniteLine({ x: 100, y: 100 }, { x: 200, y: 200 }, 500, 400);
    expect(seg).not.toBeNull();
    expect(seg.x1).toBeCloseTo(0, 5);
    expect(seg.y1).toBeCloseTo(0, 5);
    expect(seg.x2).toBeCloseTo(400, 5);
    expect(seg.y2).toBeCloseTo(400, 5);
  });

  it('clips horizontal and vertical infinite lines and rejects out-of-bounds or degenerate lines', () => {
    expect(Geometry.clipInfiniteLine({ x: 50, y: 120 }, { x: 150, y: 120 }, 600, 400))
      .toEqual({ x1: 0, y1: 120, x2: 600, y2: 120 });
    expect(Geometry.clipInfiniteLine({ x: 80, y: 50 }, { x: 80, y: 200 }, 600, 400))
      .toEqual({ x1: 80, y1: 0, x2: 80, y2: 400 });
    expect(Geometry.clipInfiniteLine({ x: 10, y: -20 }, { x: 100, y: -20 }, 600, 400)).toBeNull();
    expect(Geometry.clipInfiniteLine({ x: 100, y: 100 }, { x: 100, y: 100 }, 600, 400)).toBeNull();
  });

  it('clips ray starting at P1 through P2 to viewport boundary', () => {
    const ray = Geometry.clipRay({ x: 100, y: 100 }, { x: 200, y: 150 }, 500, 400);
    expect(ray).not.toBeNull();
    expect(ray.x1).toBeCloseTo(100, 5);
    expect(ray.y1).toBeCloseTo(100, 5);
    expect(ray.x2).toBeCloseTo(500, 5);
    expect(ray.y2).toBeCloseTo(300, 5);

    // Ray starting outside pointing away should return null
    expect(Geometry.clipRay({ x: -10, y: 100 }, { x: -50, y: 100 }, 500, 400)).toBeNull();
  });

  it('computes horizontal line segment and point-to-segment distance', () => {
    expect(Geometry.horizontalLineSegment(150, 700, 400)).toEqual({ x1: 0, y1: 150, x2: 700, y2: 150 });
    expect(Geometry.horizontalLineSegment(-5, 700, 400)).toBeNull();
    expect(Geometry.horizontalLineSegment(405, 700, 400)).toBeNull();

    expect(Geometry.pointToSegmentDistance(50, 14, 0, 10, 100, 10)).toBeCloseTo(4, 5);
    expect(Geometry.pointToSegmentDistance(-3, 14, 0, 10, 100, 10)).toBeCloseTo(5, 5);
    expect(Geometry.pointToSegmentDistance(13, 14, 10, 10, 10, 10)).toBeCloseTo(5, 5);
  });
});

describe('TradeDrawings.FibMath', () => {
  it('computes Fibonacci retracement levels with 0% at P2 and 100% at P1', () => {
    const levels = FibMath.computeRetracementLevels({ price: 200 }, { price: 100 });
    expect(levels.map((l: any) => l.ratio)).toEqual([...FIB_RETRACEMENT_RATIOS]);
    const byRatio = Object.fromEntries(levels.map((l: any) => [l.ratio, l.price]));
    expect(byRatio[0]).toBeCloseTo(100, 6);
    expect(byRatio[0.236]).toBeCloseTo(123.6, 6);
    expect(byRatio[0.382]).toBeCloseTo(138.2, 6);
    expect(byRatio[0.5]).toBeCloseTo(150, 6);
    expect(byRatio[0.618]).toBeCloseTo(161.8, 6);
    expect(byRatio[0.786]).toBeCloseTo(178.6, 6);
    expect(byRatio[1]).toBeCloseTo(200, 6);
    expect(levels[4].label).toBe('0.618 (161.80)');
  });

  it('computes 3-point Fibonacci trend extension levels from P3 along (P2 - P1)', () => {
    const levels = FibMath.computeExtensionLevels({ price: 100 }, { price: 150 }, { price: 120 });
    expect(levels.map((l: any) => l.ratio)).toEqual([...FIB_EXTENSION_RATIOS]);
    const byRatio = Object.fromEntries(levels.map((l: any) => [l.ratio, l.price]));
    expect(byRatio[0]).toBeCloseTo(120, 6);
    expect(byRatio[0.618]).toBeCloseTo(150.9, 6);
    expect(byRatio[1]).toBeCloseTo(170, 6);
    expect(byRatio[1.272]).toBeCloseTo(183.6, 6);
    expect(byRatio[1.618]).toBeCloseTo(200.9, 6);
    expect(byRatio[2.618]).toBeCloseTo(250.9, 6);
  });
});

describe('TradeDrawings.Magnet', () => {
  const bars = [
    { timestamp: 1700000000, open: 102, high: 110, low: 98, close: 105 },
    { timestamp: 1700086400, open: 105, high: 120, low: 104, close: 118 },
  ];
  const timeToX = (t: number) => (t === 1700000000 ? 100 : 140);
  const priceToY = (p: number) => 300 - p;

  it('snaps to closest OHLC point within pixel threshold', () => {
    const snap = Magnet.snapToBarOHLC({ x: 103, y: 192, bars, timeToX, priceToY, thresholdPx: 15 });
    expect(snap).not.toBeNull();
    expect(snap.time).toBe(1700000000);
    expect(snap.field).toBe('high');
    expect(snap.price).toBe(110);
    expect(snap.x).toBe(100);
    expect(snap.y).toBe(190);
  });

  it('returns null when pointer is outside threshold', () => {
    const snap = Magnet.snapToBarOHLC({ x: 250, y: 190, bars, timeToX, priceToY, thresholdPx: 15 });
    expect(snap).toBeNull();
  });
});

describe('TradeDrawings.HitTest', () => {
  const viewport = { width: 700, height: 400 };
  const priceToY = (p: number) => 350 - (p - 100) * 5;

  it('prioritizes anchor handles over body', () => {
    const drawing = { id: 's1', type: TOOLS.SEGMENT, anchors: [{ time: 1, price: 110 }, { time: 2, price: 130 }] };
    const pts = [{ x: 100, y: 300 }, { x: 200, y: 200 }];
    expect(HitTest.hitTestDrawing(102, 298, drawing, pts, viewport)).toEqual({ hit: true, handleIndex: 0 });
    expect(HitTest.hitTestDrawing(150, 250, drawing, pts, viewport)).toEqual({ hit: true, handleIndex: -1 });
    expect(HitTest.hitTestDrawing(150, 290, drawing, pts, viewport)).toEqual({ hit: false, handleIndex: -1 });
  });

  it('hits extended line, ray, horizontal line, fib retracement, and fib extension', () => {
    const ext = { id: 'e1', type: TOOLS.EXTENDED_LINE, anchors: [{ time: 1, price: 110 }, { time: 2, price: 110 }] };
    expect(HitTest.hitTestDrawing(550, 200, ext, [{ x: 100, y: 200 }, { x: 200, y: 200 }], viewport).hit).toBe(true);

    const ray = { id: 'r1', type: TOOLS.RAY, anchors: [{ time: 1, price: 110 }, { time: 2, price: 110 }] };
    expect(HitTest.hitTestDrawing(400, 200, ray, [{ x: 100, y: 200 }, { x: 200, y: 200 }], viewport).hit).toBe(true);
    expect(HitTest.hitTestDrawing(40, 200, ray, [{ x: 100, y: 200 }, { x: 200, y: 200 }], viewport).hit).toBe(false);

    const hline = { id: 'h1', type: TOOLS.HORIZONTAL_LINE, anchors: [{ time: 1, price: 120 }] };
    expect(HitTest.hitTestDrawing(350, 252, hline, [{ x: 100, y: 250 }], viewport).hit).toBe(true);

    const fibRet = {
      id: 'fr1',
      type: TOOLS.FIB_RETRACEMENT,
      anchors: [{ time: 1, price: 140 }, { time: 2, price: 100 }],
    };
    const fibRetPts = [{ x: 100, y: priceToY(140) }, { x: 300, y: priceToY(100) }];
    // 0.5 level is at price 120 -> y = 250
    expect(HitTest.hitTestDrawing(200, priceToY(120), fibRet, fibRetPts, viewport, 6, priceToY).hit).toBe(true);

    const fibExt = {
      id: 'fe1',
      type: TOOLS.FIB_EXTENSION,
      anchors: [{ time: 1, price: 100 }, { time: 2, price: 120 }, { time: 3, price: 110 }],
    };
    const fibExtPts = [{ x: 100, y: priceToY(100) }, { x: 180, y: priceToY(120) }, { x: 240, y: priceToY(110) }];
    // 1.0 extension is at 110 + 20 = 130
    expect(HitTest.hitTestDrawing(450, priceToY(130), fibExt, fibExtPts, viewport, 6, priceToY).hit).toBe(true);
  });
});

describe('TradeDrawings.HistoryStore', () => {
  it('supports push, undo, redo, branching, and limit trimming', () => {
    const store = new HistoryStore(3);
    store.reset([]);
    expect(store.canUndo()).toBe(false);
    expect(store.canRedo()).toBe(false);

    store.push([{ id: '1' }]);
    store.push([{ id: '1' }, { id: '2' }]);
    expect(store.canUndo()).toBe(true);
    expect(store.undo()).toEqual([{ id: '1' }]);
    expect(store.canRedo()).toBe(true);
    expect(store.redo()).toEqual([{ id: '1' }, { id: '2' }]);

    // Undo and push clears future
    store.undo();
    store.push([{ id: '1' }, { id: '3' }]);
    expect(store.canRedo()).toBe(false);
    expect(store.getCurrent()).toEqual([{ id: '1' }, { id: '3' }]);

    // Limit trims oldest
    store.push([{ id: 'a' }]);
    store.push([{ id: 'b' }]);
    store.push([{ id: 'c' }]);
    let steps = 0;
    while (store.undo()) steps++;
    expect(steps).toBe(3);
  });
});

describe('TradeDrawings.Storage', () => {
  it('saves, loads, preserves visibleTimeframes, and handles corrupt or throwing storage', () => {
    const mockStore = createMockStorage();
    const items = [
      {
        id: 'd1',
        type: TOOLS.HORIZONTAL_LINE,
        anchors: [{ time: 1700000000, price: 125.5 }],
        visibleTimeframes: ['1d', '1w'],
        style: { color: '#38bdf8', lineWidth: 2, lineStyle: 'dashed', customColor: true },
      },
    ];
    expect(Storage.save('us:AAPL', items, mockStore)).toBe(true);
    expect(mockStore._map.has('mp:drawings:v1:us:AAPL')).toBe(true);

    const loaded = Storage.load('us:AAPL', mockStore);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].visibleTimeframes).toEqual(['1d', '1w']);
    expect(loaded[0].style.lineStyle).toBe('dashed');

    // Corrupt JSON returns []
    mockStore._map.set('mp:drawings:v1:us:BROKEN', '{not-valid-json');
    expect(Storage.load('us:BROKEN', mockStore)).toEqual([]);

    // Throwing storage is handled gracefully
    const throwingStore = {
      getItem: () => { throw new Error('quota'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('quota'); },
    };
    expect(Storage.save('us:AAPL', items, throwingStore)).toBe(false);
    expect(Storage.load('us:AAPL', throwingStore)).toEqual([]);
    expect(Storage.clear('us:AAPL', throwingStore)).toBe(false);
  });
});

describe('Cross-timeframe coordinate projection & visibleTimeframes', () => {
  it('normalizes YYYY-MM-DD, business day objects, unix seconds, and epoch ms', () => {
    const expectedMs = Date.UTC(2025, 0, 15);
    expect(_coord.normalizeTimeMs('2025-01-15')).toBe(expectedMs);
    expect(_coord.normalizeTimeMs({ year: 2025, month: 1, day: 15 })).toBe(expectedMs);
    expect(_coord.normalizeTimeMs(expectedMs / 1000)).toBe(expectedMs);
    expect(_coord.normalizeTimeMs(expectedMs)).toBe(expectedMs);
  });

  it('interpolates daily anchors cleanly onto weekly bars and weekly anchors onto daily bars', () => {
    const day = 86400;
    const monday1 = Date.UTC(2025, 0, 6) / 1000;
    const monday2 = Date.UTC(2025, 0, 13) / 1000;
    const monday3 = Date.UTC(2025, 0, 20) / 1000;

    // Weekly bars (Mondays)
    const weeklyBars = [
      { timestamp: monday1, open: 100, high: 110, low: 95, close: 105 },
      { timestamp: monday2, open: 105, high: 115, low: 100, close: 112 },
      { timestamp: monday3, open: 112, high: 120, low: 108, close: 118 },
    ];
    // Anchor placed on Thursday between monday1 and monday2 (3.5 days after monday1 = 0.5 of week)
    const midWeekTime = monday1 + 3.5 * day;
    const logical = _coord.timeToLogical(midWeekTime, weeklyBars);
    expect(logical).toBeCloseTo(0.5, 5);

    const harness = createChartHarness(weeklyBars);
    // timeToCoordinate returns null for midWeekTime; fallback uses logicalToCoordinate(0.5) => 40 + 0.5 * 20 = 50
    expect(harness.timeScale.timeToCoordinate(midWeekTime)).toBeNull();
    expect(harness.controller.timeToX(midWeekTime)).toBeCloseTo(50, 5);

    // Future-right whitespace extrapolation: 2 weeks after monday3 => logical = 4 => x = 40 + 4 * 20 = 120
    expect(harness.controller.timeToX(monday3 + 14 * day)).toBeCloseTo(120, 5);

    // Switch to daily bars (Fri Jan 10 -> Mon Jan 13): anchor on Sunday Jan 12 interpolates between Fri (idx 0) and Mon (idx 1)
    const fri = Date.UTC(2025, 0, 10) / 1000;
    const sun = Date.UTC(2025, 0, 12) / 1000;
    const dailyBars = [
      { timestamp: fri, open: 104, high: 106, low: 102, close: 105 },
      { timestamp: monday2, open: 105, high: 108, low: 104, close: 107 },
    ];
    harness.setBars(dailyBars);
    const dailyLogical = _coord.timeToLogical(sun, dailyBars);
    expect(dailyLogical).toBeCloseTo(2 / 3, 5);
    expect(harness.controller.timeToX(sun)).toBeCloseTo(40 + (2 / 3) * 20, 5);

    harness.controller.destroy();
  });

  it('filters drawings by visibleTimeframes on render and hit-test', () => {
    const day = 86400;
    const base = Date.UTC(2025, 0, 6) / 1000;
    const bars = Array.from({ length: 10 }, (_, i) => ({
      timestamp: base + i * day,
      open: 100 + i,
      high: 105 + i,
      low: 98 + i,
      close: 103 + i,
    }));
    const harness = createChartHarness(bars);
    const { controller, canvas } = harness;

    controller.setSymbolKey('us:NVDA');
    controller.setTimeframe('1d');
    controller.setTool(TOOLS.HORIZONTAL_LINE);

    // Place a horizontal line at y = 250 (price 120)
    canvas.dispatch('pointerdown', { clientX: 100, clientY: 250, button: 0 });
    const drawings = controller.getDrawings();
    expect(drawings).toHaveLength(1);
    expect(drawings[0].visibleTimeframes).toBe('all');
    expect(isDrawingVisibleInTimeframe(drawings[0], '1d')).toBe(true);
    expect(isDrawingVisibleInTimeframe(drawings[0], '1w')).toBe(true);
    expect(isDrawingVisibleInTimeframe(drawings[0], '1m')).toBe(true);

    // Restrict drawing to 1d only via toggleSelectedTimeframe
    controller.toggleSelectedTimeframe('1d');
    expect(controller.getDrawings()[0].visibleTimeframes).toEqual(['1d']);

    // Add 1w => ['1d', '1w']
    controller.toggleSelectedTimeframe('1w');
    expect(controller.getDrawings()[0].visibleTimeframes).toEqual(['1d', '1w']);

    // Switch to 1m: drawing should be hidden from render and hit-test, and deselected
    controller.setTimeframe('1m');
    expect(controller.selectedId).toBeNull();
    expect(controller._hitTestAll(100, 250)).toBeNull();

    // Switch back to 1w: drawing is hit-testable again
    controller.setTimeframe('1w');
    expect(controller._hitTestAll(100, 250)?.drawing.id).toBe(drawings[0].id);

    controller.destroy();
  });
});

describe('DrawingController lifecycle & interactions', () => {
  const day = 86400;
  const base = Date.UTC(2025, 0, 6) / 1000;
  const bars = Array.from({ length: 15 }, (_, i) => ({
    timestamp: base + i * day,
    open: 110 + i,
    high: 115 + i,
    low: 108 + i,
    close: 112 + i,
  }));

  it('blocks chart clicks while drawing tool is active or right after placing', () => {
    const harness = createChartHarness(bars);
    const { controller, canvas } = harness;
    controller.setSymbolKey('us:TSLA');

    expect(controller.shouldBlockChartClick()).toBe(false);

    controller.setTool(TOOLS.SEGMENT);
    expect(controller.shouldBlockChartClick()).toBe(true);
    expect(canvas.style.pointerEvents).toBe('auto');

    // Place 2 anchors for segment
    canvas.dispatch('pointerdown', { clientX: 60, clientY: 200, button: 0 });
    expect(controller.getDrawings()).toHaveLength(0);
    expect(controller.draft).not.toBeNull();

    canvas.dispatch('pointerdown', { clientX: 160, clientY: 150, button: 0 });
    expect(controller.getDrawings()).toHaveLength(1);
    expect(controller.getTool()).toBe(TOOLS.CURSOR); // auto-returns when continuous is off
    expect(controller.shouldBlockChartClick()).toBe(true); // brief grace period after click

    // After grace period expires, cursor mode stops blocking chart clicks
    controller.blockClickUntil = 0;
    expect(controller.shouldBlockChartClick()).toBe(false);

    controller.destroy();
  });

  it('supports 3-point fib_extension, continuous mode, undo/redo, delete, clear, and symbol isolation', () => {
    const harness = createChartHarness(bars);
    const { controller, canvas } = harness;

    controller.setSymbolKey('us:AAPL');
    controller.setContinuous(true);
    controller.setTool(TOOLS.FIB_EXTENSION);

    canvas.dispatch('pointerdown', { clientX: 60, clientY: 280, button: 0 });
    canvas.dispatch('pointerdown', { clientX: 120, clientY: 160, button: 0 });
    expect(controller.getDrawings()).toHaveLength(0);
    canvas.dispatch('pointerdown', { clientX: 180, clientY: 220, button: 0 });

    expect(controller.getDrawings()).toHaveLength(1);
    expect(controller.getDrawings()[0].type).toBe(TOOLS.FIB_EXTENSION);
    expect(controller.getDrawings()[0].anchors).toHaveLength(3);
    expect(controller.getTool()).toBe(TOOLS.FIB_EXTENSION); // stays active in continuous mode

    // Undo / redo
    expect(controller.undo()).toBe(true);
    expect(controller.getDrawings()).toHaveLength(0);
    expect(controller.redo()).toBe(true);
    expect(controller.getDrawings()).toHaveLength(1);

    // Switch symbol isolates drawings
    controller.setSymbolKey('hk:00700');
    expect(controller.getDrawings()).toHaveLength(0);

    // Switch back restores persisted drawings
    controller.setSymbolKey('us:AAPL');
    expect(controller.getDrawings()).toHaveLength(1);

    // Delete & clear
    controller.selectDrawing(controller.getDrawings()[0].id);
    expect(controller.deleteSelected()).toBe(true);
    expect(controller.getDrawings()).toHaveLength(0);

    controller.undo();
    expect(controller.clearAll()).toBe(true);
    expect(controller.getDrawings()).toHaveLength(0);

    controller.destroy();
  });
});
