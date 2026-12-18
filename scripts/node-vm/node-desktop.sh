#!/bin/zsh
# KAI-191: on a node, gives a Lima VM a desktop that Kairos can show (guest-desktop.sh). Run it as a job:
#   node-desktop.sh start <vm> [geometry]   start the VM, install the desktop once, print where it is
#   node-desktop.sh stop <vm>               stop the VM and give its memory back
# Needs limactl on PATH and guest-desktop.sh beside it. One VM at a time uses port 5901 on this node's
# loopback. The VNC password is made here, kept in a file only this account can read, and never printed.
set -eu
action=${1:-}; vm=${2:-}; geometry=${3:-1440x900}
[[ "$vm" =~ '^[A-Za-z0-9][A-Za-z0-9._-]*$' ]] || { sed -n 2,8p "$0"; exit 2; }
port=5901; screens=$HOME/.kairos-node/screens; here=${0:A:h}
case "$action" in
  start)
    mkdir -p -m 700 $HOME/.kairos-node $screens
    if [ ! -s $screens/$port.password ]; then
      (umask 077; LC_ALL=C tr -dc 'a-km-np-z2-9' </dev/urandom | head -c 8 > $screens/$port.password || true)
    fi
    [ "$(limactl list --format '{{.Status}}' $vm)" = Running ] || limactl start --tty=false --timeout 10m $vm
    limactl copy $here/guest-desktop.sh $vm:/tmp/guest-desktop.sh
    { cat $screens/$port.password; echo; } | limactl shell --workdir / $vm sh /tmp/guest-desktop.sh $geometry ||
      { rc=$?; echo "setting up the desktop inside $vm failed (exit $rc)"; exit $rc; }
    for i in {1..30}; do [ "$( (sleep 1) | nc -w 2 127.0.0.1 $port 2>/dev/null | head -c 4)" = 'RFB ' ] && break; sleep 1; done
    [ "$( (sleep 1) | nc -w 2 127.0.0.1 $port 2>/dev/null | head -c 4)" = 'RFB ' ] || { echo "the desktop does not answer on port $port"; exit 1; }
    print -r -- "$vm desktop" > $screens/$port
    echo "desktop of $vm is on this node's port $port; the password is in $screens/$port.password" ;;
  stop) rm -f $screens/$port; limactl stop $vm ;;
  *) sed -n 2,8p "$0"; exit 2 ;;
esac
