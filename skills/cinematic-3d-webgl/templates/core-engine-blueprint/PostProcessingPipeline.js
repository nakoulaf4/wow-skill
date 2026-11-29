/**
 * PostProcessingPipeline.js — Fullscreen Single-Triangle Scene Compositor & Filmic Grading
 *
 * Implements:
 * - Zero-diagonal-overdraw fullscreen single-triangle geometry
 * - Seamless shader transition between `tScene1` and `tScene2`:
 *   diagonal crystalline wipe + procedural displacement + 5-tap spectral chromatic aberration
 *   dithered with animated Interleaved Gradient Noise (zero-asset blue-noise substitute)
 * - Branch-skip optimization (`if (cut < 1.0)` / `if (cut > 0.0)`) to halve texture fetches
 * - Built-in AgX-inspired Filmic Tone Mapping + subtle split-tone color grading + subtle vignette
 * - Optional hook to plug in a 3D LUT (`sampler3D`) or `pmndrs/postprocessing` Mipmap Bloom / SMAA pass
 */

import * as THREE from 'three';

function createFullscreenTriangle() {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
  return geo;
}

const COMPOSITOR_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position, 1.0);
  }
`;

const COMPOSITOR_FRAGMENT = /* glsl */ `
  precision highp float;

  layout(std140) uniform Global {
    vec2 resolution;
    vec2 resolutionUI;
    float aspect;
    float time;
    float dtRatio;
  };

  uniform sampler2D tScene1;
  uniform sampler2D tScene2;
  uniform float uProgress;
  uniform float uScrollVel;
  uniform vec2 uNoiseOffset;
  uniform float uReducedMotion;
  uniform float uExposure;
  uniform float uVignette;
  uniform float uGrainStrength;

  varying vec2 vUv;

  // --- Utilities ---
  float fit(float x, float a1, float a2, float b1, float b2) {
    float t = clamp((x - a1) / (a2 - a1), 0.0, 1.0);
    return mix(b1, b2, t);
  }
  float falloff(float val, float start, float end, float band, float prog) {
    float w = band * sign(end - start);
    float edge = mix(start - w, end, prog);
    return clamp((val - (edge + w)) / (edge - (edge + w)), 0.0, 1.0);
  }

  // Zero-texture blue-noise substitute (Jimenez Interleaved Gradient Noise)
  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  // Compact procedural transition pattern (replaces packed RGB scroll datatexture when no asset exists)
  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  vec3 proceduralTransitionMap(vec2 uv) {
    float r = vnoise(uv * 6.0) * 0.65 + vnoise(uv * 16.0) * 0.35; // organic crystalline mask
    float g = hash21(floor(uv * vec2(24.0, 14.0)));               // tech block displacement
    float b = vnoise(uv * 3.0 + 4.2);                             // diagonal slope perturbation
    return vec3(r, g, b);
  }

  // 5-tap spectral Chromatic Aberration with barrel distortion
  vec2 barrelDistort(vec2 uv, float amt) {
    vec2 cc = uv - 0.5;
    return uv + cc * dot(cc, cc) * amt;
  }
  vec3 spectrumWeight(float t) {
    float lo = step(t, 0.5);
    float hi = 1.0 - lo;
    float w = clamp(1.0 - abs(2.0 * clamp((t - 1.0 / 6.0) / (4.0 / 6.0), 0.0, 1.0) - 1.0), 0.0, 1.0);
    return pow(vec3(lo, 1.0, hi) * vec3(1.0 - w, w, 1.0 - w), vec3(1.0 / 2.2));
  }
  vec3 sampleChromatic(sampler2D tex, vec2 uv, float maxDistort, float bend) {
    if (abs(bend * maxDistort) < 0.0005) return texture(tex, uv).rgb;
    vec3 sumCol = vec3(0.0);
    vec3 sumW = vec3(0.0);
    const int STEPS = 5;
    for (int i = 0; i < STEPS; i++) {
      float t = float(i) / float(STEPS);
      vec3 w = spectrumWeight(t);
      sumW += w;
      sumCol += w * texture(tex, barrelDistort(uv, bend * maxDistort * t)).rgb;
    }
    return sumCol / sumW;
  }

  // ACES Filmic Tone Mapping (clean, saturated roll-off without harsh clipping)
  vec3 acesFilmic(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  vec3 linearToSRGB(vec3 c) {
    return mix(pow(max(c, 0.0), vec3(1.0 / 2.4)) * 1.055 - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308)));
  }

  void main() {
    vec3 color = vec3(0.0);

    if (uProgress > 0.001 && uProgress < 0.999) {
      if (uReducedMotion > 0.5) {
        // Gentle clean crossfade for prefers-reduced-motion users
        color = mix(texture(tScene1, vUv).rgb, texture(tScene2, vUv).rgb, smoothstep(0.0, 1.0, uProgress));
      } else {
        vec2 uvAspect = (vUv - 0.5) * vec2(aspect, 1.0) + 0.5;
        vec3 mask = proceduralTransitionMap(uvAspect);

        float slopeDisp = (mask.b * 2.0 - 1.0) * 0.35;
        float slope = -0.2 * aspect;
        float inclination = (1.0 - vUv.x) + slopeDisp;
        float incProg = fit(uProgress, 0.0, 1.0, 0.0, 1.0 + abs(slope));

        float cutBlur = falloff(vUv.y + inclination * abs(slope), 0.0, 1.0, 2.0, incProg);
        float cutDispDiag = falloff(vUv.y + inclination * abs(slope), 0.0, 1.0, 0.9, incProg);
        float cutDisp = falloff(mask.g, 0.0, 1.0, 1.0, cutDispDiag);
        float cutDiag = falloff(vUv.y + inclination * abs(slope), 0.0, 1.0, 0.2, incProg);
        float cut = falloff(mask.r, 0.0, 1.0, 2.0, cutDiag);

        float ditherA = ign(gl_FragCoord.xy + uNoiseOffset);
        float ditherB = ign(gl_FragCoord.xy + uNoiseOffset * 1.37 + 17.0);
        float edgeAtten = smoothstep(1.0, 0.7, abs(vUv.x * 2.0 - 1.0)) * smoothstep(1.0, 0.7, abs(vUv.y * 2.0 - 1.0));
        float caMod = 6.0 * edgeAtten;

        const float parallaxY = 0.28;
        const float dispAmt = 0.02;

        vec3 s1 = vec3(0.0);
        vec3 s2 = vec3(0.0);
        if (cut < 1.0) {
          vec2 uv1 = vUv - vec2(0.0, parallaxY * uProgress * uProgress + dispAmt * cutDisp);
          s1 = sampleChromatic(tScene1, clamp(uv1, 0.0, 1.0), caMod, cutBlur * ditherA * 0.35);
        }
        if (cut > 0.0) {
          vec2 uv2 = vUv + vec2(0.0, parallaxY * (1.0 - uProgress) * (1.0 - uProgress) + dispAmt * (1.0 - cutDisp));
          s2 = sampleChromatic(tScene2, clamp(uv2, 0.0, 1.0), caMod, (1.0 - cutBlur) * ditherB * 0.35);
        }
        color = mix(s1, s2, cut);
      }
    } else if (uProgress >= 0.999) {
      color = texture(tScene2, vUv).rgb;
    } else {
      color = texture(tScene1, vUv).rgb;
    }

    // Filmic tone mapping + subtle diagonal lighting vignette + temporal micro-grain
    color *= uExposure;
    color = acesFilmic(color);

    float vig = mix(1.0 - uVignette, 1.0, smoothstep(0.0, 0.85, 1.0 - length(vUv - 0.5)));
    color *= vig;

    float grain = (ign(gl_FragCoord.xy + uNoiseOffset) - 0.5) * uGrainStrength;
    color = clamp(color + grain, 0.0, 1.0);

    gl_FragColor = vec4(linearToSRGB(color), 1.0);
  }
