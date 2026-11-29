/**
 * Experience.js — Core Multi-Scene WebGL2 Orchestrator Blueprint (Three.js r170+)
 *
 * Implements:
 * - Optimal WebGLRenderer setup (DPR cap 1.15/1.5, adaptive DPR with oscillation guard)
 * - Global WebGL2 UniformsGroup (UBO) shared across all custom ShaderMaterials
 * - Zero-stutter GPU pre-upload (`compileAsync` + `initTexture` + dummy 2x2 RT warm render)
 * - Multi-chapter scene culling (renders only 1–2 visible chapters per frame)
 * - Clean resize, visibility pause, `webglcontextlost` recovery, and full GPU `dispose()`
 */

import * as THREE from 'three';
import { ScrollCameraRig } from './ScrollCameraRig.js';
import { PostProcessingPipeline } from './PostProcessingPipeline.js';
import { AudioController } from './AudioController.js';

export class Experience {
  constructor({ container, chapters = [], audioConfig = {}, onReady = null } = {}) {
    this.container = container;
    this.chapterFactories = chapters;
    this.audioConfig = audioConfig;
    this.onReady = onReady;

    this.chapters = [];
    this.active = false;
    this.disposed = false;
    this.rafId = null;
    this.lastTime = 0;
    this.elapsedTime = 0;

    // Adaptive DPR state (with oscillation guard)
    const rawDpr = window.devicePixelRatio || 1;
    this.initialDPR = rawDpr <= 2 ? Math.min(rawDpr, 1.15) : Math.min(rawDpr, 1.5);
    this.dprMultiplier = 1.0;
    this.currentDPR = this.initialDPR;
    this._dpr = {
      enabled: true,
      warmupSec: 2.0,
      windowSec: 4.0,
      minSamples: 5,
      lowFps: 30,
      highFps: 60,
      step: 0.1,
      minMult: 0.6,
      maxReversals: 4,
      samples: [],
      lastCheck: 0,
      lastDir: 0,
      reversals: 0,
      startedAt: 0,
    };

    // Reduced-motion respect
    this.reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    // Global UniformsGroup (WebGL2 UBO) — update once/frame, shared by every ShaderMaterial
    this.globalUniforms = {
      resolution: new THREE.Uniform(new THREE.Vector2(2, 2)),
      resolutionUI: new THREE.Uniform(new THREE.Vector2(2, 2)),
      aspect: new THREE.Uniform(1),
      time: new THREE.Uniform(0),
      dtRatio: new THREE.Uniform(1),
    };
    this.globalUBO = new THREE.UniformsGroup();
    this.globalUBO.setName('Global');
    Object.values(this.globalUniforms).forEach((u) => this.globalUBO.add(u));

    this._dummyRT = null;
    this._boundResize = this._onResize.bind(this);
    this._boundVisibility = this._onVisibilityChange.bind(this);
    this._boundContextLost = this._onContextLost.bind(this);
    this._boundContextRestored = this._onContextRestored.bind(this);
    this._boundTick = this._tick.bind(this);

    this.ready = this._init();
  }

