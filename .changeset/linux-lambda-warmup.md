---
'run': minor
---

Add a built-in Linux jail for AWS Lambda and hosts without usable Bubblewrap.
Set `RUN_REQUIRE_BWRAP=1` to require namespace isolation. Add optional
`warmup()` with cache status, cancellation and timeouts, Lambda-aware standby
limits, and worker startup diagnostics.
