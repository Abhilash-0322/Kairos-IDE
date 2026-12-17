#!/bin/bash
# CLI smoke against the installed services: create a project and a task, launch
# a generic PTY agent (a ticking shell loop), attach and detach, reattach, kill
# an interactive UI client, restart the coordinator, and check the agent's
# process and output survived each step.
source ~/kvm-harness/guest/common.sh
cd "$HOME" || exit 1
mapfile -t CLI_ARGS < <(jq -r '.[]?' ~/.cache/kairos/cli-args.json 2>/dev/null)
# k: kairos with the harness endpoint flags, placed before any `--` so they never reach the agent's argv.
k() {
  local head=() tail=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do head+=("$1"); shift; done
  tail=("$@")
  kairos "${head[@]}" "${CLI_ARGS[@]}" "${tail[@]}"
}
id_of() { jq -r "[.. | objects | .$1? // empty | strings][0] // empty" "$OUT/$2.log"; }
last_tick() { grep -ao 'tick [0-9]*' "$1" | tail -n 1 | awk '{print $2}'; }
# attach_for <seconds> <name> [flags]: a TTY client via script(1), killed after <seconds>.
attach_for() {
  local seconds="$1" name="$2"; shift 2
  timeout -s KILL "$seconds" script -qfec "kairos session attach $SESSION $* ${CLI_ARGS[*]}" /dev/null > "$OUT/$name.txt" 2>&1
  echo "$name: last tick $(last_tick "$OUT/$name.txt")"
  [ -n "$(last_tick "$OUT/$name.txt")" ]
}
agent_pid() { pgrep -f 'KVM_SMOKE_[T]ICK' | head -n 1; }

check project-create k project create --name "KVM smoke $KVM_RUN" --json || finish
PROJECT=$(id_of project_id project-create)
check task-create k task create --project "$PROJECT" --title "KVM smoke $KVM_RUN" --json || finish
TASK=$(id_of task_id task-create)
check session-create k session create --task "$TASK" --provider generic --json -- bash -c 'KVM_SMOKE_TICK=1; i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 1; done' || finish
SESSION=$(id_of session_id session-create)
echo "project $PROJECT task $TASK session $SESSION" | tee "$OUT/ids.txt"
sleep 3
PID0=$(agent_pid)
check attach-detach attach_for 5 attach1 --read-only
sleep 3
check reattach attach_for 5 attach2 --read-only
check ticks-advance test "$(last_tick "$OUT/attach2.txt")" -gt "$(last_tick "$OUT/attach1.txt")"

# Kill the UI: an interactive attach client dies with SIGKILL mid-session.
script -qfec "kairos session attach $SESSION ${CLI_ARGS[*]}" /dev/null > "$OUT/ui-client.txt" 2>&1 &
UI=$!
sleep 4
kill -KILL "$UI" 2>/dev/null; pkill -KILL -f "session attach $SESSION" 2>/dev/null
sleep 2
check survives-ui-kill attach_for 5 attach3 --read-only
check same-agent-after-ui-kill test "$(agent_pid)" = "$PID0"

# Restart the coordinator: the PTY host owns the agent, so it keeps running.
check restart-kairosd systemctl --user restart kairosd.service
for _ in $(seq 1 40); do k session list --json > /dev/null 2>&1 && break; sleep 0.5; done
check survives-coordinator-restart attach_for 5 attach4 --read-only
check same-agent-after-restart test "$(agent_pid)" = "$PID0"
check ticks-advance-after-restart test "$(last_tick "$OUT/attach4.txt")" -gt "$(last_tick "$OUT/attach3.txt")"
k session list --json > "$OUT/session-list.json" 2>&1

check terminate k session terminate "$SESSION" --json
sleep 2
check agent-gone bash -c "! pgrep -f KVM_SMOKE_[T]ICK"
k task status "$TASK" cancelled --json > "$OUT/task-cancel.log" 2>&1
finish
