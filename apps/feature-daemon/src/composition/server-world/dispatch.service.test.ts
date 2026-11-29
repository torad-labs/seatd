import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { JournalBody } from "#kernel/journal.repository.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { DispatchOutcome } from "#server/dispatch.service.ts";
import {
  arrayAt,
  builder,
  DECLARE_ARGS,
  gym,
  type Harness,
  harness,
  refusalOf,
  replyOf,
  seatNamed,
  settle,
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

describe("spawn", () => {
  test("protocol 1's episode label and lineage are stamped as labels beside those sent, and the lineage's model reaches the seat", async () => {
    const world = harness();
    const spawned = await world.as(gym).run("spawn", {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: { modelId: "claude-opus-5", seed: "42" },
      labels: { run: "nightly-12" },
    });
    expect(spawned.kind).toBe("spawned");
    const labels = {
      run: "nightly-12",
      episodeLabel: "ep-1",
      "policyLineage.modelId": "claude-opus-5",
      "policyLineage.seed": "42",
    };
    expect(stampedLabels(world)).toEqual({ episodes: [labels], journaled: [{ labels }] });
    expect(world.features.processOf(builder).spec.env.TORAD_SEAT_MODEL).toBe("claude-opus-5");
  });

  test("a spawn with no labels stamps an empty map and journals no labels line", async () => {
    const world = harness();
    expect((await world.as(gym).run("spawn", { seat: "builder-a", provider: "claude" })).kind).toBe(
      "spawned",
    );
    expect(stampedLabels(world)).toEqual({ episodes: [{}], journaled: [] });
  });

  test("labels that disagree with protocol 1's episode label are MALFORMED, and nothing runs", async () => {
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
  });
});

const NUMERIC_LABEL = 41;
const NOT_A_LABEL: readonly JsonValue[] = ["", NUMERIC_LABEL, null, ["ep-41"], { label: "ep-41" }];

describe("kill under an episode label it matches", () => {
  test("without a label, kills whichever generation holds the name", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: true });
    expect(process.hasExited).toBe(true);
  });

  test("naming the seat's own label kills it", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-41" }))).toEqual({
      killed: true,
    });
    expect(process.hasExited).toBe(true);
  });

  test("`stop` kills the seat whatever label it is sent", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    expect(replyOf(await world.run("stop", { seat: "builder-a", episodeLabel: "ep-42" }))).toEqual({
      killed: true,
    });
    expect(process.hasExited).toBe(true);
  });
});

describe("kill under an episode label it does not match", () => {
  test("naming another label answers killed false and leaves the seat running", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-42" }))).toEqual({
      killed: false,
    });
    expect(process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
  });

  test("naming a label for a seat spawned with none answers killed false and leaves the seat running", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-41" }))).toEqual({
      killed: false,
    });
    expect(process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
  });

  test("a seat that exited and was spawned again under a new label is not killed by the old label", async () => {
    const world = harness();
    const first = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    first.process.exit({ code: 0, signal: undefined });
    await settle();
    const second = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-42" });
    expect(replyOf(await world.run("kill", { seat: "builder-a", episodeLabel: "ep-41" }))).toEqual({
      killed: false,
    });
    expect(second.process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
  });

  test("a label that is empty or not a string is MALFORMED, and the seat is not touched", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a", { episodeLabel: "ep-41" });
    const outcomes = await Promise.all(
      NOT_A_LABEL.map((episodeLabel) => world.run("kill", { seat: "builder-a", episodeLabel })),
    );
    for (const outcome of outcomes) {
      expect(refusalOf(outcome).code).toBe("MALFORMED");
    }
    expect(process.hasExited).toBe(false);
    expect(world.features.seats.isAlive(builder)).toBe(true);
  });
});

describe("stop", () => {
  test("a live seat is killed and the reply carries the kill shape", async () => {
    const world = harness();
    const { process } = await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: true });
    expect(process.hasExited).toBe(true);
  });

  test("a declared seat with no process has nothing to stop, as kill answers", async () => {
    const world = harness();
    await world.run("declare", DECLARE_ARGS);
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });
  });

  test("a damaged declaration still names a seat the daemon knows", async () => {
    const world = harness();
    world.features.declarationRows.damage(builder, "declaration for builder-a is corrupt");
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
  });

  test("a name the daemon knows nowhere is UNKNOWN_SEAT on stop, where kill answers killed false", async () => {
    const world = harness();
    expect(refusalOf(await world.run("stop", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });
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
    expect((await spawning).kind).toBe("spawned");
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

  test("with nothing declared both lists are empty", async () => {
    const world = harness();
    const reply = replyOf(await world.run("recover", undefined));
    expect(arrayAt(reply, "recovered")).toEqual([]);
    expect(arrayAt(reply, "failed")).toEqual([]);
  });
});
