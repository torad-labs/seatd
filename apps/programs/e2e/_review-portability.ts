import type { ProgramPlan } from "@seatd/program/reactions";
import { MemorySignalStore } from "@seatd/signals/memory";
import { observeProgram, type SignalSubscriber } from "@seatd/signals/subscriber";
import type { AllocationPage, SignalChange, SignalSubscription } from "@seatd/signals/types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import type { Cut, History, Receipt } from "../src/run/reactions.policy.ts";
import { chooseAsEditor } from "./_automatic-credit-projection.ts";
import { receiptsOf, snapshot } from "./_program-session.ts";
import { git, head } from "./_review-repository.ts";
import { stripped } from "./_stripped-replay.ts";

interface Submission {
  replay: unknown;
  cut: Cut;
  receipts: Receipt[];
  changes: readonly SignalChange[];
  subject: string;
  operation: string;
}

interface ReviewObservation {
  readonly reader: SignalSubscriber;
  readonly subscription: SignalSubscription;
  readonly page: AllocationPage;
  refresh(): Promise<void>;
}

/** What the check of a review, the real one or the fixture in its place, credited so far. */
async function observeReview({ host }: PlainDaemon, id: string): Promise<ReviewObservation> {
  const { reader, refresh, subscriptions } = await observeProgram(host.programs, id, new MemorySignalStore());
  const subscription = subscriptions.find(({ subscriber }) =>
    ["binding-ci", "binding-fixture"].includes(subscriber),
  );
  if (!subscription) {
    throw new Error("Missing review subscription");
  }
  const page = reader.allocations({ ...subscription, after: 0, limit: 32 });
  return { reader, subscription, page, refresh };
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
  const { cut, history } = await snapshot(daemon, id);
  const receipts = receiptsOf(history);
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
  const { reader, subscription, page, refresh } = await observeReview(daemon, id);
  if (!Bun.deepEquals(page.gaps, [])) {
    throw new Error("Unexpected review gap");
  }
  await refresh();
  if (!Bun.deepEquals(reader.allocations({ ...subscription, after: page.through, limit: 32 }).changes, [])) {
    throw new Error("Repeated review allocation");
  }
  return {
    replay: await host.replayProgram({ id }),
    cut,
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
  const { history, cut } = await snapshot(daemon, id);
  await stripped(`${daemon.place.dir}/clean`, [history]);
  const replay = await daemon.host.replayProgram({ id });
  const { page } = await observeReview(daemon, id);
  const { history: after } = await snapshot(daemon, id);
  return { cut, replay, changes: page.changes, history, after };
}

function missingTool(daemon: PlainDaemon, plan: ProgramPlan): { run(): Promise<unknown>; head: Bun.BunFile } {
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
  const id = "trial-missing";
  return {
    run: () => daemon.host.runProgram({ id, subject: id, plan: candidate }),
    head: Bun.file(`${daemon.place.home}/${id}/.git/HEAD`),
  };
}

export { missingTool, observeReview, restoredReview, type Submission, submit };
