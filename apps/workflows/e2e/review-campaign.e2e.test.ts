import { editorCheckpoint } from "./_review-policy.ts";
import { MemorySignalStore } from "@seatd/signals/memory";
import { observeProgram } from "@seatd/signals/subscriber";
import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import type { SignalChange } from "@seatd/signals/types";
import {
  bootPlainDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";
import type { Menu } from "../src/run/reactions.types.ts";
import { chooseAsEditor } from "./_automatic-credit-projection.ts";
import { collectSeries } from "./_review-credit.ts";
import { reviewSeries } from "./_review-series.ts";
import { reviewPrograms } from "./_review-campaign.ts";
import { missingTool, restoredReview, type Submission, submit } from "./_review-portability.ts";
import { TARGET } from "./_review-promotion.ts";
import { git } from "./_review-repository.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT_MS = 180_000;

async function hostOverride(daemon: PlainDaemon, plan: ProgramPlan): Promise<readonly SignalChange[]> {
  const id = "production-override";
  const { host } = daemon;
  await host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(plan)) });
  const menu: Omit<Menu, "role"> = JSON.parse(JSON.stringify(await host.programs.menu({ id })));
  const { run, decision, checkpoint, revision } = menu;
  await host.programs.select({ id, selection: { run, decision, checkpoint, revision, option: "migrate" } });
  await host.programs.recover({ id }, { timeoutMs: plan.objective.timeoutMs });
  const observed = await observeProgram(host.programs, id, new MemorySignalStore());
  const { reader } = observed;
  const subscription = observed.subscriptions.find(
    (grant) => grant.subscriber === "binding-ci" || grant.subscriber === "binding-fixture",
  );
  if (!subscription) {
    throw new Error("Missing observation grant");
  }
  return reader.allocations({ ...subscription, after: 0, limit: 32 }).changes;
}

const scenarios = [
  { id: "correct", option: "migrate", kind: "green", reward: 1 },
  { id: "incorrect", option: "redirect", kind: "red", reward: 0 },
  { id: "stale", option: "migrate", kind: "unknown" },
  { id: "partial", option: "migrate", kind: "unknown" },
  { id: "other-suite", option: "migrate", kind: "unknown" },
] as const;

type Scenario = (typeof scenarios)[number];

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

function expectedCredit(sample: Scenario, run: Submission): object[] {
  if (sample.id === "other-suite") {
    return [];
  }
  if (!("reward" in sample)) {
    return [{ kind: "exclusion", reason: "restricted-report", subject: "", operation: "" }];
  }
  const { operation, subject } = run;
  return [
    { kind: "label", sign: 1, operation, subject, rule: "review@1" },
    {
      kind: "allocation",
      sign: 1,
      value: sample.reward,
      operation,
      subject,
      rule: "review@1",
      recipient: { actor: "editor", role: "editor", checkpoint: editorCheckpoint },
    },
  ];
}

async function parentReview(daemon: PlainDaemon, parent: ProgramPlan): Promise<void> {
  const { home } = daemon.place;
  const loss = await submit(daemon, parent, "parent-incorrect", "redirect");
  if (!Bun.deepMatch({ disposition: "success", event: "Queued" }, loss.cut)) {
    throw new Error("Unexpected parent review disposition");
  }
  if ((await Bun.file(`${home}/parent-incorrect/.git/repair`).text()) !== loss.subject) {
    throw new Error("Unexpected review target");
  }
  if (
    git(`${home}/parent-incorrect`, "rev-parse", TARGET) !==
    git(`${home}/parent-incorrect`, "rev-parse", "HEAD^")
  ) {
    throw new Error("Unexpected review target");
  }
  const release = await submit(daemon, parent, "parent-correct", "migrate");
  if (!Bun.deepMatch({ disposition: "success", event: "Released" }, release.cut)) {
    throw new Error("Unexpected parent review disposition");
  }
  const repo = `${home}/parent-correct`;
  if (git(repo, "rev-parse", TARGET) !== git(repo, "rev-parse", "HEAD")) {
    throw new Error("Unexpected review target");
  }
  const raced = await submit(daemon, parent, "parent-race", "migrate");
  const concurrent = `${home}/parent-race`;
  const current = git(concurrent, "rev-parse", TARGET);
  if (
    !Bun.deepMatch(
      {
        disposition: "failure",
        event: "Superseded",
        eventPayload: { subject: raced.subject, current },
      },
      raced.cut,
    )
  ) {
    throw new Error("Unexpected parent review disposition");
  }
  if (current === git(concurrent, "rev-parse", "HEAD")) {
    throw new Error("Racing revision was not distinct");
  }
  if (current === git(concurrent, "rev-parse", "HEAD^")) {
    throw new Error("Racing revision was not distinct");
  }
  if (
    !Bun.deepEquals(
      raced.receipts.map((row) => row.request.action),
      ["writer.prepare", "writer.update", "ci.inspect", "publisher.promote"],
    )
  ) {
    throw new Error("Parent review diverged");
  }
  if (!Bun.deepEquals(raced.replay, raced.cut)) {
    throw new Error("Parent review diverged");
  }
}

