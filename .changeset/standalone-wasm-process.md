---
'run': major
---

Replace pooled JavaScript workers with one standalone QuickJS Wasm process per invocation. Linux now requires Bubblewrap and user namespaces. Windows and macOS use direct child processes without a Linux jail. Ship the platform executable alongside bundled code. Startup counts toward wall time; IPC frames are capped at 64 MiB.
