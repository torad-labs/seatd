import { isActionReceipt } from "./action-receipt.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import { type FleetTask, readFleetReply } from "./fleet.ts";
import { only, seatReference } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import {
  type LaunchStatus,
  launchFields,
  launchPlaced,
  launchReply,
  type ManagedTakeover,
  takenOver,
  word,
} from "./managed-launch-fields.ts";
import {
  action,
  assignment,
  finished,
  ids,
  message,
  peerAuthority,
  report,
} from "./managed-request-fields.ts";
import type { ManagedRestore } from "./managed-restore.types.ts";
import type { ActionReceipt, PipeAction } from "./pipe-actions.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";
import { isTerminalTurn, type TerminalTurnReading } from "./terminal-turn.ts";
import { type BindingMode, type RealmRefusal, readRealmRefusal } from "./verb-spec.ts";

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
  /**
   * The group the session runs in, behind `managed-launch-group-v1`; whether it is a group's name is the daemon's to
   * judge. Part of the frozen request: the same key with another group, or with none, is a conflict.
   */
  readonly group?: string;
  /**
   * Whether seatd starts the session again when its program is gone and had not finished, behind
   * `managed-launch-restore-v1`. Part of the frozen request, as the group is.
   */
  readonly restore?: true;
  /** A managed endpoint starts with no ambient daemon access. */
  readonly realmPolicy?: {
    readonly grants: readonly {
      readonly target: string;
      readonly mode: BindingMode;
      readonly partition?: string;
      readonly relation?: "granted";
    }[];
  };
  readonly scoped?: true;
  /**
   * The key of the launch that holds the session, which this launch ends to take the session, behind
   * `managed-launch-takeover-v1`. It belongs to the call and is not frozen with the request: the same key sent again,
   * with or without it, is a read and ends nothing.
   */
  readonly takeOver?: string;
  readonly template: ManagedTemplate;
};
/** A person's words for the launch that holds `session`, whichever it is, behind `managed-send-v1`. */
type Send = Readonly<Record<"session" | "id" | "text", string>> & { readonly op: "send" };
type ManagedRequest =
  | Launch
  | Send
  | { readonly op: "peerAuthority"; readonly pid: number; readonly start: string; readonly numeric?: true }
  | (Key & { readonly op: "inspect" })
  | (Fence & { readonly op: "retire" })
  | (Fence & { readonly op: "progress" })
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

interface ManagedBinding extends JsonObject {
  readonly launch: string;
  readonly realm: { readonly run: string; readonly id: string; readonly revision: number };
  readonly child: string;
  readonly generation: number;
}
type ManagedLaunch = Omit<Launch, "op" | "template" | "restore" | "takeOver"> & {
  readonly restore?: ManagedRestore;
  readonly binding?: ManagedBinding;
  readonly declaration: string;
  readonly assignment?: Attempt;
  readonly cwd: string;
  readonly directory: string;
  readonly status: LaunchStatus;
  readonly reason?: string;
  /**
   * With `failed`: the daemon proved that nothing of the launch was started, as when it was stopped while it began
   * one. The same launch asked again starts it.
   */
  readonly unstarted?: true;
  readonly episode?: string;
  readonly origin?: string;
  readonly source?: string;
  readonly generation?: number;
  readonly child?: number;
};
type Episode = Readonly<Record<"seat" | "episode", string>>;
type Lineage = Episode & Partial<ManagedLaunch> & { readonly origin: string };
type Bundle = Readonly<{ bundle: string; ids: readonly string[]; released: true | false }>;
type Op = ManagedRequest["op"];
/** The answer to a launch. `tookOver` is in the answer of the call that ended the holder, and in no receipt after. */
type Launched = ManagedLaunch & { readonly tookOver?: ManagedTakeover };
/** The answer to `send`: the action's receipt, and the launch and episode it went to, for `lookup` and `inspect`. */
type Sent = Fence & { readonly receipt: ActionReceipt };
type ManagedReply<K extends Op = Op> = K extends "launch"
  ? Launched
  : K extends "inspect" | "retire" | "progress"
    ? ManagedLaunch
    : K extends "send"
      ? Sent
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
                : K extends "peerAuthority"
                  ? { readonly isAllowed: boolean; readonly realmRefusal?: RealmRefusal }
                  : { readonly task: FleetTask };

const MANAGED_LAUNCH_SCOPED_CAPABILITY = "managed-launch-scoped-v1";
/** Offered when a launch reads `restore`, and with it the `progress` operation. */
const MANAGED_LAUNCH_RESTORE_CAPABILITY = "managed-launch-restore-v1";
/** Offered when the daemon answers `send`. */
const MANAGED_SEND_CAPABILITY = "managed-send-v1";
/** Offered when a launch reads `takeOver`, and its answer says what it ended in `tookOver`. */
const MANAGED_LAUNCH_TAKEOVER_CAPABILITY = "managed-launch-takeover-v1";

