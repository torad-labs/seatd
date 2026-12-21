import { createFakeAgy, type FakeAgy } from "./_acp-fake.ts";
import {
  type AgentVariant,
  answerConfig,
  type Held,
  MODEL_ROSTER,
  startingHeld,
} from "./_acp-model-config.ts";
import type { ConfigEvent } from "./_acp-model-config-event.ts";
import { isAsking, noteReply, readQuestions, readQuestionsAtClose } from "./_acp-model-questions.ts";
import { forgetPrompts, loseUnread, type ModelReads, noteTaken, settleReads } from "./_acp-model-reads.ts";
import { endingOf, promptMessagesOf, type TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, AcpConnection, AcpSessionDeps, JsonRecord, JsonValue } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Each launch of `agy` in the session model: prompts are taken or refused at the door, and steered prompts follow
 * `agentVariant` (`steer_done`, `steer_cancelled`, or `queue`). Answers and unread questions share one ordered channel.
 */

const ENDED: AcpAnswer = { kind: "ended" };
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED_TURN: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const STEER_ANSWER: ReadonlyMap<AgentVariant, AcpAnswer> = new Map([
  ["steer_done", END_TURN],
  ["steer_cancelled", CANCELLED_TURN],
]);
const START_FAILURE = "agy could not be started";
const INTERNAL_ERROR = -32_603;
const NOT_ADDED = "Can't add this prompt to session agy-sess-1: ";
const WAITING_REFUSAL: AcpAnswer = {
  kind: "refused",
  code: INTERNAL_ERROR,
  message: `${NOT_ADDED}the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
};
const STOPPING_REFUSAL: AcpAnswer = {
  kind: "refused",
  code: INTERNAL_ERROR,
  message: `${NOT_ADDED}the running prompt is being cancelled; wait for it to finish, then send this prompt again`,
};

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  readonly running: OpenPrompt[];
  readonly written: { readonly open: OpenPrompt; readonly answer: AcpAnswer }[];
  readonly unread: JsonRecord[];
  readonly held: Held;
  readonly opening: PromiseWithResolvers<AcpAnswer>[];
  hasTakenPrompt: boolean;
  readonly changing: {
    readonly done: PromiseWithResolvers<AcpAnswer>;
    readonly answer: AcpAnswer;
    readonly asked?: ConfigEvent | undefined;
  }[];
  isStopping: boolean;
  isClosed: boolean;
  hasExited: boolean;
}

interface LaunchWorld {
  readonly launches: Launch[];
  readonly trace: TraceEvent[];
  promptCount: number;
  canStart: boolean;
  isOpenSlow: boolean;
  readonly agentVariant: AgentVariant;
  readonly reads: ModelReads;
}

function endPrompt(world: Pick<LaunchWorld, "trace">, open: OpenPrompt, answer: AcpAnswer): void {
  const isAtDoor = answer === WAITING_REFUSAL || answer === STOPPING_REFUSAL;
  world.trace.push({
    kind: "prompt_end",
    prompt: open.prompt,
    ending: endingOf(answer),
    ...(isAtDoor && { isAtDoor }),
  });
  open.answer.resolve(answer);
}

/** An `agy` that ends never answers an open or a change it held: the session sees its connection end. */
function endOpens(launch: Launch): void {
  for (const open of launch.opening.splice(0)) {
    open.resolve(ENDED);
  }
  for (const { done } of launch.changing.splice(0)) {
    done.resolve(ENDED);
  }
}

/** The translator reads every answer `agy` has written, in order, its opens' first. */
function deliver(world: Pick<LaunchWorld, "trace">, launch: Launch): void {
  for (const open of launch.opening.splice(0)) {
    world.trace.push({ kind: "open_released", launch: launch.index });
    world.trace.push({ kind: "opened", launch: launch.index });
    open.resolve({ kind: "result", result: MODEL_ROSTER });
  }
  for (const { done, answer, asked } of launch.changing.splice(0)) {
    if (asked !== undefined) {
      asked.isHeld = false;
    }
    done.resolve(answer);
  }
  readQuestions(launch);
  for (const { open, answer } of launch.written.splice(0)) {
    endPrompt(world, open, answer);
  }
}

/** `agy` ends the oldest running prompt with `answer`, and the translator reads it and all written before it. */
function finishRunning(world: Pick<LaunchWorld, "trace" | "reads">, launch: Launch, answer: AcpAnswer): void {
  const next = launch.running.shift();
  if (next !== undefined) {
    if (launch.running.length === 0) {
      settleReads(world.reads, launch.index, { ending: endingOf(answer), running: [next] });
    } else {
      forgetPrompts(world.reads, [next]);
    }
    launch.written.push({ open: next, answer });
  }
  if (launch.running.length === 0) {
    launch.isStopping = false;
  }
  deliver(world, launch);
}

function doorRefusalOf(world: LaunchWorld, launch: Launch): AcpAnswer | undefined {
  if (launch.isStopping) {
    return STOPPING_REFUSAL;
  }
  if (isAsking(world.trace, launch.index)) {
    return WAITING_REFUSAL;
  }
  return undefined;
}

function takePrompt(world: LaunchWorld, launch: Launch, params: JsonRecord): Promise<AcpAnswer> {
  world.promptCount += 1;
  const open: OpenPrompt = { prompt: world.promptCount, answer: Promise.withResolvers<AcpAnswer>() };
  const messages = promptMessagesOf(params);
  world.trace.push({ kind: "prompt", launch: launch.index, prompt: open.prompt, ...messages });
  launch.hasTakenPrompt = true;
  const refusal = doorRefusalOf(world, launch);
  if (refusal !== undefined) {
    launch.written.push({ open, answer: refusal });
    return open.answer.promise;
  }
  const onSteer = STEER_ANSWER.get(world.agentVariant);
  if (onSteer !== undefined) {
    for (const steeredInto of launch.running.splice(0)) {
      launch.written.push({ open: steeredInto, answer: onSteer });
    }
  }
  noteTaken(world.reads, launch.index, { prompt: open.prompt, params });
  launch.running.push(open);
  return open.answer.promise;
}

function losePrompt(world: LaunchWorld, launch: Launch, params: JsonRecord): void {
  world.promptCount += 1;
  const prompt = world.promptCount;
  world.trace.push({ kind: "prompt", launch: launch.index, prompt, ...promptMessagesOf(params) });
  world.trace.push({ kind: "prompt_end", prompt, ending: "ended" });
}

function openAnswer(world: LaunchWorld, launch: Launch): Promise<AcpAnswer> | AcpAnswer {
  if (!world.isOpenSlow) {
    world.trace.push({ kind: "opened", launch: launch.index });
    return { kind: "result", result: MODEL_ROSTER };
  }
  const open = Promise.withResolvers<AcpAnswer>();
  launch.opening.push(open);
  world.trace.push({ kind: "open_held", launch: launch.index });
  return open.promise;
}

/** `answer`, held while `agy`'s open is slow; `asked` notes whether it is held (`isHeld`). */
function slowly(
  world: LaunchWorld,
  launch: Launch,
  answer: AcpAnswer,
  asked?: ConfigEvent,
): Promise<AcpAnswer> | AcpAnswer {
  if (!(world.isOpenSlow && launch.hasTakenPrompt)) {
    return answer;
  }
  const done = Promise.withResolvers<AcpAnswer>();
  if (asked !== undefined) {
    asked.isHeld = true;
  }
  launch.changing.push({ done, answer, asked });
  return done.promise;
}

function respondTo(
  world: LaunchWorld,
  launch: () => Launch,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<AcpAnswer> | AcpAnswer {
  const self = launch();
  if (self.isClosed || self.hasExited) {
    if (request.method === "session/prompt") {
      losePrompt(world, self, request.params);
    }
    return ENDED;
  }
  if (request.method === "session/new" || request.method === "session/resume") {
    return openAnswer(world, self);
  }
  if (request.method === "session/set_config_option") {
    const before = world.trace.length;
    const answer = answerConfig(world.trace, self, request.params);
    const asked = world.trace
      .slice(before)
      .find((event: TraceEvent): event is ConfigEvent => event.kind === "config");
    return slowly(world, self, answer, asked);
  }
  if (request.method === "session/set_mode") {
    world.trace.push({
      kind: "mode_set",
      launch: self.index,
      mode: stringField(request.params, "modeId") ?? "",
    });
    return slowly(world, self, { kind: "result", result: {} });
  }
  if (request.method !== "session/prompt") {
    return { kind: "result", result: {} };
  }
  return takePrompt(world, self, request.params);
}

/** A `session/cancel` reaching `launch` while it runs a prompt: it is stopping, until the prompt ends. */
function cancelled(world: LaunchWorld, launch: Launch, method: string): void {
  if (method === "session/cancel" && launch.running.length > 0) {
    launch.isStopping = true;
    world.trace.push({ kind: "cancel", launch: launch.index });
  }
}

function closeLaunch(world: LaunchWorld, launch: Launch): void {
  const unread = readQuestionsAtClose(launch);
  launch.isClosed = true;
  loseUnread(world.reads, launch.index);
  world.trace.push({ kind: "closed", launch: launch.index, unread });
  for (const open of [
    ...launch.written.splice(0).map((written) => written.open),
    ...launch.running.splice(0),
  ]) {
    endPrompt(world, open, ENDED);
  }
  endOpens(launch);
}

/** One launch of `agy`. Closing it ends what it holds, as a real channel ends the requests it still holds. */
function launchAgy(world: LaunchWorld): FakeAgy {
  const index = world.launches.length;
  const base = createFakeAgy((method: string, params: JsonRecord): Promise<AcpAnswer> | AcpAnswer =>
    respondTo(world, () => launch, { method, params }),
  );
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      notify: (method: string, params: JsonRecord): boolean => {
        cancelled(world, launch, method);
        return base.connection.notify(method, params);
      },
      notifyFlushed: (method: string, params: JsonRecord): Promise<boolean> => {
        cancelled(world, launch, method);
        return (
          base.connection.notifyFlushed?.(method, params) ??
          Promise.resolve(base.connection.notify(method, params))
        );
      },
      respond: (id: JsonValue, result: JsonRecord): boolean =>
        noteReply(world.trace, launch, { id, result }) && base.connection.respond(id, result),
      refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean =>
        noteReply(world.trace, launch, { id, result: undefined }) && base.connection.refuse(id, failure),
      close: (): void => {
        closeLaunch(world, launch);
        base.connection.close();
      },
    },
  };
  const launch: Launch = {
    index,
    agent,
    running: [],
    written: [],
    unread: [],
    held: startingHeld(),
    opening: [],
    changing: [],
    hasTakenPrompt: false,
    isStopping: false,
    isClosed: false,
    hasExited: false,
  };
  world.launches.push(launch);
  return agent;
}

function startAgyIn(world: LaunchWorld): AcpSessionDeps["startAgy"] {
  return (): Promise<{ readonly connection: AcpConnection | undefined; readonly reason: string }> => {
    if (!world.canStart) {
      world.trace.push({ kind: "start_failed" });
      return Promise.resolve({ connection: undefined, reason: START_FAILURE });
    }
    return Promise.resolve({ connection: launchAgy(world).connection, reason: "" });
  };
}

export type { Launch, LaunchWorld };
export { deliver, END_TURN, ENDED, endOpens, endPrompt, finishRunning, START_FAILURE, startAgyIn };
