set -eu
cd ~/kairos
bash scripts/install.sh --only terminal-host --yes
ls -l target/cli-install/*/release/kairos-pty
