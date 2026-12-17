import { createFakeAgy, type FakeAgy } from "./_acp-fake.ts";
import { answerConfig, type Held, MODEL_ROSTER, startingHeld } from "./_acp-model-config.ts";
import { forgetPrompts, forgetUnread, keepUnread, type ModelReads, noteTaken } from "./_acp-model-reads.ts";
import { endingOf, promptMessagesOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, AcpConnection, AcpSessionDeps, JsonRecord, JsonValue } from "./acp.types.ts";

/*
 * Each launch of `agy` in the session model, which handles prompts as agy 1.5.17 was seen to:
 * - a prompt is taken or refused the moment it arrives. It is refused at the door while `agy` waits for an answer to
 *   a permission or question it asked, or is stopping the running prompt after `session/cancel`, with the words it
 *   sends then (`_acp-steer-scene.ts`). Taken, it becomes the running prompt, and any prompt it was steered into is
 *   answered done at once: `agy` answers the first prompt and goes on with the work, the new message read at its next
 *   step (measured November 24, 2026). So at most one prompt runs, and a steered prompt is never done before the one
 *   it was steered into; only a refusal at the door can come first;
 * - `agy` writes each answer to one channel, which carries them in the order written. What it decides on arrival
 *   waits in that channel until the model delivers it, so the translator may act before it sees an answer already
 *   given; `finish` decides the running prompt and delivers everything written;
 * - a launch that exits first delivers what it wrote and then ends the running prompt; one the session closes ends
 *   everything, as a closed channel ends the requests it still holds. A prompt sent to a launch that exited or was
 *   closed is given and ends at once, unanswered: the translator gave it, and no `agy` was there to take it.
 * While the model holds starting down, a start fails as it does when `agy` cannot run, with no connection and its
 * reason (`openLiveAcpSession`). A change of model or thinking level is taken or refused as `_acp-model-config.ts`
 * says, and a session opened or resumed answers with that roster. While the model holds `agy` slow, its answer to an
 * open or to a change of model or level waits, as a real one takes a while, until the model delivers what `agy`
 * wrote, so Desktop and `agy` can act while one is in flight; a change of mode waits as well, once `agy` has run a
 * prompt (the changes an open makes are part of the open, answered with it). A change is decided when it arrives.
 * `agy` takes every mode: those Desktop's modes map to are all agy's own (agy 1.5.15).
 * Every other request is answered at once.
 */

/** What an `agy` that ended answers. */
const ENDED: AcpAnswer = { kind: "ended" };
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
/** Why a start fails while the model holds starting down. */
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
/** The requests of `agy`'s that wait on the person: while one is unanswered, `agy` refuses a new prompt. */
const QUESTIONS: ReadonlySet<string> = new Set(["session/request_permission", "elicitation/create"]);

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  /** The prompt `agy` is working on, if any. */
  readonly running: OpenPrompt[];
  /** Answers `agy` wrote that the translator has not read yet, in the order written. */
  readonly written: { readonly open: OpenPrompt; readonly answer: AcpAnswer }[];
  /** The model and thinking level this launch holds. */
  readonly held: Held;
  /** Opens (`session/new`, `session/resume`) `agy` has yet to answer while it is slow. */
  readonly opening: PromiseWithResolvers<AcpAnswer>[];
  /** Whether this launch has taken a prompt: before that, its changes are the open's own. */
  hasTakenPrompt: boolean;
  /** Answers to changes of model or level `agy` decided and has yet to give while it is slow. */
  readonly changing: { readonly done: PromiseWithResolvers<AcpAnswer>; readonly answer: AcpAnswer }[];
  isStopping: boolean;
  isClosed: boolean;
  hasExited: boolean;
}

interface LaunchWorld {
  /** Every launch of `agy`, in order; only the last can be live. */
  readonly launches: Launch[];
  readonly trace: TraceEvent[];
  promptCount: number;
  /** Whether `agy` starts when the session starts it. */
  canStart: boolean;
  /** Whether `agy` holds its answer to an open or a change of settings until the model delivers it. */
  isOpenSlow: boolean;
  /** What `agy` has read of the prompts it took, and its transcript (`_acp-model-reads.ts`). */
  readonly reads: ModelReads;
}

function endPrompt(world: Pick<LaunchWorld, "trace">, open: OpenPrompt, answer: AcpAnswer): void {
  world.trace.push({ kind: "prompt_end", prompt: open.prompt, ending: endingOf(answer) });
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
  for (const { done, answer } of launch.changing.splice(0)) {
    done.resolve(answer);
  }
  for (const { open, answer } of launch.written.splice(0)) {
    endPrompt(world, open, answer);
  }
}