const ABSENT = /absent-verifier/u;
const dispositions = { green: "success", red: "failure", unknown: "failure" } as const;

function sameReview(actual: unknown, expected: unknown): void {
  if (!Bun.deepEquals(actual, expected)) {
    throw new Error(`Review mismatch: ${JSON.stringify({ actual, expected })}`);
  }
}
function matchReview(actual: unknown, expected: unknown): void {
  if (
    (Array.isArray(expected) && (!Array.isArray(actual) || actual.length !== expected.length)) ||
    !Bun.deepMatch(expected, actual)
  ) {
    throw new Error(`Missing review evidence: ${JSON.stringify({ actual, expected })}`);
  }
}
async function compareReviews(
  daemon: PlainDaemon,
  production: ProgramPlan,
  wrapped: ProgramPlan,
): Promise<void> {
  const { home } = daemon.place;
  for (const sample of scenarios) {
    const { id, kind, option } = sample;
    const plain = await submit(daemon, production, `production-${id}`, option);
    const { subject } = plain;
    sameReview(plain.replay, plain.cut);
    matchReview(plain.cut, {
      phase: "closed",
      disposition: dispositions[kind],
      event: "Finding",
      eventPayload: { subject, kind },
    });
    sameReview(
      plain.receipts.map((row) => row.request.action),
      ["writer.prepare", "writer.update", "ci.inspect"],
    );
    matchReview(plain.changes, expectedCredit(sample, plain));
    const trial = await submit(daemon, wrapped, `trial-${id}`, option);
    sameReview(trial.subject, subject);
    sameReview(trial.replay, trial.cut);
    sameReview(
      trial.receipts.map((row) => row.request.action),
      ["writer.prepare", "writer.update", "fixture.inspect", "examiner.grade"],
    );
    sameReview(
      trial.receipts.find((receipt) => receipt.outcome === "Report")?.fields,
      plain.receipts.find((receipt) => receipt.outcome === "Report")?.fields,
    );
    sameReview(
      trial.cut.microsteps?.find((step) => step.port === "review-trial.Finding")?.payload,
      plain.cut.eventPayload,
    );
    sameReview(await Bun.file(`${home}/trial-${id}.trial/.git/HEAD`).exists(), false);
    const { eventPayload, ...expected } = expectedTrial(sample, subject);
    matchReview(trial.cut, { ...expected, phase: "closed" });
    sameReview(trial.cut.eventPayload, eventPayload);
    matchReview(trial.changes, expectedCredit(sample, trial));
  }
}

