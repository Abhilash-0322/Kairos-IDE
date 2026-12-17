#!/bin/bash
# Proves the VM is the expected Ubuntu arm64 guest with a lingering systemd --user manager.
source ~/kvm-harness/guest/common.sh
check os-release grep -q 'VERSION_ID="24.04"' /etc/os-release
check arch test "$(uname -m)" = aarch64
check linger bash -c 'loginctl show-user "$USER" -p Linger | grep -q yes'
check systemd-user bash -c 'state=$(systemctl --user is-system-running --wait); echo "$state"; [ "$state" = running ] || [ "$state" = degraded ]'
cat "$OUT/facts.txt"
finish
