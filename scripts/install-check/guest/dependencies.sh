# The bare system must fail the doctor first, or this step would prove nothing.
set -u
cd ~/kairos || exit 1
for tool in node pnpm rustc cc git; do
  if command -v "$tool" >/dev/null; then echo "The base image already has $tool; this check is void."; exit 1; fi
done
bash scripts/install.sh --only dependencies --yes --skip-app || exit 1
sudo rm -rf /var/cache/apt/archives /var/lib/apt/lists /var/cache/libdnf5
echo "--- run again: nothing left to install"
bash scripts/install.sh --only dependencies --yes --skip-app | tee /tmp/again.log
! grep -q "To install what is missing" /tmp/again.log
