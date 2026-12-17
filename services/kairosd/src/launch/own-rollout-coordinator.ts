// EVIDENCE-ONLY PROPOSAL. The caller supplies LaunchRuntime's existing serialized queue.
import type { OwnIdentityResult, OwnRuntimeKey } from "./own-rollout-identity.js";
type Edge = "attached" | "first_output" | "explicit_resume";
interface State { key: OwnRuntimeKey; seen: Map<Edge, Promise<OwnIdentityResult>>; bound: boolean; ended: boolean }
const generation = (k: OwnRuntimeKey) => `${k.session_id}:${k.runtime_epoch}:${k.runtime_id}`;
const epoch = (k: { session_id: string; runtime_epoch: number }) => `${k.session_id}:${k.runtime_epoch}`;
const unknown = (): OwnIdentityResult => ({ bound: false, unknown: true });
interface CoordinatorOptions { enqueue(work: () => Promise<OwnIdentityResult>): Promise<OwnIdentityResult>; probe(key: OwnRuntimeKey): Promise<OwnIdentityResult> }
export class OwnRolloutIdentityCoordinator {
  readonly #states = new Map<string, State>();
  readonly #current = new Map<string, OwnRuntimeKey>();
  readonly #pendingOutput = new Set<string>();
  readonly #ended = new Set<string>();
  readonly #options: CoordinatorOptions;
  constructor(options: CoordinatorOptions) { this.#options = options; }
  register(key: OwnRuntimeKey): void {
    const old = this.#current.get(key.session_id);
    if (old && (old.runtime_epoch > key.runtime_epoch || (old.runtime_epoch === key.runtime_epoch && old.runtime_id !== key.runtime_id))) return;
    if (old && generation(old) !== generation(key)) {
      this.#states.delete(generation(old));
      this.#pendingOutput.delete(epoch(old));
      this.#ended.delete(epoch(old));
    }
    this.#current.set(key.session_id, key);
    if (!this.#states.has(generation(key))) this.#states.set(generation(key), { key, seen: new Map(), bound: false, ended: this.#ended.has(epoch(key)) });
    if (this.#pendingOutput.delete(epoch(key))) void this.schedule(key, "first_output");
  }
  schedule(key: OwnRuntimeKey, edge: Edge): Promise<OwnIdentityResult> {
    this.register(key);
    const current = this.#current.get(key.session_id);
    if (!current || generation(current) !== generation(key)) return Promise.resolve({ bound: false, stale: true });
    const state = this.#states.get(generation(key))!;
    if (state.bound) return Promise.resolve({ bound: true, already_recorded: true });
    if (state.ended && edge !== "explicit_resume") return Promise.resolve(unknown());
    const previous = state.seen.get(edge);
    if (previous) return previous;
    // Mark the edge synchronously before queueing; bursts of output and duplicate resumes join.
    let finish!: (result: OwnIdentityResult) => void;
    const shared = new Promise<OwnIdentityResult>((resolve) => { finish = resolve; });
    state.seen.set(edge, shared);
    try {
      void this.#options.enqueue(async () => {
        // Output may queue behind work that ends or supersedes this runtime. Scheduling-time
        // checks alone cannot reject a same-generation end before this callback drains.
        const current = this.#current.get(key.session_id);
        if (!current || generation(current) !== generation(key) || this.#states.get(generation(key)) !== state) {
          return { bound: false, stale: true };
        }
        if ((state.ended || this.#ended.has(epoch(key))) && edge !== "explicit_resume") return unknown();
        return this.#options.probe(key);
      }).then((result) => {
        if (result.bound && this.#states.get(generation(key)) === state) state.bound = true;
        finish(result);
      }, () => finish(unknown()));
    } catch { finish(unknown()); }
    return shared;
  }
  output(key: { session_id: string; runtime_epoch: number }): void {
    if (this.#ended.has(epoch(key))) return;
    const current = this.#current.get(key.session_id);
    if (current?.runtime_epoch === key.runtime_epoch) { void this.schedule(current, "first_output"); return; }
    if (!current || current.runtime_epoch < key.runtime_epoch) this.#pendingOutput.add(epoch(key));
  }
  end(key: { session_id: string; runtime_epoch: number }): void {
    this.#ended.add(epoch(key)); this.#pendingOutput.delete(epoch(key));
    const current = this.#current.get(key.session_id);
    if (current?.runtime_epoch === key.runtime_epoch) this.#states.get(generation(current))!.ended = true;
  }
}
