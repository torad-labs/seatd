import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { AgentCheck, Anchor, CheckMessage, ScenarioName } from "./check-data.types.ts";
import {
  commandAt,
  echoAt,
  givenAt,
  readAt,
  repliedAt,
  resultAt,
  sentAt,
  thoughtAt,
} from "./check-events.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import type { CheckSession } from "./check-session.port.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * Plays one scenario as Desktop: sends the agent check's words, waits for the moment the person's question is about,
 * and sends what the person would send then, as Desktop sends it. It measures nothing itself; the questions are
 * answered afterwards from the timeline (`check-questions.policy.ts`).
 */

/** How long Desktop leaves between saying a message waits and sending it, as the probe of Desktop saw. */
const WAITING_LEAD_MS = 300;
const MS_PER_SECOND = 1000;
/** What the first message held is called, in each scenario that holds messages. */
const HELD_LABEL = { heldAtStop: "the first held message", exitHolding: "the held message" } as const;
/** What each anchor waits for, in the person's words. */
const AWAITED: Readonly<Record<Anchor, string>> = {
  firstCommand: "command",
  background: "background command",
  backgroundThought: "thought after starting its background command",
};

interface Driving {
  readonly session: CheckSession;
  readonly check: AgentCheck;
  /** Unique to this run; every message's marker starts with it. */
  readonly runId: string;
  newId(): string;
  readonly sent: { count: number };
}

function wordsOf(driving: Driving, text: string, marker: string): string {
  return text.replaceAll("{marker}", marker).replaceAll("{background}", driving.check.backgroundCommand);
}

/** Sends a user message as Desktop does, with its priority when it has one. */
function sendMessage(
  driving: Driving,
  input: { readonly label: string; readonly words: CheckMessage; readonly priority?: string },
): SentMessage {
  driving.sent.count += 1;
  const marker = `${driving.runId}-${driving.sent.count}`;
  const message: SentMessage = {
    label: input.label,
    uuid: driving.newId(),
    marker,
    reply: input.words.reply,
  };
  driving.session.write(
    wireObject([
      ["type", "user"],
      [
        "message",
        { role: "user", content: [{ type: "text", text: wordsOf(driving, input.words.text, marker) }] },
      ],
      ["parent_tool_use_id", null],
      ["session_id", ""],
      ["uuid", message.uuid],
      ["priority", input.priority],
    ]),
  );
  return message;
}

function sendRequest(
  driving: Driving,
  input: { readonly label: string; readonly request: JsonRecord },
): SentRequest {
  const requestId = driving.newId();
  driving.session.write(
    wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", input.request],
    ]),
  );
  return { label: input.label, requestId };
}

/** Says the next message waits, as Desktop does when the person sends during a turn, then sends it. */
async function sendMidTurn(driving: Driving, words: CheckMessage): Promise<SentMessage> {
  sendRequest(driving, {
    label: "message waiting",
    request: { subtype: "set_message_waiting", waiting: true },
  });
  await pause(WAITING_LEAD_MS);
  return sendMessage(driving, { label: "the later message", words });
}

function firstOf(driving: Driving, name: ScenarioName): SentMessage {
  const words = driving.check.scenarios[name];
  return sendMessage(driving, {
    label: "the first message",
    words: { text: words.prompt, reply: words.reply },
  });
}

function runOf(driving: Driving, run: Partial<ScenarioRun> & Pick<ScenarioRun, "name">): ScenarioRun {
  return {
    first: undefined,
    steered: undefined,
    later: undefined,
    sendNow: undefined,
    anchorAt: undefined,
    stopped: undefined,
    ...run,
    endAt: driving.session.now(),
  };
}

function seconds(ms: number): string {
  return `${Math.round(ms / MS_PER_SECOND)} s`;
}

/** A turn that should end at the reply: the first message, its reply and result, and for one, a next message. */
async function playReplyTurn(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const sent = sentAt(timeline, first) ?? session.now();
  const replied = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => repliedAt(timeline, { word: first.reply, after: sent }),
  });
  if (replied === undefined) {
    const stopped = `the agent did not reply ${first.reply} within ${seconds(check.times.scenarioMs)}`;
    return runOf(driving, { name, first, stopped });
  }
  await waitFor(session, { ms: check.bounds.turnEndMs, find: () => resultAt(timeline, replied) });
  if (name !== "replyEndsTurn") {
    return runOf(driving, { name, first });
  }
  const later = sendMessage(driving, { label: "the next message", words: check.next });
  await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => readAt(timeline, { message: later, rule: check.read }),
  });
  return runOf(driving, { name, first, later });
}

/**
 * Waits for the moment a mid-turn message is about: the agent's first command, its background one, or the first thought
 * it streams after starting its background one, the step it then thinks in.
 */
