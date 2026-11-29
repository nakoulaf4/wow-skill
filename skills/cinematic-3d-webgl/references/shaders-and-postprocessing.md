# Shaders, Materials, Particles & Post-Processing Recipes

This reference distills the GLSL shaders, material extensions, GPGPU particle systems, and multi-pass post-processing techniques that give cinematic WebGL scenes depth, tactile materiality, and filmic cohesion.

---

## 1. Foundational GLSL Utility Library

Include these compact building blocks across custom shaders to guarantee consistent motion and crisp transitions:

```glsl
// Remap & clamp (Houdini-style fit)
float efit(float x, float a1, float a2, float b1, float b2) {
  return b1 + ((x - a1) * (b2 - b1)) / (a2 - a1);
}
float fit(float x, float a1, float a2, float b1, float b2) {
  return clamp(efit(x, a1, a2, b1, b2), min(b1, b2), max(b1, b2));
}
float linearstep(float a, float b, float t) {
  return clamp((t - a) / (b - a), 0.0, 1.0);
}

// Universal progress-driven shockwave / reveal ramp
// Sweeps a transition band of width `band` across [start, end] as progress goes 0 -> 1
float falloff(float val, float start, float end, float band, float progress) {
  float w = band * sign(end - start);
  float edge = mix(start - w, end, progress);
  return linearstep(edge + w, edge, val);
}
float falloffsmooth(float val, float start, float end, float band, float progress) {
  float w = band * sign(end - start);
  float edge = mix(start - w, end, progress);
  return smoothstep(edge + w, edge, val);
}

// FPS-independent damping inside GPGPU compute shaders (dt = deltaSeconds * 60.0)
float lerpCoefFPS(float t, float dt) { return 1.0 - exp2(log2(1.0 - t) * dt); }
float frictionFPS(float t, float dt) { return exp2(log2(t) * dt); }

// Animated screen-space Blue Noise lookup (eliminates banding in CA, raymarching, refraction)
vec4 getBlueNoise(sampler2D tBlue, vec2 fragCoord, vec2 frameOffset) {
  float invSize = 1.0 / float(textureSize(tBlue, 0).x);
  return texture(tBlue, fragCoord * invSize + frameOffset);
}
```

> **Pro Tip:** Update `uBlueOffset.value.set(Math.random() * 46.23, Math.random() * 12.5)` every frame. Temporal blue-noise dithering hides 5-tap sampling artifacts at a fraction of the cost of 16-tap blurs.

---

## 2. Atmosphere, Sky, Layered Fog & Wind Smoke

Never leave a scene in pitch-black `#000000` void with harsh lights. Build **atmospheric depth in 3 layers**:

1. **Screen-Gradient Sky Dome**: Render a back-face sphere (`side: BackSide`, `matrixAutoUpdate = false`) driven by a subtle diagonal screen-space gradient (`pow((screenUv.x + screenUv.y) * 0.5, 2.0)`) between two muted, harmonious atmospheric tones (e.g. slate `#afb6c7` → mist `#d1d6e3`, or deep indigo `#0d1322` → steel `#1e2940`).
2. **Radial Ground Horizon Fade**: Blend terrain/floor edges smoothly into the backdrop using `alpha *= 1.0 - smoothstep(0.8, 1.0, length(vPos.xz) * radiusInv)` — zero hard horizon seams!
3. **Triple-Layer Advected Wind/Fog Ribbons**: Place transparent planes or cylinder shells at staggered depths (`renderOrder = 2`, `depthWrite = false`) multiplying 3 scrolling noise octaves at different scales and directions:
   ```glsl
   float t = time * 0.15;
   float w = texture(tWind, uv + vec2(-t, t * 0.4)).r;
   w *= texture(tWind, uv * 1.25 + vec2(-t, 0.75)).r;
   w *= texture(tWind, uv * 0.5 + vec2(-t, -t * 0.35)).r;
   float alpha = w * 8.0 * (1.0 - vUv.y)
               * smoothstep(0.0, 0.1, vUv.y)
               * smoothstep(0.0, 0.5, vUv.x) * smoothstep(1.0, 0.8, vUv.x);
   ```
4. **Dual-Wave Terrain Materialization Shockwave**: For dramatic hero reveals, sweep two `falloffsmooth` fronts across `length(vWorldPos.xz) + mosaicNoise * 3.5`: a leading glowing wireframe/pattern front (`uProgress`, faster ease) followed by the solid shaded surface (`uProgress2`, heavier ease).

---

## 3. Tactile Crystal / Ice / Glass Material (Custom Transmission + Chromatic Dispersion)

Standard `MeshPhysicalMaterial` transmission uses a single IOR and blurs uniformly. To achieve tactile, refractive crystal/ice/glass:

