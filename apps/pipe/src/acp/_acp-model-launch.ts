import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake.ts";
import { endingOf, messageOfPrompt, type TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, AcpConnection, AcpSessionDeps, JsonRecord, JsonValue } from "./acp.types.ts";

/*
 * Each launch of `agy` in the session model. A launch answers every request at once except `session/prompt`, which
 * stays open until the model finishes or fails it; a launch that exits or is closed ends its own open prompts, as a
 * real `agy` channel does. While the model holds starting down, a start fails as it does when `agy` cannot run, with
 * no connection and its reason (`openLiveAcpSession`).
 */

/** What an `agy` that ended answers. */
const ENDED: AcpAnswer = { kind: "ended" };
/** Why a start fails while the model holds starting down. */
const START_FAILURE = "agy could not be started";

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  /** This launch's `session/prompt` requests it has not answered, oldest first. */
  readonly openPrompts: OpenPrompt[];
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
}

function endPrompt(world: Pick<LaunchWorld, "trace">, open: OpenPrompt, answer: AcpAnswer): void {
  world.trace.push({ kind: "prompt_end", prompt: open.prompt, ending: endingOf(answer) });
  open.answer.resolve(answer);
}

function respondTo(
  world: LaunchWorld,
  launch: () => Launch,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<AcpAnswer> | AcpAnswer {
  const self = launch();
  if (self.isClosed || self.hasExited) {
    return ENDED;
  }
  if (request.method === "session/new") {
    return { kind: "result", result: ROSTER_RESULT };
  }
  if (request.method !== "session/prompt") {
    return { kind: "result", result: {} };
  }
  world.promptCount += 1;
  const open: OpenPrompt = { prompt: world.promptCount, answer: Promise.withResolvers<AcpAnswer>() };
  self.openPrompts.push(open);
  const message = messageOfPrompt(request.params);
  world.trace.push({ kind: "prompt", launch: self.index, prompt: open.prompt, message });
  return open.answer.promise;
}

/** One launch of `agy`. Closing it ends its own open prompts, as a real channel ends the requests it still holds. */
function launchAgy(world: LaunchWorld): FakeAgy {
  const index = world.launches.length;
  const base = createFakeAgy((method: string, params: JsonRecord): Promise<AcpAnswer> | AcpAnswer =>
    respondTo(world, () => launch, { method, params }),
  );
  const replied = (id: JsonValue): void => {
    world.trace.push({ kind: "reply", launch: index, id });
  };
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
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
        for (const open of launch.openPrompts.splice(0)) {
          endPrompt(world, open, ENDED);
        }
        base.connection.close();
      },
    },
  };
  const launch: Launch = { index, agent, openPrompts: [], isClosed: false, hasExited: false };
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
export { ENDED, endPrompt, startAgyIn };
