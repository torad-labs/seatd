import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { askUserQuestionLine, wireOf } from "./_pipe-question-scene.ts";
import { argvFor, PROGRAM, PROGRAM_ARGS, type Scene, SEAT, SEAT_TOKEN } from "./_pipe-scene.ts";
import { switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

const ACCEPTED = { ok: true, result: { ok: true } };
const PLAN = switchPlan(PROGRAM, PROGRAM_ARGS, { modelSwitches: [] }, { pipeUsage: "turn" });
const FIRST_TOKENS = 19;
const BOTH_TOKENS = 22;
const ASK = askUserQuestionLine({
  requestId: "ask",
  toolUseId: "tool",
  questions: [{ question: "not for the meter" }],
});
const RESULT =
  '{"type":"result","subtype":"success","session_id":"same","uuid":"271fd683-d1cd-4f1a-aecf-c8526ab09319","num_turns":2,"result":"private","total_cost_usd":41,"usage":{"input_tokens":2,"output_tokens":3,"cache_read_input_tokens":10,"cache_creation_input_tokens":4}}';
const NEXT = reading({ session: "same", total: 42, uuid: "d746f299-91f0-4079-b0c4-71d41769acf1" });

function reading(input: { session: string; total: number | null; uuid?: string }): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    uuid: input.uuid ?? crypto.randomUUID(),
    ...wireOf([
      ["session_id", input.session],
      ["total_cost_usd", input.total],
    ]),
    usage: wireOf([
      ["input_tokens", 1],
      ["output_tokens", 2],
    ]),
  });
}

const DESKTOP = { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop } as const;

function identity(pid: number | undefined): JsonObject {
  if (pid === undefined) {
    throw new Error("expected a running program");
  }
  return { seat: SEAT, token: SEAT_TOKEN, pid, approvals: 0, humanWaitMs: 0 };
}

function launch(
  { daemon, host, deps }: Scene,
  argv: readonly string[] = argvFor(daemon.root),
  now: () => number = (): number => 0,
): {
  finish(): Promise<number>;
  latest(): JsonObject | undefined;
  seen(): readonly string[];
} {
  wireHost(host);
  const desktop = asDesktop({ ...deps, now }, DESKTOP);
  const running = runPipe(argv, desktop.deps);
  return {
    finish: (): Promise<number> => {
      host.close();
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      return running;
    },
    latest: (): JsonObject | undefined => daemon.sent("fleetMeter").at(-1),
    seen: desktop.seen,
  };
}

export { ACCEPTED, ASK, BOTH_TOKENS, FIRST_TOKENS, identity, launch, NEXT, PLAN, RESULT, reading };