  async _init() {
    if (!this._isWebGL2Supported()) {
      throw new Error('WebGL2 is required for this experience.');
    }

    this._initRenderer();
    this.capabilities = {
      floatLinearFiltering: this.renderer.extensions.has('OES_texture_float_linear'),
      floatRenderTarget: this._probeFloatRenderTarget(),
    };

    this.scrollRig = new ScrollCameraRig({
      element: this.renderer.domElement,
      reducedMotion: this.reducedMotion,
    });

    this.post = new PostProcessingPipeline({
      renderer: this.renderer,
      globalUBO: this.globalUBO,
      reducedMotion: this.reducedMotion,
    });

    this.audio = new AudioController(this.audioConfig);
    this.audio.init();

    // Instantiate chapters (each chapter provides { scene, camera, height, init(), update(), resize(), dispose() })
    this._dummyRT = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType });
    for (const factory of this.chapterFactories) {
      const chapter = factory({
        renderer: this.renderer,
        globalUBO: this.globalUBO,
        capabilities: this.capabilities,
        audio: this.audio,
        scrollRig: this.scrollRig,
      });
      await chapter.init?.();
      const rt = this.post.createChapterTarget();
      this.chapters.push({ instance: chapter, rt });
    }

    // Zero-stutter GPU pre-upload behind the preloader
    await Promise.all(
      this.chapters.map(({ instance }) => this._preuploadScene(instance.scene, instance.camera))
    );

    this._bindEvents();
    this._onResize();

    this.onReady?.(this);
    return this;
  }

  _isWebGL2Supported() {
    try {
      const c = document.createElement('canvas');
      return !!(window.WebGL2RenderingContext && c.getContext('webgl2'));
    } catch {
      return false;
    }
  }

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      alpha: false,
      antialias: false, // Anti-aliasing handled in PostProcessingPipeline
      depth: false,     // Main pass draws fullscreen triangle; offscreen RTs own depth buffers
      stencil: false,
      powerPreference: 'high-performance',
    });

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping; // Tone mapping / 3D LUT applied once in final post pass
    this.renderer.info.autoReset = false;
    this.renderer.debug.checkShaderErrors = Boolean(import.meta?.env?.DEV);

    const canvas = this.renderer.domElement;
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;';
    this.container.prepend(canvas);
  }

  _probeFloatRenderTarget() {
    const rt = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      type: THREE.FloatType,
      depthBuffer: false,
    });
    const scene = new THREE.Scene();
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const mat = new THREE.ShaderMaterial({
      vertexShader: 'void main(){ gl_Position = vec4(position, 1.0); }',
      fragmentShader: 'void main(){ gl_FragColor = vec4(0.0, 0.1, 0.05, 1.0); }',
    });
    scene.add(new THREE.Mesh(geo, mat));

    const prevRT = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(rt);
    this.renderer.render(scene, cam);
    const px = new Float32Array(4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, px);
    this.renderer.setRenderTarget(prevRT);

    rt.dispose();
    geo.dispose();
    mat.dispose();
    return px[0] === 0 && px[1] >= 0.09 && px[2] >= 0.04 && px[3] >= 0.99;
  }

  /**
   * Forces shader compilation & texture GPU upload for every object in a scene
   * before dismissing the preloader, eliminating first-scroll hitching.
   */
  async _preuploadScene(scene, camera) {
    const saved = [];
    const textures = new Set();

    scene.traverse((obj) => {
      if (obj.isMesh && obj.material) {
        saved.push({
          obj,
          frustumCulled: obj.frustumCulled,
          visible: obj.visible,
          matVisible: obj.material.visible,
        });
        obj.frustumCulled = false;
        obj.visible = true;
        obj.material.visible = true;

        const mat = obj.material;
        if (mat.uniforms) {
          for (const u of Object.values(mat.uniforms)) {
            if (u?.value?.isTexture) textures.add(u.value);
          }
        }
        for (const val of Object.values(mat)) {
          if (val?.isTexture) textures.add(val);
        }
      }
    });

    const prevRT = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this._dummyRT);

    const tasks = [this.renderer.compileAsync(scene, camera)];
    textures.forEach((tex) => {
      tasks.push(Promise.resolve(tex._loaded).then(() => this.renderer.initTexture(tex)));
    });
    await Promise.all(tasks);

    this.renderer.setRenderTarget(this._dummyRT);
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(prevRT);

    saved.forEach(({ obj, frustumCulled, visible, matVisible }) => {
      obj.frustumCulled = frustumCulled;
      obj.visible = visible;
      obj.material.visible = matVisible;
    });
  }

  start() {
    if (this.active || this.disposed) return;
    this.active = true;
    this.lastTime = performance.now();
    this._dpr.startedAt = this.elapsedTime;
    this._dpr.lastCheck = this.elapsedTime + this._dpr.warmupSec;
    this.rafId = requestAnimationFrame(this._boundTick);
  }

  pause() {
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _tick(now) {
    if (!this.active || this.disposed) return;
    this.rafId = requestAnimationFrame(this._boundTick);

    if (document.visibilityState !== 'visible') {
      this.lastTime = now;
      return;
    }

    const rawDelta = (now - this.lastTime) * 0.001;
    this.lastTime = now;
    const dt = Math.min(Math.max(rawDelta, 0.0001), 0.1); // Clamp spikes after tab switch
    const dtRatio = dt * 60;
    this.elapsedTime += dt;

    // 1. Update shared UBO once
    this.globalUniforms.time.value = this.elapsedTime;
    this.globalUniforms.dtRatio.value = dtRatio;

    // 2. Update scroll physics & compute visible chapters (strict 1–2 scene culling)
    const layout = this.scrollRig.update(
      dt,
      dtRatio,
      this.elapsedTime,
      this.chapters.map((c) => c.instance)
    );

    // 3. Render only active chapter(s) into their offscreen RTs
    this.renderer.info.reset();
    let texA = null;
    let texB = null;

    for (let i = 0; i < this.chapters.length; i++) {
      const { instance, rt } = this.chapters[i];
      const isA = i === layout.indexA;
      const isB = i === layout.indexB;
      instance.setVisible?.(isA || isB);

      if (isA || isB) {
        instance.update?.({
          time: this.elapsedTime,
          dt,
          dtRatio,
          progress: instance.progress,
          scrollVelocity: this.scrollRig.scroll.velocity,
          pointer: this.scrollRig.pointer,
        });
        this.renderer.setRenderTarget(rt);
        this.renderer.clear(true, true, true);
        this.renderer.render(instance.scene, instance.camera);
        if (isA) texA = rt.texture;
        if (isB) texB = rt.texture;
      }
    }

    // 4. Compose chapters + transition wipe + bloom + grading to screen
    this.post.render({
      sceneA: texA,
      sceneB: texB,
      transitionProgress: layout.transitionProgress,
      scrollVelocity: this.scrollRig.scroll.velocity,
    });

    // 5. Adaptive DPR governor
    this._updateAdaptiveDPR(1 / dt);
  }

  _updateAdaptiveDPR(instantFps) {
    const d = this._dpr;
    if (!d.enabled || this.elapsedTime < d.startedAt + d.warmupSec) return;

    d.samples.push(instantFps);
    if (this.elapsedTime - d.lastCheck < d.windowSec || d.samples.length < d.minSamples) return;

    const avg = d.samples.reduce((a, b) => a + b, 0) / d.samples.length;
    d.samples.length = 0;
    d.lastCheck = this.elapsedTime;

    let nextMult = this.dprMultiplier;
    let dir = 0;
    if (avg < d.lowFps && this.dprMultiplier > d.minMult) {
      nextMult = Math.max(d.minMult, +(this.dprMultiplier - d.step).toFixed(2));
      dir = -1;
    } else if (avg >= d.highFps && this.dprMultiplier < 1.0) {
      nextMult = Math.min(1.0, +(this.dprMultiplier + d.step).toFixed(2));
      dir = 1;
    }

    if (dir !== 0 && nextMult !== this.dprMultiplier) {
      if (d.lastDir !== 0 && d.lastDir !== dir) d.reversals++;
      d.lastDir = dir;
      this.dprMultiplier = nextMult;
      this.currentDPR = this.initialDPR * this.dprMultiplier;
      this._onResize();

      if (d.reversals >= d.maxReversals) {
        d.enabled = false; // Oscillation guard tripped — lock DPR
      }
    }
  }

  _bindEvents() {
    window.addEventListener('resize', this._boundResize);
    document.addEventListener('visibilitychange', this._boundVisibility);
    const canvas = this.renderer.domElement;
    canvas.addEventListener('webglcontextlost', this._boundContextLost, false);
    canvas.addEventListener('webglcontextrestored', this._boundContextRestored, false);
  }

  _onResize() {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    const physW = Math.max(1, Math.floor(width * this.currentDPR));
    const physH = Math.max(1, Math.floor(height * this.currentDPR));

    this.globalUniforms.resolution.value.set(physW, physH);
    this.globalUniforms.resolutionUI.value.set(width, height);
    this.globalUniforms.aspect.value = physW / physH;

    this.renderer.setSize(physW, physH, false);
    this.post.setSize(physW, physH);
    this.scrollRig.onResize(width, height);

    this.chapters.forEach(({ instance, rt }) => {
      rt.setSize(physW, physH);
      instance.resize?.(width, height, physW / physH);
    });
  }

  _onVisibilityChange() {
    const visible = document.visibilityState === 'visible';
    this.audio.onVisibilityChange(visible);
    if (visible) this.lastTime = performance.now();
  }

  _onContextLost(event) {
    event.preventDefault();
    this.pause();
    console.warn('[Experience] WebGL context lost. Awaiting restoration.');
  }

  async _onContextRestored() {
    console.info('[Experience] WebGL context restored. Re-uploading GPU resources.');
    await Promise.all(
      this.chapters.map(({ instance }) => this._preuploadScene(instance.scene, instance.camera))
    );
    this._onResize();
    this.start();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pause();

    window.removeEventListener('resize', this._boundResize);
    document.removeEventListener('visibilitychange', this._boundVisibility);
    const canvas = this.renderer?.domElement;
    if (canvas) {
      canvas.removeEventListener('webglcontextlost', this._boundContextLost);
      canvas.removeEventListener('webglcontextrestored', this._boundContextRestored);
    }

    this.scrollRig?.dispose();
    this.post?.dispose();
    this.audio?.dispose();
    this._dummyRT?.dispose();

    this.chapters.forEach(({ instance, rt }) => {
      rt.dispose();
      instance.dispose?.();
    });
    this.chapters.length = 0;

    this.renderer?.dispose();
    canvas?.remove();
    THREE.Cache.clear();
  }
}
