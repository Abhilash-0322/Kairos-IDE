#!/usr/bin/env bash
# Temporary (KAI-290): cold desktop builds with and without debug info for dependencies.
set -euo pipefail
M=apps/desktop/src-tauri/Cargo.toml
cargo fetch --locked --manifest-path $M
export CARGO_NET_OFFLINE=true
echo "| Order | Variant | cargo build s | cargo test --no-run s (after) | rebuild after touch s | target MiB | deps MiB |" >> "$GITHUB_STEP_SUMMARY"
echo "|---|---|---|---|---|---|---|" >> "$GITHUB_STEP_SUMMARY"
for v in $ORDER; do
  export CARGO_TARGET_DIR="$RUNNER_TEMP/target-$v"
  args=(--locked --manifest-path $M)
  if [ "$v" = off ]; then args+=(--config 'profile.dev.package."*".debug=false'); fi
  t0=$(date +%s); cargo build "${args[@]}"
  t1=$(date +%s); cargo test --no-run "${args[@]}"
  t2=$(date +%s); touch apps/desktop/src-tauri/src/lib.rs; cargo build "${args[@]}"
  t3=$(date +%s)
  size=$(du -sm "$CARGO_TARGET_DIR" | cut -f1); deps=$(du -sm "$CARGO_TARGET_DIR/debug/deps" | cut -f1)
  row="| $ORDER | $v | $((t1-t0)) | $((t2-t1)) | $((t3-t2)) | $size | $deps |"
  echo "$row"; echo "$row" >> "$GITHUB_STEP_SUMMARY"
  rm -rf "$CARGO_TARGET_DIR"
done