/**
 * `agy` ends the running prompt with `answer`, and the translator reads it and all written before it. Stopped, it keeps
 * what it had not read; done, it has read all; failed, it does not hold the prompt it failed, as a refusal says (`agy`
 * was never seen to fail a prompt it took).
 */
function finishRunning(world: Pick<LaunchWorld, "trace" | "reads">, launch: Launch, answer: AcpAnswer): void {
  const ending = endingOf(answer);
  if (ending === "cancelled") {
    keepUnread(world.reads, launch.index);
  } else if (ending === "done") {
    forgetUnread(world.reads, launch.index);
  } else if (ending === "refused") {
    forgetPrompts(world.reads, launch.running);
  }
  for (const open of launch.running.splice(0)) {
    launch.written.push({ open, answer });
  }
  launch.isStopping = false;
  deliver(world, launch);
}

/** Whether a question `agy` asked on this launch is still unanswered. */
function isAsking(trace: Trace, launch: number): boolean {
  const open = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "ask" && event.launch === launch && QUESTIONS.has(event.method)) {
      open.set(String(event.id), (open.get(String(event.id)) ?? 0) + 1);
    } else if (event.kind === "reply" && event.launch === launch) {
      open.set(String(event.id), (open.get(String(event.id)) ?? 0) - 1);
    }
  }
  return [...open.values()].some((count) => count > 0);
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
  world.trace.push({
    kind: "prompt",
    launch: launch.index,
    prompt: open.prompt,
    ...promptMessagesOf(params),
  });
  launch.hasTakenPrompt = true;
  const refusal = doorRefusalOf(world, launch);
  if (refusal !== undefined) {
    launch.written.push({ open, answer: refusal });
    return open.answer.promise;
  }
  for (const steeredInto of launch.running.splice(0)) {
    launch.written.push({ open: steeredInto, answer: END_TURN });
  }
  noteTaken(world.reads, launch.index, { prompt: open.prompt, params });
  launch.running.push(open);
  return open.answer.promise;
}

/** A prompt sent to a launch that ended: given, and ended at once by the closed channel. */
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

/** A change's answer, held while `agy` is slow and past its open. */
function slowly(world: LaunchWorld, launch: Launch, answer: AcpAnswer): Promise<AcpAnswer> | AcpAnswer {
  if (!(world.isOpenSlow && launch.hasTakenPrompt)) {
    return answer;
  }
  const done = Promise.withResolvers<AcpAnswer>();
  launch.changing.push({ done, answer });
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
    return slowly(world, self, answerConfig(world.trace, self, request.params));
  }
  if (request.method === "session/set_mode") {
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

/** One launch of `agy`. Closing it ends what it holds, as a real channel ends the requests it still holds. */
function launchAgy(world: LaunchWorld): FakeAgy {
  const index = world.launches.length;
  const base = createFakeAgy((method: string, params: JsonRecord): Promise<AcpAnswer> | AcpAnswer =>
    respondTo(world, () => launch, { method, params }),
  );
  const noteCancel = (method: string): void => cancelled(world, launch, method);
  const replied = (id: JsonValue): void => {
    world.trace.push({ kind: "reply", launch: index, id });
  };
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      notify: (method: string, params: JsonRecord): boolean => {
        noteCancel(method);
        return base.connection.notify(method, params);
      },
      notifyFlushed: (method: string, params: JsonRecord): Promise<boolean> => {
        noteCancel(method);
        return (
          base.connection.notifyFlushed?.(method, params) ??
          Promise.resolve(base.connection.notify(method, params))
        );
      },
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        replied(id);
        return base.connection.respond(id, result);
      },
      refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean => {
        replied(id);
        return base.connection.refuse(id, failure);
      },
      close: (): void => {
        launch.isClosed = true;
        keepUnread(world.reads, index);
        world.trace.push({ kind: "closed", launch: index });
        const held = [...launch.written.splice(0).map(({ open }) => open), ...launch.running.splice(0)];
        for (const open of held) {
          endPrompt(world, open, ENDED);
        }
        endOpens(launch);
        base.connection.close();
      },
    },
  };
  const launch: Launch = {
    index,
    agent,
    running: [],
    written: [],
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

/** The session's `startAgy`: a new launch, or, while starting is held down, a failure the trace records. */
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
