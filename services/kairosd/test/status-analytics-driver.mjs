// Source fragment for the ONE launch-owned combined native workflow. This helper does not
// start a daemon, a host, a provider or a test. Its caller controls actual terminal input and
// supplies the scripted child's own conversation ID (matching any rollout header it wrote).
export function authenticatedStatusDriverSource() {
  return `
import { spawn as kairosStatusSpawn } from 'node:child_process';
import { once as kairosStatusOnce } from 'node:events';
async function reportKairosFixtureStatus(event, threadId) {
  if (!['Stop', 'PreToolUse', 'PermissionRequest'].includes(event)) throw new Error('invalid fixture status event');
  const table = process.argv.find((arg) => arg.startsWith('hooks={'));
  const match = table?.match(/command=("(?:\\\\.|[^"\\\\])*")/);
  if (!match) throw new Error('fixture hook table unavailable');
  let command;
  try { command = JSON.parse(match[1]); } catch { throw new Error('fixture hook encoding invalid'); }
  const child = kairosStatusSpawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: threadId, turn_id: 'analytics-seam' }));
  let result;
  try { result = await kairosStatusOnce(child, 'exit'); } catch { throw new Error('fixture hook child unavailable'); }
  const [code, signal] = result;
  if (code !== 0 || signal !== null) throw new Error('fixture hook child failed');
  return { event, code, signal }; // Static event/exit metadata only. Never return argv/table/token/error text.
}
`;
}
