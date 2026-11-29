# WebGL UI, Typography (MSDF) & Interactive Audio Architecture

This reference explains how to eliminate "janky DOM floating over a 3D canvas" and how to build a tactile, Safari-safe Web Audio soundscape tightly synchronized to scroll, spatial proximity, and micro-interactions.

---

## 1. Zero-Jank UI: WebGL MSDF vs. Hybrid DOM

### Why Naive DOM Overlays Feel Cheap on 3D Sites
- CSS transforms/DOM repaints often lag 1–2 frames behind `requestAnimationFrame` WebGL camera motion.
- DOM text cannot seamlessly share bloom, fluid advection distortion (`tSim`), frost displacement, or depth occlusion with the 3D scene.

### Approach A: Full WebGL HUD + In-World MSDF Typography (Maximum Cohesion)
Used across flagship Awwwards-level WebGL experiences:
1. **Orthographic Pixel-Space HUD Scene**:
   - Create a dedicated `THREE.Scene` with an `OrthographicCamera` sized to CSS viewport pixels, with `camera.position.set(w * 0.5, -h * 0.5, 10)` so `(0, 0)` is top-left, `+X` is right, and `-Y` is down.
   - Render it as a final pass (`clear = false`) inside the master `EffectComposer` so HUD glyphs automatically receive SMAA and can sample the live 2D fluid/mouse simulation texture!
2. **Off-Main-Thread MSDF Layout Worker**:
   - Parse BMFont/MSDF JSON metrics (`atlas`, `metrics`, `glyphs`, `kerning`) in a Web Worker (`msdfworker.js`).
   - Generate merged glyph quad `BufferGeometry` with **custom animation vertex attributes** and transfer all `ArrayBuffer`s zero-copy:
     - `centr` (`vec3`): per-glyph center (for per-letter rotation/scale)
     - `uvMask` (`vec4`): `[uLeft, uRight, uBottom, uTop]` atlas clamp bounds
     - `textWeights` (`vec2`): `[charNormIndex, wordNormIndex]` (`0..1` across block)
     - `lineWeights` (`vec3`): `[charInLineNorm, wordInLineNorm, lineNorm]`
3. **In-World 3D Anchored Text (`positionUI` Helper)**:
   - To lock a 3D scene label to exact screen-pixel coordinates `(x, y, width, height)` at camera distance `d`, compute frustum dimensions via `camera.getViewSize(d, viewSize)`:
     ```js
     const pxToWorld = viewSize.y / viewportHeight;
     mesh.scale.set(width * pxToWorld, height * pxToWorld, 1);
     mesh.position
       .copy(camera.position)
       .add(new THREE.Vector3(
         -viewSize.x * 0.5 + viewSize.x * (x / viewportWidth),
          viewSize.y * 0.5 - viewSize.y * (y / viewportHeight),
         -d
       ).applyQuaternion(camera.quaternion));
     mesh.quaternion.copy(camera.quaternion); // billboard to camera
     ```
4. **GPU-Only Glyph Scramble & Staggered Reveal (1 Draw Call, Zero CPU Strings)**:
   ```glsl
   // Vertex shader
   attribute vec2 textWeights;
   uniform float uShow1; // 0 -> 1 visibility sweep
   uniform float uShow2; // 0 -> 1 glyph unscramble sweep

   void main() {
     float reveal   = falloff(textWeights.x, 0.0, 1.0, 0.1, clamp(uShow1, 0.0, 1.0));
     float scramble = falloff(textWeights.x, 0.0, 1.0, 1.0, clamp(uShow2, 0.0, 1.0));
     vUv = uv;
     // Quantized UV jump across atlas columns creates crisp technical character decoding
     vUv.x = mod(uv.x + 0.125 * mod(floor((1.0 - scramble) * 5.753), 8.0), 1.0);
     vAlpha = reveal;
     gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
   }
   ```
   ```glsl
   // Fragment shader (median-of-3 MSDF reconstruction)
   float median(float r, float g, float b) {
     return max(min(r, g), min(max(r, g), b));
   }
   float msdf(sampler2D map, vec2 uv) {
     vec3 s = texture(map, uv).rgb;
     float sigDist = median(s.r, s.g, s.b) - 0.5;
     float w = max(fwidth(sigDist), 0.0001);
     return clamp(sigDist / w + 0.5, 0.0, 1.0);
   }
   void main() {
     float alpha = vAlpha * msdf(tMap, vUv);
     if (uBlink < 1.0) alpha *= 0.6 + 0.4 * mod(floor(uBlink * 5.0), 2.0);
     if (alpha < 0.01) discard;
     gl_FragColor = vec4(uColor, alpha);
   }
   ```
5. **Responsive 3-Tier Breakpoint Grid**:
   - Define consistent HUD margin presets (`desktop >= 1600×800`, `compact < 1600×800`, `mobile < 640px`) and reposition HUD meshes cleanly on `resize`.

### Approach B: Hybrid Synchronized DOM Layer (Recommended Modern Addition + Accessibility)
> **Gap Note:** Pure WebGL HUDs lack native screen-reader support, keyboard focus rings, SEO crawlability, and copyable text.
- If you do NOT have an MSDF atlas pipeline ready (or need rich long-form editorial copy / WCAG compliance), render a lightweight semantic HTML overlay **locked to the exact same `requestAnimationFrame` scroll/camera state** (`transform: translate3d(...)` only — never animate `top`/`left`), paired with `pointer-events: none` on containers and `pointer-events: auto` only on interactive buttons/links.
- Even when using a full WebGL HUD, mirror critical navigation, headings, and sound/skip controls in a visually-hidden accessible DOM layer (`sr-only` + keyboard focusable buttons) so keyboard and screen-reader users are never stranded.

