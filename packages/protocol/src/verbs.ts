import { CAPABILITY } from "./capabilities.ts";
import { ACTIVITY_HISTORY_VERB } from "./verb-activity-history.ts";
import { BYPASS_FIRST_LAUNCH_VERB } from "./verb-bypass-first-launch.ts";
import { CAPACITY_WAIT_VERB } from "./verb-capacity-wait.ts";
import { CAPTURE_VERB } from "./verb-capture.ts";
import { SIGNAL_CHANNEL_VERB, WAIT_FOR_VERB } from "./verb-channels.ts";
import { GROUP_SET_VERB, GROUP_STATUS_VERB } from "./verb-group.ts";
import { HARNESS_PROFILES_CHECK_VERB } from "./verb-harness-profiles-check.ts";
import { INBOX_STORE_VERBS } from "./verb-inbox-status.ts";
import { KILL_EPISODE_VERB } from "./verb-kill-episode.ts";
import { LOG_OUTPUT_VERB } from "./verb-output-log.ts";
import { PIPE_RUNTIME_VERBS } from "./verb-pipe-control.ts";
import { PIPE_REPORT_VERB, PIPE_SPAWN_VERB } from "./verb-pipe-seat.ts";
import { QUIESCE_VERB } from "./verb-quiesce.ts";
import { RESPAWN_VERB } from "./verb-respawn.ts";
import {
  readDeclareResult,
  readRecoverResult,
  readStartResult,
  readStopResult,
  readUndeclareResult,
} from "./verb-results-lifecycle.ts";
import { readDeliveryStatusResult, readSendMessageResult } from "./verb-results-messaging.ts";
import { readAliveResult, readListResult } from "./verb-results-roster.ts";
import {
  readEmptyResult,
  readKillResult,
  readReadScreenResult,
  readResizeResult,
  readSubmitResult,
} from "./verb-results-seat-input.ts";
import { readAttachTokenMintResult } from "./verb-results-session.ts";
import { readSpawnResult } from "./verb-results-spawn.ts";
import { readStatusResult } from "./verb-results-status.ts";
import { readAttachAck, readSubscribeAck } from "./verb-results-streams.ts";
import { SCREEN_STATE_VERB } from "./verb-screen-state.ts";
import { SEAT_INFO_VERB } from "./verb-seat-info.ts";
import { SEAT_PROCESS_CHECK_VERB } from "./verb-seat-process-check.ts";
import { SEAT_RENAME_VERB } from "./verb-seat-rename.ts";
import { SEAT_DONE_VERBS } from "./verb-seat-result.ts";
import { SEAT_USAGE_VERB } from "./verb-seat-usage.ts";
import { SESSION_BIND_VERB, SESSION_CLEAR_VERB, SESSION_INSPECT_VERB } from "./verb-session-identity.ts";
import type { VerbArgumentMap, VerbName, VerbResultMap } from "./verb-set.types.ts";
import { ISOLATED_SPAWN, ISOLATION_RECONCILE, ISOLATION_STATUS } from "./verb-spawn-isolated.ts";
import type { AddedCapability, VerbSpec } from "./verb-spec.ts";
import { READ_STYLED_SCREEN_VERB } from "./verb-styled-screen.ts";
import { SUBMIT_DRAFT_VERB } from "./verb-submit-draft.ts";
import { WATCH_VERBS } from "./verb-watch.ts";
import { WHOAMI_VERB } from "./verb-whoami.ts";
import {
  WORKSPACE_CREATE_VERB,
  WORKSPACE_DELETE_VERB,
  WORKSPACE_EDIT_VERB,
  WORKSPACE_GET_VERB,
  WORKSPACE_LIST_VERB,
} from "./verb-workspace.ts";
import { DECLARE_IF_ABSENT_CAPABILITY, parseDeclare, parseResume, parseStart } from "./verbs-lifecycle.ts";
import { parseDeliveryStatus, parseSendMessage, VERBATIM_TURN_CAPABILITY } from "./verbs-messaging.ts";
import {
  parseKill,
  parseReadScreen,
  parseResize,
  parseSignal,
  parseSubmit,
  parseWrite,
} from "./verbs-seat-input.ts";
import { parseNothing, parseSeatOnly } from "./verbs-seat-or-nothing.ts";
import { ATTACH_TOKEN_MINT, IDENTIFY_VERB } from "./verbs-session.ts";
import { parseSpawn } from "./verbs-spawn-labels.ts";
import { parseAttach, parseSubscribe } from "./verbs-streams.ts";
import { WORK_LABEL_CAPABILITY } from "./work-label.ts";

