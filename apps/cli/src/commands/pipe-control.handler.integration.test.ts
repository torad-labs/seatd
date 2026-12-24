import { describe, expect, test } from "bun:test";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

test("set-model reports where a change landed and whether a late Desktop call is still possible", async () => {
  const ran = await runCli(["set-model", "eli", "claude-antigravity--gem-4-carbon", "--json"], {
    reply: {
      ok: true,
      result: {
        seat: "eli",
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
      seat: "eli",
      acceptUncertain: true,
      action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
    },
  ]);
  expect(JSON.parse(ran.out[0] ?? "")).toMatchObject({
    ok: true,
    command: "setModel",
    seat: "eli",
    model: "claude-antigravity--gem-4-carbon",
    via: "desktop",
    persistedInDesktop: true,
    note: "Updated in Desktop",
  });
  const switched = {
    seat: "eli",
    kind: "setModel",
    model: "claude-opus-4-6",
    via: "pipe",
    persistedInDesktop: false,
  };
  const mayLand = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: { ...switched, note: "Desktop was also asked…", mayStillLand: true } },
  });
  expect(mayLand.code).toBe(EXIT.ok);
  expect(JSON.parse(mayLand.out[0] ?? "")).toMatchObject({ ok: true, via: "pipe", mayStillLand: true });

  const settled = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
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

    const refused = await runCli(["set-model", "eli", "bad-model", "--json"], {
      reply: { ok: false, error: "BACKEND_DENIED", reason: 'Unknown model "bad-model"' },
    });
    expect(refused.code).toBe(EXIT.refused);
    expect(JSON.parse(refused.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "refused",
      seat: "eli",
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

    const oldDaemon = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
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
  seat: "eli",
  kind: "answerQuestion",
  status: "answered",
  requestId: "req-1",
  toolUseId: "toolu_1",
  behavior: "allow",
};

test("answer sends the choice with its annotations and returns the request and tool id", async () => {
  const choice = ["--answers", '{"choice":"Yes"}', "--annotations", '{"choice":{"notes":"fast"}}'];
  const answered = await runCli(["answer", "eli", "--tool-use", "toolu_1", ...choice, "--json"], {
    reply: { ok: true, result: accepted },
  });
  expect(answered.code).toBe(EXIT.ok);
  expect(answered.asked.map((request) => request.args)).toEqual([
    {
      seat: "eli",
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
    seat: "eli",
    requestId: "req-1",
    toolUseId: "toolu_1",
    behavior: "allow",
  });
});

test("an answer that was not taken keeps a stable error for its reason", async () => {
  for (const [seat, named, status, error, reason] of [
    [
      "eli",
      { toolUseId: "toolu_9" },
      "not-pending",
      "NOT_PENDING",
      'no pending AskUserQuestion matching toolUseId "toolu_9"',
    ],
    ["eli", {}, "not-pending", "NOT_PENDING", "no pending AskUserQuestion on seat"],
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
  const oldDaemon = await runCli(["answer", "eli", "--deny", "--json"], {
    reply: { ok: false, error: "MALFORMED", reason: "unused" },
    capabilities: [],
  });
  expect(oldDaemon.code).toBe(EXIT.refused);
  expect(JSON.parse(oldDaemon.out[0] ?? "")).toMatchObject({
    ok: false,
    command: "answer",
    status: "unsupported",
    seat: "eli",
  });
  expect(oldDaemon.asked).toEqual([]);
});
