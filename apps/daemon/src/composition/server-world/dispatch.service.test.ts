import { describe, expect, test } from "bun:test";
import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { seatNamed } from "#kernel/_seat-names.ts";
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
  settle,
  typedInto,
} from "./_dispatch-world.ts";

interface StampedLabels {
  readonly episodes: readonly (LabelMap | undefined)[];
  readonly journaled: readonly JournalBody[];
}

/** The labels each open episode is stamped with, and the bodies of the labels lines journaled. */
function stampedLabels(world: Harness): StampedLabels {
  const episodes = world.features.episodes.listOpenEpisodes().map((episode) => episode.labels);
  const journaled = world.features.journal
    .all()
    .filter((entry) => entry.kind === "episode_labels_stamped")
    .map((entry) => entry.body);
  return { episodes, journaled };
}

test("before and after rename, malformed commands leave the same live process untouched", async () => {
  const world = harness();
  const { process } = await world.features.spawnSeat("builder-a");
  const alias = seatNamed("builder-renamed");
  for (const seat of [builder, alias]) {
    if (seat === alias && !world.features.seats.rename(builder, alias).ok) {
      throw new Error("could not rename the live seat");
    }
    const write = await world.run("write", { seat, bytes: "bHMK!", enc: "base64" });
    const signal = await world.run("signal", { seat, sig: "SIGBOGUS" });
    expect(refusalOf(write), seat).toEqual({ code: "MALFORMED", reason: "write bytes are not valid base64" });
    expect(refusalOf(signal), seat).toEqual({ code: "MALFORMED", reason: "unknown signal: SIGBOGUS" });
    expect(typedInto(world, builder), seat).toBe("");
    expect(process.signals, seat).toEqual([]);
  }
});

describe("spawn", () => {
  test("only consistent episode labels reach the launcher, episode and journal", async () => {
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
    expect(stampedLabels(world)).toEqual({ episodes: [labels], journaled: [{ labels }] });
    expect(world.features.processOf(builder).spec.env.TORAD_SEAT_MODEL).toBe("claude-opus-5");
    expect((await world.as(gym).run("spawn", { seat: "reviewer-b", provider: "claude" })).kind).toBe("reply");
    expect(stampedLabels(world)).toEqual({ episodes: [labels, {}], journaled: [{ labels }] });
  });
});

const NUMERIC_LABEL = 41;
const NOT_A_LABEL: readonly JsonValue[] = ["", NUMERIC_LABEL, null, ["ep-41"], { label: "ep-41" }];

/** One seat's runs in turn: how each is spawned, a label it was not, and the call that ends it. */
const RUNS = [
  [{ episodeLabel: "ep-41" }, "ep-42", "kill", {}],
  [{ episodeLabel: "ep-42" }, "ep-41", "stop", { episodeLabel: "ep-41" }],
  [{}, "ep-41", "kill", {}],
  [{}, "ep-42", "stop", {}],
  [{ episodeLabel: "ep-42" }, "ep-41", "kill", { episodeLabel: "ep-42" }],
] as const;

describe("episode labels on kill and stop", () => {
  test("a labelled kill ends only the run under that label; a kill without one ends any run, and so does stop, whatever it names", async () => {
    const world = harness();
    for (const [spawned, another, verb, named] of RUNS) {
      const run = JSON.stringify({ spawned, verb, named });
      const { process } = await world.features.spawnSeat("builder-a", spawned);
      const invalidKills = await Promise.all(
        NOT_A_LABEL.map((episodeLabel) => world.run("kill", { seat: "builder-a", episodeLabel })),
      );
      expect(
        invalidKills.map((outcome) => refusalOf(outcome).code),
        run,
      ).toEqual(NOT_A_LABEL.map(() => "MALFORMED"));
      const spared = await world.run("kill", { seat: "builder-a", episodeLabel: another });
      expect(replyOf(spared), run).toEqual({ killed: false });
      expect(process.hasExited, run).toBe(false);
      expect(world.features.seats.isAlive(builder), run).toBe(true);
      const ended = await world.run(verb, { seat: "builder-a", ...named });
      expect(replyOf(ended), run).toEqual({ killed: true });
      expect(process.hasExited, run).toBe(true);
      await settle();
    }
  });
});

describe("stop", () => {
  test("only a name without even a declaration is unknown to stop; kill returns false in either case", async () => {
    const world = harness();
    expect(refusalOf(await world.run("stop", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });
    await world.run("declare", DECLARE_ARGS);
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
    expect(replyOf(await world.run("kill", { seat: "builder-a" }))).toEqual({ killed: false });
    world.features.declarationRows.damage(builder, "declaration for builder-a is corrupt");
    expect(replyOf(await world.run("stop", { seat: "builder-a" }))).toEqual({ killed: false });
  });
});

describe("stop while the seat's spawn is in flight", () => {
  test("a spawn still waiting for the count of running seats is ended, and never comes up behind the answer", async () => {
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
    expect(refusalOf(await spawning).reason).toContain(REFUSAL_REASON.stoppedWhileWaiting);
    await stopping;
    if (stopReply === undefined) {
      throw new Error("stop never answered");
    }
    expect(replyOf(stopReply)).toEqual({ killed: false });
    expect(world.features.seats.isAlive(builder)).toBe(false);
    expect(world.features.launcher.processes).toEqual([]);
  });

  test("a seat whose program is starting is waited for, then killed", async () => {
    const world = harness();
    const launch = world.features.launcher.holdNextSpawn();
    const spawning = world.run("spawn", { seat: "builder-a", provider: "claude" });
    await settle();
    const stopping = world.run("stop", { seat: "builder-a" });
    launch.answer();
    expect((await spawning).kind).toBe("reply");
    expect(replyOf(await stopping)).toEqual({ killed: true });
    expect(world.features.seats.isAlive(builder)).toBe(false);
    expect(world.features.processOf(builder).hasExited).toBe(true);
  });

  test("a spawn that fails while the stop waits leaves killed false, even for a seat never declared", async () => {
    const world = harness();
    const launch = world.features.launcher.holdNextSpawn();
    const spawning = world.run("spawn", { seat: "builder-a", provider: "claude" });
    await settle();
    const stopping = world.run("stop", { seat: "builder-a" });
    world.features.launcher.failNextSpawn("exec format error");
    launch.answer();
    expect(refusalOf(await spawning).code).toBe("SPAWN_FAILED");
    expect(replyOf(await stopping)).toEqual({ killed: false });
  });
});

describe("recover", () => {
  test("answers what came back and what did not, and one failure keeps the rest", async () => {
    const world = harness({ maxSeats: 2 });
    const empty = replyOf(await world.run("recover", undefined));
    expect(arrayAt(empty, "recovered")).toEqual([]);
    expect(arrayAt(empty, "failed")).toEqual([]);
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
