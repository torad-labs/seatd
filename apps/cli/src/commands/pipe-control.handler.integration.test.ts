import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const EXIT = { ok: 0, unknown: 3, refused: 4 } as const;

interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  readonly asked: readonly JsonObject[];
}

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-pipe-ctrl-cli.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function removeRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

async function runCli(
  words: readonly string[],
  daemon: { readonly reply: JsonValue; readonly capabilities?: readonly string[] },
): Promise<Ran> {
  const root = makeRoot();
  const asked: JsonObject[] = [];
  const served = startDaemon(
    (request: JsonObject): JsonValue => {
      asked.push(request);
      return daemon.reply;
    },
    { verb: "pipeControl", root, capabilities: daemon.capabilities ?? [PIPE_CONTROL_CAPABILITY] },
  );
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: [...words, "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: root,
        isStdinTty: false,
        output: {
          out: (line: string): number => out.push(line),
          err: (line: string): number => err.push(line),
        },
        readStdin: (): Promise<string> => Promise.resolve(""),
      },
    });
    return { code, out, err, asked };
  } finally {
    served.stop();
    removeRoot(root);
  }
}

describe("seatd set-model CLI handler", () => {
  test("prints exact success JSON with persistedInDesktop and via", async () => {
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
    expect(JSON.parse(ran.out[0] ?? "")).toMatchObject({
      ok: true,
      command: "setModel",
      seat: "eli",
      model: "claude-antigravity--gem-4-carbon",
      via: "desktop",
      persistedInDesktop: true,
      note: "Updated in Desktop",
    });
  });
});

describe("seatd set-model CLI refusals", () => {
  test("returns exit 4 with status unsupported or refused on failure", async () => {
    const unsupported = await runCli(["set-model", "term", "claude-opus-4-6", "--json"], {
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

    const unknown = await runCli(["set-model", "ghost", "claude-opus-4-6", "--json"], {
      reply: { ok: false, error: "UNKNOWN_SEAT", reason: "seat ghost is not running" },
    });
    expect(unknown.code).toBe(EXIT.unknown);
  });

  test("a daemon that takes the verb refuses, whatever its reason says, and one that cannot is unsupported", async () => {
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
    expect(JSON.parse(oldDaemon.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setModel",
      status: "unsupported",
    });
    expect(oldDaemon.asked).toEqual([]);
  });
});

describe("seatd answer CLI handler", () => {
  test("prints exact answered, not-pending, and unsupported JSON with exit codes 0 and 4", async () => {
    const answered = await runCli(
      ["answer", "eli", "--tool-use", "toolu_1", "--answers", '{"Q":"Yes"}', "--json"],
      {
        reply: {
          ok: true,
          result: {
            seat: "eli",
            kind: "answerQuestion",
            status: "answered",
            requestId: "req-1",
            toolUseId: "toolu_1",
            behavior: "allow",
          },
        },
      },
    );
    expect(answered.code).toBe(EXIT.ok);
    expect(JSON.parse(answered.out[0] ?? "")).toMatchObject({
      ok: true,
      command: "answer",
      status: "answered",
      seat: "eli",
      requestId: "req-1",
      toolUseId: "toolu_1",
      behavior: "allow",
    });

    const notPending = await runCli(["answer", "eli", "--tool-use", "toolu_9", "--deny", "--json"], {
      reply: {
        ok: true,
        result: {
          seat: "eli",
          kind: "answerQuestion",
          status: "not-pending",
          reason: 'no pending AskUserQuestion matching toolUseId "toolu_9"',
        },
      },
    });
    expect(notPending.code).toBe(EXIT.refused);
    expect(JSON.parse(notPending.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "answer",
      status: "not-pending",
      seat: "eli",
      reason: 'no pending AskUserQuestion matching toolUseId "toolu_9"',
    });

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
});

describe("set-model and answer JSON errors", () => {
  test("print a status the daemon answered with as the same kind of code, whichever verb asked", async () => {
    const unsupported = { status: "unsupported", reason: "seat term is not a pipe seat" };
    const setModel = await runCli(["set-model", "term", "claude-opus-4-6", "--json"], {
      reply: {
        ok: true,
        result: { seat: "term", kind: "setModel", status: unsupported.status, reason: unsupported.reason },
      },
    });
    const answer = await runCli(["answer", "term", "--deny", "--json"], {
      reply: {
        ok: true,
        result: {
          seat: "term",
          kind: "answerQuestion",
          status: unsupported.status,
          reason: unsupported.reason,
        },
      },
    });
    const notPending = await runCli(["answer", "eli", "--deny", "--json"], {
      reply: {
        ok: true,
        result: {
          seat: "eli",
          kind: "answerQuestion",
          status: "not-pending",
          reason: "no pending AskUserQuestion on seat",
        },
      },
    });

    expect(JSON.parse(setModel.out[0] ?? "")).toMatchObject({ status: "unsupported", error: "UNSUPPORTED" });
    expect(JSON.parse(answer.out[0] ?? "")).toMatchObject({ status: "unsupported", error: "UNSUPPORTED" });
    expect(JSON.parse(notPending.out[0] ?? "")).toMatchObject({
      status: "not-pending",
      error: "NOT_PENDING",
    });
  });
});
