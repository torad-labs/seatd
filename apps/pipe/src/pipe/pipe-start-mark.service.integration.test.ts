import { describe, expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { argvFor, inScene, PROGRAM, PROGRAM_ARGS, SEAT } from "./_pipe-scene.ts";
import { fakeStartMark } from "./_pipe-start-mark.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * What a program wrote before it ended, where the launcher relays its output and never saw it in its containment: it
 * is its caller's, once, and nothing is taken from a wrapper that never ran the program.
 */

const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const WROTE = '{"type":"result","subtype":"success","is_error":false,"session_id":"s"}';
const EXITS = [{ code: 0 }, { code: 1 }];

describe("the output of a program that ended before it was seen in its containment", () => {
  test("the caller and the recording each receive early output once even on failure", async () => {
    for (const { code } of EXITS) {
      const label = `exit ${code}`;
      await inScene({}, async ({ daemon, host, deps }) => {
        const written: string[] = [];
        const recorded: string[] = [];
        host.onStart((process) => {
          process.say(WROTE);
          process.end({ code, signal: undefined });
        });
        const exit = await runPipe(
          ["--root", daemon.root, "--name", SEAT, "--record", "/tmp/rec", "--", PROGRAM, ...PROGRAM_ARGS],
          {
            ...deps,
            startMark: fakeStartMark("left").startMark,
            writeStdout: (bytes: Uint8Array): void => {
              written.push(new TextDecoder().decode(bytes));
            },
            appendRecordLine: (_path: string, text: string): void => {
              recorded.push(text);
            },
          },
        );
        expect(exit, label).toBe(code);
        expect(host.started, label).toHaveLength(1);
        expect(written.join(""), label).toBe(`${WROTE}\n`);
        expect(recorded, label).toHaveLength(1);
      });
    }
  });

  test("Desktop receives early output once even on failure", async () => {
    for (const { code } of EXITS) {
      const label = `exit ${code}`;
      await inScene({}, async ({ daemon, host, deps }) => {
        const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
        host.onStart((process) => {
          process.say(WROTE);
          process.end({ code, signal: undefined });
        });
        const { startMark } = fakeStartMark("left");
        expect(await runPipe(argvFor(daemon.root), { ...desktop.deps, startMark }), label).toBe(code);
        expect(host.started, label).toHaveLength(1);
        expect(desktop.seen(), label).toEqual([WROTE]);
      });
    }
  });
});
