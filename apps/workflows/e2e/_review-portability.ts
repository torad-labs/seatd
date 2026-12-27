import { MemorySignalStore } from "@seatd/signals/memory";
import { observeProgram } from "@seatd/signals/subscriber";
import type { ProgramPlan } from "@seatd/program/reactions";
import { verifyReactions } from "@seatd/program/reactions";
import type { SignalChange } from "@seatd/signals/types";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Cut, History, Receipt } from "../src/run/reactions.policy.ts";
import { chooseAsEditor, stripped } from "./_automatic-credit-projection.ts";
import { git, head } from "./_review-repository.ts";

interface Submission {
  replay: unknown;
  cut: Cut;
  receipts: Receipt[];
  changes: readonly SignalChange[];
  subject: string;
  operation: string;
}

async function submit(
  daemon: PlainDaemon,
  plan: ProgramPlan,
  id: string,
  option: string,
): Promise<Submission> {
  const { host } = daemon;
  const start = await host.runProgram(
    { id, subject: id, plan: JSON.parse(JSON.stringify(plan)) },
    { timeoutMs: plan.objective.timeoutMs },
  );
  if (!Bun.deepMatch({ cut: { phase: "choosing" } }, start)) {
    throw new Error("Expected a review choice");
  }
  await chooseAsEditor(daemon, id, option);
  const snapshot: { cut: Cut; history: History } = JSON.parse(
    JSON.stringify(await host.programs.show({ id })),
  );
  const receipts = snapshot.history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
  const edit = receipts.find(({ request }) => request.action === "writer.update");
  const repo = `${daemon.place.home}/${id}`;
  const subject = head(repo);
  if (
    !edit ||
    edit.fields?.subject !== subject ||
    git(repo, "diff", "--name-only", "HEAD^", "HEAD") !== "routes.json"
  ) {
    throw new Error("No applied Git change for the selected edit");
  }
  const observed = await observeProgram(host.programs, id, new MemorySignalStore());
  const { reader } = observed;
  const subscription = observed.subscriptions.find(
    (grant) => grant.subscriber === "binding-ci" || grant.subscriber === "binding-fixture",
  );
  if (!subscription) {
    throw new Error("Review binding did not expose its approved profile");
  }
  const page = reader.allocations({ ...subscription, after: 0, limit: 32 });
  if (!Bun.deepEquals(page.gaps, [])) {
    throw new Error("Unexpected review gap");
  }
  await observed.refresh();
  if (!Bun.deepEquals(reader.allocations({ ...subscription, after: page.through, limit: 32 }).changes, [])) {
    throw new Error("Repeated review allocation");
  }
  return {
    replay: await host.replayProgram({ id }),
    cut: snapshot.cut,
    receipts,
    subject,
    operation: edit.request.operation,
    changes: page.changes,
  };
}

async function restoredReview(
  daemon: PlainDaemon,
  id: string,
): Promise<{
  cut: Cut;
  replay: unknown;
  changes: readonly SignalChange[];
  history: History;
  after: History;
}> {
  const { host } = daemon;
  const { history, cut }: { history: History; cut: Cut } = JSON.parse(
    JSON.stringify(await host.programs.show({ id })),
  );
  await stripped(`${daemon.place.dir}/clean`, history);
  const replay = await host.replayProgram({ id });
  const observed = await observeProgram(host.programs, id, new MemorySignalStore());
  const { reader } = observed;
  const subscription = observed.subscriptions.find(
    (grant) => grant.subscriber === "binding-ci" || grant.subscriber === "binding-fixture",
  );
  if (!subscription) {
    throw new Error("Missing restored subscription");
  }
  const { changes } = reader.allocations({ ...subscription, after: 0, limit: 32 });
  const after: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
  return { cut, replay, changes, history, after: after.history };
}

function missingTool(
  daemon: PlainDaemon,
  plan: ProgramPlan,
): { missing: string; pinned: string; run(): Promise<unknown>; head: Bun.BunFile } {
  // Omit the last executable. The genuine first operation would initialize a Git repository.
  const missing = `${daemon.place.home}/absent-verifier`;
  const candidate = JSON.parse(
    JSON.stringify(plan, (key, value) => {
      if (key === "argv" && Array.isArray(value) && value.includes("examiner")) {
        return [missing];
      }
      return value;
    }),
  );
  const pinned = verifyReactions(candidate, candidate.objective);
  const id = "trial-missing";
  return {
    missing,
    pinned: JSON.stringify(pinned),
    run: () => daemon.host.runProgram({ id, subject: id, plan: candidate }),
    head: Bun.file(`${daemon.place.home}/${id}/.git/HEAD`),
  };
}

export { missingTool, restoredReview, type Submission, submit };
