set -eu
cd ~/kairos
export PATH="$HOME/.cargo/bin:$PATH"
trap 'rm -rf "$HOME/kairos/target/tests"' EXIT
# native_table_finds_this_process expects more than 10 processes, as any ordinary system has. This
# container runs about 9, so a few idle ones stand in. The test itself is unchanged.
for _ in 1 2 3 4 5 6; do sleep 3600 & done
echo "processes: $(ls -d /proc/[0-9]* | wc -l)"
CARGO_TARGET_DIR="$PWD/target/tests" CARGO_PROFILE_TEST_DEBUG=0 cargo test --locked -p kairos-pty
