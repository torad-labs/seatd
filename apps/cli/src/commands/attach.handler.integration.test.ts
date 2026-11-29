import { describe, expect, test } from "bun:test";
import type { Environment } from "../cli/cli-environment.types.ts";
import { startStandInDaemon } from "../session/_stand-in-daemon.ts";
import { standInSocketPath } from "../session/_stand-in-wire.ts";
import {
  attachRun,
  ESC,
  isolated,
  newRoot,
  SEAT,
  startRun,
  TOKEN,
  TOKEN_LENGTH,
  VIEWPORT,
} from "./_attach-run-fixtures.ts";

/**
 * `seatd attach` end to end, against a stand-in daemon on a real unix socket in a root folder of its own.
 * The operator's terminal is a fake. This file is what the attach says when it ends, and about its credential.
 */

describe("seatd attach says why it ended", () => {
  test(
    "a detach prints the detach line once the terminal is back, and exits 0",
    isolated(async (cleanups) => {
      const { tty, exit, errLines } = await attachRun({ cleanups, attach: VIEWPORT });
      tty.type("\u0001d");
      expect(await exit).toBe(0);
      expect(errLines).toEqual([
        { line: `[detached (from seat ${SEAT})]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );

  test(
    "a seat that exits prints its own line, and exits 0",
    isolated(async (cleanups) => {
      const { daemon, exit, errLines } = await attachRun({ cleanups, attach: VIEWPORT });
      daemon.exit();
      expect(await exit).toBe(0);
      expect(errLines).toEqual([
        { line: `[seat ${SEAT} exited]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );
});

describe("seatd attach says what the seat runs", () => {
  const seatInfo = {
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

  test(
    "before it takes the terminal: the argv, the folder, who started it and when",
    isolated(async (cleanups) => {
      const { tty, exit, errLines } = await attachRun({
        cleanups,
        attach: VIEWPORT,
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
        attach: VIEWPORT,
        daemon: { answers: { seatInfo } },
      });
      tty.type("\u0001d");
      expect(await exit).toBe(0);
      expect(errLines.map((entry) => entry.line)).toEqual([`[detached (from seat ${SEAT})]`]);
    }),
  );
});

describe("seatd attach's credential", () => {
  const noTokenEnv: Environment = {};

  test(
    "a host token that is not there is no attach credential, and exits 1",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env: noTokenEnv });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual(["attach: no attach credential"]);
    }),
  );

  test(
    "a host token that is there but cannot be read is named with its path and the system's cause",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      await Bun.write(`${root}/host.token/inside`, "x");
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env: noTokenEnv });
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
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env: noTokenEnv });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        `attach: the host token at ${parent}/title\\u001b]0;owned\\u0007/host.token cannot be read: the file is empty`,
      ]);
    }),
  );

  test(
    "an empty host token is named as empty, never as missing",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      await Bun.write(`${root}/host.token`, " \n");
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env: noTokenEnv });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        `attach: the host token at ${root}/host.token cannot be read: the file is empty`,
      ]);
    }),
  );
});

describe("seatd attach's credential conflicts", () => {
  test(
    "two attach tokens under the two names exit 1 before connecting, naming both and neither token",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      const daemon = startStandInDaemon(standInSocketPath(root));
      cleanups.push(() => daemon.stop());
      const env = Object.fromEntries([
        ["SEATD_ATTACH_TOKEN", TOKEN],
        ["TORAD_ATTACH_TOKEN", "b".repeat(TOKEN_LENGTH)],
      ]);
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        "attach: SEATD_ATTACH_TOKEN and TORAD_ATTACH_TOKEN name one setting and hold different values: unset one, or set both alike",
      ]);
      expect(daemon.attaches).toEqual([]);
    }),
  );

  test(
    "two detach prefixes under the two names exit 1 before connecting too",
    isolated(async (cleanups) => {
      const root = await newRoot(cleanups);
      const env = Object.fromEntries([
        ["SEATD_ATTACH_TOKEN", TOKEN],
        ["SEATD_ATTACH_PREFIX", "^B"],
        ["TORAD_ATTACH_PREFIX", "^A"],
      ]);
      const { exit, errLines } = startRun({ attach: VIEWPORT, root, env });
      expect(await exit).toBe(1);
      expect(errLines.map((entry) => entry.line)).toEqual([
        "attach: SEATD_ATTACH_PREFIX and TORAD_ATTACH_PREFIX name one setting and hold different values: unset one, or set both alike",
      ]);
    }),
  );
});
