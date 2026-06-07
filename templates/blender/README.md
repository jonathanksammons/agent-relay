# Blender template

Automate scripted checks via `blender --background --python <script>` (scene integrity, object
counts, export validity). Defer visual quality, deformation/shading, and animation aesthetics as
`DeferredAuditItem`s with exact manual steps and the relevant .blend paths.

```yaml
verifiers:
  - id: scene-checks
    command: blender
    args: ["--background", "scene.blend", "--python", "tools/checks.py"]
    kind: custom
    required: true
    timeoutSeconds: 600
```
