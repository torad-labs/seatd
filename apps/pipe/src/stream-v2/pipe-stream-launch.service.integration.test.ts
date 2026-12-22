import { afterAll, beforeAll, expect, test } from "bun:test";
import { pipeHost } from "../composition/platform.ts";
import { hostDeps } from "../pipe/_pipe-host.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { launchRecorded } from "./pipe-stream-launch.service.ts";

/** Many times what a program that did not wait takes to start. */
const SETTLE_MS = 300;
const SHELL = "/bin/sh";
let folder = "";

beforeAll(async () => {
  folder = (await Bun.$`${SHELL} -c ${'cd "$(mktemp -d)" && pwd -P'}`.text()).trim();
});
afterAll(async () => {
  await Bun.$`rm -r ${folder}`.quiet();
});

test.each([
  ["plain", undefined],
  ["driven", "claude-stream"],
])("a %s program starts only once it is known who tells of what it starts", async (name, adapter) => {
  const mark = `${folder}/${name}.started`;
  const asked: PipeOptions = {
    name: "writer",
    program: undefined,
    group: undefined,
    root: undefined,
    record: undefined,
    harnessMap: undefined,
    agyReads: undefined,
    extraSettings: [],
    command: SHELL,
    args: ["-c", `: > ${mark}`],
    streamV2: `${folder}/${name}`,
    ...(adapter !== undefined && { adapter }),
  };
  const { host, deps } = hostDeps({});
  const { pathLease } = pipeHost();
  const known = Promise.withResolvers<undefined>();
  const start = async ({ command, args }: PipeOptions, { start: run }: PipeRunDeps): Promise<number> =>
    (await run([command, ...args], { cwd: folder, env: {} }).exited).code ?? 1;
  const launched = launchRecorded(
    asked,
    { ...deps, cwd: folder, pathLease, openProcessEvents: () => known.promise },
    { recorded: start, unrecorded: start },
  );
  await Bun.sleep(SETTLE_MS);
  expect(await Bun.file(mark).exists()).toBe(false);
  known.resolve(undefined);
  host.close();
  await launched;
  expect(await Bun.file(mark).exists()).toBe(true);
});
