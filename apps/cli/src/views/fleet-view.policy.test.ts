import { expect, test } from "bun:test";
import type { FleetSeat, FleetTask } from "@seatd/protocol/fleet";
import { plainText } from "../style/paint.policy.ts";
import { fleetLines } from "./fleet-view.policy.ts";

const QUESTIONS = /questions 1 {2}worker.*\n {2}seatd answer run --answers JSON/u;
const RANKED = /broken[\s\S]*stopped[\s\S]*orphan[\s\S]*check[\s\S]*spend[\s\S]*quiet/u;
const ESCAPE = 27;
const SHA1_LENGTH = 40;
const SHA256_LENGTH = 64;
const NOW = 3_600_000;
const FIFTEEN_MINUTES = 900_000;
const WORKER: FleetSeat = {
  seat: "worker",
  id: "run",
  process: "running",
  isPipe: true,
  isMetered: true,
  activity: "waiting",
  observedAt: NOW,
  questions: null,
  tokens: 203,
  costUsd: 1.5,
  contextTokens: null,
};
const TASK: FleetTask = {
  id: "build",
  seat: WORKER.seat,
  seatId: WORKER.id,
  attempt: 2,
  state: "working",
  goal: "release",
  criteria: "ci",
  dependsOn: [],
  createdAt: 1,
  updatedAt: NOW,
  workingMs: 65_000,
  blockedMs: 3000,
  corrections: 2,
};

function snapshot(
  tasks: readonly FleetTask[],
  seat: FleetSeat = WORKER,
): Extract<Parameters<typeof fleetLines>[0], { cursor: string }> {
  return { cursor: "boot:9", isReset: false, tasks, seats: [seat], events: [] };
}

function render(reply: Parameters<typeof fleetLines>[0], isAttention = false): string {
  return fleetLines(reply, { now: NOW, isAttention })
    .map((line) => {
      if (typeof line === "string") {
        return line;
      }
      return plainText(line);
    })
    .join("\n");
}

test("attention puts actual questions first and ranks decisions before progress hints", () => {
  const reply = snapshot(
    [
      { ...TASK, id: "quiet", updatedAt: 1 },
      { ...TASK, id: "spend", tokens: 501, budgetTokens: 500 },
      { ...TASK, id: "check", state: "reported", artifact: "commit-7" },
      { ...TASK, id: "orphan", seatId: "old-run" },
      { ...TASK, id: "stopped", state: "blocked", reason: "input" },
      { ...TASK, id: "broken", state: "failed", reason: "ci" },
      TASK,
    ],
    { ...WORKER, questions: 1 },
  );
  const text = render(reply, true);
  expect(text).toMatch(QUESTIONS);
  expect(text).toMatch(RANKED);
  expect(text).toContain("owner lost");
  expect(text).toContain("commit-7");
  expect(text).toContain("501/500");
  expect(text).toContain("no update");
  expect(text).not.toContain("build");
  expect(text).toContain("seatd status");
  expect(text).toContain("boot:9");
});

test("waiting alone and missing usage do not imply a question, a stall or a budget breach", () => {
  const reply = snapshot([{ ...TASK, budgetTokens: 100 }]);
  expect(render(reply, true)).toContain("No items need attention");
  const list = render(reply);
  expect(list).not.toContain("seatd answer");
  expect(list).toContain("waiting");
  expect(list).toContain("203 tokens");
  expect(list).toContain("context ?");
  expect(list).toContain("?/100");
  expect(list).toContain("$/checked ?");
});

test("an old observation is a hint to inspect, not evidence the seat stopped", () => {
  const text = render(snapshot([], { ...WORKER, observedAt: 1 }), true);
  expect(text).toContain("stale observation");
  expect(text).not.toContain("failed");
  expect(text).not.toContain("seatd answer");
});

