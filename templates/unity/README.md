# Unity template

Automate what is deterministic (compilation via Unity batchmode, EditMode/PlayMode tests).
Defer subjective checks — gameplay feel, visible jitter, camera feel, scene appearance — as
`DeferredAuditItem`s with exact manual steps and the relevant scene/prefab paths.

Example verifier (adjust the Unity path/project):

```yaml
verifiers:
  - id: editmode-tests
    command: Unity
    args: ["-batchmode", "-runTests", "-testPlatform", "EditMode", "-projectPath", "."]
    kind: unit_test
    required: true
    timeoutSeconds: 1200
```
