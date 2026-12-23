import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { JournalBody } from "#kernel/journal.repository.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { DispatchOutcome } from "#server/dispatch.service.ts";
import {
  builder,
  DECLARE_ARGS,
  gym,
  type Harness,
  harness,
  refusalOf,
  replyOf,
  seatNamed,
  settle,
  typedInto,
} from "./_dispatch-world.ts";

interface StampedLabels {
  readonly episodes: readonly (LabelMap | undefined)[];
  readonly journaled: readonly JournalBody[];
}

/** The labels each open episode is stamped with, and the bodies of the labels lines journaled. */
function stampedLabels(world: Harness): StampedLabels {
  const episodes = world.features.episodes
    .listOpen()
    .map((open) => world.features.episodes.get(open.id)?.labels);
  const journaled = world.features.journal
    .all()
    .filter((entry) => entry.kind === "episode_labels_stamped")
    .map((entry) => entry.body);
  return { episodes, journaled };
}

test("signalChannel reports the active waiter it wakes", async () => {
  const world = harness();
  const waiting = world.run("waitFor", { channel: "go" });
  const signaled = await world.run("signalChannel", { channel: "go" });
  expect(replyOf(signaled)).toEqual({ channel: "go", woken: 1 });
  expect(replyOf(await waiting)).toEqual({ channel: "go", signaled: true });
});

test("a malformed encoded write never delivers a partial command to a live seat", async () => {
  const world = harness();
  await world.features.spawnSeat("builder-a");
  const write = await world.run("write", { seat: "builder-a", bytes: "bHMK!", enc: "base64" });
  expect(refusalOf(write)).toEqual({ code: "MALFORMED", reason: "write bytes are not valid base64" });
  expect(typedInto(world, builder)).toBe("");
});

test("a renamed seat returns the same unknown-signal refusal without signalling the process", async () => {
  const world = harness();
  const { process } = await world.features.spawnSeat("builder-a");
  const alias = seatNamed("builder-renamed");
  expect(world.features.seats.rename(builder, alias).ok).toBe(true);
  const signal = await world.run("signal", { seat: alias, sig: "SIGBOGUS" });
  expect(refusalOf(signal)).toEqual({ code: "MALFORMED", reason: "unknown signal: SIGBOGUS" });
  expect(process.signals).toEqual([]);
});

describe("spawn", () => {
  test("rejects conflicting labels before launch and stamps compatible episode and lineage labels", async () => {
    const world = harness();
    const refused = await world.as(gym).run("spawn", {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      labels: { episodeLabel: "ep-2" },
    });
    expect(refusalOf(refused)).toEqual({
      code: "MALFORMED",
      reason: "labels.episodeLabel disagrees with episodeLabel",
    });
    expect(world.features.launcher.processes).toEqual([]);
    expect(stampedLabels(world)).toEqual({ episodes: [], journaled: [] });

    expect((await world.as(gym).run("spawn", { seat: "plain", provider: "claude" })).kind).toBe("reply");
    expect(stampedLabels(world)).toEqual({ episodes: [{}], journaled: [] });
    const spawned = await world.as(gym).run("spawn", {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: { modelId: "claude-opus-5", seed: "42" },
      labels: { run: "nightly-12" },
    });
    expect(spawned.kind).toBe("reply");
    const labels = {
      run: "nightly-12",
      episodeLabel: "ep-1",
      "policyLineage.modelId": "claude-opus-5",
      "policyLineage.seed": "42",
    };
    expect(stampedLabels(world)).toEqual({ episodes: [{}, labels], journaled: [{ labels }] });
    expect(world.features.processOf(builder).spec.env.TORAD_SEAT_MODEL).toBe("claude-opus-5");
  });
});

const NUMERIC_LABEL = 41;
const NOT_A_LABEL: readonly JsonValue[] = ["", NUMERIC_LABEL, null, ["ep-41"], { label: "ep-41" }];

