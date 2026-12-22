import { isActionReceipt } from "./action-receipt.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import { type FleetTask, readFleetReply } from "./fleet.ts";
import { count, key, label, only, seatReference } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { readPipeAction } from "./pipe-actions.ts";
import type { ActionReceipt, PipeAction } from "./pipe-actions.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/** The adapter a template asks for to get the one its program's harness profile names (`pipeAdapter`). */
const PROFILE_ADAPTER = "profile";

interface ManagedTemplate extends JsonObject {
  readonly id: string;
  readonly cwd: string;
  readonly workspace: "isolated" | "shared";
  readonly argv: readonly string[];
  readonly adapter: string;
}
type Key = Readonly<Record<"launchKey", string>>;
type Fence = Key & { readonly episode: string };
type Attempt = Readonly<Record<"id", string> & Record<"attempt", number>>;
type Work = Attempt & { readonly episode: string };
type Launch = Key & {
  readonly op: "launch";
  readonly session: string;
  readonly seat: string;
  readonly template: ManagedTemplate;
};
type ManagedRequest =
  | Launch
  | (Key & { readonly op: "inspect" })
  | (Fence & { readonly op: "retire" })
  | { readonly op: "identifyEpisode"; readonly token: string }
  | { readonly op: "lineage"; readonly episode: string }
  | { readonly op: "terminalTurn"; readonly messageId: string }
  | (Fence & { readonly op: "action"; readonly action: PipeAction; readonly task?: Attempt })
  | (Key & { readonly op: "lookup"; readonly id: string })
  | { readonly op: "reserve"; readonly bundle: string; readonly ids: readonly string[] }
  | { readonly op: "release"; readonly bundle: string }
  | (Fence & {
      readonly op: "assign";
      readonly bundle: string;
      readonly id: string;
      readonly goal: string;
      readonly criteria: string;
    })
  | (Work & { readonly op: "report"; readonly artifact: string })
  | (Work & { readonly op: "cancel" | "archive" });

const STATUS = ["reserved", "registered", "ready", "exited", "failed", "retiring", "settled"] as const;
type ManagedLaunch = Omit<Launch, "op" | "template"> & {
  readonly declaration: string;
  readonly assignment?: Attempt;
  readonly cwd: string;
  readonly directory: string;
  readonly status: (typeof STATUS)[number];
  readonly reason?: string;
  readonly episode?: string;
  readonly origin?: string;
  readonly source?: string;
  readonly generation?: number;
  readonly child?: number;
};
/** What a program's transcript says became of a message typed into its terminal. */
type TerminalTurnReading = Readonly<{
  /** `unbound`: no record will ever say, and `reason` is why. `isUnsent`: the program was given nothing. */
  state: "waiting" | "running" | "ended" | "unbound";
  /** Whether the message began the turn, rather than joining one somebody else began. */
  isOpener: boolean;
  reply: string | null;
  /** What else was said to the program in that turn, after the message. */
  others: readonly string[];
  reason: string | null;
  isUnsent: boolean;
}>;
type Episode = Readonly<Record<"seat" | "episode", string>>;
type Lineage = Episode & Partial<ManagedLaunch> & { readonly origin: string };
type Bundle = Readonly<{ bundle: string; ids: readonly string[]; released: true | false }>;
type Op = ManagedRequest["op"];
type ManagedReply<K extends Op = Op> = K extends "launch" | "inspect" | "retire"
  ? ManagedLaunch
  : K extends "lineage"
    ? Lineage
    : K extends "identifyEpisode"
      ? Episode
      : K extends "action" | "lookup"
        ? { readonly receipt: ActionReceipt | null }
        : K extends "reserve" | "release"
          ? Bundle
          : K extends "terminalTurn"
            ? TerminalTurnReading
            : { readonly task: FleetTask };

const MANAGED_CAPABILITY: Readonly<Record<Op, string>> = {
  launch: "managed-launch-v1",
  inspect: "managed-launch-v1",
  retire: "managed-retire-v1",
  action: "managed-action-v1",
  lookup: "managed-action-v1",
  cancel: "managed-cancel-v1",
  identifyEpisode: "identify-episode-v1",
  lineage: "pipe-lineage-v1",
  terminalTurn: "terminal-turn-v1",
  report: "fleet-historical-report-v1",
  reserve: "fleet-bundle-v1",
  release: "fleet-bundle-v1",
  assign: "fleet-bundle-v1",
  archive: "fleet-bundle-v1",
};

const MANAGED_UNKNOWN_LAUNCH = "unknown managed launch";
const MANAGED_UNKNOWN_BUNDLE = "unknown managed bundle";

