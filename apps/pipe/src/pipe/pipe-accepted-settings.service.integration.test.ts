import { expect, test } from "bun:test";
import {
  answerDrain,
  FABLE,
  GEMINI,
  inputOf,
  launchArgsOn,
  onSession,
  resultOf,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { answerLine, untilRead } from "./_pipe-mode-scene.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import { modelOfArgs } from "./pipe-model-switch.policy.ts";

/*
 * What a program started in the seat's place runs on: the last model and effort a program accepted, never one only
 * asked for. What was asked last and accepted holds, in whatever order the answers come, and a program stopped before
 * it answered accepted nothing.
 */

const CARBON = "claude-antigravity--gem-4-carbon";
const LUMEN = "claude-antigravity--gem-4-lumen";
const OPUS = "claude-opus-5-5";
const REPLACEMENT_FAIL_EXIT = 4;
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const BARRIER = '{"type":"system","subtype":"output-barrier"}';
const UNREAD_MS = 100;

type Asked = readonly [id: string, value: string];
type Said = readonly [id: string, answer: "success" | "error"];

function modelLine([id, model]: Asked): string {
  return `{"type":"control_request","request_id":"${id}","request":{"subtype":"set_model","model":"${model}"}}`;
}

function flagLine(id: string, settings: Readonly<Record<string, string | boolean>>): string {
  return `{"type":"control_request","request_id":"${id}","request":{"subtype":"apply_flag_settings","settings":${JSON.stringify(settings)}}}`;
}

function effortLine([id, effort]: Asked): string {
  return flagLine(id, { effortLevel: effort });
}

/** Has Desktop write `lines`, the program answer `said`, and gives the program a /clear then starts. */
async function clearedAfter(lines: readonly string[], said: readonly Said[]): Promise<FakeProcess> {
  let fresh: FakeProcess | undefined;
  await onSession(launchArgsOn(GEMINI), async ({ host, first, running, seen }) => {
    host.send(lines.map((line) => `${line}\n`).join(""));
    await until(() => inputOf(first).endsWith(`${lines.join("\n")}\n`), "the program read every change");
    for (const [id, answer] of said) {
      first?.say(answerLine(id, answer));
    }
    first?.say(resultOf("settled"));
    await until(() => seen().includes(resultOf("settled")), "Desktop has every answer");
    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === SECOND_LAUNCH, "a fresh program");
    [, fresh] = host.started;
    await until(() => inputOf(fresh).includes('"initialize"'), "the fresh program was set up");
    await endAll(host, running);
  });
  if (fresh === undefined) {
    throw new Error("the scene never ran");
  }
  return fresh;
}

async function endAll(host: Host, running: Promise<number>): Promise<void> {
  host.close();
  host.started.at(-1)?.end({ code: 0, signal: undefined });
  await running;
}

/** The switch's replacement ends as it starts; every other program runs. */
function failSecondStart(started: FakeProcess, index: number): void {
  if (index === 1) {
    started.end({ code: REPLACEMENT_FAIL_EXIT, signal: undefined });
    return;
  }
  started.moveTo(SCOPE);
}

const BOTH: readonly Asked[] = [
  ["m1", CARBON],
  ["m2", LUMEN],
];

const ANSWERS: readonly {
  readonly name: string;
  readonly asked: readonly Asked[];
  readonly said: readonly Said[];
  readonly runs: string;
}[] = [
  { name: "refused", asked: [["m1", CARBON]], said: [["m1", "error"]], runs: GEMINI },
  { name: "accepted", asked: [["m1", CARBON]], said: [["m1", "success"]], runs: CARBON },
  { name: "never answered", asked: [["m1", CARBON]], said: [], runs: GEMINI },
  {
    name: "the newer of two refused",
    asked: BOTH,
    said: [
      ["m1", "success"],
      ["m2", "error"],
    ],
    runs: CARBON,
  },
  {
    name: "the older of two answered last",
    asked: BOTH,
    said: [
      ["m2", "success"],
      ["m1", "success"],
    ],
    runs: LUMEN,
  },
  {
    name: "an old answer repeated",
    asked: BOTH,
    said: [
      ["m1", "success"],
      ["m2", "success"],
      ["m1", "success"],
    ],
    runs: LUMEN,
  },
  {
    name: "one request sent twice",
    asked: [
      ["m1", CARBON],
      ["m1", CARBON],
    ],
    said: [
      ["m1", "success"],
      ["m1", "success"],
    ],
    runs: CARBON,
  },
  {
    name: "two models under one id",
    asked: [
      ["m1", CARBON],
      ["m1", LUMEN],
    ],
    said: [
      ["m1", "success"],
      ["m1", "error"],
    ],
    runs: GEMINI,
  },
];

test.each(ANSWERS)("a /clear starts on the last model accepted: $name", async ({ asked, said, runs }) => {
  const fresh = await clearedAfter(asked.map(modelLine), said);
  expect(modelOfArgs(fresh.argv)).toBe(runs);
});

