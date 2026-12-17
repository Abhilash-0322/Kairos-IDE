set -eu
cd ~/kairos
bash scripts/install.sh --only build --yes
test -s apps/remote-web/dist/index.html
test -s services/kairosd/dist/main.js
