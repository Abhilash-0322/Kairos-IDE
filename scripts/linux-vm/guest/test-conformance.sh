#!/bin/bash
# Conformance suites one at a time, each with its own TAP report: PTY (both the
# suite files and the top-level pty-conformance entry), survival, terminal, and
# KSP (the protocol package plus kairosd's KSP host tests with the flood row).
# pnpm run test also runs most of these; here each suite gets its own verdict.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
export KAIROS_KSP_FLOOD=1
tap() { node --test --test-reporter=tap --test-timeout=120000 "$@"; }
check conformance-pty tap conformance/test/pty-conformance.test.mjs conformance/test/pty-footprint.test.mjs
check conformance-survival tap conformance/test/survival/*.test.mjs
check conformance-terminal tap conformance/test/terminal/*.test.mjs
check conformance-ksp bash -c 'cd packages/ksp && node --test --test-reporter=tap --test-timeout=120000 test/*.test.mjs && cd ../../services/kairosd && node --test --test-reporter=tap --test-timeout=120000 test/ksp-host.test.mjs'
for log in "$OUT"/conformance-*.log; do
  echo "$(basename "$log" .log): $(grep -E '^# (pass|fail|skipped|cancelled) ' "$log" | tr '\n' ' ')"
  grep -E '^not ok ' "$log" | head -n 40
done | tee "$OUT/summary.txt"
finish
