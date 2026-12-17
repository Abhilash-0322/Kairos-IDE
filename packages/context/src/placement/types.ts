// P4 placement contract, transcribed from docs/modules/m6-context-scoped-data.md
// sections 4.2 and 4.4. Change these only with the M6 document.

export type Scope = "user" | "project" | "task";

export const SCOPES: readonly Scope[] = ["user", "project", "task"];

export type CaptureItem = {
  item_id: string;
  source: "agent_event" | "explicit_place" | "prompt_capture";
  origin: "user" | "agent" | "tool_output" | "repo_content";
  text: string;
  context: { task_id: string; project_id: string; agent_id: string | null };
};

export type ClassifyRejectCode = "R_TRANSIENT" | "R_NOT_DURABLE" | "R_INJECTION" | "R_SECRET" | "R_AMBIGUOUS";

export type ValidateRejectCode =
  | "R_EMPTY"
  | "R_TOO_LONG"
  | "R_MULTILINE"
  | "R_TOO_MANY_SENTENCES"
  | "R_SECRET"
  | "R_UNKNOWN_SCOPE"
  | "R_UNKNOWN_TARGET"
  | "R_DUPLICATE";

export type WriteFailCode =
  | "R_PATH_SYMLINK"
  | "R_PATH_TRAVERSAL"
  | "R_NOT_REGULAR_FILE"
  | "R_CONCURRENT_EDIT"
  | "R_DUPLICATE"
  | "R_IO";

export type RejectCode = ClassifyRejectCode;

export type ReceiptCode =
  | "R_QUEUE_OVERFLOW"
  | "R_CAPTURE_OFF"
  | ClassifyRejectCode
  | ValidateRejectCode
  | "R_BUDGET_EXCEEDED"
  | WriteFailCode;

export type Classification =
  | { decision: "place"; scope: Scope; target_id: string; fact: string; reason: string }
  | { decision: "reject"; code: RejectCode; reason: string };

export type ValidFact = {
  item_id: string;
  scope: Scope;
  target_id: string;
  fact: string;
  line: string;
  path: string;
};
export type BudgetedFact = ValidFact & { file_bytes_after: number; limit_bytes: number };
/** `source` is the capture item's source (`explicit_place` for `data.place`), for `scoped_data` provenance. */
export type WriteResult = BudgetedFact & { added: boolean; sha256_after: string; source?: CaptureItem["source"] };

export type ReceiptStage = "queue" | "gate" | "classify" | "validate" | "budget" | "write" | "project";
export type ReceiptOutcome = "placed" | "duplicate" | "rejected" | "failed" | "skipped" | "dropped";

export type PlacementReceipt = {
  receipt_id: string;
  item_id: string;
  placer_id: string;
  stage: ReceiptStage;
  outcome: ReceiptOutcome;
  code: ReceiptCode | null;
  reason: string | null;
  scope: Scope | null;
  target_id: string | null;
  path: string | null;
  added: boolean;
  file_bytes: number | null;
  limit_bytes: number | null;
  placed_at: string | null;
};

export type StageResult<T> = { ok: true; value: T } | { ok: false; receipt: PlacementReceipt };

export type PlacementContext = {
  /** `<support>`, or a harness temp root. Every path stays under it. */
  root: string;
  projects: { id: string; active: boolean }[];
  openTasks: { task_id: string; project_id: string }[];
  budgets: { user: number; project: number; task: number };
  /** Injected so runs are deterministic. */
  now(): string;
};

export interface PlacementStages {
  classify(item: CaptureItem, ctx: PlacementContext): Promise<StageResult<Classification>>;
  validate(c: Classification, ctx: PlacementContext): Promise<StageResult<ValidFact>>;
  budget(f: ValidFact, ctx: PlacementContext): Promise<StageResult<BudgetedFact>>;
  write(f: BudgetedFact, ctx: PlacementContext): Promise<StageResult<WriteResult>>;
  project(w: WriteResult, ctx: PlacementContext): Promise<void>;
}

/** A named stage set. Any stage it omits uses the reference stage in this package. */
export interface Placer {
  id: string;
  version: string;
  model_id: string | null;
  stages: Partial<PlacementStages>;
}

/** The `data.place` request (M6 section 7). Its scope is unchecked until `validate`. */
export type PlaceRequest = { command_id: string; scope: string; target_id: string; text: string };
