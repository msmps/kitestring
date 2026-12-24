---
"@userzero/opencode-kitestring": patch
---

Keep the next prompt on its own chat span when OpenCode delivers request hooks before compaction events. Previously, the prompt could appear on the compaction span instead.