### Two-Pass Custom Transmission Architecture
1. Allocate a dedicated mipmapped `HalfFloatType` `WebGLRenderTarget` (`generateMipmaps: true`, `minFilter: THREE.LinearMipmapLinearFilter`).
2. **Pass 1 (Interior Back-face Capture)**: Hide foreground overlays/HUD, set refractive shell to `THREE.BackSide`, render the interior object + environment into `transmissionRT`.
3. **Pass 2 (Front-face Chromatic Refraction)**: Switch shell to `THREE.FrontSide`, bind `transmissionRT.texture`, and extend `MeshPhysicalMaterial` via `onBeforeCompile` (replacing `#include <transmission_fragment>`):
   - Sample `transmissionRT` across `N = 5` taps using hardware `textureLod(tTransmissionMap, refractUv, log2(rtWidth) * applyIorToRoughness(roughness, ior))`.
   - Offset IOR per channel: `R = ior`, `G = ior * (1.0 + uCA * t)`, `B = ior * (1.0 + 2.0 * uCA * t)`.
   - Jitter `thickness` and surface `normal` (`roughness * roughness * 2.0 * normalize(blueNoise.xyz)`) per tap with animated blue noise so frosted roughness looks crystalline rather than smeared.
4. **Interactive Surface Melting / Frost FBO (`uv1`)**:
   - Raycast pointer hits (accelerated with `three-mesh-bvh`) onto the mesh's `uv1` space and paint into a small ping-pong advection FBO (`R = melt mask`, `G = glowing frost rim`).
   - In the fragment shader:
     - `roughnessFactor *= 1.0 - mouseMelt;` (cursor melts frosted surface into clear glass!)
     - `mapN.xy *= 1.0 - mouseMelt;` (flattens surface micro-bumps!)
     - `totalEmissiveRadiance += mouseRim * uFrostColor + microPattern * mouseRim * 10.0;`

---

## 4. Single-Draw-Call Fractured / Exploding Hero (`BatchedMesh` + State DataTexture)

When a hero sculpture breaks into 50–300 floating pieces responding to pointer proximity and scroll:
- Pack all fragments into **one `THREE.BatchedMesh`** (1 draw call instead of 200!).
- Center each sub-geometry around its `centroid` attribute so per-piece rotation pivots cleanly.
- Store per-piece dynamic shader parameters (`displacement`, `bounce`, `emissive`, `seed`) in a compact `Float32Array` `DataTexture` (`width = ceil(sqrt(N) / 4) * 4`, `type: FloatType`), fetched in the vertex shader via `texelFetch(tOptions, ivec2(id % size, id / size), 0)`.
- **Dual-Lightmap Blending**: Blend between an *assembled* baked AO/lightmap and an *exploded* internal-cavity lightmap using `mix(bakedClosed, bakedExploded, clamp(5.0 * vDisplacement, 0.0, 1.0))`.
- Add cheap directional **fake SSS** (`(vPos.x * 0.1 + 0.4) * 0.15 * min(vPos.y + 0.5, 1.0)`) and soft ground bounce near `vPos.y ≈ 0`.

---

## 5. GPGPU Particles (WebGL2 MRT) + 3D Volume Morphing & Fluid Push

### WebGL2 Multiple Render Targets (MRT) Compute Pass
Update position (`location = 0`) and velocity (`location = 1`) in a **single draw call** using ping-pong `WebGLRenderTarget({ count: 2, type: floatSupported ? FloatType : HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false })`:

```glsl
#define outPos pc_fragColor
layout(location = 1) out highp vec4 outVel;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 pos = texelFetch(tPos, px, 0);
  vec4 vel = texelFetch(tVel, px, 0);

  // 1. Divergence-free 4D curl / bitangent noise drift
  vel.xyz += curlNoise4D(vec4(pos.xyz * 7.0, time)) * forceNoise * dtRatio;

  // 2. Screen-space 2D Fluid Sim velocity push projected into world camera right/up
  vec4 clip = uProjMatrix * uViewMatrix * uModelMatrix * vec4(pos.xyz, 1.0);
  vec2 uvScreen = (clip.xy / clip.w) * 0.5 + 0.5;
  vec2 fluidVel = texture(tFluidVel, uvScreen).xy;
  vec3 camRight = vec3(uViewMatrix[0][0], uViewMatrix[1][0], uViewMatrix[2][0]);
  vec3 camUp    = vec3(uViewMatrix[0][1], uViewMatrix[1][1], uViewMatrix[2][1]);
  vel.xyz += (camRight * fluidVel.x + camUp * fluidVel.y) * pushForce * dtRatio;

  // 3. 3D SDF Volume Attraction (sampler3D: RGB = gradient, A = signed distance)
  // Procedural fallback: evaluate analytical SDF + finite-difference gradient in GLSL!
  vec3 sampleP = rotY * (pos.xyz / uCubeSize) * uVolumeScale + 0.5;
  vec4 vol = texture(tVolume, sampleP);
  vec3 grad = normalize(vol.rgb * 2.0 - 1.0) * rotY;
  float dist = (vol.a * 2.0 - 1.0) * 2.0;
  vel.xyz += grad * surfaceForce * mix(0.0, -0.3, sign(dist) + 1.0) * dtRatio;

  // 4. FPS-independent friction & integration
  vel.xyz *= frictionFPS(0.9, dtRatio);
  pos.xyz += vel.xyz * dtRatio;

  // 5. Bake wrap-diffuse + bounce subsurface shading into pos.a, smoothed speed into vel.a
  float dp = dot(normalize(uLightPos), grad);
  float wrap = max(0.0, (dp + 0.25) / 1.25) + max(0.0, -dp) * 0.1;
  pos.a = mix(wrap * 0.2, wrap, smoothstep(-0.05, -0.001, dist));
  vel.a = mix(vel.a, length(vel.xyz), lerpCoefFPS(0.035, dtRatio));

  outPos = pos;
  outVel = vel;
}
```

