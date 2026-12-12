#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Use the same locked artifact as the worker backend. Node is build-time only.
wasm=$(cd ../../packages/run && node --input-type=module -e \
  'import { fileURLToPath } from "node:url"; console.log(fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm")))')
cp "$wasm" quickjs.wasm
CGO_ENABLED=0 GOOS=linux go build -trimpath -o runner .
