import { expect, test } from "bun:test";
import { hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, PROGRAM, PROGRAM_ARGS, until } from "./_pipe-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Which file `seatd-pipe --record <dir>` writes a recording to when no seat names it: a launcher given no seat and
 * no `--name` records to `local.jsonl`, and is never stopped for want of a name.
 */

interface Recorded {
  readonly code: number;
  readonly files: readonly string[];
}

/** Runs a recorded program that sends one line, with no seatd to give it a seat, and gives the files it was recorded to. */
async function recordedWithout(nameArgs: readonly string[]): Promise<Recorded> {
  const files: string[] = [];
  const { host, deps } = hostDeps(CALLER_ENV);
  const running = runPipe([...nameArgs, "--record", "/tmp/unnamed-rec", "--", PROGRAM, ...PROGRAM_ARGS], {
    ...deps,
    connect: () => Promise.resolve({ ok: false as const, error: "daemon unreachable" }),
    writeStdout: (): void => undefined,
    appendRecordLine: (filePath: string): void => {
      files.push(filePath);
    },
  });
  await until(() => host.started.length === 1, "the recorded program started");
  const [child] = host.started;
  host.send('{"type":"user","message":{"role":"user","content":"hello"}}\n');
  await until(() => files.length > 0, "the line recorded");
  host.close();
  child?.end({ code: 0, signal: undefined });
  return { code: await running, files: [...new Set(files)] };
}

test("a recording with no seat and no name goes to local.jsonl", async () => {
  expect(await recordedWithout([])).toEqual({ code: 0, files: ["/tmp/unnamed-rec/local.jsonl"] });
});

test("a recording with no seat goes to the file of the name it was given", async () => {
  const recorded = await recordedWithout(["--name", "desk-notes"]);
  expect(recorded).toEqual({ code: 0, files: ["/tmp/unnamed-rec/desk-notes.jsonl"] });
});
