import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { jsonStringBytes } from "#kernel/json-string-bytes.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import {
  arrayAt,
  builder,
  compareText,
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

describe("status answers", () => {
  test("answers every section beside its source, in the doc's shape", async () => {
    const { world, pid } = await describedWorld();
    const frame = world.features.screens.readFrame(builder);
    if (!frame.ok) {
      throw new Error("the seat has no screen");
    }
    const reply = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(reply).toEqual({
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
    });
    // The wire carries the screen's own hash, in hex.
    const wireHash = stringAt(objectAt(reply, "screen"), "hash");
    expect(Number.parseInt(wireHash, 16)).toBe(unsigned32(frame.value.hash));
  });

  test("an operational seat, spawned with no label, reads as having no episode", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const reply = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(reply.episode).toBeNull();
    expect(reply.episodeSource).toBe("none");
  });
});

describe("status for a seat with nothing behind a section", () => {
  test("a section with nothing behind it is null and its source says none", async () => {
    const world = harness();
    const exited = await world.features.spawnSeat("builder-a");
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
  test("names input refused now, counts what was refused and dropped this run, and puts the section last", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("status", { seat: "builder-a" }))).not.toHaveProperty("pressure");

    process.refuseInput("holderBacklogged");
    expect(refusalOf(await world.run("write", { seat: "builder-a", bytes: "hi" })).code).toBe(
      "BACKEND_DENIED",
    );
    process.dropOutput();
    const pressed = replyOf(await world.run("status", { seat: "builder-a" }));

    expect(pressed.pressure).toEqual({
      inputBlocked: "holderBacklogged",
      inputRefused: { holderBacklogged: 1 },
      outputGaps: 1,
    });
    expect(Object.keys(pressed).at(-1)).toBe("pressure");
  });

  test("once input is taken again, only what the run lost stays", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    process.refuseInput("holderUnreachable");
    expect(refusalOf(await world.run("write", { seat: "builder-a", bytes: "hi" })).code).toBe(
      "BACKEND_DENIED",
    );
    process.refuseInput(undefined);

    expect(replyOf(await world.run("status", { seat: "builder-a" })).pressure).toEqual({
      inputRefused: { holderUnreachable: 1 },
    });
  });
});

describe("what status leaves out", () => {
  test("the declaration section never carries the extra args or the harness session id", async () => {
    const { world } = await describedWorld();
    const reply = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(Object.keys(objectAt(reply, "declaration")).sort(compareText)).toEqual([
      "effort",
      "model",
      "provider",
      "workDir",
    ]);
    expect(JSON.stringify(reply)).not.toContain("session-secret");
    expect(JSON.stringify(reply)).not.toContain("--dangerously-skip-permissions");
  });

  test("the reply claims no thinking, idle or done state", async () => {
    const { world } = await describedWorld();
    const reply = replyOf(await world.run("status", { seat: "builder-a" }));
    expect(JSON.stringify(reply)).not.toMatch(CLAIMED_STATE);
  });

  test("a seat the daemon does not know is UNKNOWN_SEAT", async () => {
    const world = harness();
    expect(refusalOf(await world.run("status", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
  });
});

describe("status's assistant text", () => {
  test("an assistant text past 64 KiB keeps its newest end, marked where it was cut", async () => {
    const { world } = await describedWorld();
    const newest = "the newest line of the turn";
    world.features.transcripts.set(builder, `${"older output ".repeat(OLDER_OUTPUT_REPEATS)}${newest}`);
    const lastAssistant = objectAt(
      replyOf(await world.run("status", { seat: "builder-a" })),
      "lastAssistant",
    );
    const kept = stringAt(lastAssistant, "text");
    expect(kept.startsWith("[earlier text cut] ")).toBe(true);
    expect(kept.endsWith(newest)).toBe(true);
    expect(jsonStringBytes(kept)).toBeLessThanOrEqual(ASSISTANT_TEXT_BOUND);
    expect(jsonStringBytes(kept)).toBeGreaterThan(ASSISTANT_TEXT_BOUND - ASSISTANT_FILL_SLACK_BYTES);
    expect(lastAssistant.source).toBe("transcript");
  });

  test("an assistant text at 64 KiB is answered whole", async () => {
    const { world } = await describedWorld();
    const text = "z".repeat(ASSISTANT_TEXT_BOUND);
    world.features.transcripts.set(builder, text);
    const lastAssistant = objectAt(
      replyOf(await world.run("status", { seat: "builder-a" })),
      "lastAssistant",
    );
    expect(lastAssistant.text).toBe(text);
  });
});

describe("a new seat's name past 64 UTF-8 bytes", () => {
  test("is SPAWN_FAILED on spawn and MALFORMED on declare and start, with its length rather than the name, and nothing is stored or run", async () => {
    const world = harness();
    const seat = "x".repeat(OVERLONG_SEAT_NAME_LENGTH);
    const reason = "seat name is 65 bytes, longer than the 64 a seat may have";

    const spawned = await world.as(gym).run("spawn", { seat, provider: "claude" });
    const declared = await world.run("declare", { ...DECLARE_ARGS, seat });
    const started = await world.run("start", { ...DECLARE_ARGS, seat });

    expect(refusalOf(spawned)).toEqual({ code: "SPAWN_FAILED", reason });
    expect([refusalOf(declared), refusalOf(started)]).toEqual([
      { code: "MALFORMED", reason },
      { code: "MALFORMED", reason },
    ]);
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    expect(world.features.launcher.processes).toEqual([]);
  });

  test("is only unknown where a verb addresses a seat, since no seat can have it", async () => {
    const world = harness();
    const stopped = await world.run("stop", { seat: "x".repeat(OVERLONG_SEAT_NAME_LENGTH) });
    expect(refusalOf(stopped).code).toBe("UNKNOWN_SEAT");
  });
});

describe("a name that is not a canonical seat", () => {
  test("is UNKNOWN_SEAT on every verb that addresses a seat, before anything runs", async () => {
    const world = harness();
    const seatVerbs = ["declare", "undeclare", "start", "stop", "resume", "restart", "sendMessage", "status"];
    const outcomes = await Promise.all(
      seatVerbs.map((verb) => {
        const args: JsonObject = { ...DECLARE_ARGS, text: "hello there", seat: "bad:seat" };
        return world.run(verb, args);
      }),
    );
    for (const outcome of outcomes) {
      expect(refusalOf(outcome).code).toBe("UNKNOWN_SEAT");
    }
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    expect(world.features.launcher.processes).toEqual([]);
    expect(outbox(world)).toEqual([]);
  });

  test("recover and deliveryStatus address no seat, so a stray seat argument is not judged", async () => {
    const world = harness();
    expect(arrayAt(replyOf(await world.run("recover", { seat: "bad:seat" })), "recovered")).toEqual([]);
    const refusal = refusalOf(await world.run("deliveryStatus", { messageId: "x", seat: "bad:seat" }));
    expect(refusal.reason).toBe("unknown message id");
  });
});
