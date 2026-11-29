/**
 * ScrollCameraRig.js — FPS-Independent Virtual Scroll & Orthonormal Camera Parallax Rig
 *
 * Implements:
 * - Cross-browser wheel normalization (Firefox deltaMode=1 * 33px, pinch guard), touch drag, & arrow keys
 * - Double-stage FPS-independent damping (`lerpFPSLimited` -> `lerpFPS`) with overshoot tether clamp
 * - Infinite seamless loop OR finite clamped multi-chapter progress solver
 * - Idle magnetic auto-centering after 1.4s of inactivity (instantly cancelled on new user input)
 * - `CinematicCamera` helper: orthonormal spherical pointer parallax + velocity roll + sine-noise handheld shake
 */

import * as THREE from 'three';

// --- FPS-Independent Math (60 FPS baseline) ---
export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
export const dampCoef = (lambda60, dtRatio) => 1 - Math.exp(Math.log(1 - lambda60) * dtRatio);
export const lerpFPS = (a, b, lambda60, dtRatio) => a + (b - a) * dampCoef(lambda60, dtRatio);
export const lerpFPSLimited = (a, b, lambda60, maxStep60, dtRatio) => {
  const next = lerpFPS(a, b, lambda60, dtRatio);
  const limit = maxStep60 * dtRatio;
  return a + clamp(next - a, -limit, limit);
};
export const frictionFPS = (decay60, dtRatio) => Math.exp(Math.log(decay60) * dtRatio);

// Multi-harmonic organic camera handheld shake (zero allocation)
const _noiseP = new THREE.Vector3();
const _noiseD = new THREE.Vector3();
export function sineNoise1(x, y, z) {
  _noiseP.set(x, y, z);
  let s = 0;
  s += Math.sin(_noiseP.dot(_noiseD.set(1.5, 3.4598, 1.234)));
  s += Math.sin(_noiseP.dot(_noiseD.set(3.12, -3.234, 4.221)));
  s += Math.sin(_noiseP.dot(_noiseD.set(0.355, 2.3, -1.375)));
  s += Math.sin(_noiseP.dot(_noiseD.set(-0.156, -3.34, -0.4566)));
  s += Math.sin(_noiseP.dot(_noiseD.set(-4.1235, -0.485, -1.45)));
  s += Math.sin(_noiseP.dot(_noiseD.set(2.54, -0.879, -2.123)));
  return s / 6;
}

export class ScrollCameraRig {
  constructor({
    element = window,
    infiniteLoop = true,
    scrollMultiplier = 0.00075,
    autoCenterDelaySec = 1.4,
    reducedMotion = false,
  } = {}) {
    this.element = element;
    this.infiniteLoop = infiniteLoop;
    this.scrollMultiplier = scrollMultiplier;
    this.autoCenterDelaySec = autoCenterDelaySec;
    this.reducedMotion = reducedMotion;

    this.blocked = false;
    this.isFirefox = typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent);
    this.viewport = { width: window.innerWidth, height: window.innerHeight };

    this.scroll = {
      total: 1,
      targetY1: 0,
      targetY2: 0,
      y: 0,
      velocity: 0,
    };

    this.autoCenter = {
      needed: false,
      animating: false,
      startY: 0,
      endY: 0,
      startTime: 0,
      duration: 1.6,
      lastTarget: 0,
      lastInputTime: 0,
    };

    // Normalized pointer state (shared with cameras & interactive shaders)
    this.pointer = {
      position: new THREE.Vector2(this.viewport.width * 0.5, this.viewport.height * 0.5),
      position01: new THREE.Vector2(0.5, 0.5),
      position11: new THREE.Vector2(0, 0),
      velocity: new THREE.Vector2(0, 0),
      isTouch: false,
      touching: false,
      _lastTouchY: 0,
    };

    this._boundWheel = this._onWheel.bind(this);
    this._boundKeyDown = this._onKeyDown.bind(this);
    this._boundPointerDown = this._onPointerDown.bind(this);
    this._boundPointerMove = this._onPointerMove.bind(this);
    this._boundPointerUp = this._onPointerUp.bind(this);

