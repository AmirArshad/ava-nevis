// The live audio level visualizer.

// ============================================================================
// Audio Visualizer Class — scrolling centered capsule-bar monitor
//
// Each source has its own trace (visualizer-trace-helpers.js), which moves only
// through time that a received level covers. Without levels it stands still.
// ============================================================================

const VISUALIZER_BAR_WIDTH = 3;
const VISUALIZER_BAR_PITCH = 5;
// 30 pictures a second on 60 Hz and 120 Hz displays, 28.8 on 144 Hz: just below two frames of 60 Hz (33.3 ms), so that a
// frame that comes a little early still counts.
const VISUALIZER_MIN_FRAME_INTERVAL_MS = 31;
const VISUALIZER_MIN_BAR_HEIGHT = 1.5;

class AudioVisualizer {
  constructor() {
    this.container = document.getElementById('audio-visualizer');
    this.micCanvas = document.getElementById('mic-waveform');
    this.desktopCanvas = document.getElementById('desktop-waveform');
    this.micTrackEl = document.getElementById('mic-visualizer-track');
    this.desktopTrackEl = document.getElementById('desktop-visualizer-track');

    // Defer 2D canvas context creation until recording actually starts and the
    // visualizer is visible; collapse any initial HTML canvas backing store so
    // idle windows hold zero visualizer GPU textures/IOSurfaces.
    this.micCtx = null;
    this.desktopCtx = null;
    releaseCanvasBackingStore(this.micCanvas);
    releaseCanvasBackingStore(this.desktopCanvas);

    // Which tracks this recording actually captures. A source that was never
    // opened must not be shown as a flat, permanently silent meter.
    this.includeMic = true;
    this.includeDesktop = true;

    this.dpr = 1;
    this.micColor = '184, 168, 201';
    this.desktopColor = '168, 176, 200';
    this.lostColor = '131, 139, 136';
    this.leastStrength = 0;

    const initialHistorySize = visualizerHistorySize(520);
    this._tracks = {
      mic: this._createTrackState('mic', this.micCanvas, this.micCtx, this.micTrackEl, 1.5, this.micColor, initialHistorySize),
      desktop: this._createTrackState('desktop', this.desktopCanvas, this.desktopCtx, this.desktopTrackEl, 0.9, this.desktopColor, initialHistorySize),
    };

    this.rafId = null;
    this.isRunning = false;
    this.reducedMotion = false;

    this.lastDrawTime = -Infinity;
    this.meterTimerId = null;
    this.tabVisible = this._isRecordTabActive();

    this._visibilityHandler = null;
    this._resizeHandler = null;
    this._resizeObserver = null;
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._dprMedia = null;
    this._dprHandler = null;

    this._frame = this._frame.bind(this);
  }

  _createTrackState(id, canvas, ctx, trackEl, radius, color, historySize) {
    return {
      ...visualizerTraceHelpers.createTrace(historySize),
      id,
      canvas,
      ctx,
      trackEl,
      radius,
      color,
      width: 0,
      height: 0,
      dpr: 1,
      muted: false,
      gradient: null,
      gradientHeadX: 0,
      gradientColor: '',
    };
  }

  _ensureTrackContext(track) {
    if (!track || !track.canvas) return null;
    if (!track.ctx && typeof track.canvas.getContext === 'function') {
      track.ctx = track.canvas.getContext('2d');
      if (track.id === 'mic') {
        this.micCtx = track.ctx;
      } else if (track.id === 'desktop') {
        this.desktopCtx = track.ctx;
      }
    }
    return track.ctx;
  }

  _releaseTrackBackingStore(track) {
    if (!track) return;
    releaseCanvasBackingStore(track.canvas);
    track.width = 0;
    track.height = 0;
    track.gradient = null;
    track.gradientHeadX = 0;
  }

  _getIncludedTracks() {
    const tracks = [];
    if (this.includeMic && this._tracks.mic.canvas) {
      tracks.push(this._tracks.mic);
    }
    if (this.includeDesktop && this._tracks.desktop.canvas) {
      tracks.push(this._tracks.desktop);
    }
    return tracks;
  }

  _resetTraces() {
    visualizerTraceHelpers.resetTrace(this._tracks.mic);
    visualizerTraceHelpers.resetTrace(this._tracks.desktop);
  }