### Unified Pointer & Raycast Interaction Manager
- Use Pointer Events (`pointerdown`, `pointermove`, `pointerup`, `pointercancel`) on the interaction root with `touch-action: none` and `setPointerCapture` for reliable drag tracking.
- Distinguish clicks from drags cleanly: emit `click` only if `dragDistance < 15px` AND `pressDuration < 0.5s`.
- Support fast bounding-sphere / bounding-box raycast pre-checks (`performantMode`) for simple HUD icons, and `three-mesh-bvh` accelerated triangle raycasting for complex 3D hero geometry.
- Update `interactionNode.style.cursor` (`pointer` / `grab` / `grabbing`) strictly on hover-state transitions, never every frame.

---

## 2. Interactive Web Audio Soundscape Architecture

Audio transforms a silent WebGL demo into a physical, atmospheric world. Follow these exact engineering patterns:

### 1. Gesture-Gated Context Unlock & iOS Visibility Handling
Browsers block `AudioContext` until a user gesture. Never throw unhandled promise rejections:
- Listen once to `click`, `pointerup`/`touch_end`, and `keydown` to call `await audioContext.resume()`.
- Expose a `contextReady` Promise that resolves once `context.state === 'running'`, automatically detaching unlock listeners.
- **Tab Visibility & iOS Safari Recovery**:
  - Listen to `document.visibilitychange`.
  - When hidden: smoothly ramp master gain to `0` (and on iOS call `context.suspend()`).
  - When visible again: on iOS wait `500ms` (`setTimeout`) before calling `context.resume()` to avoid WebKit audio-session races, then ramp master gain back up.

### 2. Zero-Click Exponential Gain Smoothing
**Never** set `gain.value = 0` or `gain.value = 1` abruptly — that produces audible pops/clicks!
Always use Web Audio's built-in exponential time-constant filter:
```js
masterGain.gain.setTargetAtTime(
  targetVolume,
  Math.max(0.1, audioContext.currentTime),
  0.35 // 350ms smooth exponential curve
);
```

### 3. Safari-Safe Off-Thread Decoding
- **Production Ogg/Opus Worker Pattern**: Ship compact `.ogg` (Opus) tracks (~2–3 MB total for ~15–20 stems & SFX) decoded off-thread via a Web Worker (`audioworker.js` running WASM `ogg-opus-decoder`) so Safari/iOS can play Ogg Opus without blocking the main thread!
- **Modern Portable Alternative**: Ship `.webm`/`.opus` with `.m4a` (AAC) or `.mp3` fallback (or decode via native `AudioContext.decodeAudioData` for `.mp3`/`.m4a` if avoiding a WASM audio worker). Always keep total audio payload < 3–4 MB.

### 4. Three-Tier Soundscape Design (Stems + Spatial Crossfades + Throttled SFX)
Structure audio into 3 purposeful layers:
1. **Persistent Ambient Bed** (e.g. subtle harmonic drone `music-bg` @ `0.2` + room tone `room-bg` @ `0.45`): starts seamlessly upon unlock, loops continuously.
2. **Scroll- & Proximity-Driven Continuous Stems** (e.g. `wind`, `crystal-resonance`, `portal-hum`, `particle-shimmer`):
   - Start all ambient stems looping at `volume: 0`.
   - Modulate volume smoothly each frame from chapter progress curves:
     `windVol = fit(progress, 0.05, 0.2, 0, 1) * fit(progress, 0.75, 0.95, 1, 0) * 0.4`
   - **Asymmetric Attack/Release Smoothing** for interactive friction sounds (e.g. hovering ice / swirling particles):
     ```js
     const rate = targetVol > currentVol ? 0.2 : 0.05; // fast attack, silky decay
     currentVol = lerpFPS(currentVol, targetVol, rate, dtRatio);
     ```
   - Zero out a chapter's stem volumes immediately when `isSceneVisible` flips `false` so distant scenes never leak audio.
3. **Cooldown-Throttled Micro-SFX**:
   - Hover ticks, glyph decode beeps (3 pitch/timbre variants rotated or randomized), navigation enter/leave stingers.
   - Enforce `minTimeBetweenPlays` (e.g. `0.4s` on hover/typewriter beeps) so rapid pointer sweeps never machine-gun overlap!

### 5. Procedural Web Audio Fallback (Zero Audio Files Required)
When no recorded `.ogg`/`.mp3` assets exist, synthesize rich, non-cheesy procedural audio directly in Web Audio API:
- **Atmospheric Wind / Frost Bed**: White/pink noise buffer → `BiquadFilterNode` (`bandpass`, `Q: 2.5`) whose `frequency` (`180–750 Hz`) and `gain` are modulated by scroll velocity and slow LFOs.
- **Harmonic Ambient Drone**: 2–3 detuned `sine`/`triangle` oscillators (perfect fifth + octave, e.g. `65.4 Hz`, `98.0 Hz`, `130.8 Hz`) through a low-pass filter (`320 Hz`) + stereo subtle ping-pong delay.
- **Tactile UI Ticks / Hover Glitches**: Short filtered noise burst (`15–35ms`, high-pass `2400 Hz`) or damped sine ping (`880–1400 Hz` decaying exponentially over `60ms` via `exponentialRampToValueAtTime`).
- **Scene Transition Whoosh**: Filtered noise sweep (`bandpass` sweeping `120 Hz → 1600 Hz → 200 Hz` over `0.8s`) synchronized to `uDetailProgress` or chapter crossing.
