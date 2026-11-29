/**
 * AudioController.js — Gesture-Unlocked, Zero-Click Interactive Web Audio Engine
 *
 * Implements:
 * - Safe AudioContext unlock on first click / pointerup / keydown
 * - iOS Safari visibility-change suspend & 500ms delayed resume
 * - Zero-click exponential master gain ramping (`setTargetAtTime` @ 350ms tau)
 * - Continuous looping stems (volume-crossfaded by scroll/proximity) + cooldown-throttled SFX
 * - Built-in Procedural Ambient + UI SFX Synthesizer fallback (works with zero .ogg/.mp3 files!)
 */

export class AudioController {
  constructor({ masterVolume = 0.85, startMuted = false, enableProceduralFallback = true } = {}) {
    this.masterVolume = masterVolume;
    this.muted = startMuted;
    this.visible = typeof document !== 'undefined' ? document.visibilityState === 'visible' : true;
    this.enableProceduralFallback = enableProceduralFallback;

    this.ctx = null;
    this.masterGain = null;
    this.contextStarted = false;
    this._currentMasterTarget = 0;
    this._iosResumeTimer = null;
    this._isIOS = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);

    this.tracks = new Map(); // name -> { buffer, source, gain, loop, baseVolume, minInterval, lastPlayed }
    this._procedural = null;

    this._resolveReady = null;
    this.contextReady = new Promise((res) => {
      this._resolveReady = res;
    });

