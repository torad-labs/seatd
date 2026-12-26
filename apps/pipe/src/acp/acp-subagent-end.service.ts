import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { askOwnQuestion } from "./acp-own-question.service.ts";
import { interruptAgyTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { AgyStop } from "./acp-session-stop.policy.ts";
import { endingSubagent, stopConfirmMsOf } from "./acp-stop-by-agy.service.ts";
import { hasEndedWithin } from "./acp-subagent-cancel.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import type { SubagentPlace } from "./agy-connection.types.ts";

/*
 * A subagent that goes on after a Stop told it to end at its next step: one that writes a long answer, or waits on a
 * long command, takes none for minutes (agy 1.6.4). `agy`'s own tool ends that one alone, so the conversation's `agy` is
 * told to use it, which takes a model call. Where that does not end it in time, or its process no longer has the
 * conversation, only the end of the process is left. With nothing else in the process that is done. With other work
 * in it the person is asked, on a question that is withdrawn once the subagent ends by itself.
 */

/** How long `agy`'s model may take to end a subagent: it was seen to take 13 s, and Desktop waits 20 s for a Stop. */
const DEFAULT_SUBAGENT_KILL_MS = 14_000;
const NOW = "End it now";
const LEAVE = "Let it end by itself";

/** A stopped subagent that still runs. */
interface GoingOn {
  readonly live: LiveSession;
  readonly taskId: string;
  readonly description: string;
  readonly conversationId: string;
  /** Settled once its row has ended, or its connection has closed. */
  readonly ended: Promise<boolean>;
}

/** The subagents the person is being asked about, by session. */
const asking = new WeakMap<LiveSession, Set<string>>();

/** What ends with the subagent's process beside it, in words. */
function besideOf({ live }: GoingOn, place: SubagentPlace): string {
  const work = place.beside.map((name) => `"${live.drawer.descriptionOf(name) ?? name}"`);
  if (place.isInTurn) {
    work.push("the turn Gemini is in");
  }
  return work.join(", ");
}

function endWithProcess(state: AcpSessionState, subagent: GoingOn, place: SubagentPlace): void {
  const { live, conversationId } = subagent;
  if (place.isInTurn) {
    interruptAgyTurn(state);
  }
  live.connection.endSubagentProcess(conversationId, (task) => live.drawer.endStoppedTask(task));
}

/** Where the subagent runs; nothing once it, or its connection, is gone. */
function placeOf(state: AcpSessionState, { live, conversationId }: GoingOn): SubagentPlace | undefined {
  if (state.live !== live) {
    return undefined;
  }
  return live.connection.placeOfSubagent(conversationId);
}

/** Has the person say whether what runs beside the subagent ends with it, and again when that is other work by then. */
async function askToEnd(state: AcpSessionState, subagent: GoingOn, place: SubagentPlace): Promise<void> {
  const { ended, description } = subagent;
  const over = new AbortController();
  const note = (): void => over.abort();
  void ended.then(note, note);
  const beside = besideOf(subagent, place);
  const choice = await askOwnQuestion(state, {
    question: `"${description}" was told to stop and is still busy. Ending it now also ends ${beside}. What should happen?`,
    choices: [
      { label: NOW, description: `Also ends ${beside}` },
      { label: LEAVE, description: "It goes no further after its current step, and nothing else ends" },
    ],
    signal: over.signal,
  });
  const now = placeOf(state, subagent);
  if (choice !== NOW || now === undefined) {
    return;
  }
  const isMore = now.beside.some((name) => !place.beside.includes(name)) || (now.isInTurn && !place.isInTurn);
  if (isMore) {
    await askToEnd(state, subagent, now);
  } else {
    endWithProcess(state, subagent, now);
  }
}

/** Asks, unless the person is being asked about the subagent already. The Stop does not wait for the answer. */
function askOnce(state: AcpSessionState, subagent: GoingOn, place: SubagentPlace): void {
  const { live, taskId } = subagent;
  const open = asking.get(live) ?? new Set<string>();
  asking.set(live, open);
  if (open.has(taskId)) {
    return;
  }
  open.add(taskId);
  const answered = askToEnd(state, subagent, place).finally((): boolean => open.delete(taskId));
  void answered.catch((error: unknown): void =>
    state.deps.log(`seatd-pipe: could not ask about a subagent being stopped: ${describeError(error)}`),
  );
}

/** Ends a subagent that goes on after its Stop, or has the person decide. */
async function endGoingOn(state: AcpSessionState, subagent: GoingOn): Promise<AgyStop> {
  const { live, taskId, ended } = subagent;
  if (asking.get(live)?.has(taskId) === true) {
    return "pending";
  }
  const timer = timerOf(state.deps);
  if (placeOf(state, subagent)?.isParked === false) {
    live.connection.act(endingSubagent(subagent));
    if (await hasEndedWithin(timer, state.deps.subagentKillMs ?? DEFAULT_SUBAGENT_KILL_MS, ended)) {
      return "stopped";
    }
  }
  const place = placeOf(state, subagent);
  if (place === undefined) {
    if (state.live === live) {
      live.drawer.endStoppedTask(taskId);
    }
    return "gone";
  }
  if (place.beside.length > 0 || place.isInTurn) {
    askOnce(state, subagent, place);
    return "pending";
  }
  endWithProcess(state, subagent, place);
  if (await hasEndedWithin(timer, stopConfirmMsOf(state), ended)) {
    return "stopped";
  }
  return "pending";
}

export { endGoingOn };
