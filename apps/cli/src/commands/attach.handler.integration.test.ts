import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Environment } from "../cli/cli-environment.types.ts";
import { startStandInDaemon } from "../session/_stand-in-daemon.ts";
import { standInSocketPath } from "../session/_stand-in-wire.ts";
import {
  attachRun,
  ESC,
  INTERACTIVE,
  isolated,
  newRoot,
  SEAT,
  startRun,
  TOKEN,
  TOKEN_LENGTH,
} from "./_attach-run-fixtures.ts";

/**
 * `seatd attach` end to end, against a stand-in daemon on a real unix socket in a root folder of its own.
 * The operator's terminal is a fake. Check which launch details and credential failures are shown.
 */

const seatInfo: JsonObject = {
  seat: SEAT,
  state: "live",
  pid: 1234,
  exitCode: null,
  signal: null,
  foreground: null,
  viewers: 0,
  remainsOnExit: false,
  outputLog: null,
  launch: {
    argv: ["/usr/bin/claude", "--print", "review the diff"],
    isArgvCut: false,
    workDir: "/w/checkd",
    requester: "seat:campaign-lead",
    startedAt: Date.now(),
  },
};

describe("seatd attach says what the seat runs", () => {
  test(
    "before it takes the terminal: the argv, the folder, who started it and when",
    isolated(async (cleanups) => {
      const { tty, exit, errLines } = await attachRun({
        cleanups,
        attach: INTERACTIVE,
        credential: "SEATD_SEAT_TOKEN",
        daemon: { answers: { seatInfo } },
      });
      tty.type("\u0001d");
      expect(await exit).toBe(0);
      expect(errLines[0]).toEqual({
        line: expect.stringMatching(
          new RegExp(
            `^attach: ${SEAT} runs /usr/bin/claude --print 'review the diff' in /w/checkd · started by seat campaign-lead \\d+s ago, at \\d\\d:\\d\\d:\\d\\d$`,
            "u",
          ),
        ),
        isRawWhenPrinted: false,
        isRestoredWhenPrinted: false,
      });
      expect(errLines.at(-1)?.line).toBe(`[detached (from seat ${SEAT})]`);
    }),
  );

  test(
    "a minted attach token, which reaches only its stream's verbs, does not ask, and the attach says nothing more",
    isolated(async (cleanups) => {
      const { tty, exit, errLines } = await attachRun({
        cleanups,
        attach: INTERACTIVE,
        daemon: { answers: { seatInfo } },
      });
      tty.type("\u0001d");
      expect(await exit).toBe(0);
      expect(errLines).toEqual([
        { line: `[detached (from seat ${SEAT})]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );
});

describe("seatd attach's credential", () => {
  const noTokenEnv: Environment = {};

  test(
    "a token path becoming unreadable changes the attach error from missing to its system cause",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      const missing = startRun({ attach: INTERACTIVE, root, env: noTokenEnv });
      expect(await missing.exit).toBe(1);
      expect(missing.errLines.map((entry) => entry.line)).toEqual(["attach: no attach credential"]);
      await Bun.write(`${root}/host.token/inside`, "x");
      const { exit, errLines } = startRun({ attach: INTERACTIVE, root, env: noTokenEnv });
      expect(await exit).toBe(1);
      const lines = errLines.map((entry) => entry.line);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith(`attach: the host token at ${root}/host.token cannot be read: `);
      expect(lines[0]).toContain("EISDIR");
      expect(lines[0]).not.toContain("no attach credential");
    }),
  );

  test(
    "a line it prints has its control characters escaped, so a root path that retitles a terminal is printed inert",
    isolated(async (cleanups) => {
      const parent = await newRoot(cleanups);
      const root = `${parent}/title${ESC}]0;owned\u0007`;
      await Bun.write(`${root}/host.token`, " \n");
      const { exit, errLines } = startRun({ attach: INTERACTIVE, root, env: noTokenEnv });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        `attach: the host token at ${parent}/title\\u001b]0;owned\\u0007/host.token cannot be read: the file is empty`,
      ]);
    }),
  );
});

describe("seatd attach's credential conflicts", () => {
  test(
    "token conflict takes precedence over prefix conflict; neither connects or leaks credentials",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      const daemon = startStandInDaemon(standInSocketPath(root));
      cleanups.push(() => daemon.stop());
      const env = Object.fromEntries([
        ["SEATD_ATTACH_TOKEN", TOKEN],
        ["TORAD_ATTACH_TOKEN", "b".repeat(TOKEN_LENGTH)],
        ["SEATD_ATTACH_PREFIX", "^B"],
        ["TORAD_ATTACH_PREFIX", "^A"],
      ]);
      const { exit, errLines } = startRun({ attach: INTERACTIVE, root, env });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        "attach: SEATD_ATTACH_TOKEN and TORAD_ATTACH_TOKEN name one setting and hold different values: unset one, or set both alike",
      ]);
      env.TORAD_ATTACH_TOKEN = TOKEN;
      const matched = startRun({ attach: INTERACTIVE, root, env });
      expect(await matched.exit).toBe(1);
      expect(matched.errLines.map((entry) => entry.line)).toEqual([
        "attach: SEATD_ATTACH_PREFIX and TORAD_ATTACH_PREFIX name one setting and hold different values: unset one, or set both alike",
      ]);
      expect(daemon.attaches).toEqual([]);
    }),
  );
});