const MANAGED_CAPABILITY: Readonly<Record<Op, string>> = {
  launch: "managed-launch-v1",
  inspect: "managed-launch-v1",
  retire: "managed-retire-v1",
  progress: MANAGED_LAUNCH_RESTORE_CAPABILITY,
  action: "managed-action-v1",
  lookup: "managed-action-v1",
  send: MANAGED_SEND_CAPABILITY,
  cancel: "managed-cancel-v1",
  identifyEpisode: "identify-episode-v1",
  lineage: "pipe-lineage-v1",
  terminalTurn: "terminal-turn-v1",
  report: "fleet-historical-report-v1",
  reserve: "fleet-bundle-v1",
  release: "fleet-bundle-v1",
  assign: "fleet-bundle-v1",
  archive: "fleet-bundle-v1",
  peerAuthority: "peer-authority-v1",
};

/**
 * Offered when a launch reads `group`. A daemon without it refuses a launch that carries the field, whatever it says of
 * `seat-groups`, which is about the other launches.
 */
const MANAGED_LAUNCH_GROUP_CAPABILITY = "managed-launch-group-v1";

/** The capabilities that came after the first managed verbs. The hello lists each where it was added: at its end. */
const LATER: readonly string[] = [MANAGED_LAUNCH_RESTORE_CAPABILITY, MANAGED_SEND_CAPABILITY];
/** In hello order. The later launch capabilities follow process events, not the existing managed verbs. */
const MANAGED_VERB_CAPABILITIES: readonly string[] = [...new Set(Object.values(MANAGED_CAPABILITY))].filter(
  (capability) => !LATER.includes(capability),
);
/** What a held session offers, in hello order: `send` to its holder, and a launch that takes it over. */
const MANAGED_HELD_CAPABILITIES: readonly string[] = [
  MANAGED_SEND_CAPABILITY,
  MANAGED_LAUNCH_TAKEOVER_CAPABILITY,
];

const MANAGED_UNKNOWN_LAUNCH = "unknown managed launch";
const MANAGED_UNKNOWN_BUNDLE = "unknown managed bundle";

function isRequest(row: JsonObject): row is JsonObject & ManagedRequest {
  const named = word(row.launchKey);
  const fenced = named && isSeatEpisodeId(row.episode);
  const base = ["op", "launchKey", "episode"];
  switch (row.op) {
    case "peerAuthority":
      return peerAuthority(row);
    case "launch":
      return named && launchFields(row);
    case "send":
      return message(row);
    case "inspect":
      return only(row, ["op", "launchKey"]) && named;
    case "lineage":
      return only(row, ["op", "episode"]) && isSeatEpisodeId(row.episode);
    case "identifyEpisode":
      return only(row, ["op", "token"]) && word(row.token);
    case "terminalTurn":
      return only(row, ["op", "messageId"]) && word(row.messageId);
    case "lookup":
      return only(row, ["op", "launchKey", "id"]) && named && word(row.id);
    case "action":
      return only(row, [...base, "action", "task"]) && fenced && action(row);
    case "retire":
    case "progress":
      return only(row, base) && fenced;
    case "reserve":
      return only(row, ["op", "bundle", "ids"]) && word(row.bundle) && ids(row.ids);
    case "release":
      return only(row, ["op", "bundle"]) && word(row.bundle);
    case "assign":
      return fenced && assignment(row);
    case "report":
      return report(row);
    case "cancel":
    case "archive":
      return finished(row);
    default:
      return false;
  }
}
function parseManagedRequest(value: JsonObject | undefined): ParseResult<ManagedRequest> {
  let request = value;
  if (value?.op === "launch") {
    const read = launchPlaced(value);
    if (!read.ok) {
      return read;
    }
    request = read.value;
  }
  if (request !== undefined && isRequest(request)) {
    return ok(request);
  }
  return malformed("invalid managed pipe request");
}

function isReply<K extends Op>(op: K, row: JsonObject): row is JsonObject & ManagedReply<K> {
  switch (op) {
    case "peerAuthority":
      return (
        typeof row.isAllowed === "boolean" &&
        (row.realmRefusal === undefined || readRealmRefusal(row) !== undefined)
      );
    case "launch":
      return launchReply(row) && takenOver(row.tookOver);
    case "inspect":
    case "retire":
    case "progress":
      return launchReply(row);
    case "send":
      return isActionReceipt(row.receipt) && word(row.launchKey) && isSeatEpisodeId(row.episode);
    case "identifyEpisode":
      return seatReference(row.seat) && isSeatEpisodeId(row.episode);
    case "lineage":
      return seatReference(row.seat) && isSeatEpisodeId(row.episode) && isSeatEpisodeId(row.origin);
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

export type { ManagedBinding, ManagedLaunch, ManagedReply, ManagedRequest, ManagedTemplate };
export {
  MANAGED_CAPABILITY,
  MANAGED_HELD_CAPABILITIES,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_LAUNCH_TAKEOVER_CAPABILITY,
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  MANAGED_VERB_CAPABILITIES,
  PROFILE_ADAPTER,
  parseManagedRequest,
  readManagedReply,
};
