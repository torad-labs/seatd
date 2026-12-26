import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { isGroupAlive } from "./_acp-job-probe.adapter.ts";
import { type End, endEach } from "./_acp-owned-processes.ts";
import { openWorld, type ProductWorld, type WorldOptions } from "./_acp-product-world.adapter.ts";
import { endsOf, isSuccess, replyTo, resultsIn, type StopReply, stopReplyOf } from "./_acp-stop-frames.ts";
import { stopOutcomeIn } from "./_acp-stop-outcome.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * One Desktop session on Gemini as a product test drives it (`acp-stop-product*.integration.test.ts`): Desktop's
 * side through the packaged launcher (`_acp-product-world.adapter.ts`), `agy`'s side through the stand-in's cues,
 * and the shell jobs the stand-in starts for the session (`_acp-stop-commands.ts`). Whether a job runs is asked of
 * the operating system (`_acp-job-probe.adapter.ts`), never of a frame.
 *
 * Every frame that tells Desktop a row is over, or answers a control, is kept with what the operating system said
 * of every job at the moment the frame was read (`_acp-stop-claims.ts` judges them). A frame read while a job still
 * ran was written while it still ran.
 */

/** A command `agy` runs and leaves running as a task. */
interface Job {
  readonly name: string;
  readonly callId: string;
  readonly command: string;
  /** The step `agy` made the call at, which numbers the task it makes of it. */
  step: number;
  /** The task `agy` makes of the call when it leaves it running: `<conversation>/task-<step>`. */
  taskId: string;
  /** The shell `agy` started, and the group it leads. */
  pid: number;
  pgid: number;
}

/** A job to start: its call is `call-<name>` and its step the conversation's next, unless the test says otherwise. */
interface JobSpec {
  readonly name: string;
  readonly command: string;
  readonly callId?: string;
  readonly step?: number;
}

/** A job `agy` left running, with Desktop's row for its task. */
interface Started {
  readonly job: Job;
  readonly row: string;
}

/** A frame that says a row ended or answers a control, with the groups that were alive as it was read. */
interface Claim {
  readonly frame: JsonRecord;
  readonly alive: readonly number[];
}

interface Session {
  readonly world: ProductWorld;
  readonly ends: End[];
  readonly jobs: Job[];
  readonly claims: Claim[];
  /** The `agy` conversation the session's calls are made in. */
  conversationId: string;
  nextRequest: number;
  /** How many of the messages `agy` was given a test has waited for. */
  heard: number;
}

function userLine(text: string): JsonRecord {
  return wireObject([
    ["type", "user"],
    ["uuid", crypto.randomUUID()],
    ["session_id", ""],
    ["parent_tool_use_id", null],
    ["priority", "default"],
    ["origin", { kind: "human" }],
    ["message", { role: "user", content: text }],
  ]);
}

function controlLine(requestId: string, request: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    ["request", request],
  ]);
}

/** Desktop's control request, sent and not waited for; the request's id. */
function requestControl(session: Session, request: JsonRecord): string {
  session.nextRequest += 1;
  const requestId = `desktop-${session.nextRequest}-${stringField(request, "subtype") ?? ""}`;
  session.world.send(controlLine(requestId, request));
  return requestId;
}

/** The answer to one of Desktop's control requests, waited for. */
async function controlReply(session: Session, requestId: string): Promise<JsonRecord> {
  return await session.world.frame({
    what: `the answer to ${requestId}`,
    wanted: (frame: JsonRecord): boolean => replyTo([frame], requestId) !== undefined,
  });
}

/** Desktop's control request, answered. */
async function control(session: Session, request: JsonRecord): Promise<JsonRecord> {
  return await controlReply(session, requestControl(session, request));
}

/** What the session's `agy` says of itself now. */
async function agyState(session: Session): Promise<JsonRecord> {
  const agy = await session.world.agy();
  return await agy.cue({ cue: "state" });
}

/** The person's messages whose turn is open in `agy` now. */
async function heldPromptsOf(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "messages")
    .filter(isJsonRecord)
    .filter((message) => message.isOpen === true)
    .flatMap((message) => stringField(message, "text") ?? []);
}

/** Waits for `agy` to be given a message with `text` in it, after the last one a test waited for. */
async function held(session: Session, text: string): Promise<void> {
  await session.world.until({
    what: `agy given a message with "${text}"`,
    settled: async () => {
      const given = await messagesGivenIn(session.world.root);
      const at = given.findIndex((message, index) => index >= session.heard && message.text.includes(text));
      session.heard = Math.max(session.heard, at + 1);
      return at >= 0;
    },
  });
}

/** The person's next message, taken by `agy` as a prompt it holds open. */
async function say(session: Session, text: string): Promise<void> {
  session.world.send(userLine(text));
  await held(session, text);
}

/** Waits for Desktop to be told one more turn ended than `before`. */
async function turnEnd(session: Session, before: number): Promise<void> {
  await session.world.until({
    what: "the turn's end",
    settled: () => resultsIn(session.world.frames) > before,
  });
}

/** `agy` says `text` and is done, unless its hook has it go on. */
async function endsTurn(session: Session, text: string): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "say", text });
  await agy.cue({ cue: "endTurn" });
}

/** `agy` says `text` and ends the prompt it holds; Desktop is told the turn ended. */
async function answer(session: Session, text: string): Promise<void> {
  const before = resultsIn(session.world.frames);
  await endsTurn(session, text);
  await turnEnd(session, before);
}

