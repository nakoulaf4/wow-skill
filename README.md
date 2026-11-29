# wow-skill

Reusable AI Agent Skill for building original, Awwwards-level cinematic 3D WebGL experiences (**Three.js r170+ / WebGL2**, GLSL shaders, FPS-independent scroll/camera physics, multi-scene shader transitions, GPGPU particles, MSDF/synchronized UI, and interactive Web Audio) at 60 FPS — with complete procedural fallbacks when no external 3D/audio assets are provided.

## Structure

```text
skills/
└── cinematic-3d-webgl/
    ├── SKILL.md                          # Core workflow, anti-slop guardrails & DoD checklist
    ├── references/
    │   ├── architecture-and-scroll.md    # Renderer, UBO, GPU pre-upload, scroll & camera math
    │   ├── shaders-and-postprocessing.md # GLSL utilities, refraction, BatchedMesh, MRT GPGPU, LUT
    │   ├── webgl-ui-and-audio.md         # Orthographic WebGL MSDF HUD, hybrid DOM & Web Audio
    │   └── assets-and-performance.md     # Draco/KTX2/EXR pipeline, procedural fallback & resilience
    └── templates/
        └── core-engine-blueprint/
            ├── Experience.js             # Multi-scene WebGL2 orchestrator + adaptive DPR + context recovery
            ├── ScrollCameraRig.js        # Double-stage FPS-independent scroll + orthonormal camera rig
            ├── PostProcessingPipeline.js # Fullscreen single-triangle compositor + CA wipe + ACES grading
            └── AudioController.js        # Gesture-unlocked Web Audio + procedural synth fallback
```

## Usage

Copy `skills/cinematic-3d-webgl/` into your agent's skills directory (e.g. `.agents/skills/`, `.claude/skills/`, `.gemini/skills/`, or global skills folder), or reference `skills/cinematic-3d-webgl/SKILL.md` directly in your project instructions.
