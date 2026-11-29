# Architecture, Rendering Lifecycle & Scroll/Camera Physics

This reference captures the core architectural, rendering, and motion-engineering patterns behind Awwwards-grade multi-scene WebGL experiences (distilled from real-world reverse-engineering of a Three.js r165 / WebGL2 production engine and modernized for Three.js r170+).

---

## 1. Renderer Configuration & Capability Probing

### Why Default Backbuffer MSAA Is Disabled
When rendering through a multi-scene offscreen `EffectComposer` (HalfFloat HDR render targets + bloom + color grading), hardware MSAA on the canvas backbuffer is wasted memory bandwidth. Instead:

```js
const renderer = new THREE.WebGLRenderer({
  canvas,
  alpha: false,       // Opaque world backdrop — avoids browser compositor alpha blending overhead
  antialias: false,   // Handled by SMAA High pass (or WebGL2 MSAA FBO samples: 4 on desktop)
  depth: false,       // Main backbuffer only draws a fullscreen compositor triangle; depth lives on offscreen RTs
  stencil: false,
  powerPreference: 'high-performance',
});

renderer.outputColorSpace = THREE.SRGBColorSpace;
// If grading via a custom 3D LUT pass at the end of the pipeline, keep NoToneMapping on the renderer
// and perform tone mapping / LUT grading once in the final post pass.
// Otherwise (no custom LUT), use AgXToneMapping (r170+) or ACESFilmicToneMapping with exposure ~1.0–1.1.
renderer.toneMapping = THREE.NoToneMapping;
renderer.debug.checkShaderErrors = import.meta.env.DEV; // Eliminate synchronous GL stalls in production
renderer.info.autoReset = false; // Reset manually once per frame before composing
```

### Smart DPR Capping & Adaptive DPR Governor
Never blindly use `window.devicePixelRatio` (3× mobile screens render 9× pixels) or even a flat `2.0` cap when running full-screen volumetric/refractive shaders:
- **Initial DPR formula**:
  ```js
  const rawDpr = window.devicePixelRatio || 1;
  const initialDPR = rawDpr <= 2 ? Math.min(rawDpr, 1.15) : Math.min(rawDpr, 1.5);
  ```
  Combined with SMAA High, `1.15`–`1.5` DPR looks virtually indistinguishable from `2.0` while cutting fragment fill-rate by **2–3×**.
- **Adaptive DPR Governor with Oscillation Guard**:
  - Wait `2.0s` after scene activation (ignore cold startup jitter).
  - Sample rolling average FPS over `4.0s` windows (minimum `5` samples, only when `document.visibilityState === 'visible'`).
  - If `avgFPS < 30` and `multiplier > 0.6`: step down by `0.1`.
  - If `avgFPS >= 60` and `multiplier < 1.0`: step up by `0.1`.
  - **Oscillation Guard**: count direction reversals (`down → up` or `up → down`). After `4` reversals, freeze the DPR multiplier and stop adapting so the user never experiences periodic resolution pulsing.

### Runtime Float Render Target Probing
Never assume `THREE.FloatType` FBOs work just because WebGL2 is present (some mobile GPUs support `EXT_color_buffer_float` poorly or without linear filtering):
1. Check `renderer.extensions.has('OES_texture_float_linear')` for hardware linear filtering (fall back to manual bilinear sampling in advection shaders if false).
2. Render a 1×1 `FloatType` render target with a known test color `(0.0, 0.1, 0.05, 1.0)` and verify with `readRenderTargetPixels` before using `FloatType` for GPGPU particle ping-pong targets; otherwise gracefully downgrade to `HalfFloatType`.

---

## 2. Global Uniform Buffer Object (UBO)

Instead of updating `uTime`, `uResolution`, and `uDtRatio` on 30+ `ShaderMaterial`s every frame, share one WebGL2 `UniformsGroup`:

```js
const globalUBO = new THREE.UniformsGroup();
globalUBO.setName('Global');
globalUBO.add(new THREE.Uniform(new THREE.Vector2(2, 2))); // resolution (physical px)
globalUBO.add(new THREE.Uniform(new THREE.Vector2(2, 2))); // resolutionUI (CSS px)
globalUBO.add(new THREE.Uniform(1));                       // aspect
globalUBO.add(new THREE.Uniform(0));                       // time (seconds)
globalUBO.add(new THREE.Uniform(1));                       // dtRatio (delta * 60)
```
Attach `uniformsGroups: [globalUBO]` to every custom `ShaderMaterial` and declare matching `layout(std140) uniform Global { ... };` in GLSL. Updating the 5 values once in `preRender` propagates to every shader in a single GPU buffer upload.

