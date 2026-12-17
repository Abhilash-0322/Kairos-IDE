#!/bin/bash
# The desktop app the Linux way: Tauri deb bundle, apt-installed, launched
# headless under Xvfb with WebKitGTK. Needs the installed services (units step).
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
GUI_PACKAGES="libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev xvfb xauth dbus-x11 x11-utils"
check apt-gui sudo bash -c "export DEBIAN_FRONTEND=noninteractive; apt-get install -y -q --no-install-recommends $GUI_PACKAGES && apt-get clean" || finish
check tauri-deb bash -c 'cd apps/desktop && pnpm exec tauri build --bundles deb' || finish
DEB=$(ls -t "$CARGO_TARGET_DIR"/release/bundle/deb/*.deb 2>/dev/null | head -n 1)
check deb-exists test -f "$DEB" || finish
ls -l "$DEB" | tee "$OUT/deb-size.txt"
dpkg-deb --info "$DEB" > "$OUT/deb-info.txt" 2>&1
dpkg-deb --contents "$DEB" > "$OUT/deb-contents.txt" 2>&1
check deb-install sudo apt-get install -y -q "$DEB" || finish
BIN=$(dpkg -L "$(dpkg-deb -f "$DEB" Package)" | grep -E '^/usr/bin/' | head -n 1)
echo "app binary: $BIN" | tee "$OUT/app-binary.txt"

Xvfb :99 -screen 0 1440x900x24 -nolisten tcp > "$OUT/xvfb.log" 2>&1 &
XVFB=$!
sleep 2
export DISPLAY=:99
dbus-run-session -- "$BIN" > "$OUT/app.log" 2>&1 &
APP=$!
sleep 30
check app-alive-30s kill -0 "$APP"
xwininfo -root -tree > "$OUT/windows.txt" 2>&1
check app-window grep -qi kairos "$OUT/windows.txt"
ps -o pid,rss,etime,cmd --ppid "$APP" -p "$APP" > "$OUT/app-ps.txt" 2>&1
pgrep -a WebKit >> "$OUT/app-ps.txt" 2>&1
kill "$APP" 2>/dev/null; sleep 2; kill -KILL "$APP" 2>/dev/null
kill "$XVFB" 2>/dev/null
check services-survive-app-exit systemctl --user is-active kairosd.service kairos-pty.service
finish
