import { expect, test } from "bun:test";
import {
  makeFolderSync,
  readTextSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { type ForgetScene, forgetScene, inFolder, lockOf, startCheck, until } from "./_check-run-scene.ts";
import { readRecords } from "./check-host.adapter.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const TIMEOUT_MS = 90_000;
const WAIT_MS = 30_000;
const STOPPED = 130;
const NOT_RUN = 3;
const HARNESS = "antigravity";

async function waiting(folder: string, scene: ForgetScene, name: string): Promise<Bun.Subprocess> {
  const stderr = `${folder}/${name}.log`;
  const caller = startCheck(folder, { ...scene, stderr });
  const ready = await until(
    () => readTextSync(stderr)?.includes("Waiting for its result") === true,
    Date.now() + WAIT_MS,
  );
  if (!ready) {
    caller.kill("SIGTERM");
    await caller.exited;
    throw new Error(`${name} did not observe the active check: ${readTextSync(stderr)}`);
  }
  return caller;
}

test(
  "a stopped waiter leaves the owner alone; an interrupted owner leaves a live waiter its own check",
  () =>
    inFolder("seatd-check-join-", async (folder) => {
      const base = await forgetScene(folder, {
        bun: process.execPath,
        way: { deleteMs: 100, isHanging: false },
        forgetMs: undefined,
        bounds: { startMs: WAIT_MS, scenarioMs: 300 },
      });
      // Hold only the first version probe. The executable's identity and profile
      // stay unchanged for the waiting callers and the later independent retry.
      const scene = { ...base, bin: `${folder}/version-probe` };
      makeFolderSync(scene.bin);
      const started = `${folder}/probing`;
      writeExecutableSync(
        `${scene.bin}/agy`,
        `#!/bin/sh
if [ "$1" = --version ] && mkdir "$HOME/probing" 2>/dev/null; then
  echo ready > "$HOME/probing/ready"
  exec sleep 120
fi
exec "${base.bin}/agy" "$@"
`,
      );
      const owner = startCheck(folder, scene);
      try {
        expect(await until(() => readTextSync(`${started}/ready`) !== undefined, Date.now() + WAIT_MS)).toBe(
          true,
        );
        const lock = lockOf(scene);
        const cancelled = await waiting(folder, scene, "withdraw");
        cancelled.kill("SIGINT");
        expect(await cancelled.exited).toBe(STOPPED);
        expect(lockOf(scene)).toBe(lock);
        expect(readRecords(scene.root, HARNESS)).toEqual([]);

        const live = await waiting(folder, scene, "continue");
        const concurrent = await waiting(folder, scene, "shared");
        owner.kill("SIGTERM");
        expect(await owner.exited).toBe(STOPPED);
        expect(await live.exited).not.toBe(STOPPED);
        expect(await concurrent.exited).toBe(await live.exited);
        const records = readRecords(scene.root, HARNESS);
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({ outcome: "notRun", reason: "a stop signal ended the run" });
        expect(records[0]?.conversation).toBeUndefined();
        expect(records[1]?.conversation?.id).toBe(scene.id);
        expect(records[1]?.reason).not.toBe(records[0]?.reason);

        const retry = startCheck(folder, scene);
        expect(await retry.exited).toBe(await live.exited);
        expect(readRecords(scene.root, HARNESS)).toHaveLength(records.length + 1);
        expect(lockOf(scene)).toBeUndefined();
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) {
          owner.kill("SIGTERM");
          await owner.exited;
        }
      }
    }),
  TIMEOUT_MS,
);

test(
  "a waiter still joins the writer after another reader takes the lock without publishing",
  () =>
    inFolder("seatd-check-reader-", async (folder) => {
      const scene = await forgetScene(folder, {
        bun: process.execPath,
        way: { deleteMs: 100, isHanging: false },
        forgetMs: undefined,
      });
      const writer = startCheck(folder, scene);
      const exit = await writer.exited;
      const path = `${scene.root}/agent-checks/${HARNESS}`;
      const { owner }: { owner: string } = JSON.parse(readTextSync(`${path}.shared.json`) ?? "");
      const before = readRecords(scene.root, HARNESS);

      // Replay the published writer still holding its lock, then a reader
      // that exited before unlocking. The waiter must observe both tokens.
      const lock = `${path}.lock`;
      replacePrivateFileSync(lock, `${String(process.pid)} ${owner}`);
      const waiter = await waiting(folder, scene, "reader-handoff");
      replacePrivateFileSync(lock, `${String(writer.pid)} reader`);
      expect(await waiter.exited).toBe(exit);
      expect(readRecords(scene.root, HARNESS)).toEqual(before);
      expect(lockOf(scene)).toBeUndefined();
    }),
  TIMEOUT_MS,
);

const NEW_CHECKS = 4;
// Recreate a writer that exited after publishing but before releasing its lock.
// The next command observes that owner and takes over without a timing race.
async function consumeReport(
  { scene, folder, pid, owner }: { scene: ForgetScene; folder: string; pid: number; owner: string },
  report: { owner: string; identity: string; exit: number },
  ...flags: string[]
): Promise<{ output: string; exit: number }> {
  const path = `${scene.root}/agent-checks/${HARNESS}`;
  await Bun.write(`${path}.lock`, `${String(pid)} ${owner}`);
  await Bun.write(
    `${path}.shared.json`,
    JSON.stringify({ ...report, harness: HARNESS, json: "{}", text: "not run" }),
  );
  const caller = Bun.spawn([scene.bun, PIPE, "--check", HARNESS, "--root", scene.root, ...flags], {
    env: Object.fromEntries([
      ["PATH", `${scene.bin}:${Bun.env.PATH ?? ""}`],
      ["HOME", folder],
      ["TMPDIR", folder],
      ["LANG", "C"],
    ]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: Bun.file(scene.stderr),
  });
  const output = await new Response(caller.stdout).text();
  return { output, exit: await caller.exited };
}

test(
  "an older writer's interrupted report is never joinable, including its JSON output",
  () =>
    inFolder("seatd-check-result-", async (folder) => {
      const scene = await forgetScene(folder, {
        bun: process.execPath,
        way: { deleteMs: 100, isHanging: false },
        forgetMs: undefined,
      });
      const path = `${scene.root}/agent-checks/${HARNESS}`;
      const writer = startCheck(folder, scene);
      const freshExit = await writer.exited;
      expect(freshExit).not.toBe(STOPPED);
      const { owner, identity }: { owner: string; identity: string } = JSON.parse(
        readTextSync(`${path}.shared.json`) ?? "",
      );

      const previous = { scene, folder, pid: writer.pid, owner };
      const interrupted = { owner, identity, exit: STOPPED };
      const finished = { owner, identity, exit: NOT_RUN };
      const before = readRecords(scene.root, HARNESS);
      expect(await consumeReport(previous, finished, "--json")).toEqual({ output: "{}\n", exit: NOT_RUN });
      expect(readRecords(scene.root, HARNESS)).toEqual(before);

      for (const report of [
        interrupted,
        { ...finished, owner: "earlier" },
        { ...finished, identity: "other-check" },
      ]) {
        const result = await consumeReport(previous, report, "--json");
        expect(result.exit).toBe(freshExit);
        expect(JSON.parse(result.output)).toMatchObject({ harness: HARNESS, trigger: "command" });
      }
      const text = await consumeReport(previous, interrupted);
      expect(text.exit).toBe(freshExit);
      expect(text.output).toContain(HARNESS);
      expect(readRecords(scene.root, HARNESS)).toHaveLength(before.length + NEW_CHECKS);
    }),
  TIMEOUT_MS,
);
