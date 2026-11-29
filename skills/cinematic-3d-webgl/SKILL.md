---
name: cinematic-3d-webgl
description: Architect and build original Awwwards-level cinematic 3D WebGL experiences (Three.js r170+ / WebGL2, GLSL shaders, FPS-independent scroll/camera rigs, multi-scene shader transitions, GPGPU particles, MSDF/synchronized UI, and interactive Web Audio) at a locked 60 FPS — with full procedural fallbacks when no Blender/Houdini assets exist. Use whenever creating immersive 3D hero worlds, scroll-driven WebGL storytelling sites, interactive 3D showcases, or upgrading bland Three.js prototypes into cohesive filmic experiences.
---

# Cinematic 3D WebGL Craftsmanship

Build **original, atmospheric, 60 FPS WebGL2 worlds** — never generic "primitives on a pitch-black canvas". This skill encodes production-proven engineering patterns (multi-scene offscreen compositing, FPS-independent physics, custom GLSL materiality, blue-noise-dithered transitions, GPU pre-upload, and tactile Web Audio) distilled from Site-of-the-Year-grade WebGL architecture and modernized for **Three.js r170+ / WebGL2**.

> **Originality Mandate:** Abstract the engineering and art-direction discipline; **never** copy another brand's assets, models, copy, or color palette verbatim. Every project must invent its own visual world, lighting mood, typography, and motion language.

---

## 1. Anti-"Cheap AI 3D" Guardrails

Reject these default AI shortcuts unconditionally:

| Cheap AI 3D Anti-Pattern | Mandatory Cinematic Standard |
|---|---|
| Pitch-black `#000` void + harsh default `DirectionalLight` | **Tonal atmospheric sky dome** (screen-space gradient), radial ground horizon fade, multi-layer advected fog/wind planes, and studio IBL (`PMREMGenerator`). |
| Un-toned raw sRGB colors & flat `MeshStandardMaterial` | **Linear HDR render targets** (`HalfFloatType`) + **AgX / ACES Filmic** or **Tetrahedral 3D LUT** grading + subtle vignette & temporal micro-grain. |
| Raw `OrbitControls` or frame-rate-dependent `lerp(a, b, 0.1)` | **Double-stage FPS-independent damping** (`lerpFPSLimited` → `lerpFPS`), orthonormal spherical pointer parallax, subtle handheld sine-noise shake, and velocity-driven FOV. |
| Default `fov = 50–75°` wide-angle distortion | **Telephoto framing (`fov = 22°–35°`)** for monumental scale + responsive `camera.zoom = Math.min(1, aspect * 1.25)` so portrait screens never clip the hero. |
| Blind `Math.min(dpr, 2)` causing mobile/4K GPU meltdowns | **Smart DPR cap (`1.15` on ≤2×, `1.5` on >2×)** + **Adaptive DPR Governor** (steps `1.0 → 0.6` if FPS < 30, freezes after 4 reversals) + SMAA High / WebGL2 MSAA FBO. |
| First-scroll shader-compilation stutter | **GPU Pre-Upload behind preloader**: temporarily force `visible = true, frustumCulled = false`, await `compileAsync` + `initTexture`, render 1 warm frame into a 2×2 dummy RT. |
| Bare `BoxGeometry`/`SphereGeometry` when no `.glb` exists | **High-craft Procedural Fallbacks**: FBM/ridged displaced meshes, `BatchedMesh` fractured sculptures, analytical 3D SDF GPGPU particle clouds, procedural studio PMREM. |
| Laggy DOM text fighting the canvas & sudden audio pops | **Orthographic WebGL MSDF HUD** (or `rAF`-locked `translate3d` semantic DOM with `sr-only` accessibility) + gesture-unlocked Web Audio with `setTargetAtTime(..., 0.35)` ramps. |

---

## 2. Progressive Disclosure Map (Read Only What You Need)

Keep context lean by loading the targeted reference and blueprint for the active phase:

- **Core Engine, Renderer, Scroll & Camera Rig**:
  - Guide: [references/architecture-and-scroll.md](references/architecture-and-scroll.md)
  - Templates: [Experience.js](templates/core-engine-blueprint/Experience.js), [ScrollCameraRig.js](templates/core-engine-blueprint/ScrollCameraRig.js)
- **GLSL Shaders, Atmosphere, Refraction, GPGPU Particles & Post-FX**:
  - Guide: [references/shaders-and-postprocessing.md](references/shaders-and-postprocessing.md)
  - Template: [PostProcessingPipeline.js](templates/core-engine-blueprint/PostProcessingPipeline.js)
- **WebGL MSDF UI, Hybrid DOM Sync, Raycasting & Interactive Audio**:
  - Guide: [references/webgl-ui-and-audio.md](references/webgl-ui-and-audio.md)
  - Template: [AudioController.js](templates/core-engine-blueprint/AudioController.js)
