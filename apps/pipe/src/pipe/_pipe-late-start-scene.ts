import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { initOf, OLD_ID, resultOf } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { CHILD, desktopArgs, FABLE_LAUNCH, NOW_MS, SWITCHES } from "./_pipe-start-scene.ts";
import { callsOn, type SeenCall } from "./_pipe-start-seen.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { BRIEF, INITIALIZE } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * A session another one started, driven through its whole launcher once its first turn runs on plain Claude, so what
 * was asked for it comes too late for its launch (`pipe-start-late.service.ts`).
 */

const MANAGEMENT_SERVER = "ccd_session_mgmt";

interface LateSession {
  readonly host: Host;
  readonly store: StartRecordStore;
  readonly first: FakeProcess | undefined;
  seen(): readonly string[];
  /** The model and effort changes the launcher asked Desktop for. */
  asked(): readonly SeenCall[];
  /** The first turn ends, and Desktop has read that. */
  endTurn(): Promise<void>;
}

/** Desktop does what the launcher asked in `call`: it sends the program the model, `answering` once that is over. */
function setsModel(host: Host, call: SeenCall | undefined, requestId: string): void {
  const request: JsonObject = { subtype: "set_model", model: String(call?.args.model) };
  const line = JSON.stringify(
    Object.fromEntries<unknown>([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", request],
    ]),
  );
  host.send(`${line}\n`);
}

function answersCall(host: Host, call: SeenCall | undefined): void {
  host.send(`${mcpReplyLine(call?.requestId ?? "", "Done.")}\n`);
}

async function onLateSession(body: (session: LateSession) => Promise<void>): Promise<void> {
  const args = desktopArgs({ model: FABLE_LAUNCH });
  const store = createMemoryStartRecords();
  const pipeSpawn = switchPlan(PROGRAM, args, { modelSwitches: SWITCHES });
  await inScene({ pipeSpawn, routes: { current: [...SWITCHES] } }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: CHILD, bridge: pipeBindings.process.desktop });
    const { seen } = desktop;
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), {
      ...desktop.deps,
      startRecords: store,
      now: (): number => NOW_MS,
    });
    await until(() => host.started.length > 0 && daemon.reports().length > 0, "the program started");
    const [first] = host.started;
    await until(() => first?.read?.join("").includes(BRIEF) === true, "the brief reached it");
    first?.say(initOf(OLD_ID, FABLE_LAUNCH));
    await until(() => seen().length > 0, "the first turn runs");
    let turns = 0;
    await body({
      host,
      store,
      first,
      seen,
      asked: () => callsOn(seen(), MANAGEMENT_SERVER),
      endTurn: async (): Promise<void> => {
        turns += 1;
        first?.say(resultOf(OLD_ID).replace('"done"', () => `"done ${turns}"`));
        await until(() => seen().some((line) => line.includes(`"done ${turns}"`)), "the turn is over");
      },
    });
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    await running;
  });
}

export { answersCall, onLateSession, setsModel };
