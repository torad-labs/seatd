import { expect, test } from "bun:test";
import { CAPABILITY } from "@seatd/protocol/capabilities";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

const CURRENT_LABEL = "worker-current";

/** `seatd stop` guarded by `label`, against a daemon that answers whether it killed the seat. */
function runStop(input: {
  readonly label: string;
  readonly isKilled: boolean;
  readonly capabilities: readonly string[];
}): ReturnType<typeof runCli> {
  return runCli(["stop", "plain", "--episode-label", input.label, "--json"], {
    verb: "kill",
    capabilities: input.capabilities,
    reply: { ok: true, result: { killed: input.isKilled } },
  });
}

test("public guarded stop names the worker it means and reports whether the daemon killed it", async () => {
  const capabilities = [CAPABILITY.seatLifecycle, CAPABILITY.killEpisodeLabel];
  for (const [label, isKilled] of [
    [CURRENT_LABEL, true],
    ["another-worker", false],
  ] as const) {
    const result = await runStop({ label, isKilled, capabilities });
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).toEqual([]);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: true, result: { killed: isKilled } });
    expect(result.asked).toMatchObject([{ verb: "kill", args: { seat: "plain", episodeLabel: label } }]);
  }
});

test("public guarded stop refuses an older daemon before publishing any unqualified stop", async () => {
  const result = await runStop({
    label: CURRENT_LABEL,
    isKilled: true,
    capabilities: [CAPABILITY.seatLifecycle],
  });
  expect(result.code).toBe(EXIT.refused);
  expect(result.err).toEqual([]);
  expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, error: "MALFORMED" });
  expect(result.asked).toEqual([]);
});