    this._boundUnlock = this._unlock.bind(this);
  }

  init() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 0;
    this.masterGain.connect(this.ctx.destination);

    // Attach one-time gesture unlock listeners
    document.body.addEventListener('click', this._boundUnlock);
    document.body.addEventListener('pointerup', this._boundUnlock);
    window.addEventListener('keydown', this._boundUnlock);
  }

  async _unlock() {
    if (!this.ctx || this.contextStarted) return;
    try {
      await this.ctx.resume();
      if (this.ctx.state !== 'running') return;
      this.contextStarted = true;
      this._detachUnlockListeners();
      this._applyMasterGain();

      // Start any registered autoPlay looping stems
      this.tracks.forEach((track) => {
        if (track.autoPlay && track.buffer && !track.source) {
          this._startLoop(track);
        }
      });

      if (this.enableProceduralFallback && this.tracks.size === 0) {
        this._initProceduralBed();
      }

      this._resolveReady?.();
    } catch (err) {
      console.warn('[AudioController] AudioContext resume deferred:', err);
    }
  }

  _detachUnlockListeners() {
    document.body.removeEventListener('click', this._boundUnlock);
    document.body.removeEventListener('pointerup', this._boundUnlock);
    window.removeEventListener('keydown', this._boundUnlock);
  }

  /**
   * Loads an external audio track (.mp3 / .m4a / .ogg / .webm) into the sound bank.
   */
  async loadTrack({
    name,
    url,
    volume = 1,
    loop = false,
    autoPlay = false,
    minTimeBetweenPlays = 0,
  }) {
    if (!this.ctx) return null;
    const entry = {
      name,
      buffer: null,
      source: null,
      gain: this.ctx.createGain(),
      baseVolume: volume,
      loop,
      autoPlay,
      minTimeBetweenPlays,
      lastPlayed: -Infinity,
    };
    entry.gain.gain.value = loop ? volume : 1;
    entry.gain.connect(this.masterGain);
    this.tracks.set(name, entry);

    try {
      const res = await fetch(url);
      const arr = await res.arrayBuffer();
      entry.buffer = await this.ctx.decodeAudioData(arr);
      if (autoPlay && this.contextStarted) {
        this._startLoop(entry);
      }
    } catch (err) {
      console.warn(`[AudioController] Failed to load "${name}" (${url}):`, err);
    }
    return entry;
  }

  _startLoop(entry) {
    if (!this.ctx || !entry.buffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = entry.buffer;
    src.loop = entry.loop;
    src.connect(entry.gain);
    src.start(0);
    entry.source = src;
  }

  /**
   * Smoothly adjusts a continuous looping stem's volume (e.g. wind / portal hum / ice resonance).
   */
  setStemVolume(name, volume, timeConstant = 0.08) {
    if (!this.ctx) return;
    const entry = this.tracks.get(name);
    if (!entry) return;
    const target = Math.max(0, volume);
    entry.gain.gain.setTargetAtTime(target, Math.max(0.05, this.ctx.currentTime), timeConstant);
  }

  /**
   * Modulates the built-in procedural atmospheric wind/drone bed when no audio files are supplied.
   */
  updateProceduralAtmosphere({ scrollVelocity = 0, proximity = 0 } = {}) {
    if (!this._procedural || !this.ctx || !this.contextStarted) return;
    const now = Math.max(0.05, this.ctx.currentTime);
    const windFreq = 220 + scrollVelocity * 680 + proximity * 320;
    const windVol = 0.03 + scrollVelocity * 0.12 + proximity * 0.08;
    this._procedural.windFilter.frequency.setTargetAtTime(windFreq, now, 0.12);
    this._procedural.windGain.gain.setTargetAtTime(windVol, now, 0.12);
  }

  /**
   * Triggers a one-shot SFX with cooldown protection (falls back to clean synthesized UI tick).
   */
  playSFX(name, { pitch = 1.0, volume = 1.0 } = {}) {
    if (!this.ctx || !this.contextStarted || this.muted || !this.visible) return;
    const now = this.ctx.currentTime;
    const entry = this.tracks.get(name);

    if (entry && entry.buffer) {
      if (now - entry.lastPlayed < entry.minTimeBetweenPlays) return;
      entry.lastPlayed = now;

      const src = this.ctx.createBufferSource();
      src.buffer = entry.buffer;
      src.playbackRate.value = pitch;
      const g = this.ctx.createGain();
      g.gain.value = entry.baseVolume * volume;
      src.connect(g).connect(this.masterGain);
      src.start(now);
      return;
    }

    if (this.enableProceduralFallback) {
      this._playProceduralTick(name, pitch, volume);
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    this._applyMasterGain();
    return this.muted;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this._applyMasterGain();
  }

  onVisibilityChange(isVisible) {
    this.visible = isVisible;
    this._applyMasterGain();

    if (!this.ctx || !this.contextStarted || !this._isIOS) return;
    if (isVisible) {
      clearTimeout(this._iosResumeTimer);
      this._iosResumeTimer = setTimeout(() => {
        if (this.ctx?.state === 'suspended') this.ctx.resume().catch(() => {});
      }, 500);
    } else {
      clearTimeout(this._iosResumeTimer);
      if (this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
    }
  }

  _applyMasterGain() {
    if (!this.ctx || !this.masterGain) return;
    const target = !this.visible || this.muted ? 0 : this.masterVolume;
    if (target === this._currentMasterTarget) return;
    this._currentMasterTarget = target;
    this.masterGain.gain.setTargetAtTime(target, Math.max(0.1, this.ctx.currentTime), 0.35);
  }

  // --- Built-In Procedural Fallback (Atmospheric Drone + Filtered Wind + Tactile UI Ticks) ---
  _initProceduralBed() {
    if (!this.ctx || this._procedural) return;
    const sr = this.ctx.sampleRate;

    // 2-second seamless noise buffer for wind
    const buf = this.ctx.createBuffer(1, sr * 2, sr);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < data.length; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.04 * white) / 1.04; // Soft pink-ish tilt
      data[i] = last * 2.5;
    }

    const windSrc = this.ctx.createBufferSource();
    windSrc.buffer = buf;
    windSrc.loop = true;

    const windFilter = this.ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 260;
    windFilter.Q.value = 2.4;

    const windGain = this.ctx.createGain();
    windGain.gain.value = 0.03;
    windSrc.connect(windFilter).connect(windGain).connect(this.masterGain);
    windSrc.start();

    // Subtle low harmonic pad (C2 + G2)
    const padFilter = this.ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = 260;
    const padGain = this.ctx.createGain();
    padGain.gain.value = 0.045;
    padFilter.connect(padGain).connect(this.masterGain);

    const oscs = [65.41, 98.0].map((freq) => {
      const osc = this.ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      osc.connect(padFilter);
      osc.start();
      return osc;
    });

    this._procedural = { windSrc, windFilter, windGain, oscs, lastTick: -Infinity };
  }

  _playProceduralTick(name, pitch, volume) {
    const now = this.ctx.currentTime;
    if (this._procedural && now - this._procedural.lastTick < 0.08) return;
    if (this._procedural) this._procedural.lastTick = now;

    const isTransition = name.includes('enter') || name.includes('leave');
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = isTransition ? 'sine' : 'triangle';
    const baseFreq = isTransition ? 240 : 960;
    osc.frequency.setValueAtTime(baseFreq * pitch, now);
    osc.frequency.exponentialRampToValueAtTime((isTransition ? 110 : 520) * pitch, now + (isTransition ? 0.22 : 0.055));

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.08 * volume, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + (isTransition ? 0.25 : 0.065));

    osc.connect(gain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + (isTransition ? 0.26 : 0.07));
  }

  dispose() {
    this._detachUnlockListeners();
    clearTimeout(this._iosResumeTimer);
    this.tracks.forEach((t) => {
      try { t.source?.stop(); } catch {}
      t.gain.disconnect();
    });
    this.tracks.clear();
    if (this._procedural) {
      try { this._procedural.windSrc.stop(); } catch {}
      this._procedural.oscs.forEach((o) => { try { o.stop(); } catch {} });
      this._procedural = null;
    }
    this.masterGain?.disconnect();
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}
