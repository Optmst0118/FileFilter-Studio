#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
NATIVE="$ROOT/native/filefilter-core"
TARGET="$NATIVE/target"

if ! command -v "${CARGO:-cargo}" >/dev/null && [[ -x "$HOME/.local/share/filefilter-rust/cargo/bin/cargo" ]]; then
  export CARGO_HOME="$HOME/.local/share/filefilter-rust/cargo"
  export RUSTUP_HOME="$HOME/.local/share/filefilter-rust/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
if [[ "$(uname -s)" == Darwin ]]; then
  export DYLD_FALLBACK_LIBRARY_PATH="$(rustc --print sysroot)/lib${DYLD_FALLBACK_LIBRARY_PATH:+:$DYLD_FALLBACK_LIBRARY_PATH}"
fi
"${CARGO:-cargo}" build --release --locked --manifest-path "$NATIVE/Cargo.toml" --target-dir "$TARGET"
install -m 755 "$TARGET/release/libfilefilter_core.dylib" "$TARGET/release/filefilter-core.node"
