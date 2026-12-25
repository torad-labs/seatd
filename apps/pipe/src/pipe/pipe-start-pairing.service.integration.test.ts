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
import { CHILD, FABLE, FABLE_LAUNCH, kept, NEON, SOL, TITLE } from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * Which session takes which model (32-pipe-seats.md section 2.1). Sessions are started several at once, often under
 * one title or titles that open alike, so what a call asked is addressed to the session Desktop's answer names and
 * taken by no other: a session never starts on the model a sibling's call asked for, what a call asked is never
 * left for a later session to take.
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
test("simultaneous starts are addressed by session, not by title or launch order", async () => {
  for (const [title, order] of [
    [TITLE, "as called"],
    [TITLE, "last first"],
    [LONGER_TITLE, "last first"],
  ] as const) {
    const [first, second] = await startTwo([TITLE, title], order);
    const label = `${title}, ${order}`;
    expect(first, label).toContain(`--model=${NEON}`);
    expect(second, label).toContain(`--model=${SOL}`);
  }
});

test("two launchers waiting on the same answer apply it only to the session Desktop names", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const named = launchChild(store, FABLE_LAUNCH);
    const sibling = launchChild(store, FABLE_LAUNCH, { child: SIBLING });
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    const [mine, other] = await Promise.all([named, sibling]);
    expect(mine.join(" ")).toContain(`--model=${NEON}`);
    expect(other.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
  });
});

test("a first launch that missed Desktop's answer is left what was asked, and the caller is told it moves later", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the caller was told");

    expect(launched.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect(answersRead(program, "ask-1")[0]?.text).toContain(
      `started on what Desktop chose ("${FABLE}" at high effort), not "${NEON}"`,
    );
    expect(answersRead(program, "ask-1")[0]?.text).toContain(
      `moves to "${NEON}" by itself once its first turn is over`,
    );
    expect(kept(store, "a")).toHaveLength(1);
    const later = await launchChild(store, FABLE_LAUNCH);
    expect(later.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
  });
});

test("outside bypass a first launch that missed Desktop's answer keeps its model, and the caller is told how to ask", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    await launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the caller was told");
    expect(answersRead(program, "ask-1")[0]?.text).toContain("set_session_model");
    expect(kept(store, "a")).toEqual([]);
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

test("a broken record store neither blocks the start nor hides from the caller that its request was lost", async () => {
  const launch = { model: FABLE_LAUNCH, store: createBrokenStore() };
  await inAskerScene(launch, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: NEON, effort: "high" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [told] = answersRead(program, "ask-1");
    expect(told?.text.startsWith(startedText(CHILD))).toBe(true);
    expect(told?.text).toContain(
      `[seatd-pipe: "${NEON}" at high effort could not be left for the new session`,
    );
    expect(told?.text).toContain("get_session shows what it runs on");
    const launched = await launchChild(launch.store, FABLE_LAUNCH);
    expect(launched.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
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
