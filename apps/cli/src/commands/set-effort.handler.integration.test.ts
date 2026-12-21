import { describe, expect, test } from "bun:test";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/*
 * `seatd set-effort <seat> <level>` against a daemon that answers: what it prints, what it exits with, and what it
 * does when the daemon takes `pipe-control` but not the effort action, which a caller must be able to tell apart
 * from a seat that refused the level.
 */

const EFFORT_CAPABILITIES = [PIPE_CONTROL_CAPABILITY, "pipe-control-effort"] as const;

describe("seatd set-effort", () => {
  test("prints the level, how it was set, and whether Desktop keeps it", async () => {
    const ran = await runCli(["set-effort", "eli", "high", "--json"], {
      capabilities: EFFORT_CAPABILITIES,
      reply: {
        ok: true,
        result: {
          seat: "eli",
          kind: "setEffort",
          effort: "high",
          via: "desktop",
          persistedInDesktop: true,
          note: "Effort updated",
        },
      },
    });
    expect(ran.code).toBe(EXIT.ok);
    expect(JSON.parse(ran.out[0] ?? "")).toMatchObject({
      ok: true,
      command: "setEffort",
      seat: "eli",
      effort: "high",
      via: "desktop",
      persistedInDesktop: true,
      note: "Effort updated",
    });
  });
});

describe("seatd set-effort refusals", () => {
  test("a level the seat's launcher cannot set exits 4 and says so", async () => {
    const ran = await runCli(["set-effort", "term", "max", "--json"], {
      capabilities: EFFORT_CAPABILITIES,
      reply: {
        ok: true,
        result: {
          seat: "term",
          kind: "setEffort",
          status: "unsupported",
          reason: "seat term is not a pipe seat",
        },
      },
    });
    expect(ran.code).toBe(EXIT.refused);
    expect(JSON.parse(ran.out[0] ?? "")).toMatchObject({
      ok: false,
      command: "setEffort",
      status: "unsupported",
      seat: "term",
      error: "UNSUPPORTED",
      reason: "seat term is not a pipe seat",
    });
  });

  test("a daemon that takes pipe-control but not the effort action is told apart from a refusal", async () => {
    const ran = await runCli(["set-effort", "eli", "high", "--json"], {
      capabilities: [PIPE_CONTROL_CAPABILITY],
      reply: { ok: true, result: { seat: "eli", kind: "setEffort", effort: "high" } },
    });
    expect(ran.code).not.toBe(EXIT.ok);
    const printed = JSON.parse(ran.out[0] ?? "{}");
    expect(printed).toMatchObject({
      ok: false,
      command: "setEffort",
      seat: "eli",
      status: "unsupported",
    });
    expect(JSON.stringify(printed)).toContain("pipe-control-effort");
  });
});
