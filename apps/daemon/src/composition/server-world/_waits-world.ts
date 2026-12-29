import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
  WaitOutcome,
} from "#server/verb-extension.port.ts";
import { type Harness, harness } from "./_dispatch-world.ts";

/**
 * A test extension whose verbs wait, compiled into the dispatcher the memory world builds, as the root compiles
 * one in.
 */

/** What the extension saw of a wait it left pending when its call answered. */
type LeftBehind = WaitOutcome<unknown>[];

/** A waiting verb on the seat its `seat` argument names: what `wait` makes of its waits is its reply. */
function seatVerb(wait: (waits: ExtensionWaits, seat: SeatName) => Promise<JsonObject>): ExtensionVerb {
  return {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: (_caller: Principal, args: JsonObject | undefined): SeatName | undefined => seatOf(args),
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      const seat = seatOf(args);
      if (seat === undefined) {
        return err("the probe requires a seat");
      }
      return ok({
        wait: async (_caller: Principal, waits: ExtensionWaits): Promise<Result<JsonObject, WireFailure>> =>
          ok(await wait(waits, seat)),
      });
    },
  };
}

function untilRunning(waits: ExtensionWaits, seat: SeatName): Promise<WaitOutcome<unknown>> {
  return waits.seat(seat, (view) => view.state === "running");
}

async function waitExit(waits: ExtensionWaits, seat: SeatName): Promise<JsonObject> {
  const outcome = await waits.seat(seat, (view) => view.state === "exited");
  return { ...answerOf(outcome), state: outcome.view.state };
}

async function waitBroken(waits: ExtensionWaits, seat: SeatName): Promise<JsonObject> {
  const outcome = await waits.seat(seat, () => {
    throw new Error("the probe's condition broke");
  });
  return answerOf(outcome);
}

/**
 * The extension's verbs: `waitRunning` until the seat runs, `waitExit` until it exits, `waitEither` until it runs
 * while it leaves a wait for its exit behind, `stall` never answers, and `waitBroken` throws from its condition.
 */
function waitingExtension(leftBehind: LeftBehind): VerbExtension {
  const waitEither = async (waits: ExtensionWaits, seat: SeatName): Promise<JsonObject> => {
    const started = untilRunning(waits, seat);
    const exited = waits.seat(seat, (view) => view.state === "exited");
    void exited.then(
      (outcome) => leftBehind.push(outcome),
      (error: unknown) => {
        reportError(error);
      },
    );
    return { ...answerOf(await started), by: "running" };
  };
  return {
    capabilities: ["probe-waits"],
    verbs: new Map<string, ExtensionVerb>([
      ["waitRunning", seatVerb(async (waits, seat) => answerOf(await untilRunning(waits, seat)))],
      ["waitExit", seatVerb(waitExit)],
      ["waitEither", seatVerb(waitEither)],
      ["stall", seatVerb(() => new Promise<JsonObject>(() => undefined))],
      ["waitBroken", seatVerb(waitBroken)],
    ]),
  };
}

/** A call still running, and whether it has answered yet. */
interface Running<Answer> {
  readonly answer: Promise<Answer>;
  isAnswered(): boolean;
}

export function seatOf(args: JsonObject | undefined): SeatName | undefined {
  if (typeof args?.seat !== "string") {
    return undefined;
  }
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return undefined;
  }
  return seat.value;
}

export function answerOf(outcome: WaitOutcome<unknown>): JsonObject {
  if (outcome.kind === "met") {
    return { met: true };
  }
  return { met: false, ending: outcome.ending };
}

/** The deadline most calls here ask for. */
export const DEADLINE_MS = 5000;

/** A memory world whose dispatcher has the waiting extension compiled in. */
export function waitingWorld(): { readonly world: Harness; readonly leftBehind: LeftBehind } {
  const leftBehind: LeftBehind = [];
  return { world: harness({ extensions: [() => waitingExtension(leftBehind)] }), leftBehind };
}

export function running<Answer>(answer: Promise<Answer>): Running<Answer> {
  let isAnswered = false;
  let failure: unknown;
  void answer.then(
    () => {
      isAnswered = true;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  return { answer, isAnswered: () => isAnswered || failure !== undefined };
}