test("complete task costs include failed work but never double count seat totals", () => {
  const check = { commit: "a".repeat(SHA1_LENGTH), digest: "b".repeat(SHA256_LENGTH) };
  const verified = { ...TASK, state: "verified", costUsd: 2, verifier: "reviewer", check } as const;
  const failed = { ...TASK, id: "test", state: "failed", costUsd: 1 } as const;
  const text = render(snapshot([verified, failed]));
  expect(text).toContain("$/checked 3");
  expect(text).toContain("failed or cancelled 1");
  expect(text).toContain("observed $1 (1/1 priced)");
  expect(text).toContain("build#2");
  expect(text).toContain("reviewer");
  expect(text).toContain("work 1m  blocked 3s");
  expect(text).toContain("corrections 2");
  expect(render(snapshot([verified, { ...TASK, id: "other" }]))).toContain("$/checked ?");
});

test("a manual sign-off cannot inflate the checked count by imitating Git evidence", () => {
  const commit = "e".repeat(SHA1_LENGTH);
  const digest = "d".repeat(SHA256_LENGTH);
  const verifier = `git:${commit} exit:0 sha256:${digest}`;
  const manual = { ...TASK, state: "verified", costUsd: 1, verifier, artifact: commit } as const;
  const checked = { ...manual, id: "tested", check: { commit, digest } };
  const text = render(snapshot([manual, checked]));
  expect(text).toContain("1 checked  1 attested");
  expect(text).toContain("$/checked 2");
  expect(render(snapshot([manual]))).toContain("$/checked ?");
});

test("history is not a new request and only live prompts point to the exact Desktop session", () => {
  const hostSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f01";
  const entry = { at: NOW, seat: "past", id: "seat_1", kind: "closed", questions: 0, approvals: 0 } as const;
  const reply = {
    ...snapshot([], { ...WORKER, hostSession, id: "seat_2", approvals: 1, questions: 2 }),
    interventions: [entry],
  };
  expect(render(reply)).toContain("closed  past  seat_1");
  const text = render(reply, true);
  expect(text).not.toContain("past");
  expect(text).toContain(hostSession);
  expect(text).toContain("seatd status seat_2");
  expect(text).toContain("seatd answer seat_2 --tool-use ID --answers JSON");
});

test("a reset is visible, labels cannot draw another row, and a retry shows its actual state", () => {
  const text = render({
    ...snapshot([], { ...WORKER, activity: `idle\n${String.fromCharCode(ESCAPE)}[2J` }),
    isReset: true,
  });
  expect(text).toContain("reset");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("idle\n");
  const result = render({ task: { ...TASK, state: "assigned" } });
  expect(result).toContain("assigned");
  expect(result).not.toContain("verified");
});

test("a reviewed overrun stays visible and switch gaps never show as live usage", () => {
  const initialCost = 0.1;
  const extraCost = 0.2;
  const row = {
    ...TASK,
    state: "reported",
    tokens: 600,
    budgetTokens: 500,
    artifact: "patch",
    costUsd: initialCost + extraCost,
  } as const;
  const text = render(snapshot([row], { ...WORKER, isMetered: false }));
  expect(text).toContain("review / over budget");
  expect(text).toContain("unmetered now");
  expect(text).toContain("$0.3 ");
  expect(text).not.toContain("000004");
});

test("pending work names only prerequisites still awaiting verification, not a stalled worker", () => {
  const task: FleetTask = {
    ...TASK,
    state: "pending",
    dependsOn: ["lint", "docs", "test"],
    pendingOn: ["lint", "test"],
    updatedAt: 1,
  };
  const text = render(snapshot([task]), true);
  expect(text).toContain("pending  build#2");
  expect(text).toContain("awaiting verification: lint, test");
  expect(text).not.toContain("docs");
  expect(text).not.toContain("no update");
  expect(text).not.toContain("retry");
  expect(render({ task })).toContain("awaiting verification: lint, test");
});

test("spending the last token requires an increase for that attempt before retry", () => {
  const task = { ...TASK, tokens: 500, budgetTokens: 500 };
  const text = render(snapshot([task]), true);
  expect(text).toContain("budget exhausted");
  expect(text).toContain("seatd fleet approve-budget build 2 TOKENS");
  const lost = render(snapshot([{ ...task, seatId: "previous" }]), true);
  expect(lost).toContain("owner lost");
  expect(lost).toContain("approve-budget build 2 TOKENS\n  seatd fleet retry build 2 SEAT");
  expect(render(snapshot([{ ...task, budgetTokens: 501 }]), true)).toContain("No items need attention");
});

