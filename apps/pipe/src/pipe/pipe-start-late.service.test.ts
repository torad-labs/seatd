import { expect, test } from "bun:test";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import {
  CARBON,
  CARBON_MAX_EFFORT,
  CHILD,
  desktopArgs,
  FABLE_LAUNCH,
  kept,
  leaveAddressed,
  NEON,
  NOW_MS,
  OPUS,
} from "./_pipe-start-scene.ts";
import { createLateStart, type LateStart } from "./pipe-start-late.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What a session does with a model or effort asked for it after its program started: it waits for the first turn to
 * end, then has Desktop set it, unless the user picked another first.
 */

interface LateScene {
  readonly late: LateStart;
  readonly store: StartRecordStore;
  /** What Desktop was asked to set, in order. */
  readonly asked: unknown[];
  readonly said: string[];
  /** Whether the session's program runs a background command, which a model another program serves would end. */
  readonly work: { isRunning: boolean };
}

const DONE: JsonRecord = { result: { content: [{ type: "text", text: "Done." }] } };

/** The control line Desktop sends the session's program for a model or an effort, whoever chose it. */
function controlLine(chosen: {
  readonly model?: JsonValue | undefined;
  readonly effort?: JsonValue | undefined;
}): string {
  let request: JsonRecord = { subtype: "set_model", model: chosen.model };
  if (chosen.effort !== undefined) {
    request = { subtype: "apply_flag_settings", settings: { effortLevel: chosen.effort } };
  }
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_request"],
      ["request_id", "d-1"],
      ["request", request],
    ]),
  );
}

/** A session's late start and its Desktop, which sends the program each setting it is asked for before it answers. */
function lateScene(answer: JsonRecord = DONE, onSet?: (late: LateStart) => void): LateScene {
  const store = createMemoryStartRecords();
  const asked: unknown[] = [];
  const said: string[] = [];
  const work: LateScene["work"] = { isRunning: false };
  const late: LateStart = createLateStart({
    hostSession: CHILD,
    args: desktopArgs({ model: FABLE_LAUNCH, effort: "xhigh" }),
    store,
    forward: (_server: string, message: JsonRecord): Promise<JsonRecord> => {
      asked.push(message.params);
      if (isJsonRecord(message.params) && isJsonRecord(message.params.arguments)) {
        late.onControlLine(controlLine(message.params.arguments));
      }
      onSet?.(late);
      return Promise.resolve(answer);
    },
    endsWork: (model: string): boolean => work.isRunning && model !== FABLE_LAUNCH,
    onError: (line: string): void => {
      said.push(line);
    },
    now: () => NOW_MS,
  });
  return { late, store, asked, said, work };
}

function setting(name: string, more: Readonly<Record<string, string>>): unknown {
  return { name, arguments: Object.fromEntries([["session_id", CHILD], ...Object.entries(more)]) };
}

/** Everything the scene has queued has run. */
async function settled(): Promise<void> {
  await Bun.sleep(0);
}

test("a model and effort asked during the first turn are set once, when that turn is over", async () => {
  const { late, store, asked } = lateScene();
  late.onTurn(true);
  leaveAddressed(store, { model: CARBON, effort: "max" });
  await settled();
  expect(asked).toEqual([]);
  expect(kept(store, "a")).toEqual([]);
  late.onTurn(false);
  await settled();
  late.onTurn(true);
  late.onTurn(false);
  await settled();
  expect(asked).toEqual([
    setting("set_session_model", { model: CARBON }),
    setting("set_session_effort", { effort: CARBON_MAX_EFFORT }),
  ]);
});

test("a model asked before the first message waits for that message's turn, and one asked after it is set at once", async () => {
  const { late, store, asked } = lateScene();
  leaveAddressed(store, { model: NEON });
  await settled();
  late.onTurn(false);
  await settled();
  expect(asked).toEqual([]);
  late.onTurn(true);
  late.onTurn(false);
  await settled();
  expect(asked).toEqual([setting("set_session_model", { model: NEON })]);
  leaveAddressed(store, { model: OPUS });
  await settled();
  expect(asked).toHaveLength(2);
});

test("a model the user picks while the one asked is being set keeps the effort they have", async () => {
  const { late, store, asked } = lateScene(DONE, (session) => {
    session.onControlLine(controlLine({ model: OPUS }));
  });
  late.onTurn(true);
  leaveAddressed(store, { model: CARBON, effort: "max" });
  late.onTurn(false);
  await settled();
  expect(asked).toEqual([setting("set_session_model", { model: CARBON })]);
});

test("a model the user picked meanwhile stays; Desktop naming the launch's own model is no pick", async () => {
  for (const [picked, calls] of [
    [OPUS, 0],
    [FABLE_LAUNCH, 1],
  ] as const) {
    const { late, store, asked } = lateScene();
    late.onTurn(true);
    leaveAddressed(store, { model: NEON, effort: "low" });
    await settled();
    late.onControlLine(controlLine({ model: picked }));
    late.onControlLine(controlLine({ effort: "max" }));
    late.onTurn(false);
    await settled();
    expect(asked, picked).toHaveLength(calls);
  }
});

test("what the app must ask the user about, and what has expired, is left alone", async () => {
  for (const more of [{ canApply: false }, { expiresAtMs: NOW_MS }]) {
    const { late, store, asked } = lateScene();
    late.onTurn(true);
    leaveAddressed(store, { model: NEON, ...more });
    late.onTurn(false);
    await settled();
    expect(asked).toEqual([]);
    expect(kept(store, "a")).toHaveLength(1);
  }
});

test("a model Desktop would not set is said, and the effort asked with it is not set on the model that stays", async () => {
  const { late, store, said, asked } = lateScene({
    result: { isError: true, content: [{ type: "text", text: "Not now." }] },
  });
  late.onTurn(true);
  leaveAddressed(store, { model: NEON, effort: "low" });
  await settled();
  late.onTurn(false);
  await settled();
  expect(said.join("\n")).toContain("Not now.");
  expect(asked).toEqual([setting("set_session_model", { model: NEON })]);
});
