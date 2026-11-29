# Asset Pipeline, Procedural Fallback & Performance Resilience

This reference documents the disciplined asset-compression pipeline observed in production WebGL sites (< 20 MB total payload for an entire multi-world 3D experience), a complete **Procedural Fallback Playbook** when no Blender/Houdini assets are available, and strict performance & fault-tolerance engineering.

---

## 1. Disciplined Asset Compression Pipeline

In the reference production architecture, an entire 4-chapter 3D world (20 meshes, 46 textures, 1 HDR environment, 18 audio tracks, MSDF font) fits in **18.25 MB** because raw PNG/OBJ/FBX files are banned:

| Asset Type | Production Format | Decoder / Loader | Key Engineering Details |
|---|---|---|---|
| **3D Geometry** | `.drc` (Draco) or Draco-compressed `.glb` | `DRACOLoader` + WASM (`draco_decoder.wasm`) | `setWorkerLimit(1)` to cap RAM/thread spikes; bake custom attributes (`centr`, `rand`, `emission`, `uv1`) directly into vertices! |
| **Color & Data Textures** | `.ktx2` (Basis Universal: UASTC for normals/data, ETC1S for albedo) | `KTX2Loader` + `basis_transcoder.wasm` | Stays GPU-compressed in VRAM (4–8× smaller GPU memory footprint!). Call `ktx2Loader.detectSupport(renderer)` once at init. |
| **3D Volumes & 3D LUTs** | 3D `.ktx2` (`THREE.Data3DTexture`) | `KTX2Loader` (`3d-data` / `luttetrahedral`) | Used for both tetrahedral color-grading LUTs (`32³`) and VDB SDF+gradient particle morph volumes (`32³`–`64³`). |
| **HDR IBL Env Maps** | `.exr` (16-bit half-float) | Off-thread `EXRLoader` Web Worker → `PMREMGenerator` | Parse in worker, transfer `ArrayBuffer` zero-copy, convert via `pmrem.fromEquirectangular(tex)` and immediately `pmrem.dispose()`. |
| **Fallback Raster (PNG/JPG)** | `ImageBitmap` via Web Worker | Custom `bitmapworker.js` | Calls `createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` off main thread, transfers zero-copy. |
| **Static Server Headers** | Proper MIME + Range + Cache | Static host / CDN | Serve `.ktx2` as `image/ktx2`, `.wasm` as `application/wasm`, `.ogg` with HTTP `Range` support, and immutable cache on hashed files. |

### Synchronous-Placeholder Texture Manager Pattern
Avoid `if (texture) material.uniforms.tMap.value = texture` everywhere:
- Deduplicate requests in a `Map` keyed by `${url}::${mode}`.
- Immediately instantiate and return the target `THREE.Texture` (`CompressedTexture` / `Data3DTexture` / `Texture`) with an attached `tex._loaded` Promise and correct `colorSpace` (`SRGBColorSpace` for albedo, `NoColorSpace` for data/normals/roughness/LUTs).
- Apply mode flags deterministically once loaded:
  - `srgb`: `SRGBColorSpace`
  - `repeat` / `mirror`: `RepeatWrapping` / `MirroredRepeatWrapping`
  - `data` / `nomipmaps`: `LinearFilter`, `generateMipmaps = false`
  - `nearest` / `luttetrahedral`: `NearestFilter`, `generateMipmaps = false`
- On 404/decode failure, gracefully substitute a tiny debug/fallback texture instead of crashing the render loop.

### Channel Packing (Cut Texture Reads by 3×)
Pack unrelated grayscale masks into a single RGB(A) texture! Examples from production:
- **Transition data texture**: `R` = organic wipe mask, `G` = stepped tech-block displacement, `B` = diagonal slope offset.
- **Mouse frost/melt FBO**: `R` = melt intensity (drives roughness & normal flattening), `G` = leading edge rim mask (drives emissive glow).
- **3D SDF Volume**: `RGB` = normalized surface gradient vector (`[-1,1]` encoded as `[0,1]`), `A` = signed distance field.

---

## 2. Procedural Fallback Playbook (No Blender / Houdini Required!)

When building an original cinematic 3D site **without pre-authored `.glb`/`.drc`/`.ktx2` files**, NEVER fall back to bare unshaded primitives (`BoxGeometry` + `MeshBasicMaterial`). Instead, combine procedural geometry, procedural `DataTexture`s, and custom shaders to match the same visual sophistication:

