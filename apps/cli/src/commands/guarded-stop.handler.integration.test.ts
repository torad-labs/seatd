import { expect, test } from "bun:test";
import { CAPABILITY } from "@seatd/protocol/capabilities";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const CURRENT_LABEL = "worker-current";

/** Removes the test's daemon root, loudly when it cannot. */
function removeRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

async function runStop(options: { readonly label: string; readonly isCapable: boolean }): Promise<{
  readonly code: number;
  readonly out: string[];
  readonly requests: readonly JsonObject[];
}> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-guarded-stop.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  const root = made.stdout.toString().trim();
  const requests: JsonObject[] = [];
  const capabilities: string[] = [CAPABILITY.fleetLifecycle];
  if (options.isCapable) {
    capabilities.push(CAPABILITY.killEpisodeLabel);
  }
  const daemon = startDaemon(
    (request) => {
      requests.push(request);
      const { args } = request;
      return {
        ok: true,
        result: {
          killed: isJsonObjectValue(args) && args.seat === "plain" && args.episodeLabel === CURRENT_LABEL,
        },
      };
    },
    { root, verb: "kill", capabilities },
  );
  const out: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["stop", "plain", "--episode-label", options.label, "--root", root, "--json"],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): never => {
            throw new Error(line);
          },
        },
        readStdin: async () => "",
      },
    });
    return { code, out, requests };
  } finally {
    daemon.stop();
    removeRoot(root);
  }
}

test("public guarded stop kills the matching worker and leaves a different generation untouched", async () => {
  for (const label of [CURRENT_LABEL, "another-worker"]) {
    const result = await runStop({ label, isCapable: true });
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: true,
      result: { killed: label === CURRENT_LABEL },
    });
    expect(result.requests).toMatchObject([{ verb: "kill", args: { seat: "plain", episodeLabel: label } }]);
  }
});

test("public guarded stop refuses an older daemon before publishing any unqualified stop", async () => {
  const result = await runStop({ label: CURRENT_LABEL, isCapable: false });
  expect(result.code).toBe(EXIT_CODE.refused);
  expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, error: "MALFORMED" });
  expect(result.requests).toEqual([]);
});