    this._attach();
  }

  _attach() {
    this.element.addEventListener('wheel', this._boundWheel, { passive: false });
    window.addEventListener('keydown', this._boundKeyDown);
    this.element.addEventListener('pointerdown', this._boundPointerDown);
    window.addEventListener('pointermove', this._boundPointerMove);
    window.addEventListener('pointerup', this._boundPointerUp);
    window.addEventListener('pointercancel', this._boundPointerUp);
  }

  _onWheel(e) {
    if (this.element instanceof HTMLCanvasElement) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (this.blocked || e.ctrlKey) return; // Ignore trackpad pinch-to-zoom

    let dy = e.deltaY;
    if (this.isFirefox && e.deltaMode === 1) dy *= 33; // Normalize Firefox line mode

    this.stopAutoCenter();
    this.scroll.targetY2 += dy * this.scrollMultiplier;
  }

  _onKeyDown(e) {
    if (this.blocked) return;
    if (e.key === 'ArrowDown' || e.key === 'PageDown') {
      this.stopAutoCenter();
      this.scroll.targetY2 += 150 * this.scrollMultiplier;
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      this.stopAutoCenter();
      this.scroll.targetY2 -= 150 * this.scrollMultiplier;
    }
  }

  _onPointerDown(e) {
    this.pointer.isTouch = e.pointerType !== 'mouse';
    this.pointer.touching = true;
    this.pointer._lastTouchY = e.clientY;
    this._updatePointerCoords(e);
  }

  _onPointerMove(e) {
    const prevX = this.pointer.position01.x;
    const prevY = this.pointer.position01.y;
    this._updatePointerCoords(e);

    const dx01 = this.pointer.position01.x - prevX;
    const dy01 = this.pointer.position01.y - prevY;
    this.pointer.velocity.x = clamp(this.pointer.velocity.x + dx01 * 2, -1, 1);
    this.pointer.velocity.y = clamp(this.pointer.velocity.y + dy01 * 2, -1, 1);

    if (this.pointer.touching && this.pointer.isTouch && !this.blocked) {
      const deltaY = (this.pointer._lastTouchY - e.clientY) / Math.max(1, this.viewport.height);
      this.pointer._lastTouchY = e.clientY;
      this.stopAutoCenter();
      this.scroll.targetY2 += deltaY * 1.25;
    }
  }

  _onPointerUp() {
    this.pointer.touching = false;
  }

  _updatePointerCoords(e) {
    const nx = e.clientX / Math.max(1, this.viewport.width);
    const ny = 1 - e.clientY / Math.max(1, this.viewport.height);
    this.pointer.position.set(e.clientX, e.clientY);
    this.pointer.position01.set(nx, ny);
    this.pointer.position11.set(nx * 2 - 1, ny * 2 - 1);
  }

  onResize(width, height) {
    this.viewport.width = width;
    this.viewport.height = height;
    this.stopAutoCenter();
    this.scroll.targetY1 = this.scroll.y;
    this.scroll.targetY2 = this.scroll.y;
    this.autoCenter.lastTarget = Infinity;
  }

  animateScrollTo(targetY, duration = 1.6, nowSec = performance.now() * 0.001) {
    if (duration <= 0 || this.reducedMotion) {
      this.scroll.y = targetY;
      this.scroll.targetY1 = targetY;
      this.scroll.targetY2 = targetY;
      this.autoCenter.lastTarget = targetY;
      this.autoCenter.animating = false;
      return;
    }
    this.autoCenter.animating = true;
    this.autoCenter.startY = this.scroll.y;
    this.autoCenter.endY = targetY;
    this.autoCenter.startTime = nowSec;
    this.autoCenter.duration = duration;
  }

  stopAutoCenter() {
    this.autoCenter.animating = false;
  }

  update(dt, dtRatio, elapsedTime, chapters) {
    // Decay pointer velocity FPS-independently
    const ptrDecay = frictionFPS(0.95, dtRatio);
    this.pointer.velocity.multiplyScalar(ptrDecay);
    if (this.pointer.velocity.lengthSq() < 1e-6) this.pointer.velocity.set(0, 0);

    // Track user input for idle auto-centering
    if (this.scroll.targetY2 !== this.autoCenter.lastTarget) {
      this.autoCenter.needed = true;
      this.autoCenter.lastTarget = this.scroll.targetY2;
      this.autoCenter.lastInputTime = elapsedTime;
    }

    // Compute total virtual scroll length across chapters
    let total = 0;
    for (const ch of chapters) {
      ch.__top = total;
      ch.__bottom = total + (ch.height ?? 2);
      total += ch.height ?? 2;
    }
    this.scroll.total = Math.max(1, total);

    const prevY = this.scroll.y;

    if (this.autoCenter.animating) {
      // Smooth cubic in-out auto-center interpolation
      const t = clamp((elapsedTime - this.autoCenter.startTime) / this.autoCenter.duration, 0, 1);
      const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const val = this.autoCenter.startY + (this.autoCenter.endY - this.autoCenter.startY) * ease;
      this.scroll.y = val;
      this.scroll.targetY1 = val;
      this.scroll.targetY2 = val;
      this.autoCenter.lastTarget = val;
      if (t >= 1) this.autoCenter.animating = false;
    } else {
      // Clamp for finite stories
      if (!this.infiniteLoop) {
        this.scroll.targetY2 = clamp(this.scroll.targetY2, 0, Math.max(0, this.scroll.total - 1));
      }

      // Double-stage FPS-independent damping
      const maxStep = 100 * this.scrollMultiplier;
      const maxLead = 750 * this.scrollMultiplier;
      this.scroll.targetY1 = lerpFPSLimited(this.scroll.targetY1, this.scroll.targetY2, 0.075, maxStep, dtRatio);
      this.scroll.y = lerpFPS(this.scroll.y, this.scroll.targetY1, 0.15, dtRatio);
      this.scroll.targetY2 = clamp(this.scroll.targetY2, this.scroll.y - maxLead, this.scroll.y + maxLead);

      if (Math.abs(this.scroll.y - this.scroll.targetY2) < 0.1 * this.scrollMultiplier) {
        this.scroll.y = this.scroll.targetY2;
        this.scroll.targetY1 = this.scroll.targetY2;
      }
    }

    // Smooth scroll velocity envelope [0..1]
    this.scroll.velocity = clamp(
      (this.scroll.velocity + Math.abs(this.scroll.y - prevY)) * frictionFPS(0.98, dtRatio),
      0,
      1
    );
    if (this.scroll.velocity < 0.001) this.scroll.velocity = 0;

    // Resolve visible chapter(s) and seam overlap [0..1]
    const rawMod = this.infiniteLoop
      ? ((this.scroll.y % this.scroll.total) + this.scroll.total) % this.scroll.total
      : clamp(this.scroll.y, 0, Math.max(0, this.scroll.total - 1));
    const viewTop = rawMod;
    const viewBottom = viewTop + 1;
    const viewBottomWrapped = this.infiniteLoop ? viewBottom % this.scroll.total : viewBottom;

    let indexA = null;
    let indexB = null;
    let transitionProgress = 0;

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const rTop = Math.round(viewTop * 100) / 100;
      const rBot = Math.round(viewBottomWrapped * 100) / 100;
      const inTop = rTop >= ch.__top && rTop < ch.__bottom;
      const inBot = rBot > ch.__top && rBot <= ch.__bottom;

      if (inTop || inBot) {
        const yRef = inTop ? viewBottom : viewBottomWrapped;
        const span = ch.__bottom - ch.__top;
        ch.progress = clamp((yRef - ch.__top) / (span + 1), 0, 1);
        if (inTop) {
          indexA = i;
        } else {
          indexB = i;
          transitionProgress = clamp(viewBottomWrapped - ch.__top, 0, 1);
        }
      }
    }

    // Idle magnetic snap if resting across a chapter boundary
    if (
      this.autoCenter.needed &&
      !this.autoCenter.animating &&
      elapsedTime - this.autoCenter.lastInputTime > this.autoCenterDelaySec &&
      transitionProgress > 0.02 &&
      transitionProgress < 0.98
    ) {
      this.autoCenter.needed = false;
      const snapDelta = transitionProgress < 0.5 ? -transitionProgress : 1 - transitionProgress;
      this.animateScrollTo(this.scroll.targetY2 + snapDelta, 1.4, elapsedTime);
    }

    return { indexA, indexB, transitionProgress };
  }

  dispose() {
    this.element.removeEventListener('wheel', this._boundWheel);
    window.removeEventListener('keydown', this._boundKeyDown);
    this.element.removeEventListener('pointerdown', this._boundPointerDown);
    window.removeEventListener('pointermove', this._boundPointerMove);
    window.removeEventListener('pointerup', this._boundPointerUp);
    window.removeEventListener('pointercancel', this._boundPointerUp);
  }
}