describe("conditional kill", () => {
  test("a seat with no label refuses a labelled kill but accepts an unconditional one", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-41" }))).toEqual({
      killed: false,
    });
    expect(process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: true });
    expect(process.hasExited).toBe(true);
  });

  test("only the current generation's label can kill a respawned seat", async () => {
    const world = harness();
    const first = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    const invalidKills = await Promise.all(
      NOT_A_LABEL.map((episodeLabel) => world.run("kill", { seat: "builder-a", episodeLabel })),
    );
    expect(invalidKills.map((outcome) => refusalOf(outcome).code)).toEqual(
      NOT_A_LABEL.map(() => "MALFORMED"),
    );
    expect(first.process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: true });
    expect(first.process.hasExited).toBe(true);
    await settle();
    const second = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-42" });
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-41" }))).toEqual({
      killed: false,
    });
    expect(second.process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-42" }))).toEqual({
      killed: true,
    });
    expect(second.process.hasExited).toBe(true);
  });
});

describe("stop", () => {
  test("only stop distinguishes an unknown seat from a declared one with no process", async () => {
    const world = harness();
    expect(refusalOf(await world.run("stop", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });

    // A live seat is known even without a declaration. Stop is not conditional on its label.
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    expect(replyOf(await world.run("stop", { seat: "builder-a", episodeLabel: "ep-42" }))).toEqual({
      killed: true,
    });
    expect(process.hasExited).toBe(true);

    await world.run("declare", DECLARE_ARGS);
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });

    world.features.declarationRows.damage(builder, "declaration for builder-a is corrupt");
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
  });
});

describe("stop while the seat's spawn is in flight", () => {
  test("a seat still waiting for its spawn is waited for, then killed, and never comes up behind the answer", async () => {
    const world = harness();
    const release = world.features.scopes.holdSurvivorScans();
    const spawning = world.run("spawn", { seat: "builder-a", provider: "claude" });
    let stopReply: DispatchOutcome | undefined;
    const stopping = world.run("stop", { seat: "builder-a" }).then((outcome) => {
      stopReply = outcome;
    });
    await settle();
    // Nothing has answered: the stop waits on the spawn rather than calling a seat with no record gone.
    expect(stopReply).toBeUndefined();
    release();
    expect((await spawning).kind).toBe("reply");
    await stopping;
    if (stopReply === undefined) {
      throw new Error("stop never answered");
    }
    expect(replyOf(stopReply)).toEqual({ killed: true });
    // The seat the spawn brought up is not left running behind the answer.
    expect(world.features.seats.isAlive(builder)).toBe(false);
    expect(world.features.processOf(builder).hasExited).toBe(true);
  });

  test("a spawn that fails while the stop waits leaves killed false, even for a seat never declared", async () => {
    const world = harness();
    const release = world.features.scopes.holdSurvivorScans();
    world.features.launcher.failNextSpawn("exec format error");
    const spawning = world.run("spawn", { seat: "builder-a", provider: "claude" });
    const stopping = world.run("stop", { seat: "builder-a" });
    release();
    expect(refusalOf(await spawning).code).toBe("SPAWN_FAILED");
    expect(replyOf(await stopping)).toEqual({ killed: false });
  });
});

describe("recover", () => {
  test("answers what came back and what did not, and one failure keeps the rest", async () => {
    const world = harness({ maxSeats: 2 });
    await world.run("declare", DECLARE_ARGS);
    await world.run("declare", { seat: "shell-c", provider: "shell", workDir: "/home/m/x" });
    await world.run("declare", { seat: "reviewer-b", provider: "codex", workDir: "/home/m/y" });
    world.features.declarationRows.damage(seatNamed("broken-d"), "bad json");
    const reply = replyOf(await world.run("recover", undefined));
    expect(reply).toEqual({
      recovered: [
        { seat: "builder-a", pid: world.features.processOf(builder).pid, wakeSent: true },
        { seat: "shell-c", pid: world.features.processOf(seatNamed("shell-c")).pid, wakeSent: false },
      ],
      failed: [
        {
          seat: "reviewer-b",
          reason: "SEAT_CAPACITY_EXHAUSTED: 2/2 seats occupied (2 live, 0 exited-with-pending-scope)",
        },
        { seat: "broken-d", reason: "declaration is corrupt: bad json" },
      ],
    });
  });
});
