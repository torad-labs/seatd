import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { jsonStringBytes } from "#kernel/json-string-bytes.ts";
import {
  builder,
  DECLARE_ARGS,
  gym,
  type Harness,
  harness,
  objectAt,
  outbox,
  refusalOf,
  replyOf,
  settle,
  stringAt,
} from "./_dispatch-world.ts";

const STARTED_AT_MS = 1_760_700_000_000;
/** The most bytes a status reply's assistant text may take on the wire. */
const ASSISTANT_TEXT_BOUND = 65_536;
/** How far under the bound a cut text may fall: the marker, and a character left whole. */
const ASSISTANT_FILL_SLACK_BYTES = 16;
const OLDER_OUTPUT_REPEATS = 400_000;
const UINT32_MODULUS = 0x1_00_00_00_00;
const CLAIMED_STATE = /thinking|idle|done/iu;
/** One more than the 64 UTF-8 bytes a new seat's name may take. */
const OVERLONG_SEAT_NAME_LENGTH = 65;

/** A 32-bit hash read as unsigned, as the wire's hex shows it. */
function unsigned32(value: number): number {
  return ((value % UINT32_MODULUS) + UINT32_MODULUS) % UINT32_MODULUS;
}

/** A live, declared seat with a screen, a labelled episode and a transcript behind it. */
async function describedWorld(): Promise<{ readonly world: Harness; readonly pid: number }> {
  const world = harness({ clock: createManualClock(STARTED_AT_MS) });
  await world.run("declare", {
    ...DECLARE_ARGS,
    extraArgs: ["--dangerously-skip-permissions"],
    harnessSessionId: "session-secret",
  });
  const { spawned, process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-7" });
  process.emit(new TextEncoder().encode("ran the suite\r\nready>"));
  await settle();
  world.features.transcripts.set(builder, "ran the tests");
  return { world, pid: spawned.pid };
}

test("status reports the same process and sources as assistant text grows beyond its wire bound", async () => {
  const { world, pid } = await describedWorld();
  const frame = world.features.screens.readFrame(builder);
  if (!frame.ok) {
    throw new Error("the seat has no screen");
  }
  const reply = replyOf(await world.run("status", { seat: "builder-a" }));
  const expected = {
    seat: "builder-a",
    process: { pid, hasExited: false, exitCode: null, signal: null },
    processSource: "process",
    screen: { hash: expect.any(String) },
    screenSource: "screen",
    episode: { label: "ep-7", startedAt: STARTED_AT_MS },
    episodeSource: "episode",
    declaration: { provider: "claude", workDir: "/home/m/x", model: null, effort: "high" },
    declarationSource: "declaration",
    lastAssistant: { text: "ran the tests", source: "transcript" },
    // Behind `work-label`, and null for a seat no caller labelled.
    work: null,
    // Last: what the seat runs, where, who started it and since when.
    launch: {
      argv: ["/usr/bin/claude"],
      isArgvCut: false,
      workDir: "/srv/seatd",
      requester: "host",
      startedAt: STARTED_AT_MS,
    },
    kind: "interactive",
    ephemeral: false,
    tags: {},
  };
  expect(reply).toEqual(expected);
  // The wire carries the screen's own hash, in hex.
  const wireHash = stringAt(objectAt(reply, "screen"), "hash");
  expect(Number.parseInt(wireHash, 16)).toBe(unsigned32(frame.value.hash));
  expect(JSON.stringify(reply)).not.toContain("session-secret");
  expect(JSON.stringify(reply)).not.toContain("--dangerously-skip-permissions");
  expect(JSON.stringify(reply)).not.toMatch(CLAIMED_STATE);
  const text = "z".repeat(ASSISTANT_TEXT_BOUND);
  world.features.transcripts.set(builder, text);
  const full = objectAt(replyOf(await world.run("status", { seat: "builder-a" })), "lastAssistant");
  expect(full.text).toBe(text);
  const newest = "the newest line of the turn";
  world.features.transcripts.set(builder, `${"older output ".repeat(OLDER_OUTPUT_REPEATS)}${newest}`);
  const updated = replyOf(await world.run("status", { seat: "builder-a" }));
  expect(updated).toEqual({ ...expected, lastAssistant: { text: expect.any(String), source: "transcript" } });
  const lastAssistant = objectAt(updated, "lastAssistant");
  const kept = stringAt(lastAssistant, "text");
  expect(kept.startsWith("[earlier text cut] ")).toBe(true);
  expect(kept.endsWith(newest)).toBe(true);
  expect(jsonStringBytes(kept)).toBeLessThanOrEqual(ASSISTANT_TEXT_BOUND);
  expect(jsonStringBytes(kept)).toBeGreaterThan(ASSISTANT_TEXT_BOUND - ASSISTANT_FILL_SLACK_BYTES);
});

describe("status for a seat with nothing behind a section", () => {
  test("a section with nothing behind it is null and its source says none", async () => {
    const world = harness();
    expect(refusalOf(await world.run("status", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
    const exited = await world.features.spawnSeat("builder-a");
    const live = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(live.episode).toBeNull();
    expect(live.episodeSource).toBe("none");
    exited.process.exit({ code: 1, signal: undefined });
    const killed = await world.features.spawnSeat("reviewer-b");
    killed.process.exit({ code: undefined, signal: "SIGKILL" });
    await settle();
    const reply = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(objectAt(reply, "process")).toEqual({
      pid: exited.spawned.pid,
      hasExited: true,
      exitCode: 1,
      signal: null,
    });
    expect(reply.screen).toBeNull();
    expect(reply.screenSource).toBe("none");
    expect(reply.episode).toBeNull();
    expect(reply.episodeSource).toBe("none");
    expect(reply.declaration).toBeNull();
    expect(reply.declarationSource).toBe("none");
    expect(objectAt(reply, "lastAssistant")).toEqual({
      text: "No status available for builder-a.",
      source: "none",
    });
    expect(objectAt(replyOf(await world.run("status", { seat: "reviewer-b" })), "process")).toEqual({
      pid: killed.spawned.pid,
      hasExited: true,
      exitCode: null,
      signal: "SIGKILL",
    });
  });
});

describe("status for a seat under pressure", () => {
  test("pressure reports only cumulative losses after recovery and names the active block last", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("status", { seat: "builder-a" }))).not.toHaveProperty("pressure");

    process.refuseInput("holderUnreachable");
    expect(refusalOf(await world.run("write", { seat: "builder-a", bytes: "hi" })).code).toBe(
      "BACKEND_DENIED",
    );
    process.refuseInput(undefined);

    expect(replyOf(await world.run("status", { seat: "builder-a" })).pressure).toEqual({
      inputRefused: { holderUnreachable: 1 },
    });
    process.refuseInput("holderBacklogged");
    expect(refusalOf(await world.run("write", { seat: "builder-a", bytes: "hi" })).code).toBe(
      "BACKEND_DENIED",
    );
    process.dropOutput();
    const pressed = replyOf(await world.run("status", { seat: "builder-a" }));

    expect(pressed.pressure).toEqual({
      inputBlocked: "holderBacklogged",
      inputRefused: { holderUnreachable: 1, holderBacklogged: 1 },
      outputGaps: 1,
    });
    expect(Object.keys(pressed).at(-1)).toBe("pressure");
  });
});

test("new seat names enforce the byte limit; malformed targets fail before any work", async () => {
  const world = harness();
  const seat = "x".repeat(OVERLONG_SEAT_NAME_LENGTH);
  const reason = "seat name is 65 bytes, longer than the 64 a seat may have";

  for (const [caller, verb, args, code] of [
    [world.as(gym), "spawn", { seat, provider: "claude" }, "SPAWN_FAILED"],
    [world, "declare", { ...DECLARE_ARGS, seat }, "MALFORMED"],
    [world, "start", { ...DECLARE_ARGS, seat }, "MALFORMED"],
  ] as const) {
    const outcome = await caller.run(verb, args);
    expect(refusalOf(outcome), verb).toEqual({ code, reason });
  }
  const stopped = await world.run("stop", { seat });
  expect(refusalOf(stopped).code).toBe("UNKNOWN_SEAT");
  const seatVerbs = ["declare", "undeclare", "start", "stop", "resume", "restart", "sendMessage", "status"];
  const outcomes = await Promise.all(
    seatVerbs.map((verb) => {
      const args: JsonObject = { ...DECLARE_ARGS, text: "hello there", seat: "bad:seat" };
      return world.run(verb, args);
    }),
  );
  for (const [index, outcome] of outcomes.entries()) {
    expect(refusalOf(outcome).code, seatVerbs[index]).toBe("UNKNOWN_SEAT");
  }
  expect(world.features.declarations.listDeclarations()).toEqual([]);
  expect(world.features.launcher.processes).toEqual([]);
  expect(outbox(world)).toEqual([]);
  // In contrast a stray seat field is irrelevant to verbs that address no seat.
  expect(replyOf(await world.run("recover", { seat: "bad:seat" }))).toEqual({ recovered: [], failed: [] });
  const refusal = refusalOf(await world.run("deliveryStatus", { messageId: "x", seat: "bad:seat" }));
  expect(refusal).toEqual({ code: "BACKEND_DENIED", reason: "unknown message id" });
});
