import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

/*
 * `seatd submit-draft` run as a caller runs it, against a real client over a real unix socket, the daemon a stand-in
 * that answers the handshake and `submitDraft` with the reply a test gives, recording what it was asked.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
/** A draft id as a look gives it: 16 lowercase hex digits. */
const ID_DIGITS = 16;
/** A draft's text and id. */
const SEEN: { readonly id: string; readonly text: string } = {
  id: "a".repeat(ID_DIGITS),
  text: "fix the tests",
};
/** That draft as the daemon's reply carries it, from a box not scrolled past the draft's start. */
const WIRE_SEEN: JsonObject = { ...SEEN, scrolledPastStart: false };

interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  readonly asked: readonly JsonObject[];
}

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-submit-draft-cli.XXXXXX"]);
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

async function runSubmitDraft(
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
    { verb: "submitDraft", root, capabilities: daemon.capabilities ?? ["submit-draft"] },
  );
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["submit-draft", ...words, "--root", root],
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

function answered(outcome: string, enterPresses: number, draft?: JsonObject): JsonValue {
  if (draft === undefined) {
    return { ok: true, result: { outcome, enterPresses, screenHash: "1f" } };
  }
  return { ok: true, result: { outcome, enterPresses, screenHash: "1f", draft } };
}

export type { Ran };
export { answered, ID_DIGITS, runSubmitDraft, SEEN, WIRE_SEEN };