  _setupTrackCanvas(track) {
    if (!track || !track.canvas) return false;
    const rect = track.canvas.getBoundingClientRect();
    const sized = computeCanvasBackingSize(rect.width, rect.height, window.devicePixelRatio, 2);
    if (!sized) {
      return false;
    }
    const ctx = this._ensureTrackContext(track);
    if (!ctx) return false;

    const { cssWidth, cssHeight, dpr, backingWidth, backingHeight } = sized;
    const dimensionsChanged = track.width !== cssWidth
      || track.height !== cssHeight
      || track.dpr !== dpr
      || track.canvas.width !== backingWidth
      || track.canvas.height !== backingHeight;

    this.dpr = dpr;
    if (dimensionsChanged) {
      track.width = cssWidth;
      track.height = cssHeight;
      track.dpr = dpr;
      track.canvas.width = backingWidth;
      track.canvas.height = backingHeight;
      track.gradient = null;
      visualizerTraceHelpers.resizeTrace(track, visualizerHistorySize(cssWidth));
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  _measureIncludedTracks() {
    for (const track of this._getIncludedTracks()) {
      this._setupTrackCanvas(track);
    }
  }

  _ensureTrackGradient(track, headX) {
    const gradEnd = Math.max(1, headX);
    if (track.gradient && track.gradientHeadX === gradEnd && track.gradientColor === track.color) {
      return track.gradient;
    }
    const grad = track.ctx.createLinearGradient(0, 0, gradEnd, 0);
    for (const [place, strength] of [[0, 0.38], [0.2, 0.70], [0.8, 0.78], [1, 0.90]]) {
      grad.addColorStop(place, `rgba(${track.color}, ${Math.max(strength, this.leastStrength)})`);
    }
    track.gradient = grad;
    track.gradientHeadX = gradEnd;
    track.gradientColor = track.color;
    return grad;
  }

  _readReducedMotionPreference() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    try {
      return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_error) {
      return false;
    }
  }

  _clearMeterTimer() {
    if (this.meterTimerId !== null) {
      clearTimeout(this.meterTimerId);
      this.meterTimerId = null;
    }
  }

  _isRecordTabActive() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
      return true;
    }
    const recordPane = document.getElementById('record-tab');
    if (!recordPane || !recordPane.classList || typeof recordPane.classList.contains !== 'function') {
      return true;
    }
    return recordPane.classList.contains('active');
  }

  _isSuspended() {
    return Boolean(document.hidden || !this.tabVisible);
  }

  _syncSuspendedState(now = performance.now()) {
    if (!this.isRunning) return;
    if (this._isSuspended()) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this._clearMeterTimer();
      return;
    }

    // A hidden window gets no levels. What was drawn before must not stand beside what comes now.
    for (const track of this._getIncludedTracks()) {
      if (!visualizerTraceHelpers.isTraceCovered(track, now)) {
        visualizerTraceHelpers.resetTrace(track);
      }
    }
    this._measureIncludedTracks();
    this.lastDrawTime = -Infinity;
    if (this.reducedMotion) {
      this._drawMeters(now);
    } else {
      this._scheduleFrame();
    }
  }

  setTabVisible(visible) {
    const nextVisible = Boolean(visible);
    if (this.tabVisible === nextVisible) return;
    this.tabVisible = nextVisible;
    this._syncSuspendedState(performance.now());
  }

  /** Draws the reduced-motion meters, and again when a level shown now stops being the current one. */
  _drawMeters(now) {
    this._clearMeterTimer();
    this._drawIncludedTracks(now);
    const lit = this._getIncludedTracks().filter((track) => visualizerTraceHelpers.isTraceCovered(track, now));
    if (lit.length === 0) return;
    const nextEnd = Math.min(...lit.map((track) => track.coveredUntil));
    this.meterTimerId = setTimeout(() => {
      this.meterTimerId = null;
      if (!this.isRunning || this._isSuspended() || !this.reducedMotion) return;
      this._drawMeters(performance.now());
    }, nextEnd - now + 1);
  }

  /** Whether the next frame can look different: a level covers the time and there is something to move. */
  _isMoving(track, now) {
    if (track.muted || !visualizerTraceHelpers.isTraceCovered(track, now)) return false;
    if (track.target > 0 || track.envelope > 0) return true;
    const height = track.height > 0 ? track.height : 28;
    // Slots that were never written hold 0, which has no height.
    return track.history.some((level) => visualizerBarHeight(level, height) >= VISUALIZER_MIN_BAR_HEIGHT);
  }

  _scheduleFrameIfMoving(now) {
    if (this._getIncludedTracks().some((track) => this._isMoving(track, now))) {
      this._scheduleFrame();
    }
  }

  _attachDprWatcher() {
    this._detachDprWatcher();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const currentDpr = window.devicePixelRatio || 1;
    try {
      const mql = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      if (!mql) return;
      this._dprMedia = mql;
      this._dprHandler = () => {
        if (!this.isRunning) return;
        if (!this._isSuspended()) {
          this._measureIncludedTracks();
          this._drawIncludedTracks(performance.now());
        }
        this._attachDprWatcher();
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', this._dprHandler);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(this._dprHandler);
      }
    } catch (_error) {
      this._dprMedia = null;
      this._dprHandler = null;
    }
  }

  _detachDprWatcher() {
    if (this._dprMedia && this._dprHandler) {
      if (typeof this._dprMedia.removeEventListener === 'function') {
        this._dprMedia.removeEventListener('change', this._dprHandler);
      } else if (typeof this._dprMedia.removeListener === 'function') {
        this._dprMedia.removeListener(this._dprHandler);
      }
    }
    this._dprMedia = null;
    this._dprHandler = null;
  }

  _teardownListeners() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._clearMeterTimer();
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._reducedMotionMedia && this._reducedMotionHandler) {
      if (typeof this._reducedMotionMedia.removeEventListener === 'function') {
        this._reducedMotionMedia.removeEventListener('change', this._reducedMotionHandler);
      } else if (typeof this._reducedMotionMedia.removeListener === 'function') {
        this._reducedMotionMedia.removeListener(this._reducedMotionHandler);
      }
    }
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._detachDprWatcher();
  }

  _scheduleFrame() {
    if (!this.isRunning || this._isSuspended() || this.reducedMotion || this.rafId !== null) {
      return;
    }
    this.rafId = requestAnimationFrame(this._frame);
  }

  _frame(now) {
    this.rafId = null;
    if (!this.isRunning || this._isSuspended() || this.reducedMotion) {
      return;
    }
    const ts = Number.isFinite(now) ? now : performance.now();
    if (this.lastDrawTime > -Infinity && (ts - this.lastDrawTime) < VISUALIZER_MIN_FRAME_INTERVAL_MS) {
      this._scheduleFrame();
      return;
    }
    for (const track of this._getIncludedTracks()) {
      visualizerTraceHelpers.advanceTrace(track, ts);
    }
    this._drawIncludedTracks(ts);
    this.lastDrawTime = ts;
    this._scheduleFrameIfMoving(ts);
  }

  // Future mute hook: clears the muted source's history and renders a quiet
  // centerline while keeping the source row and 88px label column in place.
  setSourceMuted(sourceId, muted) {
    const track = this._tracks[sourceId];
    if (!track) return;
    const nextMuted = Boolean(muted);
    if (track.muted === nextMuted) return;
    track.muted = nextMuted;
    if (track.muted) {
      track.target = 0;
      visualizerTraceHelpers.clearTrace(track);
    }
    if (this.isRunning && !this._isSuspended()) {
      this._drawIncludedTracks(performance.now());
    }
  }

  /** Shows the bars of a source in grey while its audio is lost. They stand still by themselves. */
  setSourceLost(sourceId, lost) {
    const track = this._tracks[sourceId];
    if (!track) return;
    const ownColor = sourceId === 'mic' ? this.micColor : this.desktopColor;
    const color = lost ? this.lostColor : ownColor;
    if (track.color === color) return;
    track.color = color;
    if (this.isRunning && !this._isSuspended()) {
      this._drawIncludedTracks(performance.now());
    }
  }

  /** The colours of the traces come from the look in use, at each start and when the look or the contrast of the system changes. */
  readColors() {
    const lost = ['mic', 'desktop'].filter((id) => this._tracks[id].color === this.lostColor);
    const rootStyles = getComputedStyle(document.documentElement);
    this.micColor = rootStyles.getPropertyValue('--accent-rgb').trim() || this.micColor;
    this.desktopColor = rootStyles.getPropertyValue('--sky-rgb').trim() || this.desktopColor;
    const lostHex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(rootStyles.getPropertyValue('--text-tertiary').trim());
    if (lostHex) {
      this.lostColor = lostHex.slice(1).map((part) => parseInt(part, 16)).join(', ');
    }
    // With more contrast no part of a trace is faint.
    this.leastStrength = Number(rootStyles.getPropertyValue('--line-strength')) || 0;
    this._tracks.mic.color = lost.includes('mic') ? this.lostColor : this.micColor;
    this._tracks.desktop.color = lost.includes('desktop') ? this.lostColor : this.desktopColor;
    if (this.isRunning && !this._isSuspended()) {
      this._drawIncludedTracks(performance.now());
    }
  }

  start(captureMode) {
    this._teardownListeners();

    const sources = getCaptureModeSources(captureMode);
    this.includeMic = sources.includeMic;
    this.includeDesktop = sources.includeDesktop;
    if (this.micTrackEl) {
      this.micTrackEl.hidden = !this.includeMic;
    }
    if (this.desktopTrackEl) {
      this.desktopTrackEl.hidden = !this.includeDesktop;
    }
    if (!this.includeMic) {
      this._releaseTrackBackingStore(this._tracks.mic);
    }
    if (!this.includeDesktop) {
      this._releaseTrackBackingStore(this._tracks.desktop);
    }

    this.isRunning = true;
    if (this.container) {
      this.container.style.display = 'flex';
    }

    this.readColors();
    // A new recording does not take over the grey of the last one.
    this._tracks.mic.color = this.micColor;
    this._tracks.desktop.color = this.desktopColor;
    this._tracks.mic.gradient = null;
    this._tracks.desktop.gradient = null;
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._resetTraces();

    const now = performance.now();
    this.lastDrawTime = -Infinity;
    this.tabVisible = this._isRecordTabActive();
    this.reducedMotion = this._readReducedMotionPreference();

    if (!this._isSuspended()) {
      this._measureIncludedTracks();
    }

    this._visibilityHandler = () => {
      this._syncSuspendedState(performance.now());
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);

    this._resizeHandler = () => {
      if (!this.isRunning || this._isSuspended()) return;
      this._measureIncludedTracks();
      this._drawIncludedTracks(performance.now());
    };
    window.addEventListener('resize', this._resizeHandler);

    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => {
        if (!this.isRunning || this._isSuspended()) return;
        this._measureIncludedTracks();
        this._drawIncludedTracks(performance.now());
      });
      for (const track of this._getIncludedTracks()) {
        const target = (track.canvas && track.canvas.parentElement) || track.canvas;
        if (target) {
          this._resizeObserver.observe(target);
        }
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
        if (mql) {
          this._reducedMotionMedia = mql;
          this._reducedMotionHandler = (event) => {
            if (!this.isRunning) return;
            const nextReduced = Boolean(event && typeof event.matches === 'boolean' ? event.matches : mql.matches);
            if (nextReduced === this.reducedMotion) return;
            this.reducedMotion = nextReduced;
            const ts = performance.now();
            if (this.reducedMotion) {
              if (this.rafId !== null) {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
              }
              if (!this._isSuspended()) {
                this._drawMeters(ts);
              }
            } else {
              this._clearMeterTimer();
              this.lastDrawTime = -Infinity;
              if (!this._isSuspended()) {
                this._scheduleFrame();
              }
            }
          };
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', this._reducedMotionHandler);
          } else if (typeof mql.addListener === 'function') {
            mql.addListener(this._reducedMotionHandler);
          }
        }
      } catch (_error) {
        this._reducedMotionMedia = null;
        this._reducedMotionHandler = null;
      }
    }

    this._attachDprWatcher();

    if (this.reducedMotion) {
      if (!this._isSuspended()) {
        this._drawMeters(now);
      }
    } else if (!this._isSuspended()) {
      this._scheduleFrame();
    }
  }

  stop() {
    this.isRunning = false;
    this._teardownListeners();
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._resetTraces();
    this.lastDrawTime = -Infinity;
    this._releaseTrackBackingStore(this._tracks.mic);
    this._releaseTrackBackingStore(this._tracks.desktop);
    if (this.container) {
      this.container.style.display = 'none';
    }
  }

  /**
   * Levels keep counting while the Record tab is not shown, so its traces are true on return.
   * A source without a number in `levels` got no level: its trace stands still by itself.
   */
  updateLevels(levels) {
    if (!this.isRunning || !levels || typeof levels !== 'object') return;
    const now = performance.now();
    let oldBarsWent = false;
    for (const track of this._getIncludedTracks()) {
      const level = levels[track.id];
      if (!Number.isFinite(level)) continue;
      const drawnLevel = track.muted ? 0 : mapVisualizerLevel(level);
      oldBarsWent = visualizerTraceHelpers.receiveTraceLevel(track, drawnLevel, now) || oldBarsWent;
    }

    if (this._isSuspended()) return;
    if (this.reducedMotion) {
      this._drawMeters(now);
    } else if (oldBarsWent) {
      this._scheduleFrame();
    } else {
      this._scheduleFrameIfMoving(now);
    }
  }

  _drawIncludedTracks(now = performance.now()) {
    for (const track of this._getIncludedTracks()) {
      this._drawTrack(track, now);
    }
  }

  _drawTrack(track, now) {
    if (!track || !track.canvas) return;
    const rawDpr = Number(window.devicePixelRatio);
    const currentDpr = Math.max(1, Math.min(Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1, 2));
    if (!track.ctx || track.width <= 0 || track.height <= 0 || track.dpr !== currentDpr) {
      if (!this._setupTrackCanvas(track)) return;
    }
    if (!track.ctx) return;

    const { ctx, width, height, color, radius } = track;
    const midY = height / 2;

    ctx.clearRect(0, 0, width, height);

    if (track.muted) {
      ctx.strokeStyle = `rgba(${color}, ${Math.max(0.08, this.leastStrength)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();
      return;
    }

    if (this.reducedMotion) {
      const railX = 6;
      const railWidth = Math.max(0, width - 12);
      const railHeight = 4;
      const railY = (height - railHeight) / 2;
      if (railWidth > 0) {
        ctx.fillStyle = `rgba(${color}, 0.12)`;
        ctx.beginPath();
        roundedBar(ctx, railX, railY, railWidth, railHeight, 2);
        ctx.fill();

        const meterLevel = visualizerTraceHelpers.isTraceCovered(track, now) ? track.target : 0;
        const fillWidth = railWidth * Math.max(0, Math.min(1, meterLevel));
        if (fillWidth >= VISUALIZER_MIN_BAR_HEIGHT) {
          ctx.fillStyle = `rgba(${color}, 0.85)`;
          ctx.beginPath();
          roundedBar(ctx, railX, railY, fillWidth, railHeight, 2);
          ctx.fill();
        }
      }
      return;
    }

    // 1. Stationary 1px horizontal centerline at 0.16 opacity.
    ctx.strokeStyle = `rgba(${color}, ${Math.max(0.16, this.leastStrength)})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    const headX = width - 7;
    const phasePx = (track.phaseMs / visualizerTraceHelpers.BAR_MS) * VISUALIZER_BAR_PITCH;
    const gradient = this._ensureTrackGradient(track, headX);
    const buf = track.history;
    const bufLen = buf.length;
    const halfBar = VISUALIZER_BAR_WIDTH / 2;

    // 2. Historical bars, oldest to newest, in a single batched path.
    let emergingBar = null;
    let hasBatchedBars = false;
    ctx.beginPath();
    for (let age = track.sampleCount - 1; age >= 0; age -= 1) {
      const centerX = visualizerBarX(headX, age, phasePx);
      if (centerX + halfBar < 0) continue;

      const distance = headX - centerX;
      if (distance < 3) continue;

      const idx = (((track.writeIndex - 1 - age) % bufLen) + bufLen) % bufLen;
      const h = visualizerBarHeight(buf[idx], height);
      if (h < VISUALIZER_MIN_BAR_HEIGHT) continue;

      if (distance < 5) {
        emergingBar = { centerX, h, alpha: (distance - 3) / 2 };
      } else {
        roundedBar(ctx, centerX - halfBar, (height - h) / 2, VISUALIZER_BAR_WIDTH, h, radius);
        hasBatchedBars = true;
      }
    }
    if (hasBatchedBars) {
      ctx.fillStyle = gradient;
      ctx.fill();
    }

    if (emergingBar && emergingBar.alpha > 0) {
      ctx.save();
      ctx.globalAlpha = emergingBar.alpha;
      ctx.fillStyle = gradient;
      ctx.beginPath();
      roundedBar(
        ctx,
        emergingBar.centerX - halfBar,
        (height - emergingBar.h) / 2,
        VISUALIZER_BAR_WIDTH,
        emergingBar.h,
        radius,
      );
      ctx.fill();
      ctx.restore();
    }

    // 3. Active live-head capsule at 0.98 opacity.
    const headH = visualizerBarHeight(track.envelope, height);
    if (headH >= VISUALIZER_MIN_BAR_HEIGHT) {
      ctx.fillStyle = `rgba(${color}, 0.98)`;
      ctx.beginPath();
      roundedBar(ctx, headX - halfBar, (height - headH) / 2, VISUALIZER_BAR_WIDTH, headH, radius);
      ctx.fill();
    }
  }
}