---

## 3. Zero-Stutter GPU Pre-Upload & Preloader Choreography

The #1 cause of "janky first scroll" in WebGL sites is lazy shader compilation and texture upload happening when a mesh first enters the camera frustum.

### The Pre-Upload Protocol (Execute Behind the Preloader)
For every scene during boot:
1. Traverse the scene and save each mesh's `{ frustumCulled, visible, materialVisible }`.
2. Temporarily force `frustumCulled = false`, `visible = true`, `material.visible = true` so Three.js compiles every shader program even for currently hidden transition elements.
3. Bind a shared **2×2 dummy `HalfFloatType` `WebGLRenderTarget`**.
4. Await `Promise.all([renderer.compileAsync(scene, camera), ...textures.map(t => t.ready.then(() => renderer.initTexture(t)))])`.
5. Execute **one throwaway render** into the 2×2 dummy RT (`renderer.render(scene, camera)`), forcing the driver to finalize pipeline state objects.
6. Restore every mesh's saved `frustumCulled` and `visible` flags.

### Preloader → Intro Handoff
- Ship a tiny (< 20 KB) bootstrap shell with a pure-CSS ASCII or geometric loader (`pointer-events: none; will-change: opacity; background: var(--world-backdrop)` — match the 3D sky/fog tone, never flash harsh white or `#000`).
- Dynamically `import('./App3D.js')` while the preloader runs.
- Await `experience.ready` (all scenes pre-uploaded + critical textures decoded).
- Fade out preloader text (`250ms`), fade out backdrop (`750ms` cubic ease-in-out), destroy loader DOM, then trigger `experience.start()` which plays a **choreographed intro GSAP timeline** (e.g., wireframe/grid sweep → hero materialization → terrain shockwave → particles/fog fade-in → camera settles into scroll pose → HUD reveals).

---

## 4. Multi-Scene State Machine & Seamless Infinite Scroll

Rather than cramming 4 radically different art directions into one giant `THREE.Scene` with conflicting lights, fog, and environments, isolate each chapter:

```text
Master EffectComposer (renders to screen)
├── Main Compositor Scene (single fullscreen triangle)
│     samples tScene1 + tScene2 (+ tDetail overlay) with shader wipe/CA
├── Shared Bloom Pass (mipmapBlur, 6 levels)
├── Orthographic WebGL HUD Pass (clear = false, renders crisp MSDF UI on top)
└── SMAA High + Output Encoding Pass

Per-Chapter Offscreen Composers (only 1 or 2 rendered per frame!)
├── Chapter 0 Composer (e.g. Exterior World + 3D LUT pass) → readBuffer.texture
├── Chapter 1 Composer (e.g. Showcase Gallery + 3D LUT pass) → readBuffer.texture
├── Chapter 2 Composer (e.g. Volumetric Chamber + Proximity Distortion pass) → readBuffer.texture
└── Detail Overlay Composer (rendered only when uDetailProgress > 0) → readBuffer.texture
```

### Strict Scene Culling
Each chapter declares a virtual scroll `height` (e.g. `2.35`, `3.0`, `5.5` viewport heights). Every frame:
1. Compute `scroll.total = sum(chapter.height)`.
2. Wrap `scroll.y` smoothly modulo `scroll.total` for seamless infinite looping (or clamp `[0, scroll.total - 1]` for finite linear stories).
3. Determine the active top chapter (`sceneA`) and, if crossing a boundary, the incoming bottom chapter (`sceneB`) plus the boundary overlap `uProgress ∈ [0, 1]`.
4. Compute each active chapter's normalized local progress:
   `chapter.progress = (viewportBottom - chapter.__top) / (chapter.height + 1)`.
5. Set `chapter.isSceneVisible = false` on all inactive chapters — **their offscreen composers, GPGPU simulations, and spatial audio stems are skipped completely**.

---

## 5. FPS-Independent Scroll Physics & Input Normalization

Never use `current += (target - current) * 0.1`! On a 120 Hz ProMotion display that runs 2× faster than on 60 Hz, and on 30 Hz it feels sluggish.

### Exact FPS-Independent Math (60 FPS Reference)
Let `dtRatio = Math.min(deltaSeconds, 0.1) * 60` (clamped so tab switches never explode physics):

```js
export const dampCoef = (lambda60, dtRatio) =>
  1 - Math.exp(Math.log(1 - lambda60) * dtRatio);

export const lerpFPS = (a, b, lambda60, dtRatio) =>
  a + (b - a) * dampCoef(lambda60, dtRatio);

export const lerpFPSLimited = (a, b, lambda60, maxStep60, dtRatio) => {
  const next = lerpFPS(a, b, lambda60, dtRatio);
  const limit = maxStep60 * dtRatio;
  return a + Math.max(-limit, Math.min(limit, next - a));
};

export const frictionFPS = (decay60, dtRatio) =>
  Math.exp(Math.log(decay60) * dtRatio);
```

