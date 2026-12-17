#!/bin/bash
# The product's own install path on Linux: the CLI installer a user runs.
# Phase 0 ships it for macOS only (install-cli.mjs refuses other platforms;
# systemd user units are outline item P.5), so today this step is expected to
# fail and file a finding. The units step installs a harness stand-in instead.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
check install-cli node scripts/install-cli.mjs --commit "$KVM_SHA" --bin-dir "$HOME/.local/bin"
check kairos-services node scripts/kairos-services.mjs --help
finish