/** A whole turn of the parent session: asked, answered, ended. */
async function turn(session: Session, text: string): Promise<void> {
  await say(session, text);
  await answer(session, `Answer to: ${text}`);
}

function witness(session: Session, frame: JsonRecord): void {
  const isAnswer = frame.type === "control_response";
  const isNotification = frame.type === "system" && frame.subtype === "task_notification";
  if (isAnswer || isNotification) {
    const alive = session.jobs.filter((job) => job.pgid > 0 && isGroupAlive(job.pgid)).map((job) => job.pgid);
    session.claims.push({ frame, alive });
  }
}

/** The conversation the session's `agy` has open now. */
async function conversationOf(session: Session): Promise<string> {
  return stringField(await agyState(session), "conversation") ?? "";
}

/**
 * What the person picks on the launcher's own card about a change that would end what still runs: its last choice,
 * which makes the change now. An ordinary call's input asks nothing.
 */
function picksIn(input: JsonRecord): JsonRecord {
  const picked = arrayField(input, "questions")
    .filter(isJsonRecord)
    .map((asked) => {
      const now = arrayField(asked, "options").filter(isJsonRecord).at(-1);
      return [stringField(asked, "question") ?? "", stringField(now, "label") ?? ""] as const;
    });
  if (picked.length === 0) {
    return input;
  }
  return { ...input, answers: Object.fromEntries(picked) };
}

/** The choice that tells a card asking what is to happen to a command a Stop did not end. */
const LEAVE = "Leave it running";

/** Whether the card asks what is to happen to a command a Stop did not end. */
function isStopQuestion(input: JsonRecord): boolean {
  return arrayField(input, "questions")
    .filter(isJsonRecord)
    .flatMap((asked) => arrayField(asked, "options"))
    .some((option) => isJsonRecord(option) && option.label === LEAVE);
}

/** Their answer to a card. A Stop's question they close with no choice, so it comes to what the Stop found. */
function decisionOn(input: JsonRecord): JsonRecord {
  if (isStopQuestion(input)) {
    return { behavior: "deny", message: "Skipped." };
  }
  return { behavior: "allow", updatedInput: picksIn(input) };
}

/** The person allows every call Desktop asks about, once, and has a change made now. */
function allow(session: Session, frame: JsonRecord): void {
  const request = recordField(frame, "request");
  if (frame.type !== "control_request" || request?.subtype !== "can_use_tool") {
    return;
  }
  session.world.send(
    wireObject([
      ["type", "control_response"],
      [
        "response",
        wireObject([
          ["subtype", "success"],
          ["request_id", stringField(frame, "request_id") ?? ""],
          ["response", decisionOn(recordField(request, "input") ?? {})],
        ]),
      ],
    ]),
  );
}

/** Opens the session as Desktop does and gives `agy` the person's first message, which it holds. */
async function openSession(ends: End[], options: WorldOptions = {}): Promise<Session> {
  const world = await openWorld(ends, options);
  const given = await messagesGivenIn(world.root);
  const session: Session = {
    world,
    ends,
    jobs: [],
    claims: [],
    conversationId: "",
    nextRequest: 0,
    heard: given.length,
  };
  world.observe((frame: JsonRecord): void => {
    witness(session, frame);
    allow(session, frame);
  });
  await control(session, { subtype: "initialize", sdkMcpServers: [], mcpServers: {} });
  await say(session, "Start the work.");
  session.conversationId = await conversationOf(session);
  return session;
}

async function inSession(
  body: (session: Session) => Promise<void>,
  options: WorldOptions = {},
): Promise<void> {
  const ends: End[] = [];
  try {
    await body(await openSession(ends, options));
  } finally {
    endEach(ends);
  }
}

/** Desktop's Stop of a row, sent and not waited for; the request's id. */
function requestStop(session: Session, row: string): string {
  return requestControl(
    session,
    wireObject([
      ["subtype", "stop_task"],
      ["task_id", row],
    ]),
  );
}

/** What a Stop came to, once Desktop was answered with success and the translator's log names its outcome. */
async function stopReply(session: Session, requestId: string): Promise<StopReply> {
  const { world } = session;
  const reply = await controlReply(session, requestId);
  if (!isSuccess(reply)) {
    throw new Error(`the Stop ${requestId} was answered with an error: ${JSON.stringify(reply)}`);
  }
  await world.until({
    what: `the logged outcome of ${requestId}`,
    settled: () => stopOutcomeIn(world.stderr, requestId) !== undefined,
  });
  return stopReplyOf(stopOutcomeIn(world.stderr, requestId) ?? "");
}

/** Desktop's Stop of a row, answered. */
async function stop(session: Session, row: string): Promise<StopReply> {
  return await stopReply(session, requestStop(session, row));
}

/** Waits for Desktop to be told the row is over. */
async function rowEnded(session: Session, row: string): Promise<void> {
  await session.world.until({
    what: `the end of ${row}`,
    settled: () => endsOf(session.world.frames, row).length > 0,
  });
}

/** Closes Desktop's side, so that every frame the product will ever write has been read. */
async function closeSession(session: Session): Promise<number> {
  return await session.world.close();
}

export type { Job, JobSpec, Session, Started };
export {
  agyState,
  answer,
  closeSession,
  control,
  conversationOf,
  endsTurn,
  held,
  heldPromptsOf,
  inSession,
  openSession,
  requestStop,
  rowEnded,
  say,
  stop,
  stopReply,
  turn,
  turnEnd,
  userLine,
};
