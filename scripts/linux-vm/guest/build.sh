#!/bin/bash
# The build a Linux user runs from a fresh clone, plus the release PTY host.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
check pnpm-install pnpm install --frozen-lockfile || finish
check check-pins pnpm run check:pins
check check-toolchain pnpm run check:toolchain
check build pnpm run build || finish
check kairos-pty-release cargo build --release --locked -p kairos-pty || finish
mkdir -p "$(dirname "$KAIROS_PTY_BIN")"
cp "$CARGO_TARGET_DIR/release/kairos-pty" "$KAIROS_PTY_BIN"
# System facts for the committed result (benchmarks/result-schema v1).
KAIROS_LANE=lima-ubuntu-24.04-arm64 node --input-type=module -e "
  const { collectSystemInfo } = await import('$REPO/benchmarks/result-schema/system-info.mjs');
  console.log(JSON.stringify(collectSystemInfo({ suite: 'linux-vm', commit: '$KVM_SHA' }), null, 2));
" > "$OUT/system.json" || finding "system-info failed; no result file can be written"
{ du -sh "$REPO/node_modules" "$CARGO_TARGET_DIR" ~/.local/share/pnpm 2>/dev/null; df -h /; } > "$OUT/sizes.txt"
finish
