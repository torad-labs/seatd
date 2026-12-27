import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DispatchOutcome } from "#server/dispatch.service.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
  WaitOutcome,
} from "#server/verb-extension.port.ts";
import { builder, type Harness, harness } from "./_dispatch-world.ts";

/**
 * A test extension whose verbs wait (docs/agent-integration.md, Waiting verbs), compiled into the dispatcher the
 * memory world builds, as the root compiles one in.
 */

/** What the extension saw of a wait it left pending when its call answered. */
type LeftBehind = WaitOutcome<unknown>[];

/** What a waiting verb on one seat reads from its arguments. */
interface SeatRequest {
  readonly seat: SeatName;
  readonly text: string;
}

function seatOf(args: JsonObject | undefined): SeatName | undefined {
  if (typeof args?.seat !== "string") {
    return undefined;
  }
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return undefined;
  }
  return seat.value;
}

function textOf(args: JsonObject | undefined): string {
  const { text } = args ?? {};
  if (typeof text === "string") {
    return text;
  }
  return "";
}

function answerOf(outcome: WaitOutcome<unknown>): JsonObject {
  if (outcome.kind === "met") {
    return { met: true };
  }
  return { met: false, ending: outcome.ending };
}

function screenShows(waits: ExtensionWaits, seat: SeatName, text: string): Promise<WaitOutcome<unknown>> {
  return waits.screen(seat, (view) => view.frame?.includes(text) === true);
}

/** A waiting verb on the seat its `seat` argument names: what `wait` makes of its waits is its reply. */
function seatVerb(wait: (waits: ExtensionWaits, request: SeatRequest) => Promise<JsonObject>): ExtensionVerb {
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
      const text = textOf(args);
      return ok({
        wait: async (_caller: Principal, waits: ExtensionWaits): Promise<Result<JsonObject, WireFailure>> =>
          ok(await wait(waits, { seat, text })),
      });
    },
  };
}

async function waitExit(waits: ExtensionWaits, { seat }: SeatRequest): Promise<JsonObject> {
  const outcome = await waits.seat(seat, (view) => view.state === "exited");
  return { ...answerOf(outcome), state: outcome.view.state, exitCode: outcome.view.exit?.code ?? null };
}

async function waitBroken(waits: ExtensionWaits, { seat }: SeatRequest): Promise<JsonObject> {
  const outcome = await waits.seat(seat, () => {
    throw new Error("the probe's condition broke");
  });
  return answerOf(outcome);
}

/**
 * The extension's verbs: `probeWaitScreen` until the seat's screen shows the text, `waitExit` until the seat
 * exits, `waitEither` for the screen while it leaves a wait on the seat behind, `stall` never answers,
 * and `waitBroken` throws from its condition.
 */
function waitingExtension(leftBehind: LeftBehind): VerbExtension {
  const waitEither = async (waits: ExtensionWaits, { seat, text }: SeatRequest): Promise<JsonObject> => {
    const shown = screenShows(waits, seat, text);
    const exited = waits.seat(seat, (view) => view.state === "exited");
    void exited.then(
      (outcome) => leftBehind.push(outcome),
      (error: unknown) => {
        reportError(error);
      },
    );
    return { ...answerOf(await shown), by: "screen" };
  };
  return {
    capabilities: ["probe-waits"],
    verbs: new Map<string, ExtensionVerb>([
      [
        "probeWaitScreen",
        seatVerb(async (waits, { seat, text }) => answerOf(await screenShows(waits, seat, text))),
      ],
      ["waitExit", seatVerb(waitExit)],
      ["waitEither", seatVerb(waitEither)],
      ["stall", seatVerb(() => new Promise<JsonObject>(() => undefined))],
      ["waitBroken", seatVerb(waitBroken)],
    ]),
  };
}

/** A call still running, and whether it has answered yet. */
interface Running {
  readonly answer: Promise<DispatchOutcome>;
  isAnswered(): boolean;
}

/** The deadline most calls here ask for. */
export const DEADLINE_MS = 5000;

/** A memory world whose dispatcher has the waiting extension compiled in. */
export function waitingWorld(): { readonly world: Harness; readonly leftBehind: LeftBehind } {
  const leftBehind: LeftBehind = [];
  return { world: harness({ extensions: [() => waitingExtension(leftBehind)] }), leftBehind };
}

export function running(answer: Promise<DispatchOutcome>): Running {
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

/** The builder seat's process writes `text` to its screen. */
export function shows(world: Harness, text: string): void {
  world.features.processOf(builder).emit(new TextEncoder().encode(text));
}
