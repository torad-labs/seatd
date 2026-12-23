import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

/*
 * `seatd resolve` against a real client over a real unix socket, the daemon a stand-in that answers the handshake
 * and `resolveSession` (35-durable-turn-inbox.md sections 6.8 and 8). `--json` writes the daemon's reply; a refusal by
 * name exits 3 when no seat runs the reference and 4 when one does but gives no socket.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const SESSION = "5f2c9a1e-8b3d-4c6f-a7e2-1d9b0c8f3a64";
const RUN = 1_795_499_950_328;
const RESOLVED: JsonObject = {
  seat: "builder-a",
  name: "builder-a",
  run: RUN,
  io: "pty",
  inbox: "/r/inbox/builder-a.sock",
  sessionId: SESSION,
};
const EXIT = { ok: 0, usage: 2, unknown: 3, refused: 4 } as const;
const NO_SESSION: JsonObject = { ok: true, result: { refused: "session-not-held" } };

interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  readonly asked: readonly JsonObject[];
}

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-resolve-cli.XXXXXX"]);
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

async function runResolve(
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
    { verb: "resolveSession", root, capabilities: daemon.capabilities ?? ["durable-inbox"] },
  );
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["resolve", ...words, "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): number => out.push(line),
          err: (line: string): number => err.push(line),
        },
        readStdin: async (): Promise<string> => "",
      },
    });
    return { code, out, err, asked };
  } finally {
    served.stop();
    removeRoot(root);
  }
}

describe("seatd resolve", () => {
  test("session and seat references resolve to the same run and inbox in JSON and text", async () => {
    const reply = { ok: true, result: RESOLVED };
    const ran = await runResolve(["--session", SESSION, "--json"], { reply });
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.out.map((line) => JSON.parse(line))).toEqual([{ ...reply, command: "resolve" }]);
    expect(ran.asked).toEqual([{ verb: "resolveSession", args: { sessionId: SESSION } }]);

    const human = await runResolve(["--seat", "builder-a"], { reply });
    expect(human.code).toBe(ran.code);
    expect(human.asked).toEqual([{ verb: "resolveSession", args: { seat: "builder-a" } }]);
    expect(human.out).toEqual([
      "+ resolved to builder-a",
      `  run      ${RUN}`,
      "  io       pty",
      "  inbox    /r/inbox/builder-a.sock",
      `  session  ${SESSION}`,
    ]);
  });

  test("a session seatd does not run exits 3, session-not-held, with the reply under --json", async () => {
    const ran = await runResolve(["--session", SESSION, "--json"], { reply: NO_SESSION });
    expect(ran.code).toBe(EXIT.unknown);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: false,
      command: "resolve",
      error: "session-not-held",
      reason: "no live seat of this daemon runs that session; seatd has no way into it",
      result: { refused: "session-not-held" },
    });
  });

  test("a seat with no inbox exits 4, no-inbox, and still names the seat", async () => {
    const result = { refused: "no-inbox", detail: "shell-seat", seat: "sh", name: "sh", run: 5, io: "pty" };
    const ran = await runResolve(["--seat", "sh", "--json"], { reply: { ok: true, result } });
    expect(ran.code).toBe(EXIT.refused);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      error: "no-inbox",
      reason: "sh takes no turn through the inbox (shell-seat)",
      result,
    });
  });

  test("a missing reference fails before the durable-inbox check; neither refusal sends a request", async () => {
    const old = { reply: { ok: true, result: RESOLVED }, capabilities: ["seat-status"] };
    const usage = await runResolve([], old);
    expect(usage.code).toBe(EXIT.usage);
    expect(usage.asked).toEqual([]);
    expect(usage.err[0]).toBe(
      "seatd: resolve needs at least one of --seat NAME, --desktop LOCAL_ID or --session ID",
    );

    const ran = await runResolve(["--seat", "builder-a", "--json"], old);
    expect(ran.code).toBe(EXIT.refused);
    expect(JSON.parse(ran.out.join("")).reason).toStartWith("daemon-too-old");
    expect(ran.asked).toEqual([]);
  });
});