async function anchorOf(
  driving: Driving,
  input: { readonly name: ScenarioName; readonly first: SentMessage },
): Promise<number | undefined> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const after = sentAt(timeline, input.first) ?? session.now();
  const { anchor } = check.scenarios[input.name];
  let text: string | undefined;
  if (anchor === "background" || anchor === "backgroundThought") {
    text = check.backgroundCommand;
  }
  const started = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => commandAt(timeline, { rule: check.commandStarted, after, text }),
  });
  if (started === undefined || anchor !== "backgroundThought") {
    return started;
  }
  return await waitFor(session, { ms: check.times.scenarioMs, find: () => thoughtAt(timeline, started) });
}

/** A message sent while the agent works: after its first command, or its background one, and a pause. */
async function playMidTurn(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchorAt = await anchorOf(driving, { name, first });
  if (anchorAt === undefined) {
    const awaited = AWAITED[check.scenarios[name].anchor ?? "firstCommand"];
    const stopped = `the agent showed no ${awaited} within ${seconds(check.times.scenarioMs)}`;
    return runOf(driving, { name, first, stopped });
  }
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  const later = await sendMidTurn(driving, check.next);
  const read = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => {
      if (givenAt(timeline, later) === undefined) {
        return;
      }
      return readAt(timeline, { message: later, rule: check.read });
    },
  });
  if (read !== undefined) {
    // Desktop is shown the message as taken in at the read: watched past it for as long as that may take.
    const echoWaitMs = check.bounds.echoMs + check.times.sameMomentMs;
    await waitFor(session, { ms: echoWaitMs, find: () => echoAt(timeline, later) });
  }
  return runOf(driving, { name, first, later, anchorAt });
}

/** A message steered in, Send now on it, then a later message: the order the person's incident took. */
async function playSendNow(driving: Driving): Promise<ScenarioRun> {
  const name: ScenarioName = "sendNow";
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchorAt = await anchorOf(driving, { name, first });
  if (anchorAt === undefined) {
    return runOf(driving, { name, first, stopped: "the agent started no background command" });
  }
  await pause(anchorAt + check.scenarios.sendNow.delayMs - session.now());
  const steered = sendMessage(driving, {
    label: "the steered message",
    words: check.steer,
    priority: "next",
  });
  const sendNow = sendRequest(driving, {
    label: "Send now",
    request: wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", steered.uuid],
      ["priority", "now"],
    ]),
  });
  await pause(check.scenarios.sendNow.holdMs);
  const later = await sendMidTurn(driving, check.next);
  await waitFor(session, { ms: check.times.scenarioMs, find: () => givenAt(timeline, later) });
  return runOf(driving, { name, first, steered, later, sendNow, anchorAt });
}

/**
 * Messages sent while the agent thinks, each asking it to run a command of its own, then, before it reads them, what
 * the person's own case took: Stop with two held (`heldAtStop`), or the agent ending with one held (`exitHolding`).
 * The check waits for the result of the turn they make.
 */
async function playHeld(driving: Driving, name: "heldAtStop" | "exitHolding"): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchorAt = await anchorOf(driving, { name, first });
  if (anchorAt === undefined) {
    const stopped = `the agent showed no ${AWAITED.backgroundThought} within ${seconds(check.times.scenarioMs)}`;
    return runOf(driving, { name, first, stopped });
  }
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  sendRequest(driving, {
    label: "message waiting",
    request: { subtype: "set_message_waiting", waiting: true },
  });
  await pause(WAITING_LEAD_MS);
  const steered = sendMessage(driving, { label: HELD_LABEL[name], words: check.act });
  let later: SentMessage | undefined;
  if (name === "heldAtStop") {
    later = sendMessage(driving, { label: "the second held message", words: check.act });
  }
  await pause(check.scenarios[name].holdMs);
  if (name === "heldAtStop") {
    sendRequest(driving, { label: "Stop", request: { subtype: "interrupt" } });
  } else {
    const ended = session.endAgent();
    if (ended !== "sent") {
      return runOf(driving, { name, first, steered, anchorAt, stopped: `the agent was not ended: ${ended}` });
    }
  }
  const isResultOf = (seen: Observation): boolean =>
    seen.source === "desktopOut" &&
    seen.record.type === "result" &&
    seen.record.user_message_uuid === steered.uuid;
  await waitFor(session, { ms: check.times.scenarioMs, find: () => timeline.find(isResultOf)?.at });
  return runOf(driving, { name, first, steered, later, anchorAt });
}

function playScenario(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  if (name === "replyEndsTurn" || name === "parallelCommands") {
    return playReplyTurn(driving, name);
  }
  if (name === "sendNow") {
    return playSendNow(driving);
  }
  if (name === "heldAtStop" || name === "exitHolding") {
    return playHeld(driving, name);
  }
  return playMidTurn(driving, name);
}

export type { Driving };
export { playScenario, sendRequest };
