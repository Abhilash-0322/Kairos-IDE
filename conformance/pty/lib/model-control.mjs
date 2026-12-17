// Test side of the fake model's control socket. Each fake-model process
// connects on start; commands go to the newest one.
import { createServer } from "node:net";
import { join } from "node:path";
import { shortDir } from "./harness.mjs";

// Controls not yet closed. A control left open by a failed after() hook used to keep
// the test process alive forever (ci:local on 8bc77d1 hung 2 h 16 min holding only
// control.sock). The server and its sockets are unref'd, so they never hold the process,
// and exit names any control that was never closed.
const open = new Set();
process.once("exit", () => {
  for (const path of open) {
    process.stderr.write(`model-control: ${path} was never closed; a suite's after() hook failed before control.close()\n`);
  }
});

export async function modelControl() {
  const dir = shortDir("kfm");
  const path = process.platform === "win32" ? `\\\\.\\pipe\\kfm-${process.pid}-${Date.now()}` : join(dir, "control.sock");
  const models = [];
  const sticky = {};
  let nextId = 1;
  const waiters = new Map();
  const connectWaiters = [];
  const server = createServer((socket) => {
    socket.unref();
    const entry = { socket, pid: null, buffered: "" };
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      entry.buffered += chunk;
      let newline;
      while ((newline = entry.buffered.indexOf("\n")) >= 0) {
        const message = JSON.parse(entry.buffered.slice(0, newline));
        entry.buffered = entry.buffered.slice(newline + 1);
        if (message.hello) {
          entry.pid = message.hello;
          models.push(entry);
          // The fake model waits for this before it serves the host.
          socket.write(`${JSON.stringify({ set: sticky, id: 0 })}\n`);
          for (const resolve of connectWaiters.splice(0)) {
            resolve(entry);
          }
        } else if (waiters.has(message.reply)) {
          waiters.get(message.reply)(message);
          waiters.delete(message.reply);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(path, resolve));
  server.unref();
  open.add(path);
  const current = () => models[models.length - 1];
  return {
    path,
    get count() {
      return models.length;
    },
    get pid() {
      return current()?.pid ?? null;
    },
    waitConnected(count = 1, timeoutMs = 10_000) {
      if (models.length >= count) {
        return Promise.resolve(current());
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fake model #${count} did not connect within ${timeoutMs} ms`)), timeoutMs);
        const check = () => {
          if (models.length >= count) {
            clearTimeout(timer);
            resolve(current());
          } else {
            connectWaiters.push(check);
          }
        };
        check();
      });
    },
    command(command, timeoutMs = 5_000) {
      const entry = current();
      if (!entry) {
        return Promise.reject(new Error("no fake model connected"));
      }
      const id = nextId++;
      entry.socket.write(`${JSON.stringify({ ...command, id })}\n`);
      if (command.crash) {
        return Promise.resolve(null);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("fake model control timed out")), timeoutMs);
        waiters.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    state() {
      return this.command({});
    },
    set(values) {
      return this.command({ set: values });
    },
    /** Settings every later fake model also starts with. */
    sticky(values) {
      Object.assign(sticky, values);
      return this.command({ set: values });
    },
    crash() {
      return this.command({ crash: true });
    },
    close() {
      for (const entry of models) {
        entry.socket.destroy();
      }
      server.close();
      open.delete(path);
    },
  };
}