/** The table's capabilities, each once: those the verbs are behind that none adds, then the added ones. */
function inHelloOrder(): readonly string[] {
  const added = VERB_ADDED_CAPABILITIES.map((entry) => entry.capability);
  const behind = VERB_NAMES.flatMap((verb) => VERB_TABLE[verb].capability ?? []);
  return [...new Set([...behind.filter((capability) => !added.includes(capability)), ...added])];
}
export type VerbTable = {
  readonly [Name in VerbName]: VerbSpec<VerbArgumentMap[Name], VerbResultMap[Name]>;
};
/**
 * The one list of verbs. Frame membership, who may call the verb, the argument that addresses a seat, the
 * capability that offers the verb, the argument parser and the result reader all come from here, so none of
 * them can drift from the others (`server/VerbRegistry.kt:44-81`). The daemon's authorization and the browser
 * gateway read each verb's access here, its dispatch reads here which seat a call addresses, its hello reads the
 * capabilities, and the client reads each reply through the verb's reader (docs/agent-integration.md, "Wire
 * protocol 1").
 * A verb whose own file holds its spec and its line in `VerbShapes`, as `verb-whoami.ts` holds `whoami`'s, is
 * one line here. Written in the legacy's order, with the port's own additions appended after it: the ten
 * fleet lifecycle and messaging verbs, then `identify`, then each later verb. Legacy verbs that never had a
 * handler (`snapshot`, `restore`, `reward-write`) or were retired (`claim`, `closeClaimWindow`) are omitted,
 * so a frame naming one is refused as an unknown verb.
 */