- **Draco/KTX2/EXR Pipeline, Procedural Fallbacks & Performance Resilience**:
  - Guide: [references/assets-and-performance.md](references/assets-and-performance.md)

---

## 3. Seven-Pillar Execution Workflow

Execute new projects in this strict order so architecture, visual mood, and 60 FPS budgets lock in early:

### Phase 1 — Creative Direction & Chapter Storyboard
Before writing shaders, define a compact **World Spec**:
1. **3–4 Distinct Chapters** (each with its own lighting mood, camera lens, and scroll `height` in viewport units, e.g. `2.35`, `3.0`, `4.5`), plus an optional **Detail Overlay Scene**.
2. **Cohesive Palette & Contrast**: pick a muted atmospheric backdrop (e.g. cool slate, twilight cobalt, warm alabaster — match `html { background-color }` to prevent load flashes), 1 dark anchor tone, 1 light surface tone, and 1 disciplined emissive accent color.
3. **Asset Strategy Decision**:
   - *External Assets Available*: enforce **Draco `.drc`/`.glb` + KTX2/Basis `.ktx2` + `.exr` HDRI + `.ogg`/`.m4a`** (< 20 MB total).
   - *No External 3D/Audio Assets*: activate the **Procedural Fallback Playbook** ([references/assets-and-performance.md](references/assets-and-performance.md)) — procedural displaced geometry, `PMREMGenerator.fromScene` studio IBL, analytical 3D SDF particle morphing, Interleaved Gradient Noise dithering, and synthesized Web Audio.

### Phase 2 — Bootstrap Shell, Renderer & Multi-Scene Orchestrator
Start from [Experience.js](templates/core-engine-blueprint/Experience.js):
1. Serve a tiny initial shell (< 20 KB) with a pure-CSS preloader (`pointer-events: none; will-change: opacity`) and lazy-import the 3D bundle (`import('./App3D.js')`).
2. Configure `WebGLRenderer({ alpha: false, antialias: false, depth: false, stencil: false })`, `outputColorSpace = SRGBColorSpace`, `debug.checkShaderErrors = isDev`, and `info.autoReset = false`.
3. Create **one WebGL2 `UniformsGroup` (UBO)** carrying `{ resolution, resolutionUI, aspect, time, dtRatio }` shared across every custom `ShaderMaterial`.
4. Probe `OES_texture_float_linear` and 1×1 `FloatType` RT readback before allocating GPGPU FBOs (fallback gracefully to `HalfFloatType`).
5. Isolate each chapter into its own `Scene` + `CinematicCamera` + offscreen `HalfFloatType` render target. Render **at most 1–2 visible chapters per frame**; disable off-screen chapter updates, simulations, and audio stems.
6. Run the **GPU Pre-Upload Protocol** (`compileAsync` + `initTexture` + warm dummy RT render) behind the preloader, then trigger a choreographed intro timeline (e.g., wireframe sweep → hero materialize → shockwave → particles → HUD reveal).

### Phase 3 — Scroll Physics & Cinematic Camera Choreography
Start from [ScrollCameraRig.js](templates/core-engine-blueprint/ScrollCameraRig.js):
1. Normalize `wheel` (`{ passive: false }`, Firefox `deltaMode === 1` × `33`, ignore `ctrlKey` pinch), touch drags, and `ArrowUp`/`ArrowDown` keys.
2. Apply **double-stage FPS-independent damping** (`lerpFPSLimited` → `lerpFPS`) with a target tether clamp so rapid trackpad flings never overshoot multiple chapters.
3. Add **idle magnetic auto-centering** (`1.4s` idle timeout) that gently snaps off-seam rests to chapter anchors and cancels immediately on any new input.
4. Scrub each chapter's camera rail (`basePosition`, `baseTarget`, `baseUp`, `fov`), light curves, and per-mesh `.visible` culling windows from a **single paused GSAP timeline** (`timeline.progress(chapter.progress)`).
5. Layer `CinematicCamera`'s orthonormal spherical pointer parallax, velocity roll, and subtle multi-harmonic sine-noise shake on top of the timeline pose.

