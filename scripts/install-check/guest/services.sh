# Runs as the lingering user of a container that booted systemd.
set -eu
cd ~/kairos
bash scripts/install.sh --only services --yes
systemctl --user --no-pager status kairosd.service | head -n 12
kairos="$HOME/.local/bin/kairos"
cd ~
"$kairos" session list --json
field() { ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => {
    const find = (value) => value && typeof value === "object" ? value[process.argv[1]] ?? Object.values(value).map(find).find(Boolean) : undefined;
    console.log(find(JSON.parse(text)) ?? "");
  });' "$1"; }
project=$("$kairos" project create --name "Install check" --json | field project_id)
task=$("$kairos" task create --project "$project" --title "Install check" --json | field task_id)
mkdir -p ~/work
rm -f "$HOME/work/proof" # an earlier run may have left one
"$kairos" session create --task "$task" --provider generic -- /bin/sh -c 'echo $$ > "$HOME/work/agent.pid"; echo started > "$HOME/work/proof"; sleep 600' || { tail -n 40 ~/.local/share/kairos/logs/* 2>/dev/null; exit 1; }
for _ in $(seq 1 60); do [ -s ~/work/proof ] && break; sleep 0.5; done
echo "terminal says: $(cat ~/work/proof)"
systemctl --user is-active kairosd.service kairos-pty.service
echo "--- one agent killed for memory must not stop the others"
for unit in kairosd.service kairos-pty.service; do
  policy=$(systemctl --user show -p OOMPolicy "$unit"); echo "$unit $policy"
  [ "$policy" = OOMPolicy=continue ]
done
echo "--- kairosd stops retrying after an error a retry cannot fix"
limits=$(systemctl --user show -p StartLimitBurst -p RestartPreventExitStatus kairosd.service); echo "$limits"
echo "$limits" | grep -qx 'StartLimitBurst=5'
echo "$limits" | grep -qx 'RestartPreventExitStatus=20 21 22'
echo "--- the service comes back after a crash, and the terminal host and its terminal never stopped"
host=$(systemctl --user show -p MainPID --value kairos-pty.service); agent=$(cat ~/work/agent.pid)
[ "$host" != 0 ]; kill -0 "$agent"
old=$(systemctl --user show -p MainPID --value kairosd.service)
kill -KILL "$old"
for _ in $(seq 1 60); do "$kairos" session list --json >/dev/null 2>&1 && break; sleep 0.5; done
"$kairos" session list
new=$(systemctl --user show -p MainPID --value kairosd.service)
echo "kairosd $old is now $new"
[ "$new" != 0 ]
[ "$old" != "$new" ]
now=$(systemctl --user show -p MainPID --value kairos-pty.service); echo "kairos-pty $host is now $now; the terminal's process is $agent"
[ "$host" = "$now" ]
kill -0 "$agent"
echo "--- the command docs/install.md gives for starting the services again"
"$(dirname "$(readlink ~/.local/bin/kairos)")/kairos-services" ensure
