import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { type PipeReportEvent, parsePipeReport } from "@seatd/protocol/verb-pipe-seat";
import { inScene, SEAT } from "./_pipe-scene.ts";
import { type Answer, scriptedDaemon } from "./_pipe-scripted-daemon.ts";
import { reportExit } from "./pipe-exit-report.service.ts";
import type { Registration } from "./pipe-run.types.ts";

/*
 * Integration tests for `reportExit` delivery outcomes over a real Unix socket: retrying a closed held socket or
 * brief unreachable daemon until the exit is accepted, logging a permanent refusal once without retrying, and
 * skipping connection attempts when re-registration was permanently refused with no held socket.
 */

function localRegistration(root: string): Registration {
  return {
    plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
    executable: "/opt/claude",
    args: [],
    group: undefined,
    root,
    hostSession: undefined,
    client: undefined,
    pid: 1,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

function exitEventOf(payload: JsonValue): PipeReportEvent | undefined {
  if (!(isJsonObjectValue(payload) && isJsonObjectValue(payload.args))) {
    return undefined;
  }
  const parsed = parsePipeReport(payload.args);
  if (parsed.ok && parsed.value.event.kind === "exited") {
    return parsed.value.event;
  }
  return undefined;
}

describe("reportExit retries transient failures within its deadline", () => {
  test("reconnects immediately and reports exit when the held socket closes mid-report", async () => {
    let hasClosedFirst = false;
    let receivedExit: PipeReportEvent | undefined;
    const daemon = await scriptedDaemon(
      (verb: string, _heard: readonly string[], payload: JsonValue): Answer => {
        if (verb === "pipeReport:exited") {
          if (!hasClosedFirst) {
            hasClosedFirst = true;
            return "close";
          }
          receivedExit = exitEventOf(payload);
          return { ok: true, result: {} };
        }
        return { ok: true, result: {} };
      },
    );
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        const connected = await deps.connect(daemon.root);
        if (!connected.ok) {
          throw new Error(connected.error);
        }
        const registration: Registration = { ...localRegistration(daemon.root), client: connected.value };
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
          },
          registration,
          { code: 2, signal: undefined },
        );
        expect(receivedExit).toEqual({ kind: "exited", code: 2, signal: undefined });
        expect(lines).toEqual([]);
      } finally {
        daemon.end();
      }
    });
  });
});

describe("reportExit retries connect when daemon is unreachable", () => {
  test("retries connect when the daemon is briefly unreachable during exit reporting", async () => {
    let receivedExit: PipeReportEvent | undefined;
    const daemon = await scriptedDaemon(
      (verb: string, _heard: readonly string[], payload: JsonValue): Answer => {
        if (verb === "pipeReport:exited") {
          receivedExit = exitEventOf(payload);
        }
        return { ok: true, result: {} };
      },
    );
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        let isUnavailable = true;
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
            connect: async (root: string | undefined) => {
              if (isUnavailable) {
                isUnavailable = false;
                return { ok: false as const, error: "connect ECONNREFUSED" };
              }
              return await deps.connect(root);
            },
          },
          localRegistration(daemon.root),
          { code: undefined, signal: "SIGTERM" },
        );
        expect(daemon.heard).toEqual(["pipeReport:exited"]);
        expect(receivedExit).toEqual({ kind: "exited", code: undefined, signal: "SIGTERM" });
        expect(lines).toEqual([]);
      } finally {
        daemon.end();
      }
    });
  });
});

describe("reportExit stops on permanent refusal", () => {
  test("logs a permanent refusal once without retrying", async () => {
    const reason = `no process of pipe seat ${SEAT} runs under that token`;
    const daemon = await scriptedDaemon((): Answer => ({ ok: false, error: "UNKNOWN_SEAT", reason }));
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
          },
          localRegistration(daemon.root),
          { code: 2, signal: undefined },
        );
        expect(daemon.heard).toEqual(["pipeReport:exited"]);
        expect(lines).toEqual([`seatd-pipe: seatd did not take the exit of seat ${SEAT}: ${reason}`]);
      } finally {
        daemon.end();
      }
    });
  });

  test("skips connecting when re-registration was permanently refused and no socket is held", async () => {
    const daemon = await scriptedDaemon((): Answer => ({ ok: true, result: {} }));
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        const registration: Registration = { ...localRegistration(daemon.root), isRefused: true };
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
          },
          registration,
          { code: 0, signal: undefined },
        );
        expect(daemon.heard).toEqual([]);
        expect(lines).toEqual([]);
      } finally {
        daemon.end();
      }
    });
  });
});