### Phase 4 — Atmosphere, Materiality & GPU Motion
Consult [references/shaders-and-postprocessing.md](references/shaders-and-postprocessing.md):
1. Build **3-layer atmospheric depth**: gradient sky dome, radial horizon-faded terrain/floor, and 3-octave scrolling fog/wind ribbons.
2. Elevate hero focal points with tactile shader craft:
   - **Refractive Crystal/Glass**: 2-pass BackSide→FrontSide mipmapped transmission RT + `onBeforeCompile` 5-tap blue-noise-dithered chromatic dispersion + interactive UV-space melt/frost FBO (`three-mesh-bvh` raycasted).
   - **Fractured / Responsive Hero**: single-draw-call `THREE.BatchedMesh` + `FloatType` options `DataTexture` + dual lightmap blending + `falloffsmooth` vertical materialize shockwave.
   - **Volumetric Morphing Cloud**: WebGL2 MRT GPGPU ping-pong (`outPos` + `outVel`) driven by 4D curl noise + 3D SDF volume gradients (`.ktx2` `sampler3D` or analytical GLSL SDFs) + 2D Navier-Stokes fluid mouse push.
3. For ambient dust/snow (`InstancedMesh` treadmill), enforce **all 4 anti-popping alpha fades** (box bounds, near-camera, near-ground, hero clearance).

### Phase 5 — Fullscreen Compositor & Filmic Post-Processing
Start from [PostProcessingPipeline.js](templates/core-engine-blueprint/PostProcessingPipeline.js):
1. Render fullscreen passes on a **single clip-space triangle** `[-1,-1, 3,-1, -1,3]` (no diagonal quad overdraw).
2. Composite `tScene1` and `tScene2` across chapter seams with a 3-channel mask (organic wipe + block displacement + diagonal slope), **5-tap spectral chromatic aberration dithered by animated Blue Noise / IGN**, opposing vertical parallax, and branch-skipping (`if (cut < 1.0)` / `if (cut > 0.0)`).
3. Grade via **Tetrahedral 3D LUT** (`sampler3D`, `NearestFilter`) or **ACES/AgX Filmic** tone mapping, add selective **Mipmap Bloom** (`luminanceThreshold` tuned so only true accents glow), and finish with **SMAA High** (or WebGL2 MSAA FBO).

### Phase 6 — UI Typography & Interactive Web Audio
Consult [references/webgl-ui-and-audio.md](references/webgl-ui-and-audio.md) and [AudioController.js](templates/core-engine-blueprint/AudioController.js):
1. **UI Layer**: choose either an **Orthographic WebGL MSDF HUD** (zero frame-lag, GPU glyph-scramble reveal via `textWeights` + `falloff`, shares fluid distortion/SMAA) OR a **synchronized semantic DOM layer** (`translate3d`-only updates). Always include keyboard navigation, `prefers-reduced-motion` simplification, and screen-reader accessible landmarks (`sr-only` mirror if HUD is WebGL-only).
2. **Audio Layer**: unlock `AudioContext` on first user gesture; handle `visibilitychange` (including iOS 500ms delayed resume); ramp master gain exclusively via `setTargetAtTime(..., 0.35)`; layer persistent ambient bed + scroll/proximity crossfaded stems (with asymmetric fast-attack / slow-release smoothing) + cooldown-throttled SFX (`minTimeBetweenPlays >= 0.4s` for rapid hover ticks).

### Phase 7 — Performance Hardening & Fault Tolerance
Consult [references/assets-and-performance.md](references/assets-and-performance.md):
1. Lock static meshes (`mesh.updateMatrixWorld(true); mesh.matrixAutoUpdate = false`).
2. Eliminate per-frame GC allocations (`Vector3`/`Matrix4`/`Quaternion` pooled outside `update()`).
3. Cap worker pools (`setWorkerLimit(1)`) for Draco, KTX2, EXR, MSDF, and ImageBitmap decoding.
4. Implement hardware quality tiers (High / Medium / Low), `webglcontextlost` / `webglcontextrestored` recovery, and complete `dispose()` cleanup for every geometry, material, texture, RT, composer, and listener.

---

## 4. Mandatory Definition of Done (Verification Gate)

Before considering any cinematic 3D site complete, verify EVERY item:

- [ ] **Visual Craft**: No pitch-black void, no un-toned sRGB clipping, telephoto framing (`22°–35°`), layered depth (sky + horizon fade + particles/fog), smooth shader transitions between chapters.
- [ ] **Motion Feel**: Tested across refresh rates (delta clamped ≤ `0.1s`, FPS-independent damping everywhere), Firefox `deltaMode` normalized, idle auto-center yields instantly to new user input.
- [ ] **Zero-Stutter Boot**: Preloader matches world backdrop; GPU `compileAsync` + `initTexture` runs before reveal; first scroll down exhibits zero shader-compile hitching.
- [ ] **Performance Budget**: ≤ 40 draw calls per visible chapter, zero per-frame `new THREE.*` allocations in `tick/update`, off-screen chapters culled, Adaptive DPR governor active.
- [ ] **Audio & UX Polish**: Silent before gesture with zero console errors; mute/unmute & tab-switch fade smoothly without clicks; `prefers-reduced-motion` & `webglcontextlost` handled gracefully; clean `dispose()` teardown.