// --- Orthonormal Spherical Pointer Parallax + Handheld Shake Camera ---
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _vec = new THREE.Vector3();
const _lookMat = new THREE.Matrix4();

export class CinematicCamera extends THREE.PerspectiveCamera {
  constructor(fov = 30, aspect = 1, near = 0.1, far = 500) {
    super(fov, aspect, near, far);
    this.basePosition = new THREE.Vector3(0, 2, 12);
    this.baseTarget = new THREE.Vector3(0, 0, 0);
    this.baseUp = new THREE.Vector3(0, 1, 0);
    this.target = new THREE.Vector3();

    this.displacement = {
      position: new THREE.Vector2(0.07, 0.025), // Spherical orbit parallax (radians factor)
      target: new THREE.Vector2(0, 0),
      rotation: 0.03,                           // Pointer-velocity roll
    };
    this.lerpPosition = 0.035;
    this.lerpTarget = 0.035;
    this.lerpRotation = 0.035;
    this.shake = new THREE.Vector3(0.01, 0.01, 0.005);
    this.shakeSpeed = new THREE.Vector3(0.4, 0.4, 0.4);
    this.touchAmount = 1;

    this._posAngles = { theta: 0, phi: 0 };
    this._tgtAngles = { theta: 0, phi: 0 };
    this._rollAngle = 0;
  }

