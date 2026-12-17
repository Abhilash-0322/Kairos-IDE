// Reporting to the Rust harness. Lines go out in order through one promise
// chain, because concurrent IPC requests may complete out of order.
const invoke = (cmd, args) => globalThis.__TAURI_INTERNALS__.invoke(cmd, args);
let chain = Promise.resolve();

export function say(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  chain = chain.then(() => invoke("harness_line", { text })).catch(() => {});
  return chain;
}

export async function done(code) {
  await chain;
  await invoke("harness_done", { code });
}
