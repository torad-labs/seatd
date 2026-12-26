import { permissionScopeOf } from "../acp/acp-permission-scope.policy.ts";
import { topLevelStringOf } from "./pipe-json-field.policy.ts";
import type { KeptLines } from "./pipe-kept-lines.policy.ts";
import { joined, lineTextOf } from "./pipe-relay-framing.policy.ts";

/*
 * Pure control-frame replay and identification helpers for `seatd-pipe` model switches: identifies stateful
 * post-init control requests (`apply_flag_settings`, `mcp_set_servers`, `mcp_toggle`, `add_directory`,
 * `set_max_thinking_tokens`; a move, `set_cwd`, is where the next program is started, `pipe-accepted-settings`), rewrites replayed control requests with synthetic `request_id`s so replacement responses can be absorbed
 * without leaking duplicate `control_response` frames to Desktop, classifies JSON frames in any key order,
 * and collects/prepares the replayable control lines kept by the input relay. A line is classified by its own `type`
 * field, read without parsing the rest, so a user message megabytes long is not parsed whole to learn it is no control.
 */

const REQUEST_ID_KEY = "request_id";
const CONTROL_TYPES: ReadonlySet<string> = new Set([
  "control_request",
  "control_response",
  "control_cancel_request",
]);
const encoder = new TextEncoder();
const REPLAYED_CONTROL_SUBTYPES: ReadonlySet<string> = new Set([
  "mcp_set_servers",
  "set_max_thinking_tokens",
]);
/** The session's mode, which `pipe-mode-record.policy.ts` keeps rather than the replay. */
const PERMISSION_MODE = "set_permission_mode";
/** Requests that only read. */
const READ_SUBTYPES: ReadonlySet<string> = new Set([
  "get_context_usage",
  "get_settings",
  "get_usage",
  "mcp_status",
]);
/** One MCP server turned off or on. */
const MCP_TOGGLE = "mcp_toggle";
/** One more folder for the session. */
const ADD_DIRECTORY = "add_directory";
const FLAG_SETTINGS = "apply_flag_settings";
/** The key of Desktop's permission scope, which each permissions write replaces whole. */
const PERMISSIONS_KEY = `${FLAG_SETTINGS}.permissions`;

interface ReplayStore {
  readonly firstLine: Uint8Array[] | undefined;
  initLine: Uint8Array | undefined;
  readonly postInitLines: KeptLines;
}

interface ReplayHooks {
  isInitLine?(line: string): boolean;
  replayStateKeysOf?(line: string): readonly string[];
  afterAcceptance?(): ((line: string, answer: { accept(): void }) => void) | undefined;
  prepareReplayLine?(line: string): string | undefined;
  /** A stateful control line was kept for replay under `stateKey`, once for each key it holds, as it was taken. */
  onRemembered?(stateKey: string, line: string): void;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(line: string): Readonly<Record<string, unknown>> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  return parsed;
}

/** The replay key of each setting in a flag write: a write sets the settings it names and leaves the others. */
function flagSettingKeysOf(settings: unknown): readonly string[] {
  if (!isRecord(settings)) {
    return [];
  }
  return Object.keys(settings).map((name) => `${FLAG_SETTINGS}.${name}`);
}

/**
 * The replay keys of a stateful post-init control request that must be replayed after a model swap, none for any
 * other line. A permissions write is Desktop's whole scope and replaces the one before it. Whether a program took a
 * write is its answer's to say. Where the launcher reads no answers, `unread` says what stands in for a translator's:
 * whether the write can be read, `home` being where its `~/` rules land.
 */
function replayedStateKeysOf(
  line: string,
  unread?: { readonly home: string | undefined },
): readonly string[] {
  if (topLevelStringOf(line, "type") !== "control_request") {
    return [];
  }
  const parsed = parseJsonRecord(line);
  if (parsed === undefined || parsed.type !== "control_request") {
    return [];
  }
  const { request } = parsed;
  if (!isRecord(request) || typeof request.subtype !== "string") {
    return [];
  }
  if (request.subtype === FLAG_SETTINGS) {
    const keys = flagSettingKeysOf(request.settings);
    // A translator refuses some writes and keeps the scope before them. A later native child must not inherit a
    // refused grant.
    const isRefused =
      unread !== undefined &&
      keys.includes(PERMISSIONS_KEY) &&
      permissionScopeOf(request.settings, unread.home) === undefined;
    if (isRefused) {
      return [];
    }
    return keys;
  }
  if (request.subtype === MCP_TOGGLE && typeof request.serverName === "string") {
    return [`${MCP_TOGGLE}.${request.serverName}`];
  }
  if (addedFolderOf(request) !== undefined) {
    return [`${ADD_DIRECTORY}.${addedFolderOf(request)}`];
  }
  if (REPLAYED_CONTROL_SUBTYPES.has(request.subtype)) {
    return [request.subtype];
  }
  return [];
}

