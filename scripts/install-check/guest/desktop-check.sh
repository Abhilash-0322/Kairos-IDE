set -eu
cd ~/kairos/apps/desktop/src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
CARGO_TARGET_DIR="$HOME/kairos/target/desktop" CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo check --locked
