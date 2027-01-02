import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { AgentCheck, Anchor, CheckMessage, ScenarioName } from "./check-data.types.ts";
import { repliedAt, resultAt, resultsNaming, resultWords, sentAt } from "./check-events.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import type { CheckSession } from "./check-session.port.ts";
import { firstStep } from "./check-steps.policy.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * What every scenario is played with: the messages and control requests the check sends as Desktop sends them, and the
 * waits for the agent to have done what the person's question is about.
 */

/** How long Desktop leaves between saying a message waits and sending it, as the probe of Desktop saw. */
const WAITING_LEAD_MS = 300;
const MS_PER_SECOND = 1000;
/** What the agent did not do when an anchor never came, in the person's words. */
const NEVER_CAME: Readonly<Record<Anchor, string>> = {
  firstCommand: "started no command",
  background: "started no background command",
  afterBackground: "sent no command to the background",
  ownCommand: "did not start the command it was asked for",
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
  return text
    .replaceAll("{marker}", marker)
    .replaceAll("{background}", driving.check.backgroundCommand)
    .replaceAll("{endless}", driving.check.endlessCommand);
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

/** A scenario's run with nothing sent yet. */
const NOTHING_SENT: Omit<ScenarioRun, "name" | "endAt"> = {
  first: undefined,
  steered: undefined,
  later: undefined,
  sendNow: undefined,
  change: undefined,
  stopTask: undefined,
  anchorAt: undefined,
  stopped: undefined,
  notApplicable: undefined,
  trouble: undefined,
};

function runOf(driving: Driving, run: Partial<ScenarioRun> & Pick<ScenarioRun, "name">): ScenarioRun {
  return { ...NOTHING_SENT, ...run, endAt: driving.session.now() };
}

function seconds(ms: number): string {
  return `${Math.round(ms / MS_PER_SECOND)} s`;
}

/** Why nothing more is to be waited for, once the first message's turn ended without what the scenario waits for. */
function endedFirst(
  timeline: readonly Observation[],
  { first, missed }: { readonly first: SentMessage; readonly missed: string },
): string | undefined {
  const [ended] = resultsNaming(timeline, [first]);
  if (ended === undefined) {
    return undefined;
  }
  if (ended.record.is_error === true) {
    return `the agent ${missed}, its turn ended in an error: ${JSON.stringify(resultWords(ended.record))}`;
  }
  return `the agent ${missed} before its turn ended`;
}

/** The first message, up to the result after its reply; `stopped` says why the reply never came. */
async function playFirstTurn(
  driving: Driving,
  name: ScenarioName,
): Promise<{ readonly first: SentMessage; readonly stopped: string | undefined }> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const sent = sentAt(timeline, first) ?? session.now();
  const missed = `did not reply ${first.reply}`;
  const replied = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () =>
      repliedAt(timeline, { word: first.reply, after: sent }) ?? endedFirst(timeline, { first, missed }),
  });
  if (replied === undefined) {
    return { first, stopped: `the agent ${missed} within ${seconds(check.times.scenarioMs)}` };
  }
  if (typeof replied === "string") {
    return { first, stopped: replied };
  }
  await waitFor(session, { ms: check.bounds.turnEndMs, find: () => resultAt(timeline, replied) });
  return { first, stopped: undefined };
}

/**
 * Waits for the moment a mid-turn message is about: the agent's first command, its background one, the moment that one
 * gives it back its turn, when it goes on to think, or the command that holds the first message's marker. `stopped` says
 * why that moment never came.
 */
async function anchorOf(
  driving: Driving,
  input: { readonly name: ScenarioName; readonly first: SentMessage },
): Promise<{ readonly anchorAt: number } | { readonly stopped: string }> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const { first } = input;
  const after = sentAt(timeline, first) ?? session.now();
  const anchor = check.scenarios[input.name].anchor ?? "firstCommand";
  const missed = NEVER_CAME[anchor];
  let text: string | undefined;
  if (anchor === "background" || anchor === "afterBackground") {
    text = check.backgroundCommand;
  } else if (anchor === "ownCommand") {
    text = first.marker;
  }
  const found = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => {
      const step = firstStep(timeline, { after, text });
      let at = step?.startAt;
      if (anchor === "afterBackground") {
        at = step?.endAt;
      }
      return at ?? endedFirst(timeline, { first, missed });
    },
  });
  if (typeof found === "number") {
    return { anchorAt: found };
  }
  return { stopped: found ?? `the agent ${missed} within ${seconds(check.times.scenarioMs)}` };
}

export type { Driving };
export {
  anchorOf,
  firstOf,
  NOTHING_SENT,
  playFirstTurn,
  runOf,
  sendMessage,
  sendMidTurn,
  sendRequest,
  WAITING_LEAD_MS,
};
