#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
NATIVE="$ROOT/native/filefilter-core"
TARGET="$NATIVE/target"

"${CARGO:-cargo}" build --release --locked --manifest-path "$NATIVE/Cargo.toml" --target-dir "$TARGET"
install -m 755 "$TARGET/release/libfilefilter_core.dylib" "$TARGET/release/filefilter-core.node"
