import { expect, test } from "bun:test";
import { commandOf, parse } from "./_command-line-fixtures.ts";
import { remoteInvocationOf } from "./remote-ssh.policy.ts";

const ASSIGN = ["assign", "build", "worker", "release", "ci"];

test("list, attention and an initial watch read one snapshot; only a cursor waits", () => {
  for (const words of [[], ["list"], ["attention"], ["watch"]]) {
    expect(commandOf("fleet", ...words)).toMatchObject({ request: { action: "snapshot" } });
  }
  expect(commandOf("fleet", "watch", "boot:1", "--json")).toMatchObject({
    request: { action: "watch", after: "boot:1", timeoutMs: 25_000 },
  });
});

test("an assignment carries separate references, dependency IDs and a numeric budget", () => {
  expect(
    commandOf("fleet", ...ASSIGN, "--parent", "ship", "--depends-on", "lint,test", "--budget-tokens=500"),
  ).toMatchObject({
    request: {
      action: "assign",
      id: "build",
      seat: "worker",
      goal: "release",
      criteria: "ci",
      parent: "ship",
      dependsOn: ["lint", "test"],
      budgetTokens: 500,
    },
  });
});

test("each transition names the specific attempt, including retry and archive", () => {
  for (const [action, ...rest] of [
    ["work"],
    ["block", "reason"],
    ["report", "artifact"],
    ["verify", "verifier"],
    ["fail", "reason"],
    ["retry", "seat"],
    ["cancel"],
    ["archive"],
    ["show"],
  ] as const) {
    const [field] = rest;
    const args = ["fleet", action, "build", "2"];
    const request = { action, id: "build", attempt: 2 };
    if (field !== undefined) {
      args.push("demo");
      Object.assign(request, { [field]: "demo" });
    }
    expect(commandOf(...args)).toMatchObject({ request });
  }
});

test("the daemon owns dispatch and verification options stay local", () => {
  expect(commandOf("fleet", "dispatch", "build", "1", "the brief")).toMatchObject({
    request: { action: "dispatch", id: "build", attempt: 1, text: "the brief" },
  });
  expect(commandOf("fleet", "review", "build", "1", "--repo", "project", "--check", "./ci")).toMatchObject({
    local: { kind: "review", repo: "project", check: "./ci" },
  });
  expect(commandOf("fleet", "watch", "--follow")).toMatchObject({ local: { kind: "follow" } });
  expect(commandOf("fleet", "approve-budget", "build", "2", "700")).toMatchObject({
    request: { action: "approve-budget", id: "build", attempt: 2, budgetTokens: 700 },
  });
});

test("changes keeps every explicit repository and the diff switch off the snapshot request", () => {
  expect(commandOf("fleet", "changes", "--repo", ".", "--repo=other project", "--diff", "--json")).toEqual({
    name: "fleet",
    request: { action: "snapshot" },
    local: { kind: "changes", repos: [".", "other project"], shouldDiff: true },
    isAttention: false,
  });
});

test("extra fields, lossy numbers, wrong flags and incomplete mutations never run", () => {
  for (const words of [
    ["unknown"],
    ["changes"],
    ["changes", "--repo", " "],
    ["changes", "--repo", ".", "extra"],
    ["changes", "--repo", ".", "--check", "./ci"],
    ["changes", "--repo", ".", "--parent", "build"],
    ["changes", "--repo", ".", "--follow"],
    ["review", "build", "1", "--repo", ".", "--repo", "other"],
    ["review", "build", "1", "--repo", ".", "--diff"],
    [...ASSIGN, "--repo", "."],
    ["list", "--diff"],
    ["watch", "--diff"],
    ["dispatch", "build", "0", "brief"],
    ["dispatch", "build", "1", " "],
    ["watch", "--repo", "."],
    ["review", "build", "1", "--check", "./ci"],
    ["verify", "build", "1", "x", "--follow"],
    ["approve-budget", "build", "1", "-1"],
    ["snapshot"],
    ["list", "more"],
    ["watch", "boot:1", "again"],
    ["watch", ""],
    ["work", "build", "0"],
    ["work", "build", "2", "extra"],
    ["attention", "--budget-tokens", "1"],
    ["assign", "build", "worker", "release"],
    [...ASSIGN, "extra"],
    [...ASSIGN, "--depends-on", "lint,,test"],
    [...ASSIGN, "--parent", "ship", "--parent", "ship"],
    [...ASSIGN, "--budget-tokens", "1e3"],
    ["work", "build", "0x2"],
    ["work", "build", "1.5"],
    ["work", "build", "9007199254740993"],
    ["block", "build", "1"],
    ["fail", "build", "1", "reason", "extra"],
    ["report", "build", "artifact"],
    ["retry", "build", "1"],
    ["archive", "build"],
    ["cancel", "build", "1", "--parent", "ship"],
  ]) {
    expect({ words, kind: parse("fleet", ...words).kind }).toEqual({ words, kind: "usage" });
  }
});

test("fleet reads and mutations stay local wherever the remote option appears", () => {
  for (const argv of [
    ["--remote", "host", "fleet"],
    ["fleet", "changes", "--repo", ".", "--diff", "--remote", "host"],
    ["fleet", ...ASSIGN, "--remote=host"],
  ]) {
    expect(remoteInvocationOf({ program: "seatd", argv, isStdinTty: false })).toMatchObject({
      kind: "usage",
      reason: "fleet is local only",
    });
  }
});

test("current reads the seat's own assignment and takes nothing, not even a seat, id or flag", () => {
  expect(commandOf("fleet", "current")).toEqual({ name: "fleet", isCurrent: true });
  expect(commandOf("fleet", "current", "--json")).toEqual({ name: "fleet", isCurrent: true });
  for (const words of [
    ["current", "build"],
    ["current", "build", "1"],
    ["current", "worker"],
    ["current", "--repo", "."],
    ["current", "--follow"],
    ["current", "--diff"],
    ["current", "--parent", "ship"],
    ["current", "--budget-tokens", "5"],
    ["current", "--check", "./ci"],
    ["current", "current"],
  ]) {
    expect({ words, kind: parse("fleet", ...words).kind }).toEqual({ words, kind: "usage" });
  }
});

test("current stays local wherever the remote option appears", () => {
  for (const argv of [
    ["--remote", "host", "fleet", "current"],
    ["fleet", "current", "--remote", "host"],
  ]) {
    expect(remoteInvocationOf({ program: "seatd", argv, isStdinTty: false })).toMatchObject({
      kind: "usage",
      reason: "fleet is local only",
    });
  }
});
