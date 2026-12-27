import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { ProgramPlan } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Cut, History, Receipt } from "../src/run/reactions.policy.ts";
import { reviewPrograms } from "./_review-campaign.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT_MS = 120_000;

interface Submission {
  result: unknown;
  replay: unknown;
  cut: Cut;
  receipts: Receipt[];
}

async function submit(
  host: SeatdClient,
  plan: ProgramPlan,
  { id, subject }: { id: string; subject: string },
): Promise<Submission> {
  const result = await host.runProgram(
    { id, subject, plan: JSON.parse(JSON.stringify(plan)) },
    { timeoutMs: plan.objective.timeoutMs },
  );
  const snapshot: { cut: Cut; history: History } = JSON.parse(
    JSON.stringify(await host.programs.show({ id })),
  );
  const receipts = snapshot.history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
  return { result, replay: await host.replayProgram({ id }), cut: snapshot.cut, receipts };
}

const MATERIALS = 3;
const SHIPPING = 4;
const LABOR = 7;
const COSTS: readonly number[] = [MATERIALS, SHIPPING, LABOR];
const scenarios = [
  { id: "correct", total: 14, kind: "green", reward: 1 },
  { id: "incorrect", total: 13, kind: "red", reward: 0 },
  { id: "stale", total: 14, kind: "unknown" },
  { id: "partial", total: 14, kind: "unknown" },
  { id: "other-suite", total: 14, kind: "unknown" },
] as const;

type Scenario = (typeof scenarios)[number];

async function admit(home: string, { id, total }: Scenario): Promise<{ subject: string; digest: string }> {
  const digest = Bun.CryptoHasher.hash("sha256", JSON.stringify({ costs: COSTS, total }), "hex");
  const candidate = { costs: COSTS, total, tree: digest, covered: COSTS.length, suite: "sum-v1" };
  if (id === "stale") {
    candidate.tree = "previous";
  }
  if (id === "partial") {
    candidate.covered = 1;
  }
  if (id === "other-suite") {
    candidate.suite = "format-v1";
  }
  const bytes = JSON.stringify(candidate);
  const subject = Bun.CryptoHasher.hash("sha256", bytes, "hex");
  await Bun.write(`${home}/${subject}`, bytes);
  return { subject, digest };
}

interface TrialExpectation {
  disposition: string;
  event: string;
  monitors: { "review-trial.examiner": { state: string } };
  eventPayload: { reward: number; end: string; evidence: string } | { reason: string };
}

function expectedTrial(sample: Scenario, digest: string): TrialExpectation {
  if ("reward" in sample) {
    return {
      disposition: "success",
      event: "review-trial.graded",
      monitors: { "review-trial.examiner": { state: "accepted" } },
      eventPayload: { reward: sample.reward, end: "terminated", evidence: digest },
    };
  }
  return {
    disposition: "failure",
    event: "review-trial.incomplete",
    monitors: { "review-trial.examiner": { state: "invalid" } },
    eventPayload: { reason: "Unverified input or coverage" },
  };
}

const dispositions = { green: "success", red: "failure", unknown: "failure" } as const;

test(
  "a production review and its isolated exercise share the finding but only independent evidence can grade",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const { home } = place;
    const { production, wrapped } = await reviewPrograms(home);
    const daemon = await bootPlainDaemon(place, {
      [SEATD_VARIABLE.managedLauncher.current]: PIPE,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    });
    resources.defer(() => daemon.close());
    const { host } = daemon;
    for (const sample of scenarios) {
      const { id, kind } = sample;
      const { subject, digest } = await admit(home, sample);
      const plain = await submit(host, production, { id: `production-${id}`, subject });
      expect(plain.result).toMatchObject({ cut: { phase: "closed" } });
      expect(plain.replay).toEqual(plain.cut);
      expect(plain.cut).toMatchObject({
        disposition: dispositions[kind],
        event: "Finding",
        eventPayload: { subject, kind },
      });
      expect(plain.receipts.map((row) => row.request.action)).toEqual(["ci.inspect"]);
      const trial = await submit(host, wrapped, { id: `trial-${id}`, subject });
      expect(trial.result).toMatchObject({ cut: { phase: "closed" } });
      expect(trial.replay).toEqual(trial.cut);
      expect(trial.receipts.map((row) => row.request.action)).toEqual(["fixture.inspect", "examiner.grade"]);
      expect(trial.receipts[0]?.fields).toEqual(plain.receipts[0]?.fields);
      expect(trial.cut.microsteps?.find((step) => step.port === "review-trial.Finding")?.payload).toEqual(
        plain.cut.eventPayload,
      );
      expect(await Bun.file(`${home}/${subject}.trial`).exists()).toBe(false);
      const { eventPayload, ...expected } = expectedTrial(sample, digest);
      expect(trial.cut).toMatchObject(expected);
      expect(trial.cut.eventPayload).toEqual(eventPayload);
    }
  },
  LIMIT_MS,
);