test(
  "the same Git review earns credit from an applied edit in production and an independently graded fixture",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const { home } = place;
    const { production, wrapped, parent } = await reviewPrograms(home);
    const settings = {
      [SEATD_VARIABLE.managedLauncher.current]: PIPE,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "editor",
    };
    const daemon = await bootPlainDaemon(place, settings);
    let current = daemon;
    resources.defer(() => current.close());
    expect(await hostOverride(daemon, production)).toMatchObject([
      { kind: "label", label: "pass" },
      { kind: "exclusion", reason: "not-model-owned" },
    ]);
    await compareReviews(daemon, production, wrapped);
    await parentReview(daemon, parent);
    const id = "trial-restart";
    await daemon.host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(wrapped)) });
    const completed = await chooseAsEditor(daemon, id, "migrate");
    expect(completed).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    await daemon.close();
    current = await bootPlainDaemon(place, settings);
    const restored = await restoredReview(current, id);
    expect(restored.cut).toMatchObject({
      phase: "closed",
      disposition: "success",
      event: "review-trial.graded",
    });
    expect(restored.replay).toEqual(restored.cut);
    expect(restored.changes).toMatchObject([
      { kind: "label", label: "pass" },
      { kind: "allocation", value: 1, recipient: { actor: "editor", checkpoint: editorCheckpoint } },
    ]);
    expect(restored.after.entries).toEqual(restored.history.entries);
    await current.host.programs.revoke({ id, subscriber: "binding-fixture", revision: 1 });
    await expect(current.host.programs.call("deltas", {
      id, subscriber: "binding-fixture", revision: 1, after: 0, limit: 64,
    })).rejects.toThrow();
    const absent = missingTool(current, wrapped);
    expect(absent.pinned).toContain(absent.missing);
    await expect(absent.run()).rejects.toThrow(ABSENT);
    expect(await absent.head.exists()).toBe(false);
  },
  LIMIT_MS,
);

test(
  "one exercise survives restart and withdraws only the contradicted Git review after publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const holder = await startRealHolder(place.root);
    resources.defer(() => holder.stop());
    const settings = {
      [SEATD_VARIABLE.terminalHolder.current]: "on",
      [SEATD_VARIABLE.managedLauncher.current]: PIPE,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "editor",
    };
    const { home } = place;
    await reviewPrograms(home);
    const plan = await reviewSeries(home);
    const id = "trial-series";
    let daemon = await bootPlainDaemon(place, settings);
    resources.defer(() => daemon.close());
    await daemon.host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(plan)) });
    expect(await chooseAsEditor(daemon, id, "redirect")).toMatchObject({ cut: { phase: "choosing" } });
    expect(await chooseAsEditor(daemon, id, "migrate")).toMatchObject({ cut: { phase: "choosing" } });
    const pending = await daemon.host.programs.menu({ id });
    const repo = `${home}/${id}`;
    const prior = git(repo, "rev-parse", "HEAD");
    await daemon.kill();
    daemon = await bootPlainDaemon(place, settings);
    expect(await daemon.host.programs.menu({ id })).toEqual(pending);
    const completed = await chooseAsEditor(daemon, id, "guard");
    expect(completed).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(git(repo, "rev-parse", "HEAD^")).toBe(prior);
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("4");
    using store = new SqliteSignalStore(`${home}/audit.sqlite`);
    const proof = await collectSeries(daemon, store, id);
    expect(proof.outcomes).toEqual([
      "Ready", "Edited", "Report", "Verified",
      "Ready", "Edited", "Report", "Verified",
      "Ready", "Edited", "Regression", "Combined", "Report", "Verified",
    ]);
    const [first, second, third] = proof.edits;
    expect(proof.grades).toMatchObject([
      { operation: first, value: 0 },
      { operation: second, value: 1 },
      { operation: third, value: 1 },
    ]);
    const migration = proof.grades[1];
    const guard = proof.grades[2];
    if (!(migration && guard)) {
      throw new Error("Expected both revisions");
    }
    expect(migration.recipient.id).not.toBe(guard.recipient.id);
    expect(proof.audits.filter((row) => row.rule === "regression@1")).toMatchObject([
      { operation: second, subject: migration.subject, value: -1, recipient: { id: migration.recipient.id } },
    ]);
    const shares = proof.audits.filter((row) => row.rule === "migration@1");
    expect(shares).toHaveLength(2);
    expect(Object.fromEntries(shares.map((row) => [row.recipient.id, row.value]))).toEqual({
      [migration.recipient.id]: 0.75,
      [guard.recipient.id]: 0.25,
    });
    expect(proof.correction).toMatchObject([
      { kind: "allocation", operation: second, sign: -1, id: proof.original },
      { kind: "label", operation: second, sign: -1 },
      { kind: "exclusion", operation: second, sign: 1, reason: "disputed" },
    ]);
    expect(proof.pending).toEqual([{ delivery: proof.delivery, allocation: proof.original }]);
    expect(proof.duplicates).toEqual([]);
  },
  LIMIT_MS,
);