### Anti-Popping Ambient Snow / Dust Particles (`InstancedMesh` + Treadmill)
For ambient drifting particles (1,000–3,000 instances):
- Wrap positions infinitely with `treadmill(pos, bounds) = mod(pos + bounds, bounds * 2.0) - bounds`.
- Apply **4 mandatory alpha fades** in the fragment shader so NO particle ever pops or clips the lens:
  1. Box boundary fade: `1.0 - abs(vPos) / bounds`
  2. Near-camera fade: `smoothstep(0.5, 1.0, length(vMvPos.xyz))`
  3. Ground fade: `smoothstep(0.0, 2.0, vPos.y)`
  4. Hero clearance fade: `smoothstep(0.5, 1.0, min(R, length(vPos)) / R)`
- For `GL_POINTS` clouds, normalize point size by viewport height (`gl_PointSize = size / length(vMvPos.xyz) * (resolution.y / 1300.0)`) and shade each circular disc with analytical hemisphere normals (`vec3(uv, sqrt(1.0 - dot(uv, uv)))`).
- **Pre-warm GPGPU clouds** for ~0.5–1.0s during load (or hidden frame ticks) before raising `uVisible` so shapes never start as raw random cubes.

---

## 6. Post-Processing Pipeline, Transitions & 3D LUT Color Grading

### Fullscreen Single Triangle (Zero Diagonal Overdraw)
Always render fullscreen passes on a single oversized clip-space triangle instead of a 2-triangle quad:
```js
positions = [-1, -1, 0,  3, -1, 0,  -1, 3, 0];
uvs       = [ 0,  0,     2,  0,      0, 2];
```

### Multi-Pass Pipeline Order
1. **Per-Chapter Offscreen Render** (`HalfFloatType` RT).
2. **Per-Chapter Color Grading — Tetrahedral 3D LUT (`sampler3D`)**:
   - Load a 3D LUT (`.ktx2` or `.cube` parsed into `Data3DTexture`, `NearestFilter` for tetrahedral manual corner fetch).
   - Convert linear → sRGB, perform 4-vertex tetrahedral interpolation inside the LUT cell (far more accurate shadow/skin/ice gradients than trilinear!), blend by `uLUTIntensity`, convert back sRGB → linear.
   - *Procedural fallback (no LUT file)*: Use **AgX** or **ACES Filmic** tone mapping + custom lift/gamma/gain + subtle cool-shadow / warm-highlight split toning + gentle radial vignette (`mix(0.85, 1.0, ...)`).
3. **Scene-to-Scene Transition Compositor**:
   - Use a 3-channel packed transition noise map (or procedural FBM + stepped blocks):
     - `R`: organic crystalline wipe mask (`falloff`)
     - `G`: horizontal/vertical tech-block displacement
     - `B`: diagonal cut slope perturbation
   - Apply **5-tap spectral Chromatic Aberration** (barrel distortion + gamma-weighted RGB spectrum) dithered by **animated Blue Noise** (`uBlueOffset`) and attenuated near screen borders (`smoothstep(1.0, 0.7, abs(vUv * 2.0 - 1.0))`).
   - Add opposing vertical parallax (`parallaxY * pow(uProgress, 2.0)`) and branch-skip hidden scene reads (`if (cut < 1.0)` / `if (cut > 0.0)`).
4. **Mipmap Bloom** (`pmndrs/postprocessing` `BloomEffect` with `mipmapBlur: true`, `levels: 6`, `luminanceThreshold: 0.2`, `intensity: 0.8–1.0`, `radius: 0.85`):
   - Keep `luminanceThreshold` calibrated and clamp non-emissive surfaces to `[0, 1]` so only intentional rim highlights, shockwaves, and light shafts bloom softly — never wash out the whole frame!
5. **Proximity / Portal Radial Distortion Pass (Optional Chapter FX)**:
   - Triggered by scroll proximity (`uRingProximity`), applies angular blue-noise swirl blur + HSV micro-boost (`S += 0.05`, `V += 0.075`) on non-white pixels.
6. **Orthographic WebGL HUD Pass** (`clear = false`).
7. **SMAA High + sRGB Output Encoding**.
