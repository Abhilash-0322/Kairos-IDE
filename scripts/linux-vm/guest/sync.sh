#!/bin/bash
# Fresh clone of main at the run's commit from the bundle vm.mjs copied in.
source ~/kvm-harness/guest/common.sh
rm -rf "$REPO"
# The minimal cloud image has no git, and toolchain (which installs the rest) needs the clone first.
if ! command -v git >/dev/null; then
  check apt-git sudo bash -c "export DEBIAN_FRONTEND=noninteractive; apt-get update -q && apt-get install -y -q --no-install-recommends git ca-certificates && apt-get clean" || finish
fi
# The bundle holds refs/remotes/origin/main, which git clone skips (it copies only refs/heads), so fetch every ref.
check clone bash -c 'git init --quiet "$1" && git -C "$1" fetch --quiet /tmp/kairos.bundle "+refs/*:refs/bundle/*"' _ "$REPO" || finish
check checkout git -C "$REPO" -c advice.detachedHead=false checkout --detach "$KVM_SHA" || finish
check head test "$(git -C "$REPO" rev-parse HEAD)" = "$KVM_SHA"
rm -f /tmp/kairos.bundle
git -C "$REPO" log -1 --format='%H %cI %s' | tee "$OUT/commit.txt"
finish
