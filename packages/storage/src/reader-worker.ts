// The reader worker (M5 section 3.1): one read-only connection for registered queries.
// WAL lets it read while the writer commits.
import { parentPort, workerData } from "node:worker_threads";
import type Database from "better-sqlite3";
import { StorageError, toStorageError } from "./errors.js";
import { openReaderDatabase } from "./open.js";
import type { ReaderRequest, WorkerData, WorkerEvent, WorkerReply } from "./protocol.js";
import type { HandlerModule, Query, QueryDb } from "./writer.js";

const port = parentPort!;
const options = workerData as WorkerData;
const post = (message: WorkerEvent | WorkerReply) => port.postMessage(message);

try {
  const db = openReaderDatabase(options);
  const statements = new Map<string, Database.Statement>();
  const statement = (sql: string) => {
    let s = statements.get(sql);
    if (s === undefined) {
      s = db.prepare(sql);
      statements.set(sql, s);
    }
    return s;
  };
  const queryDb: QueryDb = {
    get: (sql, ...params) => statement(sql).get(...params),
    all: (sql, ...params) => statement(sql).all(...params),
  };
  const queries = new Map<string, Query>();
  for (const specifier of options.handlerModules ?? []) {
    for (const [name, query] of Object.entries(((await import(specifier)) as HandlerModule).queries ?? {})) {
      queries.set(name, query);
    }
  }
  // One transaction for each query, so that all its reads see the same moment: without it, a commit
  // between two of them gives an answer that is half old and half new.
  const answer = (query: Query, params: unknown): unknown => {
    db.exec("BEGIN");
    try {
      return query(queryDb, params);
    } finally {
      db.exec("COMMIT");
    }
  };
  port.on("message", (request: ReaderRequest) => {
    try {
      if (request.call === "close") {
        db.close();
        post({ id: request.id, ok: true, value: null });
        return;
      }
      const query = queries.get(request.name);
      if (query === undefined) {
        throw new StorageError("S_CONSTRAINT", `no query named ${request.name} is registered`);
      }
      post({ id: request.id, ok: true, value: answer(query, request.params) });
    } catch (error) {
      post({ id: request.id, ok: false, error: toStorageError(error).toWire() });
    }
  });
  post({ type: "ready" });
} catch (error) {
  post({ type: "fatal", error: toStorageError(error).toWire() });
}