| Production Asset | High-Craft Procedural Replacement (Zero External Files) |
|---|---|
| **Hero Sculpture / Terrain (`.drc`)** | Subdivide an `IcosahedronGeometry(r, 6)` or `PlaneGeometry(40, 40, 160, 160)` and displace vertices in JS or vertex shader using multi-octave **3D Simplex / Ridged FBM noise** + recompute smooth or faceted normals + bake radial height/curvature into a custom `aCurvature` vertex attribute for edge highlights and cavity AO. |
| **Exploding Multi-Piece Hero (`.drc`)** | Generate 60–180 Voronoi-like or geodesic facets/prisms procedurally, center each piece at its centroid, compute per-piece `rand` & `centroid`, and pack all pieces into a single `THREE.BatchedMesh` + `FloatType` options `DataTexture`. |
| **Baked Lightmaps (`ground_color.ktx2`)** | Combine analytical hemisphere ambient + soft directional wrap-diffuse + procedural cavity AO (`smoothstep(minH, maxH, height)` + curvature darkening) + subtle emissive ground bounce directly in the fragment shader. |
| **HDR Environment Map (`cubes_env.exr`)** | Use `THREE.PMREMGenerator.fromScene(envScene)` with a lightweight procedural `RoomEnvironment` or custom studio light-card scene (3–5 soft gradient emissive panels in cool/warm contrast colors) — gives crisp studio reflections on glass/metal in < 10ms! |
| **Noise & Blue Noise Textures (`.ktx2`)** | Generate a seamless tileable `256×256` RGBA `DataTexture` at boot (R = periodic FBM, G = Voronoi/Worley cells, B = high-frequency dither/interleaved gradient noise `IGN`, A = stepped mosaic) — or use analytical **Interleaved Gradient Noise** (`fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))))`) in GLSL as a zero-texture blue-noise substitute! |
| **3D VDB Morph Volumes (`sampler3D`)** | Evaluate **analytical 3D SDFs** (torus knot, twisted gyroid, metaball cluster, sculpted monolith, crystalline octahedron) + 4-tap tetrahedron finite-difference gradients directly inside the GPGPU particle compute shader, morphing smoothly via `mix(sdfA(p), sdfB(p), uMorph)`! |
| **3D Color-Grading LUT (`sampler3D`)** | Apply **AgX / ACES Filmic** tone mapping + custom 3-way color grading (shadow tint, midtone contrast S-curve, highlight warmth) + subtle animated film grain in the final post pass. |
| **MSDF Font Atlas** | Use `troika-three-text` (runtime SDF generation in Web Worker from any `.woff2`/`.ttf` font!) OR a synchronized semantic DOM overlay with `prefers-reduced-motion` support and GPU-composited `transform`/`opacity` reveals. |

---

## 3. Performance Budgets, Draw-Call Discipline & Fault Tolerance

### Strict Performance Targets (Desktop 60 FPS, Mobile 30–60 FPS)
- **Draw calls per visible chapter**: target **< 25–40 draw calls** (batch static geometry by material, use `InstancedMesh` for repeated props/particles, use `BatchedMesh` for heterogeneous moving fragments).
- **Static transform lock**: on every non-moving mesh (sky, terrain, ground, backdrop), call `mesh.updateMatrixWorld(true); mesh.matrixAutoUpdate = false;` to eliminate redundant matrix math.
- **Zero per-frame allocations**: allocate reusable scratch `Vector2`, `Vector3`, `Quaternion`, `Matrix4`, `Raycaster` at module/class scope — never write `new THREE.Vector3()` inside `update()` or `render()` loops!
- **Per-progress sub-element culling**: toggle `.visible = false` on portals, tunnels, lights, and emitters outside their scroll visibility window.
- **Hidden-tab freeze**: pause animation clock / skip `composer.render()` when `document.visibilityState !== 'visible'`, and clamp frame `delta` to `<= 0.1s` so returning to the tab never causes physics teleportation.

### Graceful Degradation Tiers (Low-End GPU / Mobile)
Detect hardware tier at startup (mobile UA, `hardwareConcurrency <= 4`, weak GPU renderer string, or adaptive DPR dropping below `0.75`):
- **Tier High (Desktop GPU)**: DPR `1.15`–`1.5`, 5-tap chromatic dispersion, 150k GPGPU particles, 128×128 fluid sim, SMAA High, 6-level Mipmap Bloom.
- **Tier Medium (Laptop iGPU / Flagship Mobile)**: DPR `1.0`, 3-tap CA, 40k particles, 64×64 fluid sim, FXAA, 4-level Bloom.
- **Tier Low (Weak Mobile / Software)**: DPR `0.85`, disable chromatic dispersion & fluid sim, 10k particles, skip bloom, single-pass forward shading.
- **Reduced Motion (`prefers-reduced-motion: reduce`)**: disable camera shake, dial back scroll parallax & chromatic distortion, prefer clean crossfades over aggressive warp cuts.

### Complete GPU Memory Disposal (`dispose()`)
Every scene, pass, and simulation MUST implement thorough cleanup:
- Remove all `window` / `document` / event-bus listeners.
- Dispose every `BufferGeometry`, `Material`, texture inside `material.uniforms` AND standard PBR slots (`map`, `normalMap`, `roughnessMap`, `envMap`), `WebGLRenderTarget`, `EffectComposer`, `PMREMGenerator`, and Web Worker pool (`worker.terminate()`).
- Clear `THREE.Cache.clear()` on full teardown.

### WebGL Context Loss & Recovery (Essential Modern Addition)
> **Gap Note:** The reverse-engineered production bundle checks for WebGL2 at boot (showing a fallback message if unsupported) but does **not** attach `webglcontextlost` / `webglcontextrestored` handlers. **Always add them** in modern Three.js r170+ apps:

```js
canvas.addEventListener('webglcontextlost', (event) => {
  event.preventDefault(); // Required to allow browser recovery
  experience.pause();
  ui.showRecoveryNotice('Graphics context paused — restoring…');
}, false);

canvas.addEventListener('webglcontextrestored', async () => {
  await experience.reinitializeGPUState(); // Re-upload textures, RTs, compileAsync
  ui.hideRecoveryNotice();
  experience.resume();
}, false);
```
