import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { SignalChange } from "@seatd/signals/types";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Cut, History, Receipt } from "../src/run/reactions.policy.ts";
import type { Menu } from "../src/run/reactions.types.ts";
import { chooseAsEditor, readerFor } from "./_automatic-credit-projection.ts";
import { reviewPrograms } from "./_review-campaign.ts";
import { missingTool, restoredReview } from "./_review-portability.ts";
import { TARGET } from "./_review-promotion.ts";
import { git, head } from "./_review-repository.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT_MS = 180_000;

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
  expect(start).toMatchObject({ cut: { phase: "choosing" } });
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
  if (!edit || edit.fields?.subject !== subject || git(repo, "diff", "--name-only", "HEAD^", "HEAD") !== "routes.json") {
    throw new Error("No applied Git change for the selected edit");
  }
  const reader = readerFor(host);
  const [subscription] = await reader.follow(id, snapshot.history.admission.plan);
  if (!subscription) {
    throw new Error("Review binding did not expose its approved profile");
  }
  const page = reader.allocations({ ...subscription, after: 0, limit: 32 });
  expect(page.gaps).toEqual([]);
  await reader.follow(id, snapshot.history.admission.plan);
  expect(reader.allocations({ ...subscription, after: page.through, limit: 32 }).changes).toEqual([]);
  return {
    replay: await host.replayProgram({ id }),
    cut: snapshot.cut,
    receipts,
    subject,
    operation: edit.request.operation,
    changes: page.changes,
  };
}

async function hostOverride(daemon: PlainDaemon, plan: ProgramPlan): Promise<readonly SignalChange[]> {
  const id = "production-override";
  const { host } = daemon;
  await host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(plan)) });
  const menu: Omit<Menu, "role"> = JSON.parse(JSON.stringify(await host.programs.menu({ id })));
  const { run, decision, checkpoint, revision } = menu;
  await host.programs.select({ id, selection: { run, decision, checkpoint, revision, option: "migrate" } });
  await host.programs.recover({ id }, { timeoutMs: plan.objective.timeoutMs });
  const reader = readerFor(host);
  const [subscription] = await reader.follow(id, plan);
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
  if (!("reward" in sample)) {
    return [];
  }
  const { operation, subject } = run;
  return [
    { kind: "label", sign: 1, operation, subject, rule: "review@1" },
    {
      kind: "allocation", sign: 1, value: sample.reward, operation, subject, rule: "review@1",
      recipient: { actor: "editor", role: "editor", checkpoint: "draft-v1" },
    },
  ];
}

async function parentReview(daemon: PlainDaemon, parent: ProgramPlan): Promise<void> {
  const { home } = daemon.place;
  const loss = await submit(daemon, parent, "parent-incorrect", "redirect");
  expect(loss.cut).toMatchObject({ disposition: "success", event: "Queued" });
  expect(await Bun.file(`${home}/parent-incorrect/.git/repair`).text()).toBe(loss.subject);
  expect(git(`${home}/parent-incorrect`, "rev-parse", TARGET)).toBe(git(`${home}/parent-incorrect`, "rev-parse", "HEAD^"));
  const release = await submit(daemon, parent, "parent-correct", "migrate");
  expect(release.cut).toMatchObject({ disposition: "success", event: "Released" });
  const repo = `${home}/parent-correct`;
  expect(git(repo, "rev-parse", TARGET)).toBe(git(repo, "rev-parse", "HEAD"));
  const raced = await submit(daemon, parent, "parent-race", "migrate");
  const concurrent = `${home}/parent-race`;
  const current = git(concurrent, "rev-parse", TARGET);
  expect(raced.cut).toMatchObject({
    disposition: "failure", event: "Superseded", eventPayload: { subject: raced.subject, current },
  });
  expect(current).not.toBe(git(concurrent, "rev-parse", "HEAD"));
  expect(current).not.toBe(git(concurrent, "rev-parse", "HEAD^"));
  expect(raced.receipts.map((row) => row.request.action)).toEqual([
    "writer.prepare", "writer.update", "ci.inspect", "publisher.promote",
  ]);
  expect(raced.replay).toEqual(raced.cut);
}

const dispositions = { green: "success", red: "failure", unknown: "failure" } as const;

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
    for (const sample of scenarios) {
      const { id, kind, option } = sample;
      const plain = await submit(daemon, production, `production-${id}`, option);
      const { subject } = plain;
      expect(plain.replay).toEqual(plain.cut);
      expect(plain.cut).toMatchObject({
        phase: "closed", disposition: dispositions[kind], event: "Finding", eventPayload: { subject, kind },
      });
      expect(plain.receipts.map((row) => row.request.action)).toEqual(["writer.prepare", "writer.update", "ci.inspect"]);
      expect(plain.changes).toMatchObject(expectedCredit(sample, plain));
      const trial = await submit(daemon, wrapped, `trial-${id}`, option);
      expect(trial.subject).toBe(subject);
      expect(trial.replay).toEqual(trial.cut);
      expect(trial.receipts.map((row) => row.request.action)).toEqual([
        "writer.prepare", "writer.update", "fixture.inspect", "examiner.grade",
      ]);
      expect(trial.receipts.find((item) => item.outcome === "Report")?.fields).toEqual(
        plain.receipts.find((item) => item.outcome === "Report")?.fields,
      );
      expect(trial.cut.microsteps?.find((step) => step.port === "review-trial.Finding")?.payload).toEqual(
        plain.cut.eventPayload,
      );
      expect(await Bun.file(`${home}/trial-${id}.trial/.git/HEAD`).exists()).toBe(false);
      const { eventPayload, ...expected } = expectedTrial(sample, subject);
      expect(trial.cut).toMatchObject({ ...expected, phase: "closed" });
      expect(trial.cut.eventPayload).toEqual(eventPayload);
      expect(trial.changes).toMatchObject(expectedCredit(sample, trial));
    }
    await parentReview(daemon, parent);
    const id = "trial-restart";
    await daemon.host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(wrapped)) });
    const completed = await chooseAsEditor(daemon, id, "migrate");
    expect(completed).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    await daemon.close();
    current = await bootPlainDaemon(place, settings);
    await restoredReview(current, id);
    await missingTool(current, wrapped);
  },
  LIMIT_MS,
);
