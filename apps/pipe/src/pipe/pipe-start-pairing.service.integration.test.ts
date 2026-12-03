import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import { createBrokenStore } from "./_pipe-start-broken-store.ts";
import {
  answerRecording,
  inAskerScene,
  launchChild,
  onChild,
  SESSION_SERVER,
  startAnswered,
  startCall,
  startedText,
} from "./_pipe-start-gate-scene.ts";
import {
  CHILD,
  FABLE,
  FABLE_LAUNCH,
  kept,
  NEON,
  OPUS,
  OPUS_TAGGED,
  SOL,
  TITLE,
} from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * Which session takes which model (32-pipe-seats.md section 2.1). Sessions are started several at once, often under
 * one title or titles that open alike, so what a call asked is addressed to the session Desktop's answer names and
 * taken by no other: a session never starts on the model a sibling's call asked for, what a call asked is never
 * left for a later session to take, and no session changes model after its first launch.
 */

const SIBLING = "local_9b2e4d10-3c5f-4a77-9e21-6f0d8c1b2a34";
const LONGER_TITLE = `${TITLE}, second pass`;
const TWO_CALLS = 2;

/** Two starts made at once, the first for NEON and the second for SOL, launched in the order `order` names. */
async function startTwo(
  titles: readonly [string, string],
  order: "as called" | "last first" = "last first",
): Promise<readonly [string, string]> {
  let launched: readonly [string, string] | undefined;
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON, title: titles[0] }));
    program.say(startCall("ask-2", { model: SOL, title: titles[1] }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === TWO_CALLS, "Desktop read both calls");
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD, titles[0]))}\n`);
    host.send(`${mcpReplyLine("ask-2", startedText(SIBLING, titles[1]))}\n`);
    await until(() => kept(store, "a").length === TWO_CALLS, "both starts were addressed");
    const launches = [
      (): Promise<readonly string[]> => launchChild(store, FABLE_LAUNCH, { child: CHILD, title: titles[0] }),
      (): Promise<readonly string[]> =>
        launchChild(store, FABLE_LAUNCH, { child: SIBLING, title: titles[1] }),
    ] as const;
    if (order === "as called") {
      const first = await launches[0]();
      launched = [first.join(" "), (await launches[1]()).join(" ")];
    } else {
      const second = await launches[1]();
      launched = [(await launches[0]()).join(" "), second.join(" ")];
    }
  });
  if (launched === undefined) {
    throw new Error("the scene never ran");
  }
  return launched;
}

for (const order of ["as called", "last first"] as const) {
  test(`two sessions started at once under one title each start on the model their own call asked for, launched ${order}`, async () => {
    const [first, second] = await startTwo([TITLE, TITLE], order);

    expect(first).toContain(`--model=${NEON}`);
    expect(second).toContain(`--model=${SOL}`);
  });

  test(`two sessions whose titles open alike each start on the model their own call asked for, launched ${order}`, async () => {
    const [first, second] = await startTwo([TITLE, LONGER_TITLE], order);

    expect(first).toContain(`--model=${NEON}`);
    expect(second).toContain(`--model=${SOL}`);
  });
}

test("a session whose launcher starts before Desktop's answer has passed waits for what its own call asked", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launching = launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);

    expect((await launching).join(" ")).toContain(`--model=${NEON}`);
  });
});

test("a session of the family that no call named starts as Desktop launched it, once the call beside it is answered", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launching = launchChild(store, FABLE_LAUNCH, { child: SIBLING });
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);

    expect((await launching).join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect((await launchChild(store, FABLE_LAUNCH)).join(" ")).toContain(`--model=${NEON}`);
  });
});

test("a session whose call Desktop never answers starts as Desktop launched it, and its caller is told so", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the caller was told");

    expect(launched.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect(answersRead(program, "ask-1")[0]?.text).toContain(
      `left on what Desktop chose ("${FABLE}" at high effort), not "${NEON}"`,
    );
    expect(kept(store, "a")).toEqual([]);
  });
});

test("a session that started without what was asked does not take it at a later launch, and its caller is told", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    await launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");
    const later = await launchChild(store, FABLE_LAUNCH);

    expect(answersRead(program, "ask-1")[0]?.text).toContain("left on what Desktop chose");
    expect(kept(store, "a")).toEqual([]);
    expect(later.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
  });
});

test("what a call asked is addressed to its session alone: a later session of the same title starts as launched", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    scene.host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => kept(store, "a").length === 1, "the start was addressed");
    const later = await launchChild(store, FABLE_LAUNCH, { child: SIBLING });

    expect(later.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect(kept(store, "a")).toHaveLength(1);
  });
});

test("a window asked for on the model Desktop already launched is put on the launch", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OPUS })).toContain(`--model=${OPUS_TAGGED}`);
  });
});

test("a model asked for without a window keeps the window Desktop gave it", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: FABLE, effort: "low" }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });

    expect(launched).toContain(`--model=${FABLE_LAUNCH}`);
    expect(launched).toContain("--effort=low");
  });
});

test("a record store that fails at every step keeps no session from starting", async () => {
  const launched = await launchChild(createBrokenStore(), FABLE_LAUNCH);

  expect(launched.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
});

test("a record store that fails at every step stops no call and no answer of the asking session, which is told what was asked was not kept", async () => {
  const launch = { model: FABLE_LAUNCH, store: createBrokenStore() };
  await inAskerScene(launch, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [told] = answersRead(program, "ask-1");
    expect(told?.text.startsWith(startedText(CHILD))).toBe(true);
    expect(told?.text).toContain(`"${NEON}" could not be left for the new session`);
    expect(told?.text).toContain("get_session shows what it runs on");
  });
});

/** `store`, but for a claim, which it refuses to keep: the write a new session's launcher makes last. */
function withoutClaims(store: StartRecordStore): StartRecordStore {
  return {
    ...store,
    write: (name: string, text: string): boolean => !name.startsWith("c.") && store.write(name, text),
  };
}

test("a session whose launcher could not leave its claim is still reported on the model it started on, and Desktop records it", async () => {
  const store = withoutClaims(createMemoryStartRecords());
  await inAskerScene({ model: FABLE_LAUNCH, store }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });
    const [recorded] = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(launched).toContain(`--model=${NEON}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    expect(answersRead(program, "ask-1")[0]?.text).toContain(
      `started on "${NEON}" before its first turn, as asked`,
    );
  });
});
