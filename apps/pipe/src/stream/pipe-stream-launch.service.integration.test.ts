import { afterAll, beforeAll, expect, test } from "bun:test";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { hostProcesses, pipeHost } from "../composition/platform.ts";
import { hostDeps } from "../pipe/_pipe-host.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { launchRecorded } from "./pipe-stream-launch.service.ts";

/** Many times what a program that did not wait takes to start. */
const SETTLE_MS = 300;
const SHELL = "/bin/sh";
const EXIT = 5;
/** How often the wait for the program's end looks, a millisecond apart: many times what a shell takes to end. */
const ENDED_LOOKS = 5000;
let folder = "";

beforeAll(async () => {
  folder = (await Bun.$`${SHELL} -c ${'cd "$(mktemp -d)" && pwd -P'}`.text()).trim();
});
afterAll(async () => {
  await Bun.$`rm -r ${folder}`.quiet();
});

function askedFor(name: string, script: string, adapter?: string): PipeOptions {
  return {
    name: "writer",
    program: undefined,
    group: undefined,
    root: undefined,
    record: undefined,
    harnessMap: undefined,
    extraSettings: [],
    command: SHELL,
    args: ["-c", script],
    streamV2: `${folder}/${name}`,
    ...(adapter !== undefined && { adapter }),
  };
}

async function start({ command, args }: PipeOptions, { start: run }: PipeRunDeps): Promise<number> {
  return (await run([command, ...args], { cwd: folder, env: {} }).exited).code ?? 1;
}

test.each([
  ["plain", undefined],
  ["driven", "claude-stream"],
])("a %s program starts only once it is known who tells of what it starts", async (name, adapter) => {
  const mark = `${folder}/${name}.started`;
  const asked = askedFor(name, `: > ${mark}`, adapter);
  const { host, deps } = hostDeps({});
  const { pathLease } = pipeHost();
  const known = Promise.withResolvers<undefined>();
  const launched = launchRecorded(
    asked,
    { ...deps, cwd: folder, pathLease, openProcessEvents: () => known.promise },
    start,
  );
  await Bun.sleep(SETTLE_MS);
  expect(await Bun.file(mark).exists()).toBe(false);
  known.resolve(undefined);
  host.close();
  await launched;
  expect(await Bun.file(mark).exists()).toBe(true);
});

/** A line that comes once the program has ended, and before this process has had a turn in which to see it. */
async function* typedAsItEnds(): AsyncGenerator<Uint8Array> {
  const processes = hostProcesses();
  const isEnded = (): boolean => {
    const children = processes?.children(process.pid);
    return (
      children?.kind === "known" && children.value.some((pid) => processes?.isExitedUnreaped?.(pid) === true)
    );
  };
  // The wait holds this process still, so no timeout of the test's can end it. It ends itself, and says what it saw.
  for (let looks = 0; !isEnded(); looks += 1) {
    if (looks === ENDED_LOOKS) {
      const children = JSON.stringify(processes?.children(process.pid));
      throw new Error(
        `no child of this process was seen ended and not yet collected; its children: ${children}`,
      );
    }
    Bun.sleepSync(1);
  }
  yield await Promise.resolve(new TextEncoder().encode("too late\n"));
}

test("what is typed just as a plain program ends leaves its record whole", async () => {
  const { host, deps } = hostDeps({});
  const { pathLease } = pipeHost();
  const code = await launchRecorded(
    // What it leaves behind holds its output, so its record is still open when the line fails.
    askedFor("late", `sleep 0.3 & exit ${EXIT}`),
    { ...deps, cwd: folder, pathLease, callerInput: typedAsItEnds },
    start,
  );
  host.close();
  expect(code).toBe(EXIT);
  const frames = openPipeJournalReader(`${folder}/late`).reader.after(0);
  expect(frames.filter((frame) => frame.kind === "gap")).toEqual([]);
  expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
});
