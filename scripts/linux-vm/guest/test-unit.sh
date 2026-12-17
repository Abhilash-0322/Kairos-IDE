#!/bin/bash
# The repository's whole test suite, with the release PTY host wired in so the
# kairosd host tests and the M4-C5/C9 flood row run instead of skipping.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
export KAIROS_KSP_FLOOD=1
# As a developer runs it: no CARGO_TARGET_DIR (the harness shares one for its own builds only).
unset CARGO_TARGET_DIR
check pnpm-test pnpm run test
grep -E "^(not ok|# (pass|fail|skipped|cancelled|todo) )|run-tests:" "$OUT/pnpm-test.log" | tail -n 200 > "$OUT/summary.txt"
finish
