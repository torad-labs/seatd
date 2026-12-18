import { describe, expect, test } from "bun:test";
import { err, ok } from "@seatd/protocol/protocol-result";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import type { Output } from "./cli-environment.types.ts";
import { type ReportContext, reportFailure, reportOutcome, viewOf } from "./report.service.ts";

function sink(): { readonly output: Output; readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const errLines: string[] = [];
  return {
    out,
    err: errLines,
    output: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        errLines.push(line);
      },
    },
  };
}

/** What a script reads of an exit: 3 for an unknown seat, 4 for any other refusal, 5 for a failed delivery. */
const UNKNOWN_SEAT_EXIT = 3;
const REFUSED_EXIT = 4;
const DELIVERY_FAILED_EXIT = 5;
const ENDED_AT_MS = 1_795_125_845_000;

function contextOf(command: ReportContext["command"], isJson: boolean, output: Output): ReportContext {
  return { command, isJson, output, looks: PLAIN_LOOKS };
}

describe("reporting a verb's success", () => {
  test("a success prints lines for a person and exits 0", () => {
    const written = sink();
    const code = reportOutcome(contextOf("whoami", false, written.output), {
      outcome: ok({ seat: "host" }),
      view: (value: { readonly seat: string }) => viewOf({ wire: { seat: value.seat }, out: [value.seat] }),
    });
    expect(code).toBe(0);
    expect(written.out).toEqual(["host"]);
    expect(written.err).toEqual([]);
  });

  test("under --json a success is one line, {ok, command, result}, and nothing else", () => {
    const written = sink();
    reportOutcome(contextOf("whoami", true, written.output), {
      outcome: ok({ seat: "host" }),
      view: (value: { readonly seat: string }) => viewOf({ wire: { seat: value.seat }, out: [value.seat] }),
    });
    expect(written.out.map((line) => JSON.parse(line))).toEqual([
      { ok: true, command: "whoami", result: { seat: "host" } },
    ]);
    expect(written.err).toEqual([]);
  });
});

describe("reporting a refusal", () => {
  test("a refusal carries the daemon's code and reason verbatim, with its exit code", () => {
    const refused = err({ kind: "refused" as const, error: "UNKNOWN_SEAT" as const, reason: "no seat nope" });

    const human = sink();
    expect(
      reportOutcome(contextOf("status", false, human.output), {
        outcome: refused,
        view: () => viewOf({ wire: null, out: [] }),
      }),
    ).toBe(UNKNOWN_SEAT_EXIT);
    expect(human.err).toEqual([
      "✗ seatd status: unknown seat: no seat nope",
      `  UNKNOWN_SEAT · exit ${UNKNOWN_SEAT_EXIT}`,
    ]);
    expect(human.out).toEqual([]);

    const json = sink();
    reportOutcome(contextOf("status", true, json.output), {
      outcome: refused,
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(json.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "status", error: "UNKNOWN_SEAT", reason: "no seat nope" },
    ]);
    expect(json.err).toEqual([]);

    const alreadyPrefixed = sink();
    reportOutcome(contextOf("sendMessage", false, alreadyPrefixed.output), {
      outcome: err({
        kind: "refused" as const,
        error: "UNKNOWN_SEAT" as const,
        reason: "unknown seat: worker-9",
      }),
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(alreadyPrefixed.err[0]).toBe("✗ seatd send-message: unknown seat: worker-9");
  });

  test("a daemon that cannot be reached says so in its own words", () => {
    const written = sink();
    const code = reportOutcome(contextOf("list", false, written.output), {
      outcome: err({ kind: "transport" as const, reason: "Failed to connect" }),
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(code).toBe(REFUSED_EXIT);
    expect(written.err).toEqual([
      "✗ seatd list: cannot reach the daemon: Failed to connect",
      `  UNREACHABLE · exit ${REFUSED_EXIT}`,
    ]);
  });
});

describe("reporting a refusal of a seat that ended", () => {
  test("under --json a refusal of a seat that ended carries how, beside the reason, and a human sees no change", () => {
    const refused = err({
      kind: "refused" as const,
      error: "UNKNOWN_SEAT" as const,
      reason: "unknown seat: probe (exited, exit 2)",
      ended: { exitCode: 2, end: "natural", endedAt: ENDED_AT_MS },
    });
    const json = sink();
    reportOutcome(contextOf("status", true, json.output), {
      outcome: refused,
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(json.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: false,
        command: "status",
        error: "UNKNOWN_SEAT",
        reason: "unknown seat: probe (exited, exit 2)",
        exitCode: 2,
        end: "natural",
        endedAt: ENDED_AT_MS,
      },
    ]);
    const human = sink();
    reportOutcome(contextOf("status", false, human.output), {
      outcome: refused,
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(human.err).toEqual([
      "✗ seatd status: unknown seat: probe (exited, exit 2)",
      `  UNKNOWN_SEAT · exit ${UNKNOWN_SEAT_EXIT}`,
    ]);
  });
});

describe("reporting a failure", () => {
  test("a failure can carry a result, which --json prints beside the error", () => {
    const written = sink();
    const code = reportFailure(contextOf("sendMessage", true, written.output), {
      failure: {
        exitCode: DELIVERY_FAILED_EXIT,
        error: "DELIVERY_FAILED",
        reason: "message m1 failed: modal-held",
      },
      result: { messageId: "m1", state: "failed" },
    });
    expect(code).toBe(DELIVERY_FAILED_EXIT);
    expect(JSON.parse(written.out[0] ?? "")).toEqual({
      ok: false,
      command: "sendMessage",
      error: "DELIVERY_FAILED",
      reason: "message m1 failed: modal-held",
      result: { messageId: "m1", state: "failed" },
    });
  });

  test("a token that cannot be read is told in its own words, with the code under --json", () => {
    const failure = {
      exitCode: 4,
      error: "TOKEN_UNREADABLE",
      reason: "the host token at /r/host.token cannot be read: EISDIR: Directories cannot be read like files",
    };

    const human = sink();
    expect(reportFailure(contextOf("list", false, human.output), { failure })).toBe(REFUSED_EXIT);
    expect(human.err).toEqual([
      `✗ seatd list: ${failure.reason}`,
      `  TOKEN_UNREADABLE · exit ${REFUSED_EXIT}`,
    ]);

    const json = sink();
    reportFailure(contextOf("list", true, json.output), { failure });
    expect(json.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "list", error: "TOKEN_UNREADABLE", reason: failure.reason },
    ]);
  });
});