test.each([
  { name: "answered in order", said: ["e1", "e2"] },
  { name: "the older answered last", said: ["e2", "e1"] },
])("a /clear starts at the last effort accepted: $name", async ({ said }) => {
  const lines = [effortLine(["e1", "high"]), effortLine(["e2", "low"])];
  const fresh = await clearedAfter(
    lines,
    said.map((id): Said => [id, "success"]),
  );
  await until(() => inputOf(fresh).includes('"effortLevel"'), "the fresh program was given an effort");
  expect(inputOf(fresh)).toContain('"effortLevel":"low"');
  expect(inputOf(fresh)).not.toContain('"effortLevel":"high"');
});

test.each([
  {
    name: "Ultracode turned off alone keeps the effort set before it",
    writes: [{ effortLevel: "high" }, { ultracode: false }],
    given: [{ effortLevel: "high" }, { ultracode: false }],
  },
  {
    name: "an effort set alone keeps the Ultracode set beside the one before it",
    writes: [{ effortLevel: "low", ultracode: true }, { effortLevel: "high" }],
    given: [{ ultracode: true }, { effortLevel: "high" }],
  },
])("a /clear gives the fresh program each setting accepted last: $name", async ({ writes, given }) => {
  const fresh = await clearedAfter(
    writes.map((settings, index) => flagLine(`w${index}`, settings)),
    writes.map((_, index): Said => [`w${index}`, "success"]),
  );
  const last = JSON.stringify(given.at(-1));
  await until(() => inputOf(fresh).includes(last), "the fresh program was given the last write");
  const replayed = inputOf(fresh)
    .split("\n")
    .filter((line) => line.includes("apply_flag_settings"))
    .map((line): unknown => JSON.parse(line).request.settings);
  expect(replayed).toEqual([...given]);
});

/** Desktop takes no more output from the line that opens with `BARRIER` until it is released. */
function blockedOutput(): {
  release(): void;
  beforeOutput(bytes: Uint8Array): Promise<void> | undefined;
} {
  const released = Promise.withResolvers<void>();
  return {
    release: released.resolve,
    beforeOutput: (bytes: Uint8Array): Promise<void> | undefined => {
      if (new TextDecoder().decode(bytes).includes(BARRIER)) {
        return released.promise;
      }
      return undefined;
    },
  };
}

test.each<{ readonly answer: Said[1]; readonly given: readonly string[] }>([
  { answer: "success", given: ["high", GEMINI, "low"] },
  { answer: "error", given: [GEMINI, "low"] },
])(
  "a switch starts at once, and is given an effort answered $answer only once that answer is read",
  async ({ answer, given }) => {
    const { release, beforeOutput } = blockedOutput();
    await onSession(
      launchArgsOn(FABLE),
      async ({ host, first, running }) => {
        host.send(`${effortLine(["e1", "high"])}\n`);
        await untilRead(first, '"e1"');
        first?.say(BARRIER);
        first?.say(answerLine("e1", answer));
        host.send(`${modelLine(["m2", GEMINI])}\n${effortLine(["e2", "low"])}\n`);
        await until(() => host.started.length === SECOND_LAUNCH, "the replacement started, nothing read yet");
        // Long enough for a launcher that does not wait for the answer to have given the replacement its lines.
        await Bun.sleep(UNREAD_MS);
        release();
        const [, second] = host.started;
        await untilRead(second, '"e2"');
        const asked = [...inputOf(second).matchAll(/"(?:effortLevel|model)":"(?<value>[^"]+)"/gu)];
        expect(asked.map((setting) => setting.groups?.value)).toEqual([...given]);
        second?.say(answerLine("m2", "success"));
        await endAll(host, running);
      },
      { beforeOutput },
    );
  },
);

test("a switch that cannot start goes back to what the program accepted as it was stopped, its answer still unread", async () => {
  const { release, beforeOutput } = blockedOutput();
  await onSession(
    launchArgsOn(FABLE),
    async ({ host, first, running }) => {
      host.send(`${modelLine(["m1", OPUS])}\n${effortLine(["e1", "high"])}\n`);
      await untilRead(first, '"e1"');
      first?.say(BARRIER);
      first?.say(answerLine("m1", "success"));
      first?.say(answerLine("e1", "success"));
      host.send(`${modelLine(["m2", GEMINI])}\n`);
      await until(() => first?.signals.includes("SIGTERM") === true, "the program was stopped");
      // Long enough for a launcher that does not wait for the answers to start the programs after it.
      await Bun.sleep(UNREAD_MS);
      release();
      await until(() => host.started.length === THIRD_LAUNCH, "the program before it started again");
      expect(modelOfArgs(host.started[2]?.argv ?? [])).toBe(OPUS);
      await untilRead(host.started[2], '"effortLevel":"high"');
      await endAll(host, running);
    },
    { beforeOutput, onStart: failSecondStart },
  );
});

test("a switch that cannot start goes back to the model accepted, not one the program never answered", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async ({ host, first, running }) => {
      host.send(`${modelLine(["m1", OPUS])}\n`);
      await untilRead(first, '"m1"');
      host.send(`${modelLine(["m2", GEMINI])}\n`);
      await until(() => host.started.length === THIRD_LAUNCH, "the program before it started again");
      expect(modelOfArgs(host.started[1]?.argv ?? [])).toBe(GEMINI);
      expect(modelOfArgs(host.started[2]?.argv ?? [])).toBe(FABLE);
      await endAll(host, running);
    },
    { onStart: failSecondStart },
  );
});