  updateRig({ pointer, time, dtRatio, reducedMotion = false }) {
    const motionScale = reducedMotion ? 0 : this.touchAmount;
    const resetTouch = pointer.isTouch && !pointer.touching;
    const rateScale = resetTouch ? 0.5 : 1.0;

    const px = (resetTouch ? 0 : pointer.position11.x) * (Math.PI * 0.5) * motionScale;
    const py = (resetTouch ? 0 : -pointer.position11.y) * (Math.PI * 0.5) * motionScale;

    // Build orthonormal camera frame
    _fwd.subVectors(this.basePosition, this.baseTarget);
    if (_fwd.lengthSq() === 0) _fwd.z = 1;
    _fwd.normalize();
    _right.crossVectors(this.baseUp, _fwd);
    if (_right.lengthSq() === 0) {
      _fwd.x += 1e-4;
      _fwd.normalize();
      _right.crossVectors(this.baseUp, _fwd);
    }
    _right.normalize();
    _up.crossVectors(_fwd, _right);

    // Position spherical parallax
    this._posAngles.theta = lerpFPS(this._posAngles.theta, px * this.displacement.position.x, this.lerpPosition * rateScale, dtRatio);
    this._posAngles.phi = lerpFPS(this._posAngles.phi, py * this.displacement.position.y, this.lerpPosition * rateScale, dtRatio);
    _vec.subVectors(this.basePosition, this.baseTarget)
      .applyAxisAngle(_right, this._posAngles.phi)
      .applyAxisAngle(_up, this._posAngles.theta);
    this.position.copy(this.baseTarget).add(_vec);

    // Target parallax + organic handheld sine-noise shake
    this._tgtAngles.theta = lerpFPS(this._tgtAngles.theta, px * this.displacement.target.x, this.lerpTarget * rateScale, dtRatio);
    this._tgtAngles.phi = lerpFPS(this._tgtAngles.phi, py * this.displacement.target.y, this.lerpTarget * rateScale, dtRatio);
    const shakeX = this.shake.x ? sineNoise1(12.23, 3.44, -3.234 + time * this.shakeSpeed.x) * this.shake.x * motionScale : 0;
    const shakeY = this.shake.y ? sineNoise1(-2.45, 4.789, 7.343 + time * this.shakeSpeed.y) * this.shake.y * motionScale : 0;
    _vec.subVectors(this.baseTarget, this.basePosition)
      .applyAxisAngle(_right, this._tgtAngles.phi + shakeY)
      .applyAxisAngle(_up, this._tgtAngles.theta + shakeX);
    this.target.copy(this.basePosition).add(_vec);

    // Velocity-driven roll + Z handheld shake
    this._rollAngle = lerpFPS(this._rollAngle, pointer.velocity.x * this.displacement.rotation * motionScale, this.lerpRotation * rateScale, dtRatio);
    const shakeZ = this.shake.z ? sineNoise1(23.434, -1.565, 8.454 + time * this.shakeSpeed.z) * this.shake.z * motionScale : 0;
    _vec.subVectors(this.position, this.target).normalize();
    this.up.copy(this.baseUp).applyAxisAngle(_vec, this._rollAngle + shakeZ);

    this.quaternion.setFromRotationMatrix(_lookMat.lookAt(this.position, this.target, this.up));
    this.updateMatrixWorld();
  }

  resizeViewport(width, height, zoomBias = 1.25) {
    this.aspect = width / Math.max(1, height);
    this.zoom = Math.min(1, this.aspect * zoomBias);
    this.updateProjectionMatrix();
  }
}
