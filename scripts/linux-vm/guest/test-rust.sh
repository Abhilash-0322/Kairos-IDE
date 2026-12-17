#!/bin/bash
# The Rust PTY host's own tests.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
check cargo-test cargo test --locked -p kairos-pty
finish
