import { describe, expect, test } from "bun:test";
import {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_PERMISSION_CAPABILITY,
} from "@seatd/protocol/verb-pipe-control";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

test("set-model reports where a change landed and whether a late Desktop call is still possible", async () => {
  const ran = await runCli(["set-model", "lab", "claude-antigravity--gem-4-carbon", "--json"], {
    reply: {
      ok: true,
      result: {
        seat: "lab",
        kind: "setModel",
        model: "claude-antigravity--gem-4-carbon",
        via: "desktop",
        persistedInDesktop: true,
        note: "Updated in Desktop",
      },
    },
  });
  expect(ran.code).toBe(EXIT.ok);
  expect(ran.asked.map((request) => request.args)).toEqual([
    {
      seat: "lab",
      acceptUncertain: true,
      action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
    },
  ]);
  expect(JSON.parse(ran.out[0] ?? "")).toMatchObject({
    ok: true,
    command: "setModel",
    seat: "lab",
    model: "claude-antigravity--gem-4-carbon",
    via: "desktop",
    persistedInDesktop: true,
    note: "Updated in Desktop",
  });
  const switched = {
    seat: "lab",
    kind: "setModel",
    model: "claude-opus-4-6",
    via: "pipe",
    persistedInDesktop: false,
  };
  const mayLand = await runCli(["set-model", "lab", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: { ...switched, note: "Desktop was also asked…", mayStillLand: true } },
  });
  expect(mayLand.code).toBe(EXIT.ok);
  expect(JSON.parse(mayLand.out[0] ?? "")).toMatchObject({ ok: true, via: "pipe", mayStillLand: true });

  const settled = await runCli(["set-model", "lab", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: switched },
  });
  expect(JSON.parse(settled.out[0] ?? "")).not.toHaveProperty("mayStillLand");
});

describe("seatd set-model CLI refusals", () => {
  test("returns exit 4 with status unsupported or refused on failure", async () => {
    const unsupported = await runCli(["setModel", "term", "claude-opus-4-6", "--json"], {
      reply: {
        ok: true,
        result: {
          seat: "term",
          kind: "setModel",
          status: "unsupported",
          reason: "seat term is not a pipe seat",
        },
      },
    });
    expect(unsupported.code).toBe(EXIT.refused);
    expect(JSON.parse(unsupported.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "unsupported",
      error: "UNSUPPORTED",
      seat: "term",
      reason: "seat term is not a pipe seat",
    });

    const refused = await runCli(["set-model", "lab", "bad-model", "--json"], {
      reply: { ok: false, error: "BACKEND_DENIED", reason: 'Unknown model "bad-model"' },
    });
    expect(refused.code).toBe(EXIT.refused);
    expect(JSON.parse(refused.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "refused",
      seat: "lab",
      error: "BACKEND_DENIED",
      reason: 'Unknown model "bad-model"',
    });

    // A seat named like the capability is still an ordinary missing seat.
    const named = await runCli(["set-model", "pipe-control", "claude-opus-4-6", "--json"], {
      reply: { ok: false, error: "UNKNOWN_SEAT", reason: "seat pipe-control is not running" },
    });
    expect(named.code).toBe(EXIT.unknown);
    expect(JSON.parse(named.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "refused",
      error: "UNKNOWN_SEAT",
    });

    const oldDaemon = await runCli(["set-model", "lab", "claude-opus-4-6", "--json"], {
      reply: { ok: false, error: "MALFORMED", reason: "unused" },
      capabilities: [],
    });
    expect(oldDaemon.code).toBe(EXIT.refused);
    expect(JSON.parse(oldDaemon.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "unsupported",
    });
    expect(oldDaemon.asked).toEqual([]);
  });
});

const accepted = {
  seat: "lab",
  kind: "answerQuestion",
  status: "answered",
  requestId: "req-1",
  toolUseId: "toolu_1",
  behavior: "allow",
};

test("answer sends the choice with its annotations and returns the request and tool id", async () => {
  const choice = ["--answers", '{"choice":"Yes"}', "--annotations", '{"choice":{"notes":"fast"}}'];
  const answered = await runCli(["answer", "lab", "--tool-use", "toolu_1", ...choice, "--json"], {
    reply: { ok: true, result: accepted },
  });
  expect(answered.code).toBe(EXIT.ok);
  expect(answered.asked.map((request) => request.args)).toEqual([
    {
      seat: "lab",
      acceptUncertain: true,
      action: {
        kind: "answerQuestion",
        toolUseId: "toolu_1",
        answers: { choice: "Yes" },
        annotations: { choice: { notes: "fast" } },
      },
    },
  ]);
  expect(JSON.parse(answered.out[0] ?? "")).toMatchObject({
    ok: true,
    command: "answer",
    status: "answered",
    seat: "lab",
    requestId: "req-1",
    toolUseId: "toolu_1",
    behavior: "allow",
  });
});