### Double-Stage Scroll Damping + Overshoot Guard
Single-stage lerp feels abrupt when a wheel impulse starts; double-stage critically-damped filtering feels like heavy camera dolly inertia:
1. **Input normalization**:
   - `wheel` listener with `{ passive: false }`: call `preventDefault()`; if Firefox and `e.deltaMode === 1` (line mode), multiply `deltaY` by `33`. Ignore pinch gestures (`e.ctrlKey`).
   - Touch drag: use normalized viewport delta (`deltaY / viewportHeight * 1.25`).
   - Keyboard: `ArrowDown` / `ArrowUp` add `±150 * scrollMultiplier`.
2. **Stage 1 (velocity-limited)**:
   `targetY1 = lerpFPSLimited(targetY1, targetY2, 0.075, 100 * scrollMultiplier, dtRatio)`
3. **Stage 2 (silky follow)**:
   `y = lerpFPS(y, targetY1, 0.15, dtRatio)`
4. **Target tether clamp** (prevents violent trackpad flings from skipping chapters):
   `const maxLead = 750 * scrollMultiplier;`
   `targetY2 = clamp(targetY2, y - maxLead, y + maxLead);`
5. **Velocity envelope** (drives FOV zoom, motion blur, and transition tilt):
   `velocity = clamp((velocity + Math.abs(y - prevY)) * frictionFPS(0.98, dtRatio), 0, 1);`

### Idle Auto-Centering (Smart Magnetic Snapping)
If the user stops scrolling for `1.4s` while resting partway across a chapter seam (or off-center from a gallery item):
- Compute the nearest valid anchor (chapter entry/exit autocenter point or nearest centered gallery item).
- Animate `scroll.y` (syncing `targetY1` and `targetY2` in `onUpdate`) using GSAP with a smooth ease (`power3.inOut`, duration proportional to distance).
- **Immediately kill the tween** on any wheel, keydown, touch, or resize event so the user never fights the scroll!

---

## 6. Cinematic Camera Rig & Spatial Choreography

### Framing & Lens Discipline
- **Use telephoto FOVs (`22°–35°`)** for hero environments and monumental objects instead of Three.js's default `50°–75°`. Narrow FOV compresses depth layers and creates architectural grandeur.
- **Dynamic velocity FOV**: subtly tighten FOV during fast scroll (`fov = baseFov - 5 * Math.abs(scroll.velocity)`), calling `updateProjectionMatrix()` only when `fov` actually changes.
- **Responsive Portrait/Ultrawide Zoom**: on resize, apply `camera.zoom = Math.min(1, aspectRatio * 1.25)` so narrow screens gracefully zoom out instead of cropping the hero subject.

### Orthonormal Spherical Pointer Parallax + Handheld Shake
Never add mouse X/Y directly to `camera.position.x/y` (that breaks whenever the camera rotates along a spline!). Instead:
1. Maintain `basePosition`, `baseTarget`, and `baseUp` driven by a paused GSAP timeline scrubbed via `timeline.progress(scene.progress)`.
2. Build an orthonormal camera basis `(forward, right, trueUp)` from `(basePosition - baseTarget, baseUp)`.
3. Smoothly damp spherical pointer offsets (`lerpPosition ≈ 0.02–0.035`) and rotate `(basePosition - baseTarget)` around `right` (pitch) and `trueUp` (yaw) via `applyAxisAngle`.
4. Add subtle multi-harmonic sine noise (`shake ≈ 0.01–0.02`, `shakeSpeed ≈ 0.1–0.5`) to target yaw/pitch and roll so the camera feels physically suspended even when the cursor is still.
5. Add subtle pointer-velocity roll around the view axis (`up.applyAxisAngle(forward, rollAngle)`).
6. On touch devices, gently ease pointer offsets back to `0` at `0.5×` lerp rate when the finger lifts (`resetOnTouch`).

### GSAP Scrubbed Timelines + Custom Eases
Drive camera rails, FOV changes, `baseUp` barrel rolls, lighting intensities, post-FX proximity spikes, and per-mesh visibility culling (`mesh.visible = progress > a && progress < b`) from a **single paused `gsap.timeline({ paused: true })`** scrubbed by `timeline.progress(scene.progress)`. Pre-warm by calling `timeline.progress(1).progress(0)` during init so initial values are guaranteed deterministic.
