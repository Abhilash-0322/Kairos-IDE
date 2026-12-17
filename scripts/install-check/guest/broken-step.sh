# A copy of the repository with a damaged lockfile: pnpm really fails, and install.sh must report it.
set -eu
rm -rf /tmp/broken
git clone -q ~/kairos /tmp/broken
cd /tmp/broken
printf '\n  : damaged on purpose by install-check\n' >> pnpm-lock.yaml
# No real GitHub: a stand-in that records every call.
printf '#!/bin/sh\necho "$@" >> /tmp/gh-calls\n' > /tmp/fake-gh
chmod +x /tmp/fake-gh
code=0
KAIROS_GH=/tmp/fake-gh KAIROS_REPORT_DRY_RUN=1 bash scripts/install.sh --only packages --yes > /tmp/out 2>&1 || code=$?
cat /tmp/out
expect() { grep -Eq "$2" /tmp/out && echo "ok: $1" || { echo "NOT OK: $1"; exit 1; }; }
[ "$code" -ne 0 ] && echo "ok: install.sh failed with exit $code"
expect "names the failed step" '^FAILED: step "packages"'
expect "prints the log path" '^Log: /.+-packages\.log$'
expect "writes an issue title" '^Title: .+'
sed -n '/^Title:/,$p' /tmp/out > /tmp/report
grep -q '^Title: Install step packages failed' /tmp/report && echo "ok: the issue names the stage"
grep -qi 'lockfile\|pnpm' /tmp/report && echo "ok: the issue carries the error"
if grep -q "/home/$(id -un)" /tmp/report; then echo "NOT OK: the issue shows the home folder"; exit 1; fi
if grep -q 'issue create' /tmp/gh-calls 2>/dev/null; then echo "NOT OK: a dry run called gh issue create"; exit 1; fi
echo "ok: nothing was filed"
