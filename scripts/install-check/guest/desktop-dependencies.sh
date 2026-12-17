set -eu
cd ~/kairos
bash scripts/install.sh --only dependencies --yes
sudo rm -rf /var/cache/apt/archives /var/lib/apt/lists /var/cache/libdnf5
