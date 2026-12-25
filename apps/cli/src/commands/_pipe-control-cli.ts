import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

/* The CLI run against a stand-in daemon, for the `set-model`, `answer` and `withdraw-message` handler tests. */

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

/** Runs the CLI against a stand-in daemon that gives every call of `verb`, `pipeControl` by default, `reply`, and keeps what it printed. */
async function runCli(
  words: readonly string[],
  daemon: { readonly reply: JsonValue; readonly verb?: string; readonly capabilities?: readonly string[] },
): Promise<Ran> {
  const root = makeRoot();
  const asked: JsonObject[] = [];
  const served = startDaemon(
    (request: JsonObject): JsonValue => {
      asked.push(request);
      return daemon.reply;
    },
    {
      verb: daemon.verb ?? "pipeControl",
      root,
      capabilities: daemon.capabilities ?? [PIPE_CONTROL_CAPABILITY],
    },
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

export { EXIT, runCli };
