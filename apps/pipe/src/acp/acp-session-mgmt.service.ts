import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import {
  isMcpReplyError,
  sessionConfigFromReply,
  sessionStatusFromReply,
} from "./acp-start-session-model.policy.ts";

/*
 * `ccd_session_mgmt` calls on one child session for the `start_session` model enforcer, and the two waits that
 * keep it in step with Desktop's lifecycle of that child. A child is `starting` from `start_session`'s reply
 * until Desktop delivers its brief, which it does once the child's own init has named its model; stopping or
 * switching before then is overwritten by that init. Desktop can change the child's model itself a moment after it
 * started, so the enforcer decides from a child whose model held still between two reads. A `stop_session` takes
 * effect asynchronously, and a stop that lands while the launcher swaps the child's program ends only once the
 * replacement took over, so the restart waits for the turn to end before clearing and resending.
 */

const SESSION_MGMT_SERVER = "ccd_session_mgmt";
const START_POLL_LIMIT = 20;
const START_POLL_MS = 200;
const SETTLE_POLL_LIMIT = 10;
const SETTLE_POLL_MS = 200;
const STOP_POLL_LIMIT = 56;
const STOP_FAST_POLLS = 24;
const STOP_FAST_POLL_MS = 150;
const STOP_SLOW_POLL_MS = 500;

/** One child session as the enforcer addresses it: how to reach Desktop, and how to wait between polls. */
interface ChildSessionLink {
  readonly forward: SdkMessageForwarder;
  sleep(milliseconds: number): Promise<void>;
  readonly childSessionId: string;
}

/** Each `get_session` reply the reads see, in order, so the enforcer knows every model the child showed. */
type ReadSeen = (reply: JsonRecord | undefined) => void;

/** Calls one `ccd_session_mgmt` tool over the parent's MCP channel. */
function callSessionMgmt(
  forward: SdkMessageForwarder,
  toolName: string,
  args: JsonRecord,
): Promise<JsonRecord | undefined> {
  return forward(SESSION_MGMT_SERVER, {
    jsonrpc: "2.0",
    id: `seatd-model-${crypto.randomUUID()}`,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  });
}

/** Calls one `ccd_session_mgmt` tool on the linked child session, with any further arguments. */
function callOnChild(
  link: ChildSessionLink,
  toolName: string,
  args: { readonly [key: string]: string } = {},
): Promise<JsonRecord | undefined> {
  return callSessionMgmt(link.forward, toolName, {
    ...wireObject([["session_id", link.childSessionId]]),
    ...args,
  });
}

async function readOnce(link: ChildSessionLink, seen: ReadSeen): Promise<JsonRecord | undefined> {
  const reply = await callOnChild(link, "get_session");
  seen(reply);
  return reply;
}

async function readWhileStarting(
  link: ChildSessionLink,
  reply: JsonRecord | undefined,
  options: { readonly seen: ReadSeen; readonly pollsLeft: number },
): Promise<JsonRecord | undefined> {
  if (options.pollsLeft <= 0 || isMcpReplyError(reply) || !sessionStatusFromReply(reply).isStarting) {
    return reply;
  }
  await link.sleep(START_POLL_MS);
  const next = await readOnce(link, options.seen);
  return readWhileStarting(link, next, { seen: options.seen, pollsLeft: options.pollsLeft - 1 });
}

/**
 * Reads the child with `get_session` until Desktop no longer reports it `starting`, and returns the last reply.
 * An error reply or a Desktop that does not report `starting` returns at once; a child still starting after the
 * last poll returns its last reply, so the enforcer goes on rather than leaving the parent's call hanging.
 */
async function readStartedChild(
  link: ChildSessionLink,
  seen: ReadSeen = (): void => undefined,
): Promise<JsonRecord | undefined> {
  const first = await readOnce(link, seen);
  return readWhileStarting(link, first, { seen, pollsLeft: START_POLL_LIMIT - 1 });
}

async function readUntilStill(
  link: ChildSessionLink,
  last: JsonRecord | undefined,
  options: { readonly seen: ReadSeen; readonly pollsLeft: number },
): Promise<JsonRecord | undefined> {
  if (options.pollsLeft <= 0 || isMcpReplyError(last)) {
    return last;
  }
  await link.sleep(SETTLE_POLL_MS);
  const next = await readOnce(link, options.seen);
  if (isMcpReplyError(next) || sessionConfigFromReply(next).model === sessionConfigFromReply(last).model) {
    return next;
  }
  return readUntilStill(link, next, { seen: options.seen, pollsLeft: options.pollsLeft - 1 });
}

/**
 * Reads a started child again until its model is the same in two reads in a row, and returns the last reply: the
 * model Desktop settled on, whether the child kept the one it started on or Desktop changed it after the start.
 */
function readSettledChild(
  link: ChildSessionLink,
  started: JsonRecord | undefined,
  seen: ReadSeen,
): Promise<JsonRecord | undefined> {
  return readUntilStill(link, started, { seen, pollsLeft: SETTLE_POLL_LIMIT });
}

async function readWhileRunning(link: ChildSessionLink, pollsLeft: number): Promise<boolean> {
  const reply = await callOnChild(link, "get_session");
  if (isMcpReplyError(reply)) {
    return false;
  }
  const { isStarting, isRunning } = sessionStatusFromReply(reply);
  if (!(isStarting || isRunning)) {
    return true;
  }
  if (pollsLeft <= 1) {
    return false;
  }
  // Stop can be held behind old-child termination, scope admission and replacement init.
  let interval = STOP_SLOW_POLL_MS;
  if (STOP_POLL_LIMIT - pollsLeft < STOP_FAST_POLLS) {
    interval = STOP_FAST_POLL_MS;
  }
  await link.sleep(interval);
  return await readWhileRunning(link, pollsLeft - 1);
}

/**
 * Reads the child with `get_session` until Desktop reports the child neither starting nor running, and
 * says whether it saw the turn end.
 */
function awaitTurnStopped(link: ChildSessionLink): Promise<boolean> {
  return readWhileRunning(link, STOP_POLL_LIMIT);
}

export type { ChildSessionLink, ReadSeen };
export { awaitTurnStopped, callOnChild, callSessionMgmt, readSettledChild, readStartedChild };
