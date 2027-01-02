import { asideAgy, createFakeAgy, type FakeAgy } from "./_acp-fake-connection.ts";
import { ENDED, START_FAILURE } from "./_acp-model-answers.ts";
import { answerChange, answerOpen, dropUnofferedEffort, startingHeld } from "./_acp-model-config.ts";
import type { HeldOpen, Launch, LaunchWorld, OpenPrompt } from "./_acp-model-launch.types.ts";
import { noteReply, readUnread, readUnreadAtClose } from "./_acp-model-questions.ts";
import { forgetUnread, noteTaken } from "./_acp-model-reads.ts";
import { endingOf, promptMessagesOf } from "./_acp-model-trace.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * Each launch of `agy` in the session model. A prompt given while it runs one joins that turn, and all the prompts of a
 * turn end together, with one answer. `agy` is given those that join it before a model call, all that came by then. Of
 * those it never read, the ones from the first numbered a multiple of `UNGIVEN_EVERY` were not given; any before were,
 * just before the end, with no time left for a read to show.
 */

const UNGIVEN_EVERY = 4;

/** `agy`'s turn is over: every prompt of it gets `answer`. */
function endTurn(world: Pick<LaunchWorld, "trace" | "reads">, launch: Launch, answer: AgentAnswer): void {
  const unread = world.reads.unread.map(({ prompt }) => prompt);
  let ungivenFrom = Number.POSITIVE_INFINITY;
  if (endingOf(answer) !== "done") {
    ungivenFrom = unread.find((prompt) => prompt % UNGIVEN_EVERY === 0) ?? ungivenFrom;
  }
  forgetUnread(world.reads, launch.index);
  for (const open of launch.running.splice(0)) {
    const isUngiven = open.prompt >= ungivenFrom;
    world.trace.push({ kind: "prompt_end", prompt: open.prompt, ending: endingOf(answer), isUngiven });
    open.answer.resolve({ ...answer, isUngiven });
  }
}

/** An `agy` that ends never answers an open it held: the session sees its connection end. */
function endOpens(launch: Launch): void {
  for (const open of launch.opening.splice(0)) {
    open.done.resolve(ENDED);
  }
}

/** The translator reads all `agy` told it, its opens' answers first. */
function deliver(world: Pick<LaunchWorld, "trace">, launch: Launch): void {
  for (const open of launch.opening.splice(0)) {
    world.trace.push({ kind: "open_released", launch: launch.index });
    open.done.resolve(open.answer());
  }
  readUnread(launch);
}

function takePrompt(world: LaunchWorld, launch: Launch, params: JsonRecord): Promise<AgentAnswer> {
  if (launch.running.length === 0) {
    dropUnofferedEffort(world.trace, launch);
  }
  world.promptCount += 1;
  const open: OpenPrompt = { prompt: world.promptCount, answer: Promise.withResolvers<AgentAnswer>() };
  world.trace.push({
    kind: "prompt",
    launch: launch.index,
    prompt: open.prompt,
    ...promptMessagesOf(params),
  });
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

function opened(world: LaunchWorld, launch: Launch, params: JsonRecord): Promise<AgentAnswer> | AgentAnswer {
  const open: HeldOpen = {
    done: Promise.withResolvers<AgentAnswer>(),
    answer: (): AgentAnswer => answerOpen(world.trace, launch, params),
  };
  if (!world.isOpenSlow) {
    return open.answer();
  }
  launch.opening.push(open);
  world.trace.push({ kind: "open_held", launch: launch.index });
  return open.done.promise;
}

function respondTo(
  world: LaunchWorld,
  self: Launch,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<AgentAnswer> | AgentAnswer {
  if (self.isClosed || self.hasExited) {
    if (request.method === "prompt") {
      losePrompt(world, self, request.params);
    }
    return ENDED;
  }
  if (request.method === "configure") {
    return answerChange(world, self, request.params);
  }
  if (request.method === "prompt") {
    return takePrompt(world, self, request.params);
  }
  return opened(world, self, request.params);
}

/** A stop reaching `launch`: with no turn running it stops nothing. */
function stopped(world: LaunchWorld, launch: Launch): void {
  if (!(launch.isClosed || launch.hasExited) && launch.running.length > 0) {
    world.trace.push({ kind: "cancel", launch: launch.index });
  }
}

function closeLaunch(world: LaunchWorld, launch: Launch): void {
  const unread = readUnreadAtClose(launch);
  launch.isClosed = true;
  world.trace.push({ kind: "closed", launch: launch.index, unread });
  endTurn(world, launch, ENDED);
  endOpens(launch);
}

/** One launch of `agy`. Closing it ends what it holds, as a real `agy` that ends does. */
function launchAgy(world: LaunchWorld): FakeAgy {
  const index = world.launches.length;
  const base = createFakeAgy((method: string, params: JsonRecord): Promise<AgentAnswer> | AgentAnswer =>
    respondTo(world, launch, { method, params }),
  );
  const { connection } = base;
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...connection,
      stop: (): void => {
        stopped(world, launch);
        connection.stop();
      },
      allow: (id: string): void => {
        noteReply(world.trace, launch, { id, decision: "allow" });
        connection.allow(id);
      },
      refuse: (id: string, reason: string): void => {
        noteReply(world.trace, launch, { id, decision: "refuse" });
        connection.refuse(id, reason);
      },
      reply: (id: string, text: string): void => {
        noteReply(world.trace, launch, { id, decision: "reply" });
        connection.reply(id, text);
      },
      close: (): void => {
        closeLaunch(world, launch);
        connection.close();
      },
    },
  };
  const launch: Launch = {
    index,
    agent,
    running: [],
    unread: [],
    held: startingHeld(),
    opening: [],
    isClosed: false,
    hasExited: false,
  };
  world.launches.push(launch);
  return agent;
}

function startAgyIn(world: LaunchWorld): AcpSessionDeps["startAgy"] {
  return ({ isAside }: Parameters<AcpSessionDeps["startAgy"]>[0]) => {
    // One asked aside answers at once, and is no part of the session's own run.
    if (isAside === true) {
      return { connection: asideAgy("Said aside").connection, reason: "" };
    }
    if (!world.canStart) {
      world.trace.push({ kind: "start_failed" });
      return { connection: undefined, reason: START_FAILURE };
    }
    return { connection: launchAgy(world).connection, reason: "" };
  };
}

export { deliver, endOpens, endTurn, startAgyIn };
