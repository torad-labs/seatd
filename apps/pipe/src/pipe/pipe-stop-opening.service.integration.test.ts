import { expect, test } from "bun:test";
import { createFakeAgy, createLineStream, createSessionHarness, ROSTER_RESULT } from "../acp/_acp-fake.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine, stringField } from "../acp/acp-json.policy.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { GEMINI, INITIALIZE, launchArgsOn, OLD_ID, onSession, typed } from "./_pipe-clear-scene.ts";
import { control, feedThrough, type Scene } from "./_pipe-drain-scene.ts";
import { childInput } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";

/*
 * Stop pressed while `agy` is still opening (#119), through the launcher with the real ACP translator and an `agy`
 * whose open is held: what the person sent before the Stop is never given to `agy` and has one result saying it was
 * stopped, as a stopped turn says it (stop reason `cancelled`); what they send after it runs once `agy` has opened, its
 * result after the stopped one's; and a change of settings sent before the Stop is still made of the `agy` that opens.
 */

const EFFORT =
  '{"type":"control_request","request_id":"effort","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"medium"}}}';

/** Two results: a message's and the next one's. */
const BOTH = 2;

interface Opening {
  /** Settles once the translator has asked `agy` to open. */
  readonly asked: Promise<void>;
  /** `agy` answers its open. */
  open(): void;
  /** The words of each prompt `agy` was given, in order. */
  readonly prompts: readonly string[];
  /** Each change of settings `agy` was asked for. */
  readonly settings: readonly JsonRecord[];
  feed(): void;
  /** Ends the translator and the launcher, and settles once both have. */
  end(): Promise<void>;
}

/** The production translator on the launcher's first program, over an `agy` that holds its open until told. */
function translatorOn(scene: Scene): Opening {
  const asked = Promise.withResolvers<void>();
  const allowed = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const settings: JsonRecord[] = [];
  const agy = createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      asked.resolve();
      await allowed.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts.push(JSON.stringify(params.prompt));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    if (method === "session/set_config_option") {
      settings.push(params);
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [`--session-id=${OLD_ID}`, `--model=${GEMINI}`], agy });
  const stdin = createLineStream();
  const shutdown = Promise.withResolvers<void>();
  let isEnded = false;
  const session = runAcpSession(
    {
      ...harness.deps,
      writeLine: (frame: JsonRecord): void => {
        if (!isEnded) {
          scene.first?.say(JSON.stringify(frame));
        }
      },
    },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  const close = (): void => {
    isEnded = true;
    shutdown.resolve();
    stdin.end();
  };
  scene.host.onSignal((child, signal) => {
    if (child === scene.first) {
      close();
    }
    child.end({ code: undefined, signal });
  });
  let ended: Promise<void> | undefined;
  return {
    asked: asked.promise,
    open: allowed.resolve,
    prompts,
    settings,
    ...childInput(scene, stdin),
    end: (): Promise<void> => {
      ended ??= (async (): Promise<void> => {
        close();
        allowed.resolve();
        await session;
        scene.host.started.at(-1)?.end({ code: 0, signal: undefined });
        await scene.running;
      })();
      return ended;
    },
  };
}

interface Outcome {
  readonly uuid: string | undefined;
  readonly isError: unknown;
  readonly stopReason: string | undefined;
}

/** The results Desktop was given, in order: the message each names, whether it is an error, and its stop reason. */
function resultsOf(scene: Scene): readonly Outcome[] {
  return scene
    .seen()
    .map((line) => parseJsonRecordLine(line))
    .filter((line): line is JsonRecord => line?.type === "result")
    .map((line) => ({
      uuid: stringField(line, "user_message_uuid"),
      isError: line.is_error,
      stopReason: stringField(line, "stop_reason"),
    }));
}

function isAnswered(scene: Scene, requestId: string): boolean {
  return scene.seen().some((line) => line.includes(`"request_id":"${requestId}"`));
}

/**
 * Desktop's `initialize` reaches the translator, which asks `agy` to open; then `lines`, ending with a Stop, reach it
 * while the open is held, and the Stop is answered before `agy` opens.
 */
async function stopWhileOpening(scene: Scene, agy: Opening, lines: readonly string[]): Promise<void> {
  await feedThrough(scene, agy, INITIALIZE);
  await agy.asked;
  const stop = control("stop", "interrupt");
  scene.host.send([...lines, stop, ""].join("\n"));
  await feedThrough(scene, agy, stop);
  await until(() => isAnswered(scene, "stop"), "the Stop answered while agy opens");
}

/** A stopped message's result, as a stopped turn's says it. */
function stopped(uuid: string): Outcome {
  return { uuid, isError: false, stopReason: "cancelled" };
}

test("a message sent while agy opens and stopped before it opened is never given to agy, and has one stopped result", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const agy = translatorOn(scene);
    try {
      await stopWhileOpening(scene, agy, [typed("first task", "", "first")]);
      agy.open();
      await until(() => resultsOf(scene).length > 0, "the stopped message's result");
      await agy.end();
      expect(agy.prompts).toEqual([]);
      expect(resultsOf(scene)).toEqual([stopped("first")]);
    } finally {
      await agy.end();
    }
  });
});

test("a message sent after the Stop, while agy still opens, alone runs, its result after the stopped one's", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const agy = translatorOn(scene);
    try {
      await stopWhileOpening(scene, agy, [typed("first task", "", "first")]);
      scene.host.send(`${typed("second task", "", "second")}\n`);
      await feedThrough(scene, agy, "second task");
      agy.open();
      await until(() => resultsOf(scene).length === BOTH, "both results");
      await agy.end();
      expect(agy.prompts).toEqual([expect.stringContaining("second task")]);
      expect(resultsOf(scene)).toEqual([
        stopped("first"),
        { uuid: "second", isError: false, stopReason: "end_turn" },
      ]);
    } finally {
      await agy.end();
    }
  });
});

test("two messages waiting behind the open are both stopped, each with one result, in the order sent", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const agy = translatorOn(scene);
    try {
      await stopWhileOpening(scene, agy, [typed("first task", "", "first"), typed("next task", "", "next")]);
      agy.open();
      await until(() => resultsOf(scene).length === BOTH, "both stopped results");
      await agy.end();
      expect(agy.prompts).toEqual([]);
      expect(resultsOf(scene)).toEqual([stopped("first"), stopped("next")]);
    } finally {
      await agy.end();
    }
  });
});

test("an effort sent before the Stop, while agy opens, is made of the agy that opens; the message is stopped", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const agy = translatorOn(scene);
    try {
      await stopWhileOpening(scene, agy, [typed("first task", "", "first"), EFFORT]);
      agy.open();
      await until(
        () => isAnswered(scene, "effort") && resultsOf(scene).length > 0,
        "the effort and the message",
      );
      await agy.end();
      expect(agy.prompts).toEqual([]);
      expect(resultsOf(scene)).toEqual([stopped("first")]);
      expect(agy.settings).toContainEqual(
        expect.objectContaining({ configId: "thought_level", value: "medium" }),
      );
      const effort = scene.seen().find((line) => line.includes('"request_id":"effort"'));
      expect(parseJsonRecordLine(effort ?? "")).toEqual(
        expect.objectContaining({ response: expect.objectContaining({ subtype: "success" }) }),
      );
    } finally {
      await agy.end();
    }
  });
});
