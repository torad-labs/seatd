import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { ProgramPlan } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { reviewPrograms } from "./_review-campaign.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT_MS = 120_000;

async function submit(host: SeatdClient, plan: ProgramPlan, id: string, subject: string) {
  const result = await host.runProgram(
    { id, subject, plan: JSON.parse(JSON.stringify(plan)) },
    { timeoutMs: plan.objective.timeoutMs },
  );
  expect(result).toMatchObject({ cut: { phase: "closed" } });
  const snapshot: { cut: Cut; history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
  const receipts = snapshot.history.entries.flatMap(({ input }) =>
    input.kind === "receipt" ? [input.receipt] : [],
  );
  expect(await host.replayProgram({ id })).toEqual(snapshot.cut);
  return { cut: snapshot.cut, receipts };
}

const scenarios = [
  { id: "correct", total: 14, kind: "green", reward: 1 },
  { id: "incorrect", total: 13, kind: "red", reward: 0 },
  { id: "stale", total: 14, kind: "unknown" },
  { id: "partial", total: 14, kind: "unknown" },
  { id: "other-suite", total: 14, kind: "unknown" },
] as const;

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
      const { id, kind, total } = sample;
      const items = [3, 4, 7];
      const digest = Bun.CryptoHasher.hash("sha256", JSON.stringify({ items, total }), "hex");
      const bytes = JSON.stringify({
        items,
        total,
        tree: id === "stale" ? "previous" : digest,
        covered: id === "partial" ? 1 : items.length,
        suite: id === "other-suite" ? "format-v1" : "sum-v1",
      });
      const subject = Bun.CryptoHasher.hash("sha256", bytes, "hex");
      await Bun.write(`${home}/${subject}`, bytes);
      const plain = await submit(host, production, "production-" + id, subject);
      expect(plain.cut).toMatchObject({
        disposition: kind === "green" ? "success" : "failure",
        event: "Finding",
        eventPayload: { subject, kind },
      });
      expect(plain.receipts.map((row) => row.request.action)).toEqual(["ci.inspect"]);
      const trial = await submit(host, wrapped, "trial-" + id, subject);
      expect(trial.receipts.map((row) => row.request.action)).toEqual(["fixture.inspect", "examiner.grade"]);
      expect(trial.receipts[0]?.fields).toEqual(plain.receipts[0]?.fields);
      expect(trial.cut.microsteps?.find((step) => step.port === "review-trial.Finding")?.payload).toEqual(
        plain.cut.eventPayload,
      );
      expect(await Bun.file(`${home}/${subject}.trial`).exists()).toBe(false);
      if ("reward" in sample) {
        expect(trial.cut).toMatchObject({
          disposition: "success",
          event: "review-trial.graded",
          monitors: { "review-trial.examiner": { state: "accepted" } },
        });
        expect(trial.cut.eventPayload).toEqual({ reward: sample.reward, end: "terminated", evidence: digest });
      } else {
        expect(trial.cut).toMatchObject({
          disposition: "failure",
          event: "review-trial.incomplete",
          monitors: { "review-trial.examiner": { state: "invalid" } },
        });
        expect(trial.cut.eventPayload).toEqual({ reason: "Unverified input or coverage" });
      }
    }
  },
  LIMIT_MS,
);
