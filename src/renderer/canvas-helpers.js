(function initCanvasHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.canvasHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildCanvasHelpers() {
  const VISUALIZER_BAR_PITCH = 5;
  const LEVEL_ANCHORS = [
    [0.016, 0],
    [0.030, 7],
    [0.080, 12],
    [0.220, 20.5],
    [0.350, 24],
    [0.750, 26],
  ];

  // Helper: rounded bar path (does not fill — caller decides batch fill)
  function roundedBar(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function mapVisualizerLevel(raw) {
    const v = Number.isFinite(raw)
      ? Math.max(0, Math.min(1, raw))
      : 0;

    if (v <= 0.016) return 0;
    if (v >= 0.75) return 1;

    for (let i = 1; i < LEVEL_ANCHORS.length; i++) {
      const [lo, a] = LEVEL_ANCHORS[i - 1];
      const [hi, b] = LEVEL_ANCHORS[i];

      if (v <= hi) {
        const t = Math.log(v / lo) / Math.log(hi / lo);
        return (a + (b - a) * t) / 26;
      }
    }

    return 1;
  }

  function advanceVisualizerEnvelope(current, target, dtMs) {
    const cur = Number.isFinite(current) ? Math.max(0, Math.min(1, current)) : 0;
    const tgt = Number.isFinite(target) ? Math.max(0, Math.min(1, target)) : 0;
    const tau = tgt > cur ? 40 : 90;
    const dt = Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    const next = tgt + (cur - tgt) * Math.exp(-dt / tau);
    return next < 0.005 && tgt === 0 ? 0 : next;
  }

  function visualizerHistorySize(width) {
    const w = Number.isFinite(width) ? Math.max(0, width) : 0;
    return Math.ceil(w / VISUALIZER_BAR_PITCH) + 3;
  }

  function visualizerBarX(headX, age, phasePx) {
    return headX - phasePx - age * VISUALIZER_BAR_PITCH;
  }

  function visualizerBarHeight(level, height) {
    const normalized = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    const h = Number.isFinite(height) ? Math.max(0, height - 2) : 0;
    return normalized * h;
  }

  return {
    roundedBar,
    mapVisualizerLevel,
    advanceVisualizerEnvelope,
    visualizerHistorySize,
    visualizerBarX,
    visualizerBarHeight,
  };
}));
