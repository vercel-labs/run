---
'run': patch
---

Add per-invocation `reserveWorkers` to leave worker and dynamic memory headroom for other callers when admitting lower-priority work.

Count initialized workers once against available memory, track pending worker allocations until sandbox initialization, and report when requested headroom causes an admission refusal.
