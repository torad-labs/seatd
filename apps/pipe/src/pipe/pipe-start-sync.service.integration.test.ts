import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { desktopControl } from "./_pipe-start-gate-scene.ts";
import {
  CHILD,
  desktopArgs,
  FABLE_LAUNCH,
  leaveAddressed,
  NEON,
  NOW_MS,
  OPUS,
  SOL,
  SWITCHES,
  TITLE,
} from "./_pipe-start-scene.ts";
import { cliArgv, desktopInputOf, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { BRIEF, INITIALIZE, SESSION_ID } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";

/*
 * Once a new session has started on the model asked, the asking session's launcher has Claude Desktop record that
 * model, and Desktop then sends the new session a `set_model` naming it, in Desktop's own form: the same model,
 * with a context-window tag where the picker's row prefers the larger window (32-pipe-seats.md section 2.1). That
 * control reaches a session that may already hold its brief. Whenever it lands (before the brief's turn, while it
 * runs, or after it ended) the launcher passes it to the one program it started: no program is stopped or started,
 * the turn is not ended, and the brief is neither cleared nor sent again.
 */

const TURN_STARTED = `{"type":"stream_event","event":{"type":"message_start"},"session_id":"${SESSION_ID}"}`;
const TURN_ENDED = `{"type":"result","subtype":"success","is_error":false,"session_id":"${SESSION_ID}"}`;
/** Each model a session is asked for, by the program its launcher starts for it. */
const ASKED = [
  ["a Gemini model, on its translator", NEON],
  ["a GPT model, on the Codex translator", SOL],
  ["a Claude model, on Claude itself", OPUS],
] as const;

/** What Desktop writes before the program is read from, by when the control lands. */
const FIRST_INPUT = {
  before: `${INITIALIZE}\n<sync>\n${BRIEF}\n`,
  during: `${INITIALIZE}\n${BRIEF}\n`,
  after: `${INITIALIZE}\n${BRIEF}\n`,
} as const;
/** What the program has said of the brief's turn when the control lands. */
const TURN_SAID = { before: [], during: [TURN_STARTED], after: [TURN_STARTED, TURN_ENDED] } as const;

interface Synced {
  readonly programs: number;
  readonly read: string;
  readonly signals: readonly string[];
  readonly seen: readonly string[];
}

/**
 * Starts the new session on `model` as its launcher does, and has Desktop send it `sync`, the `set_model` that
 * follows the record sync, at `when` in the life of the brief's turn.
 */
async function syncAt(model: string, when: "before" | "during" | "after"): Promise<Synced> {
  const sync = desktopControl("sync-1", { subtype: "set_model", model: `${model}[1m]` });
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model });
  const args = desktopArgs({ model: FABLE_LAUNCH });
  let synced: Synced | undefined;
  const plan = switchPlan(PROGRAM, desktopArgs({ model }), { modelSwitches: SWITCHES });
  await inScene({ pipeSpawn: plan }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: CHILD, bridge: pipeBindings.process.desktop });
    const env = { ...desktop.deps.env, ...Object.fromEntries([["CLAUDE_CODE_SESSION_NAME", TITLE]]) };
    const childDeps = { ...desktop.deps, env, startRecords: store, now: (): number => NOW_MS };
    host.send(FIRST_INPUT[when].replace("<sync>", sync));
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), childDeps);
    await until(() => host.started.length > 0 && daemon.reports().length > 0, "the program started");
    const program: FakeProcess | undefined = host.started[0];
    await until(() => program?.read?.join("").endsWith(`${BRIEF}\n`) === true, "the brief reached it");
    if (when !== "before") {
      const said = TURN_SAID[when];
      for (const line of said) {
        program?.say(line);
      }
      await until(() => desktop.seen().length === said.length, "Desktop read the turn's lines");
      host.send(`${sync}\n`);
      await until(() => program?.read?.join("").endsWith(`${sync}\n`) === true, "the control reached it");
    }
    synced = {
      programs: host.started.length,
      read: desktopInputOf(program),
      signals: [...(program?.signals ?? [])],
      seen: desktop.seen(),
    };
    program?.end({ code: 0, signal: undefined });
    await running;
  });
  if (synced === undefined) {
    throw new Error("the scene never ran");
  }
  return { ...synced, read: synced.read.replaceAll(sync, "<sync>") };
}

for (const [what, model] of ASKED) {
  test(`${what}: Desktop's set_model to the same model before the brief's turn reaches the one program, ahead of the brief`, async () => {
    const synced = await syncAt(model, "before");

    expect(synced.programs).toBe(1);
    expect(synced.read).toBe(`${INITIALIZE}\n<sync>\n${BRIEF}\n`);
    expect(synced.signals).toEqual([]);
    expect(synced.seen).toEqual([]);
  });

  test(`${what}: Desktop's set_model to the same model while the brief's turn runs stops nothing and resends nothing`, async () => {
    const synced = await syncAt(model, "during");

    expect(synced.programs).toBe(1);
    expect(synced.read).toBe(`${INITIALIZE}\n${BRIEF}\n<sync>\n`);
    expect(synced.signals).toEqual([]);
    expect(synced.seen).toEqual([TURN_STARTED]);
  });

  test(`${what}: Desktop's set_model to the same model after the brief's turn ended starts no program and no turn`, async () => {
    const synced = await syncAt(model, "after");

    expect(synced.programs).toBe(1);
    expect(synced.read).toBe(`${INITIALIZE}\n${BRIEF}\n<sync>\n`);
    expect(synced.signals).toEqual([]);
    expect(synced.seen).toEqual([TURN_STARTED, TURN_ENDED]);
  });
}