export const VERB_TABLE: VerbTable = {
  spawn: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: undefined,
    capability: undefined,
    parseArguments: parseSpawn,
    readResult: readSpawnResult,
  },
  write: {
    access: { callers: "everyone", attach: "ownSeat", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseWrite,
    readResult: readEmptyResult,
  },
  submit: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseSubmit,
    readResult: readSubmitResult,
  },
  readScreen: {
    access: { callers: "everyone", attach: "ownSeat", web: "watch" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseReadScreen,
    readResult: readReadScreenResult,
  },
  resize: {
    access: { callers: "everyone", attach: "ownSeat", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseResize,
    readResult: readResizeResult,
  },
  signal: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseSignal,
    readResult: readEmptyResult,
  },
  kill: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseKill,
    readResult: readKillResult,
  },
  attach: {
    access: { callers: "everyone", attach: "ownSeat", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseAttach,
    readResult: readAttachAck,
  },
  subscribe: {
    access: { callers: "everyone", attach: "never", web: "watch" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseSubscribe,
    readResult: readSubscribeAck,
  },
  list: {
    access: { callers: "everyone", attach: "never", web: "watch" },
    targetArgument: undefined,
    capability: undefined,
    parseArguments: parseNothing,
    readResult: readListResult,
  },
  alive: {
    access: { callers: "everyone", attach: "never", web: "watch" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseSeatOnly,
    readResult: readAliveResult,
  },
  quiesce: QUIESCE_VERB,
  whoami: WHOAMI_VERB,
  [ATTACH_TOKEN_MINT]: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: undefined,
    parseArguments: parseSeatOnly,
    readResult: readAttachTokenMintResult,
  },
  /** The fleet verbs. The first seven are behind `seat-lifecycle`, which an older daemon calls
   *  `fleet-lifecycle`. A seat drives lifecycle, as the host does. */
  declare: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    addedCapabilities: [
      { capability: DECLARE_IF_ABSENT_CAPABILITY, place: 29, optIn: undefined },
      { capability: WORK_LABEL_CAPABILITY, place: 32, optIn: undefined },
    ],
    parseArguments: parseDeclare,
    readResult: readDeclareResult,
  },
  undeclare: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseSeatOnly,
    readResult: readUndeclareResult,
  },
  start: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseStart,
    readResult: readStartResult,
  },
  stop: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseSeatOnly,
    readResult: readStopResult,
  },
  resume: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseResume,
    readResult: readStartResult,
  },
  restart: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseResume,
    readResult: readStartResult,
  },
  recover: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: undefined,
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseNothing,
    readResult: readRecoverResult,
  },
  /** Behind `seat-messaging`. A seat may send too, and its message is stamped with its own name. */
  sendMessage: {
    access: { callers: "everyone", attach: "never", web: "control" },
    targetArgument: "seat",
    capability: CAPABILITY.seatMessaging,
    addedCapabilities: [{ capability: VERBATIM_TURN_CAPABILITY, place: 37, optIn: undefined }],
    parseArguments: parseSendMessage,
    readResult: readSendMessageResult,
  },
  deliveryStatus: {
    access: { callers: "everyone", attach: "never", web: "watch" },
    targetArgument: undefined,
    capability: CAPABILITY.seatMessaging,
    parseArguments: parseDeliveryStatus,
    readResult: readDeliveryStatusResult,
  },
  /** Behind `seat-status`. Any principal but an attach one, on any seat. */
  status: {
    access: { callers: "everyone", attach: "never", web: "watch" },
    targetArgument: "seat",
    capability: CAPABILITY.seatStatus,
    addedCapabilities: [{ capability: "activity-evidence", place: 17, optIn: undefined }],
    parseArguments: parseSeatOnly,
    readResult: readStatusResult,
  },
  /** Behind `token-identify`: which seat a token names. Any principal but an attach one may ask. */
  identify: IDENTIFY_VERB,
  capture: CAPTURE_VERB,
  ...WATCH_VERBS,
  sessionInspect: SESSION_INSPECT_VERB,
  sessionBind: SESSION_BIND_VERB,
  sessionClear: SESSION_CLEAR_VERB,
  workspaceList: WORKSPACE_LIST_VERB,
  workspaceGet: WORKSPACE_GET_VERB,
  workspaceCreate: WORKSPACE_CREATE_VERB,
  workspaceEdit: WORKSPACE_EDIT_VERB,
  workspaceDelete: WORKSPACE_DELETE_VERB,
  readStyledScreen: READ_STYLED_SCREEN_VERB,
  seatInfo: SEAT_INFO_VERB,
  seatProcessCheck: SEAT_PROCESS_CHECK_VERB,
  waitFor: WAIT_FOR_VERB,
  signalChannel: SIGNAL_CHANNEL_VERB,
  logOutput: LOG_OUTPUT_VERB,
  respawn: RESPAWN_VERB,
  groupSet: GROUP_SET_VERB,
  groupStatus: GROUP_STATUS_VERB,
  screenState: SCREEN_STATE_VERB,
  seatUsage: SEAT_USAGE_VERB,
  activityHistory: ACTIVITY_HISTORY_VERB,
  pipeSpawn: PIPE_SPAWN_VERB,
  pipeReport: PIPE_REPORT_VERB,
  ...PIPE_RUNTIME_VERBS,
  seatRename: SEAT_RENAME_VERB,
  bypassOnFirstLaunch: BYPASS_FIRST_LAUNCH_VERB,
  harnessProfilesCheck: HARNESS_PROFILES_CHECK_VERB,
  ...INBOX_STORE_VERBS,
  killEpisode: KILL_EPISODE_VERB,
  submitDraft: SUBMIT_DRAFT_VERB,
  spawnIsolated: ISOLATED_SPAWN,
  isolationStatus: ISOLATION_STATUS,
  isolationReconcile: ISOLATION_RECONCILE,
  ...SEAT_DONE_VERBS,
  waitCapacity: CAPACITY_WAIT_VERB,
};
/** Whether `value` is a verb name: the one test of the table's keys. */
export const isVerbName = (value: string): value is VerbName => Object.hasOwn(VERB_TABLE, value);
/** Every verb name, in table order. */
export const VERB_NAMES: readonly VerbName[] = Object.freeze(Object.keys(VERB_TABLE).filter(isVerbName));
export const verbSpecOf = <Name extends VerbName>(verb: Name): VerbTable[Name] => VERB_TABLE[verb];
/**
 * Every capability the table's verbs add to the hello after the port's list, in the places they take.
 * The table's test holds the places to one run that starts after the port's list.
 */
export const VERB_ADDED_CAPABILITIES: readonly AddedCapability[] = Object.freeze(
  VERB_NAMES.flatMap((verb) => VERB_TABLE[verb].addedCapabilities ?? []).toSorted(
    (first, second) => first.place - second.place,
  ),
);
/**
 * The capabilities the table's verbs are offered behind and add, each once: the ones no verb adds, which
 * the port's list holds, in table order, then the added ones in their places. The daemon's hello lists
 * the ones the core's list does not already name after it (`helloCapabilities`), so it grows only at its
 * end.
 */
export const VERB_CAPABILITIES: readonly string[] = Object.freeze(inHelloOrder());
