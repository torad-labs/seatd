import { controlResponseRequestIdOf } from "./pipe-control-replay.policy.ts";
import type { JsonObject } from "./pipe-start-model.policy.ts";
import { parsedObject, recordIn } from "./pipe-start-model.policy.ts";
import { type PipeTimer, SYSTEM_TIMER, within } from "./pipe-timer.service.ts";

/*
 * The calls a Desktop pipe seat's launcher makes on Claude Desktop's own servers itself, over the program's channel
 * (docs/architecture.md section 2.1): `set_session_model` for a seat's model verb, and for a session this one started.
 * The program never asked them, so it never hears their answers: each goes out under an id of the launcher's own and
 * its answer is taken off the program's input. A call Desktop does not answer in time is given up, so a Desktop that
 * hangs cannot hold the launcher.
 */

/** Request ids of the calls this launcher makes to Desktop itself. */
const OWN_REQUEST_PREFIX = "seatd-pipe-model-";
const CALL_TIMEOUT_MS = 10_000;

interface DesktopCalls {
  /** Calls `message` on Desktop's `serverName`: its answer, or nothing when none came in time. */
  forward(
    serverName: string,
    message: JsonObject,
    options?: { readonly timeoutMs?: number },
  ): Promise<JsonObject | undefined>;
  /** Takes Desktop's answer to one of the launcher's own calls off the program's input: true when `line` was one. */
  tryTakeAnswer(line: string): boolean;
  stop(): void;
}

interface DesktopCallsOptions {
  writeToDesktop(line: string): void;
  onError?(line: string): void;
  uuid?(): string;
  readonly timeoutMs?: number;
  readonly timer?: PipeTimer;
}

/** The line that asks Desktop's `serverName` for `message`, under the launcher's own `requestId`. */
function callLineOf(requestId: string, serverName: string, message: JsonObject): string {
  const request = Object.fromEntries([
    ["subtype", "mcp_message"],
    ["server_name", serverName],
    ["message", message],
  ]);
  const frame = Object.fromEntries([
    ["type", "control_request"],
    ["request_id", requestId],
    ["request", request],
  ]);
  return JSON.stringify(frame);
}

/** The answer a line of Desktop's carries to one of the launcher's calls. */
function replyIn(line: string): JsonObject | undefined {
  const envelope = recordIn(parsedObject(line), "response");
  if (envelope?.subtype === "error") {
    const message = envelope.error;
    if (typeof message === "string" && message.length > 0) {
      return { error: { message } };
    }
    return { error: { message: "Desktop refused the MCP request" } };
  }
  if (envelope?.subtype !== "success") {
    return undefined;
  }
  return recordIn(recordIn(envelope, "response"), "mcp_response");
}

function createDesktopCalls(options: DesktopCallsOptions): DesktopCalls {
  const waiting = new Map<string, PromiseWithResolvers<JsonObject | undefined>>();
  const unanswered = new Set<string>();
  const timer = options.timer ?? SYSTEM_TIMER;
  const timers = new Set<() => void>();
  const uuid = options.uuid ?? ((): string => crypto.randomUUID());
  let isStopped = false;
  return {
    forward: async (
      serverName: string,
      message: JsonObject,
      callOptions?: { readonly timeoutMs?: number },
    ): Promise<JsonObject | undefined> => {
      if (isStopped) {
        return undefined;
      }
      const timeoutMs = callOptions?.timeoutMs ?? options.timeoutMs ?? CALL_TIMEOUT_MS;
      const requestId = `${OWN_REQUEST_PREFIX}${uuid()}`;
      const answered = Promise.withResolvers<JsonObject | undefined>();
      waiting.set(requestId, answered);
      options.writeToDesktop(callLineOf(requestId, serverName, message));
      const outcome = await within(timer, answered.promise, {
        milliseconds: timeoutMs,
        cancels: timers,
      });
      if (outcome.kind === "timeout") {
        waiting.delete(requestId);
        unanswered.add(requestId);
        options.onError?.(`seatd-pipe: Desktop did not answer call ${requestId} within ${timeoutMs}ms`);
        return undefined;
      }
      return outcome.value;
    },
    tryTakeAnswer: (line: string): boolean => {
      const requestId = controlResponseRequestIdOf(line);
      if (requestId?.startsWith(OWN_REQUEST_PREFIX) !== true) {
        return false;
      }
      const owned = waiting.get(requestId);
      if (owned === undefined) {
        return unanswered.delete(requestId);
      }
      owned.resolve(replyIn(line));
      waiting.delete(requestId);
      return true;
    },
    stop: (): void => {
      isStopped = true;
      for (const cancel of timers) {
        cancel();
      }
      timers.clear();
      for (const answered of waiting.values()) {
        answered.resolve(undefined);
      }
      waiting.clear();
      unanswered.clear();
    },
  };
}

export type { DesktopCalls };
export { createDesktopCalls };
