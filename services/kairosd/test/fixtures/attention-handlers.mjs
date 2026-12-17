// TEST ONLY. A storage handler module for the M20 attention suites (KAI-042, outline 1.9). The
// storage workers import it by file URL beside @kairos/domain's own module. Each handler runs
// one of M8's or M20's domain handlers through a wrapped transaction handle:
//   test.at     tx.now() fixed at a simulated time (M20 section 3.4 rule 4's 10 s debounce).
//   test.fault  a write that throws at one M20 section 5 step, after doing that step's write, so
//               the transaction aborts there exactly as a crash before commit does (M20-C1).
import { handlers as domain } from "@kairos/domain";

/** Every DomainTx member, delegated to the real handle; `overrides` replace some. */
function wrap(tx, overrides) {
  const base = {
    now: () => tx.now(),
    newId: () => tx.newId(),
    get commandMeta() {
      return tx.commandMeta;
    },
    run: (sql, ...params) => tx.run(sql, ...params),
    get: (sql, ...params) => tx.get(sql, ...params),
    all: (sql, ...params) => tx.all(sql, ...params),
    expectRevision: (table, id) => tx.expectRevision(table, id),
    appendEvent: (type, aggregate, payload, options) => tx.appendEvent(type, aggregate, payload, options),
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(overrides));
}

const run = (name, tx, args) => {
  const handler = domain[name];
  if (handler === undefined) throw new Error(`no domain handler ${name}`);
  return handler(tx, args);
};

export class InjectedCrash extends Error {}

/** M20 section 5's six steps, each matched by the write that performs it. */
export const STEPS = ["observation", "state", "status_event", "resolve", "raise", "receipt"];
const writeMatches = {
  observation: { sql: /^\s*INSERT INTO observations/ },
  state: { sql: /^\s*UPDATE sessions SET state/ },
  status_event: { event: "session.state_changed" },
  resolve: { event: "attention.resolved" },
  raise: { sql: /^\s*INSERT INTO attention/ },
};

export const handlers = {
  "test.at": (tx, { at, name, args }) => run(name, wrap(tx, { now: () => at }), args),

  "test.fault": (tx, { step, name, args }) => {
    if (step === "receipt") {
      // The receipt is the worker's last write: a result it cannot serialize fails that write.
      const result = run(name, tx, args);
      return { result, unserializable: 1n };
    }
    const match = writeMatches[step];
    if (match === undefined) throw new Error(`unknown step ${step}`);
    let hit = false;
    const faulty = wrap(tx, {
      run: (sql, ...params) => {
        const out = tx.run(sql, ...params);
        if (match.sql?.test(sql)) {
          hit = true;
          throw new InjectedCrash(`crash after ${step}`);
        }
        return out;
      },
      appendEvent: (type, aggregate, payload, options) => {
        const seq = tx.appendEvent(type, aggregate, payload, options);
        if (match.event === type) {
          hit = true;
          throw new InjectedCrash(`crash after ${step}`);
        }
        return seq;
      },
    });
    run(name, faulty, args);
    if (!hit) throw new Error(`step ${step} never ran in ${name}`);
    return null;
  },
};

export const queries = {
  "test.foreign_key_check": (db) => db.all("SELECT * FROM pragma_foreign_key_check"),
};
