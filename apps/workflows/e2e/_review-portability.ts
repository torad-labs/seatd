import { expect } from "bun:test";
import { verifyReactions } from "@seatd/program/reactions";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { readerFor, stripped } from "./_automatic-credit-projection.ts";

async function restoredReview(daemon: PlainDaemon, id: string): Promise<void> {
  const { host } = daemon;
  const { history, cut }: { history: History; cut: Cut } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
  expect(cut).toMatchObject({ phase: "closed", disposition: "success", event: "review-trial.graded" });
  await stripped(`${daemon.place.dir}/clean`, history);
  expect(await host.replayProgram({ id })).toEqual(cut);
  const reader = readerFor(host);
  const [subscription] = await reader.follow(id, history.admission.plan);
  if (!subscription) {
    throw new Error("Missing restored subscription");
  }
  const changes = reader.allocations({ ...subscription, after: 0, limit: 32 }).changes;
  expect(changes).toMatchObject([
    { kind: "label", label: "pass" },
    { kind: "allocation", value: 1, recipient: { actor: "editor", checkpoint: "draft-v1" } },
  ]);
  const after: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
  expect(after.history.entries).toEqual(history.entries);
}

async function missingTool(daemon: PlainDaemon, plan: ProgramPlan): Promise<void> {
  // Omit the last executable. The genuine first operation would initialize a Git repository.
  const missing = `${daemon.place.home}/absent-verifier`;
  const candidate = JSON.parse(JSON.stringify(plan, (key, value) => {
    if (key === "argv" && Array.isArray(value) && value.includes("examiner")) {
      return [missing];
    }
    return value;
  }));
  const pinned = verifyReactions(candidate, candidate.objective);
  expect(JSON.stringify(pinned)).toContain(missing);
  const id = "trial-missing";
  await expect(daemon.host.runProgram({ id, subject: id, plan: candidate })).rejects.toThrow(/absent-verifier/u);
  expect(await Bun.file(`${daemon.place.home}/${id}/.git/HEAD`).exists()).toBe(false);
}

export { missingTool, restoredReview };