function requestSubtypeOf(line: string): string | undefined {
  const request = parseJsonRecord(line)?.request;
  if (isRecord(request) && typeof request.subtype === "string") {
    return request.subtype;
  }
  return undefined;
}

/** What Desktop's request `line` sets to a value, none for one that sets nothing: a later one takes its place. */
function settingKeysOf(line: string): readonly string[] {
  if (requestSubtypeOf(line) === PERMISSION_MODE) {
    return [PERMISSION_MODE];
  }
  return replayedStateKeysOf(line);
}

/**
 * Whether Desktop's request `line` may be asked of the next program when the one it went to stopped before it answered:
 * it only reads, or sets something to a value, so asking twice does what asking once does, and the next program gives
 * its own yes or no. A model change is not one: a switch already under way decides the model.
 */
function isAskedAgain(line: string): boolean {
  return settingKeysOf(line).length > 0 || READ_SUBTYPES.has(requestSubtypeOf(line) ?? "");
}

/** The folder a request adds to the session, when it names it whole. */
function addedFolderOf(request: Readonly<Record<string, unknown>>): string | undefined {
  const path = request.mount_path;
  if (request.subtype === ADD_DIRECTORY && typeof path === "string" && path.startsWith("/")) {
    return path;
  }
  return undefined;
}

/** The folder a control line adds to the session, when it names it whole. */
function addedFolderOfLine(line: string): string | undefined {
  const request = parseJsonRecord(line)?.request;
  if (!isRecord(request)) {
    return undefined;
  }
  return addedFolderOf(request);
}

/** A flag write without the settings a later write took over; any other line as it is. */
function withHeldSettings(line: string, keys: ReadonlySet<string>): string {
  const parsed = parseJsonRecord(line);
  const request = parsed?.request;
  if (!isRecord(request) || request.subtype !== FLAG_SETTINGS || !isRecord(request.settings)) {
    return line;
  }
  const settings = Object.entries(request.settings);
  const held = settings.filter(([name]) => keys.has(`${FLAG_SETTINGS}.${name}`));
  if (held.length === settings.length) {
    return line;
  }
  return JSON.stringify({ ...parsed, request: { ...request, settings: Object.fromEntries(held) } });
}

/** Rewrites a JSON control line's `request_id` to `syntheticId`; returns undefined if the line has no `request_id`. */
function withSyntheticRequestId(line: string, syntheticId: string): string | undefined {
  const parsed = parseJsonRecord(line);
  if (parsed === undefined || typeof parsed[REQUEST_ID_KEY] !== "string") {
    return undefined;
  }
  return JSON.stringify({ ...parsed, [REQUEST_ID_KEY]: syntheticId });
}

/** Extracts `response.request_id` from a `control_response` line in any JSON key order. */
function controlResponseRequestIdOf(line: string): string | undefined {
  if (!line.includes('"control_response"')) {
    return undefined;
  }
  const parsed = parseJsonRecord(line);
  if (parsed === undefined || parsed.type !== "control_response") {
    return undefined;
  }
  const { response } = parsed;
  if (!isRecord(response)) {
    return undefined;
  }
  const requestId = response[REQUEST_ID_KEY];
  if (typeof requestId === "string" && requestId.length > 0) {
    return requestId;
  }
  return undefined;
}

/** Whether `line` is a JSON `control_request`, `control_response`, or `control_cancel_request` in any key order. */
function isControlFrameLine(line: string): boolean {
  if (!(line.includes('"control_') && CONTROL_TYPES.has(topLevelStringOf(line, "type") ?? ""))) {
    return false;
  }
  return parseJsonRecord(line) !== undefined;
}

/** Whether `line` is a JSON `user` message frame in any key order, by its own `type`. */
function isUserFrameLine(line: string): boolean {
  return line.includes('"user"') && topLevelStringOf(line, "type") === "user";
}

