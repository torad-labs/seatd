import { describe, expect, test } from "bun:test";
import { err } from "@seatd/protocol/protocol-result";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import type { Output } from "./cli-environment.types.ts";
import { tokenUnreadableFailure } from "./exit-codes.policy.ts";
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

const UNKNOWN_SEAT_EXIT = 3;
const REFUSED_EXIT = 4;
const ENDED_AT_MS = 1_795_125_845_000;

function contextOf(command: ReportContext["command"], isJson: boolean, output: Output): ReportContext {
  return { command, isJson, output, looks: PLAIN_LOOKS };
}

describe("reporting a refusal", () => {
  test("a daemon reason already naming the error is not prefixed twice", () => {
    const alreadyPrefixed = sink();
    reportOutcome(contextOf("sendMessage", false, alreadyPrefixed.output), {
      outcome: err({
        kind: "refused" as const,
        error: "UNKNOWN_SEAT" as const,
        reason: "unknown seat: worker-9",
      }),
      view: () => viewOf({ wire: null, out: [] }),
    });
    expect(alreadyPrefixed.err[0]).toBe("✗ seatd sendMessage: unknown seat: worker-9");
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
  test("a token that cannot be read is told in its own words, with the code under --json", () => {
    const failure = tokenUnreadableFailure({
      tokenPath: "/r/host.token",
      cause: "EISDIR: Directories cannot be read like files",
    });
    expect(failure.reason).toBe(
      "the host token at /r/host.token cannot be read: EISDIR: Directories cannot be read like files",
    );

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
