import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { standIn } from "./_daemon-stand-in.ts";
import type { Spec } from "./endpoint.adapter.ts";
import { retireEndpoint } from "./endpoint-settled.adapter.ts";

const SEAT_LENGTH = 16;
const LIMIT_MS = 15_000;

interface Work {
  state: string;
  attempt: number;
  isArchived: boolean;
  isRetired: boolean;
  retiredEpisode: string;
}

function specification(root: string): Spec {
  return {
    run: "run",
    key: crypto.randomUUID(),
    deadline: Date.now() + LIMIT_MS,
    endpoint: {
      template: { id: "worker", argv: ["worker"], cwd: root, workspace: "shared", adapter: "test" },
      actions: ["write"],
      catalog: { adapter: "test", revision: "1" },
      cleanupMs: LIMIT_MS,
    },
  };
}

function initialWork(): Work {
  return { state: "working", attempt: 1, isArchived: false, isRetired: false, retiredEpisode: "" };
}

function taskResult(
  work: Work,
  seat: string,
  options: { readonly id: string; readonly episode: string },
): JsonObject {
  const task = {
    id: options.id,
    seat,
    seatId: options.episode,
    attempt: work.attempt,
    state: work.state,
    goal: "worker",
    criteria: "application",
    dependsOn: [],
    createdAt: 1,
    updatedAt: 1,
    workingMs: 0,
    blockedMs: 0,
    corrections: 0,
  };
  return { ok: true, result: { task } };
}

function adoptedStandInOptions(
  root: string,
  options: { readonly spec: Spec; readonly work: Work; readonly lineageEpisode: string },
): Parameters<typeof standIn>[2] {
  const { spec, work, lineageEpisode } = options;
  const seat = spec.key.slice(0, SEAT_LENGTH);
  const id = `work-${spec.key}`;
  const launch = {
    launchKey: spec.key,
    session: "run:worker",
    declaration: "worker",
    scoped: true,
    seat,
    episode: "seat_1",
    cwd: root,
    directory: root,
    assignment: { id, attempt: 1 },
  };
  return {
    inspect: (): JsonObject => ({ ok: true, result: { ...launch, status: "registered" } }),
    undefined: ({ action, id: key, attempt }: JsonObject): JsonObject | undefined => {
      if (action === "show" && key === id && attempt === 1) {
        return taskResult(work, seat, { id, episode: "seat_2" });
      }
      return undefined;
    },
    lineage: (): JsonObject => ({
      ok: true,
      result: { seat, origin: "seat_1", episode: lineageEpisode, launchKey: spec.key },
    }),
    cancel: ({ episode }: JsonObject): JsonObject => {
      if (episode !== "seat_2") {
        return { ok: false, error: "BACKEND_DENIED", reason: "unknown or stale work fence" };
      }
      work.state = "cancelled";
      return taskResult(work, seat, { id, episode: "seat_2" });
    },
    archive: ({ episode }: JsonObject): JsonObject => {
      if (episode !== "seat_2") {
        return { ok: false, error: "BACKEND_DENIED", reason: "unknown or stale work fence" };
      }
      work.isArchived = true;
      return taskResult(work, seat, { id, episode: "seat_2" });
    },
    retire: ({ episode }: JsonObject): JsonObject => {
      if (typeof episode === "string") {
        work.retiredEpisode = episode;
      }
      work.isRetired = true;
      return { ok: true, result: { ...launch, episode: "seat_2", status: "settled" } };
    },
  };
}

test("cleanup follows post-restart pipe adoption across cancel, archive, and retire", async () => {
  using directory = replayDirectory();
  const spec = specification(directory.path);
  const work = initialWork();
  using _daemon = standIn(
    directory.path,
    Object.values(MANAGED_CAPABILITY),
    adoptedStandInOptions(directory.path, { spec, work, lineageEpisode: "seat_2" }),
  );
  await retireEndpoint(directory.path, spec, new AbortController().signal);
  expect(work.state).toBe("cancelled");
  expect(work.isArchived).toBe(true);
  expect(work.isRetired).toBe(true);
  expect(work.retiredEpisode).toBe("seat_2");
});

test("cleanup refuses an unverified foreign episode reported during retirement", async () => {
  using directory = replayDirectory();
  const spec = specification(directory.path);
  const work = initialWork();
  using _daemon = standIn(
    directory.path,
    Object.values(MANAGED_CAPABILITY),
    adoptedStandInOptions(directory.path, { spec, work, lineageEpisode: "seat_99" }),
  );
  await expect(retireEndpoint(directory.path, spec, new AbortController().signal)).rejects.toThrow(
    "Endpoint episode changed",
  );
  expect(work.isRetired).toBe(false);
});