/** Remembers `initialize` and latest stateful post-init control lines for replay after a swap. */
function recordReplayableLine(store: ReplayStore, hooks: ReplayHooks, text: string, line: Uint8Array): void {
  if (hooks.isInitLine?.(text) === true) {
    store.initLine = line;
    return;
  }
  const stateKeys = hooks.replayStateKeysOf?.(text) ?? [];
  if (stateKeys.length > 0) {
    const hold = store.postInitLines.ask(line, stateKeys);
    const remember = (): void => {
      for (const stateKey of hold()) {
        hooks.onRemembered?.(stateKey, text);
      }
    };
    const afterAcceptance = hooks.afterAcceptance?.();
    if (afterAcceptance === undefined) {
      remember();
      return;
    }
    afterAcceptance(text, { accept: remember });
  }
}

/** The line to give the next program for `raw`; none for one that may not be given again. */
function prepareReplayBytes(hooks: ReplayHooks, raw: Uint8Array): Uint8Array | undefined {
  if (hooks.prepareReplayLine === undefined) {
    return raw;
  }
  const line = hooks.prepareReplayLine(lineTextOf(raw));
  if (line === undefined) {
    return undefined;
  }
  return encoder.encode(`${line}\n`);
}

/** The kept lines in the order they were asked, each server's switch after the servers it is one of. */
function keptInOrder(store: ReplayStore): ReturnType<KeptLines["held"]> {
  const held = store.postInitLines.held();
  const isToggle = ({ keys }: (typeof held)[number]): boolean =>
    [...keys].some((key) => key.startsWith(MCP_TOGGLE));
  return [...held.filter((kept) => !isToggle(kept)), ...held.filter(isToggle)];
}

/** Builds the ordered list of encoded control lines to replay into a newly swapped child. */
function collectReplayLines(store: ReplayStore, hooks: ReplayHooks): Uint8Array[] {
  const replay: Uint8Array[] = [];
  // Desktop identifies its own setup frames. Its first line can be a rejected control or a user prompt.
  let init = store.initLine;
  if (init === undefined && hooks.replayStateKeysOf === undefined) {
    init = joined(store.firstLine ?? []);
  }
  if (init !== undefined && init.length > 0) {
    replay.push(prepareReplayBytes(hooks, init) ?? init);
  }
  for (const { line, keys } of keptInOrder(store)) {
    const prepared = prepareReplayBytes(hooks, line);
    if (prepared !== undefined) {
      replay.push(encoder.encode(`${withHeldSettings(lineTextOf(prepared), keys)}\n`));
    }
  }
  return replay;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

/** Extracts a non-empty top-level `session_id` from a JSON line, if present. */
function sessionIdFromJsonLine(rawLine: string): string | undefined {
  if (!rawLine.includes("session_id")) {
    return undefined;
  }
  return nonEmptyString(parseJsonRecord(rawLine)?.session_id);
}

/**
 * Authoritative main-session conversation id from a program's stream-json frame (`system:init` or `result`).
 * Sidechain and subagent frames (`isSidechain`, `parent_tool_use_id`) are ignored so they never overwrite the main
 * conversation's id after a `/clear`. `conversation_reset.new_conversation_id` is not a CLI session id.
 */
function authoritativeSessionIdFromJsonLine(rawLine: string): string | undefined {
  const hasCandidate =
    rawLine.includes("session_id") &&
    (rawLine.includes('"subtype":"init"') || rawLine.includes('"type":"result"'));
  if (!hasCandidate) {
    return undefined;
  }
  const parsed = parseJsonRecord(rawLine);
  if (
    parsed === undefined ||
    parsed.isSidechain === true ||
    nonEmptyString(parsed.parent_tool_use_id) !== undefined
  ) {
    return undefined;
  }
  const isMainTurnFrame = (parsed.type === "system" && parsed.subtype === "init") || parsed.type === "result";
  if (!isMainTurnFrame) {
    return undefined;
  }
  return nonEmptyString(parsed.session_id);
}

export type { ReplayHooks, ReplayStore };
export {
  addedFolderOfLine,
  authoritativeSessionIdFromJsonLine,
  collectReplayLines,
  controlResponseRequestIdOf,
  isAskedAgain,
  isControlFrameLine,
  isUserFrameLine,
  PERMISSIONS_KEY,
  recordReplayableLine,
  replayedStateKeysOf,
  sessionIdFromJsonLine,
  settingKeysOf,
  withSyntheticRequestId,
};