const MAX_NAME = 512;
const MAX_BUNDLE = 64;
const EPISODE = /^seat_[1-9]\d*$/u;
function episode(value: JsonValue | undefined): boolean {
  return (
    typeof value === "string" &&
    EPISODE.test(value) &&
    Number.isSafeInteger(Number(value.slice("seat_".length)))
  );
}
function word(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_NAME && !value.includes("\u0000")
  );
}
function ids(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_BUNDLE &&
    value.every(key) &&
    new Set(value).size === value.length
  );
}
function validCwd(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\u0000");
}
function template(value: JsonValue | undefined): boolean {
  return (
    isJsonObjectValue(value) &&
    only(value, ["id", "cwd", "workspace", "argv", "adapter"]) &&
    word(value.id) &&
    word(value.adapter) &&
    validCwd(value.cwd) &&
    (value.workspace === "isolated" || value.workspace === "shared") &&
    Array.isArray(value.argv) &&
    value.argv[0] !== "" &&
    value.argv.length > 0 &&
    value.argv.every((arg: unknown) => typeof arg === "string" && !arg.includes("\u0000"))
  );
}
function attempt(value: JsonObject): boolean {
  return key(value.id) && count(value.attempt) && value.attempt > 0;
}
function action(row: JsonObject): boolean {
  const { task } = row;
  return (
    row.action !== undefined &&
    readPipeAction(row.action).ok &&
    (task === undefined || (isJsonObjectValue(task) && only(task, ["id", "attempt"]) && attempt(task)))
  );
}
function isRequest(row: JsonObject): row is JsonObject & ManagedRequest {
  const named = word(row.launchKey);
  const fenced = named && episode(row.episode);
  const base = ["op", "launchKey", "episode"];
  const work = ["op", "id", "attempt", "episode"];
  switch (row.op) {
    case "launch":
      return (
        only(row, ["op", "launchKey", "session", "seat", "template"]) &&
        named &&
        word(row.session) &&
        seatReference(row.seat) &&
        template(row.template)
      );
    case "inspect":
      return only(row, ["op", "launchKey"]) && named;
    case "lineage":
      return only(row, ["op", "episode"]) && episode(row.episode);
    case "identifyEpisode":
      return only(row, ["op", "token"]) && word(row.token);
    case "terminalTurn":
      return only(row, ["op", "messageId"]) && word(row.messageId);
    case "lookup":
      return only(row, ["op", "launchKey", "id"]) && named && word(row.id);
    case "action":
      return only(row, [...base, "action", "task"]) && fenced && action(row);
    case "retire":
      return only(row, base) && fenced;
    case "reserve":
      return only(row, ["op", "bundle", "ids"]) && word(row.bundle) && ids(row.ids);
    case "release":
      return only(row, ["op", "bundle"]) && word(row.bundle);
    case "assign":
      return (
        only(row, [...base, "bundle", "id", "goal", "criteria"]) &&
        fenced &&
        word(row.bundle) &&
        key(row.id) &&
        label(row.goal) &&
        label(row.criteria)
      );
    case "report":
      return only(row, [...work, "artifact"]) && attempt(row) && episode(row.episode) && label(row.artifact);
    case "cancel":
    case "archive":
      return only(row, work) && attempt(row) && episode(row.episode);
    default:
      return false;
  }
}
function parseManagedRequest(value: JsonObject | undefined): ParseResult<ManagedRequest> {
  if (value !== undefined && isRequest(value)) {
    return ok(value);
  }
  return malformed("invalid managed pipe request");
}

function binding(row: JsonObject): boolean {
  return (
    episode(row.episode) &&
    episode(row.origin) &&
    word(row.source) &&
    count(row.generation) &&
    count(row.child)
  );
}
const LAUNCH_STATES: readonly string[] = STATUS;
function launch(row: JsonObject): boolean {
  return (
    word(row.launchKey) &&
    word(row.session) &&
    seatReference(row.seat) &&
    word(row.declaration) &&
    typeof row.cwd === "string" &&
    typeof row.directory === "string" &&
    word(row.status) &&
    LAUNCH_STATES.includes(row.status) &&
    (row.status !== "ready" || binding(row)) &&
    (row.episode === undefined || episode(row.episode)) &&
    (row.assignment === undefined || (isJsonObjectValue(row.assignment) && attempt(row.assignment)))
  );
}
const TURN_STATES: readonly unknown[] = ["waiting", "running", "ended", "unbound"];
function isTerminalTurn(row: JsonObject): boolean {
  return (
    TURN_STATES.includes(row.state) &&
    typeof row.isOpener === "boolean" &&
    typeof row.isUnsent === "boolean" &&
    (row.reason === null || typeof row.reason === "string") &&
    (row.reply === null || typeof row.reply === "string") &&
    Array.isArray(row.others) &&
    row.others.every((other) => typeof other === "string")
  );
}
function isReply<K extends Op>(op: K, row: JsonObject): row is JsonObject & ManagedReply<K> {
  switch (op) {
    case "launch":
    case "inspect":
    case "retire":
      return launch(row);
    case "identifyEpisode":
      return seatReference(row.seat) && episode(row.episode);
    case "lineage":
      return seatReference(row.seat) && episode(row.episode) && episode(row.origin);
    case "action":
    case "lookup":
      return (op === "lookup" && row.receipt === null) || isActionReceipt(row.receipt);
    case "reserve":
    case "release":
      return word(row.bundle) && ids(row.ids) && typeof row.released === "boolean";
    case "terminalTurn":
      return isTerminalTurn(row);
    default:
      return row.task !== undefined && readFleetReply(row).ok;
  }
}
function readManagedReply<K extends Op>(op: K, value: JsonValue): ParseResult<ManagedReply<K>> {
  if (isJsonObjectValue(value) && isReply(op, value)) {
    return ok(value);
  }
  return malformed("invalid managed pipe reply");
}

export type { ManagedLaunch, ManagedReply, ManagedRequest, ManagedTemplate, TerminalTurnReading };
export {
  MANAGED_CAPABILITY,
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  PROFILE_ADAPTER,
  parseManagedRequest,
  readManagedReply,
};