test("a report offers review without substituting its artifact as a command or a repository", () => {
  const task: FleetTask = { ...TASK, state: "reported", artifact: "patch; echo test", humanWaitMs: 9000 };
  const text = render(snapshot([task]), true);
  expect(text).not.toContain("--repo");
  expect(text).toContain("Inspect the artifact");
  expect(text).toContain("human wait 9s");
  expect(text).not.toContain("seatd fleet verify");
  const commit = { ...task, artifact: "abc1234" };
  expect(render({ task: commit })).toContain("seatd fleet review build 2 --repo PATH");
});

test("permissions require Desktop, not a question answer; measured zero differs from unknown", () => {
  const seat = { ...WORKER, approvals: 2, humanWaitMs: 65_000 };
  const text = render(snapshot([], seat), true);
  expect(text).toContain("approvals 2  worker  human wait 1m");
  expect(text).toContain("Review permissions in Desktop");
  expect(text).not.toContain("seatd answer");
  expect(render(snapshot([], { ...seat, approvals: 0, humanWaitMs: 0 }))).toContain(
    "approvals 0  human wait 0s",
  );
  expect(render(snapshot([], { ...seat, approvals: null, humanWaitMs: null }))).toContain(
    "approvals ?  human wait ?",
  );
});

test("coverage counts current running seats and distinguishes stale from missing observations", () => {
  const reply = {
    ...snapshot([]),
    seats: [
      WORKER,
      {
        ...WORKER,
        seat: "old",
        id: "earlier",
        isMetered: false,
        observedAt: NOW - FIFTEEN_MINUTES,
        source: "screen",
        uncertainty: "partial",
      },
      { ...WORKER, seat: "new", id: "latest", isMetered: false, observedAt: null, source: "none" },
      { ...WORKER, seat: "past", id: "ended", process: "exited" as const },
    ],
  };
  const text = render(reply);
  expect(text).toContain("metered 1/3  fresh 1/3 (<15m)");
  expect(text).toContain("observed 15m ago  source screen  uncertainty partial");
  expect(text).toContain("observed ?  source none");
  const attention = render(reply, true);
  expect(attention).toContain("seatd status earlier");
  expect(attention).not.toContain("seatd status new");
});

test("an uncertain delivery points at the original receipt and never suggests resending", () => {
  const task = { ...TASK, messageId: "msg-1", deliveryState: "unverifiable" };
  const text = render(snapshot([task]), true);
  expect(text).toContain("delivery unverifiable");
  expect(text).toContain("seatd delivery-status msg-1");
  expect(text).not.toContain("dispatch");
  const queued = { ...task, deliveryState: "queued" };
  expect(render({ task: queued })).toContain("delivery queued");
  expect(render(snapshot([queued]), true)).toContain("No items need attention");
  const confirmed = snapshot([{ ...task, deliveryState: "confirmed" }]);
  expect(render(confirmed, true)).toContain("No items need attention");
  expect(render(confirmed)).toContain("delivery confirmed  msg-1");
});

test("command arguments stay shell words and new telemetry cannot write another terminal row", () => {
  const seat = {
    ...WORKER,
    seat: "a'b; $HOME",
    id: "seat_17",
    questions: 1,
    source: "screen\nnext",
    uncertainty: "\u001b[2J",
  };
  const task = { ...TASK, messageId: "x; echo y", deliveryState: "failed" };
  const text = render(snapshot([task], seat));
  expect(text).toContain("seatd answer seat_17 --answers JSON");
  expect(text).toContain("seatd delivery-status 'x; echo y'");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("screen\nnext");
});

test("a replacement with the same name is not the worker to inspect for a blocked attempt", () => {
  const text = render(snapshot([{ ...TASK, state: "blocked", seatId: "previous" }]), true);
  expect(text).toContain("blocked / owner lost");
  expect(text).toContain("seatd fleet retry build 2 SEAT");
  expect(text).not.toContain("seatd status worker");
});

test("a seat name that looks like a global option never becomes one in a suggested command", () => {
  const seat = { ...WORKER, seat: "--json", questions: 1, observedAt: 1 };
  const text = render(snapshot([], seat), true);
  expect(text).toContain("seatd status run");
  expect(text).not.toContain("seatd answer --json");
});