test("an answer that was not taken keeps a stable error for its reason", async () => {
  for (const [seat, named, status, error, reason] of [
    [
      "lab",
      { toolUseId: "toolu_9" },
      "not-pending",
      "NOT_PENDING",
      'no pending AskUserQuestion matching toolUseId "toolu_9"',
    ],
    ["lab", {}, "not-pending", "NOT_PENDING", "no pending AskUserQuestion on seat"],
    ["term", {}, "unsupported", "UNSUPPORTED", "seat term is not a pipe seat"],
  ] as const) {
    const flags = Object.values<string>(named).flatMap((id) => ["--tool-use-id", id]);
    const denial = ["--deny", "--message", "later", "--json"];
    const rejected = await runCli(["answer", seat, ...flags, ...denial], {
      reply: { ok: true, result: { seat, kind: "answerQuestion", status, reason } },
    });
    const action = { kind: "answerQuestion", ...named, deny: true, message: "later" };
    const asked = rejected.asked.map((request) => request.args);
    expect<unknown>(asked, reason).toEqual([{ seat, acceptUncertain: true, action }]);
    expect(rejected.code, reason).toBe(EXIT.refused);
    expect(JSON.parse(rejected.out[0] ?? ""), reason).toMatchObject({
      ok: false,
      command: "answer",
      seat,
      status,
      error,
      reason,
    });
  }
  const oldDaemon = await runCli(["answer", "lab", "--deny", "--json"], {
    reply: { ok: false, error: "MALFORMED", reason: "unused" },
    capabilities: [],
  });
  expect(oldDaemon.code).toBe(EXIT.refused);
  expect(JSON.parse(oldDaemon.out[0] ?? "")).toMatchObject({
    ok: false,
    command: "answer",
    status: "unsupported",
    seat: "lab",
  });
  expect(oldDaemon.asked).toEqual([]);
});

const NAMED = ["--request", "req-1", "--tool-use", "toolu_1", "--fingerprint", "9f2c"];
const PERMISSION = {
  kind: "answerPermission",
  requestId: "req-1",
  toolUseId: "toolu_1",
  fingerprint: "9f2c",
};
const TAKES_PERMISSIONS: readonly string[] = [PIPE_CONTROL_CAPABILITY, PIPE_CONTROL_PERMISSION_CAPABILITY];
/** What the CLI exits with for a command it was given wrongly. */
const USAGE = 2;

test("answer --allow and --deny send one request to use a tool by its three names, and never a question's answer", async () => {
  for (const [flags, decision] of [
    [["--allow"], { decision: "allow" }],
    [["--deny", "--message", "later"], { decision: "deny", message: "later" }],
  ] as const) {
    const result = { ...accepted, kind: "answerPermission", behavior: decision.decision };
    const ran = await runCli(["answer", "lab", ...NAMED, ...flags, "--json"], {
      reply: { ok: true, result },
      capabilities: TAKES_PERMISSIONS,
    });
    expect(ran.code, decision.decision).toBe(EXIT.ok);
    expect<unknown>(ran.asked.map((request) => request.args)).toEqual([
      { seat: "lab", acceptUncertain: true, action: { ...PERMISSION, ...decision } },
    ]);
    expect(JSON.parse(ran.out[0] ?? ""), decision.decision).toMatchObject({
      ok: true,
      command: "answer",
      status: "answered",
      requestId: "req-1",
      toolUseId: "toolu_1",
      behavior: decision.decision,
    });
  }
});

test("a request that is over, or a daemon that predates the answer, is said as that and nothing else is sent", async () => {
  const reason = 'no request to use a tool is pending under request id "req-1"';
  const gone = await runCli(["answer", "lab", ...NAMED, "--allow", "--json"], {
    reply: { ok: true, result: { seat: "lab", kind: "answerPermission", status: "not-pending", reason } },
    capabilities: TAKES_PERMISSIONS,
  });
  expect(gone.code).toBe(EXIT.refused);
  expect(JSON.parse(gone.out[0] ?? "")).toMatchObject({
    ok: false,
    command: "answer",
    status: "not-pending",
    error: "NOT_PENDING",
    reason,
  });
  expect(gone.asked).toHaveLength(1);

  // A daemon with pipe-control alone is never sent the action, and is not sent a question's answer in its place.
  const older = await runCli(["answer", "lab", ...NAMED, "--allow", "--json"], {
    reply: { ok: false, error: "MALFORMED", reason: "unused" },
  });
  expect(older.code).toBe(EXIT.refused);
  expect(JSON.parse(older.out[0] ?? "")).toMatchObject({
    ok: false,
    command: "answer",
    status: "unsupported",
    seat: "lab",
  });
  expect(older.out[0]).toContain(PIPE_CONTROL_PERMISSION_CAPABILITY);
  expect(older.asked).toEqual([]);
});

test("an answer that does not name its request, tool call and fingerprint with one decision is never sent", async () => {
  const without = (flag: string): string[] => NAMED.toSpliced(NAMED.indexOf(flag), 2);
  for (const [flags, reason] of [
    [[...without("--request"), "--allow"], "--request and --fingerprint are both needed"],
    [[...without("--fingerprint"), "--allow"], "--request and --fingerprint are both needed"],
    [[...without("--tool-use"), "--allow"], "--tool-use names the tool call"],
    [["--request", " ", "--tool-use", "toolu_1", "--fingerprint", "9f2c", "--allow"], "neither may be empty"],
    [NAMED, "give one of --allow and --deny"],
    [[...NAMED, "--allow", "--deny"], "give one of --allow and --deny"],
    [[...NAMED, "--allow", "--message", "why"], "--message is the reason a denial gives"],
    [[...NAMED, "--allow", "--answers", '{"Q":"A"}'], "--answers and --annotations answer a question"],
    [["--allow"], "--request and --fingerprint are both needed"],
  ] as const) {
    const ran = await runCli(["answer", "lab", ...flags], {
      reply: { ok: true, result: accepted },
      capabilities: TAKES_PERMISSIONS,
    });
    expect(ran.code, JSON.stringify(flags)).toBe(USAGE);
    expect(ran.err.join("\n"), JSON.stringify(flags)).toContain(reason);
    expect(ran.asked, JSON.stringify(flags)).toEqual([]);
  }
});
