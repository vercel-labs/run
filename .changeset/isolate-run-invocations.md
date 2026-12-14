---
'run': patch
---

Validate worker messages per invocation and scope host function interrupts to the call that raised them, including during nested `run()` calls.

Set `requireContinuationContext` on `createRunner()` to require a non-empty context on every run. For single-use signed continuations, pass `createSignedContinuationCodec()` a `consumeNonce` callback that atomically records each nonce. This mode also requires a non-empty context.
