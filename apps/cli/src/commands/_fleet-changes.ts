import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { ESC, TOKEN } from "./_attach-run-fixtures.ts";
import { SEARCH } from "./_fleet-review.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const NOTE = `a\nfile\t${ESC}[31m`;

function git(cwd: string, ...words: string[]): string {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...words],
    {
      cwd,
      env: Object.fromEntries([
        ["PATH", SEARCH],
        ["GIT_CONFIG_NOSYSTEM", "1"],
        ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ]),
    },
  );
  if (child.exitCode !== 0) {
    throw new Error(child.stderr.toString());
  }
  return child.stdout.toString().trim();
}

async function commit(repo: string, contents: string | Uint8Array, format = "sha1"): Promise<string> {
  await Bun.write(`${repo}/${NOTE}`, contents);
  git(repo, "init", "-q", `--object-format=${format}`);
  git(repo, "add", "--", NOTE);
  git(repo, "commit", "-qm", "result");
  return git(repo, "rev-parse", "HEAD");
}

async function changes(root: string, tasks: readonly JsonObject[], ...words: string[]): Promise<string[]> {
  const daemon = startDaemon(
    (request: JsonObject): JsonValue => {
      if (isJsonObjectValue(request.args) && request.args.action === "snapshot") {
        return { ok: true, result: { cursor: "boot:1", isReset: false, seats: [], events: [], tasks } };
      }
      return { ok: false, error: "BACKEND_DENIED", reason: "read only" };
    },
    { root, verb: "fleet", capabilities: [FLEET_CAPABILITY] },
  );
  const out: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["fleet", "changes", "--root", root, ...words],
      environment: {
        env: Object.fromEntries([
          ["SEATD_SEAT_TOKEN", TOKEN],
          ["GIT_DIR", "/nonexistent"],
        ]),
        cwd: root,
        isStdinTty: false,
        output: { out: (line: string): number => out.push(line), err: (): void => undefined },
        readStdin: () => Promise.resolve(""),
      },
    });
    if (code !== EXIT_CODE.ok) {
      throw new Error(`fleet changes exited with ${code}: ${out.join("")}`);
    }
    return out;
  } finally {
    daemon.stop();
  }
}

export { changes, commit, git, NOTE };