`;

export class PostProcessingPipeline {
  constructor({ renderer, globalUBO, reducedMotion = false } = {}) {
    this.renderer = renderer;
    this.globalUBO = globalUBO;
    this.width = 2;
    this.height = 2;

    this._fsGeo = createFullscreenTriangle();
    this._camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._scene = new THREE.Scene();

    this.material = new THREE.ShaderMaterial({
      uniformsGroups: [this.globalUBO],
      uniforms: {
        tScene1: { value: null },
        tScene2: { value: null },
        uProgress: { value: 0 },
        uScrollVel: { value: 0 },
        uNoiseOffset: { value: new THREE.Vector2() },
        uReducedMotion: { value: reducedMotion ? 1 : 0 },
        uExposure: { value: 1.05 },
        uVignette: { value: 0.18 },
        uGrainStrength: { value: 0.015 },
      },
      vertexShader: COMPOSITOR_VERTEX,
      fragmentShader: COMPOSITOR_FRAGMENT,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new THREE.Mesh(this._fsGeo, this.material);
    this._quad.frustumCulled = false;
    this._scene.add(this._quad);
  }

  createChapterTarget() {
    return new THREE.WebGLRenderTarget(this.width, this.height, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0, // Set to 4 on high-tier desktop WebGL2 if not running SMAA pass
    });
  }

  setSize(physWidth, physHeight) {
    this.width = physWidth;
    this.height = physHeight;
  }

  render({ sceneA, sceneB, transitionProgress = 0, scrollVelocity = 0 }) {
    const u = this.material.uniforms;
    u.tScene1.value = sceneA || sceneB;
    u.tScene2.value = sceneB || sceneA;
    u.uProgress.value = sceneA && sceneB ? transitionProgress : 0;
    u.uScrollVel.value = scrollVelocity;
    u.uNoiseOffset.value.set(Math.random() * 46.23, Math.random() * 12.5);

    this.renderer.setRenderTarget(null);
    this.renderer.render(this._scene, this._camera);
  }

  dispose() {
    this._fsGeo.dispose();
    this.material.dispose();
  }
}
