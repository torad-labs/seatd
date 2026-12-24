import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { SEAT, SEAT_TOKEN } from "../../pipe/_pipe-scene.ts";
import { standIn } from "../../pipe/_pipe-stand-in.ts";
import { inFolder } from "./_driven-scene.ts";
import { ENTRY, env, framesOf } from "./_managed-launch.ts";
import { CATALOG, measured, replayed, start, TESTS } from "./_read-program.ts";

/* What its launcher knows of a program's life, as facts for an adapter that only reads the program. */

const EXIT = 4;
/** A profile that has all a program's life, and says how the program ended in facts of its own. */
const LIFE: Fields = {
  ...TESTS,
  catalog: {
    ...CATALOG,
    interfaces: ["process@1", "progress@1", "usage@1", "drain@1"],
    facts: Object.fromEntries(
      [
        ...["processStarted", "processExited", "outputClosed", "launcherClosed"],
        ...["progress", "usage", "drain"],
      ].map((name) => [name, { type: "object" }]),
    ),
  },
  atEnd: [
    {
      name: "usage",
      payload: {
        quantity: "{elapsedMs}",
        unit: "ms",
        scope: "{process}",
        measurement: "time",
        mode: "incremental",
        provenance: "elapsed",
      },
      evidence: "process",
    },
    { name: "progress", payload: { metric: "code", value: "{code}" }, evidence: "process" },
    { name: "drain", payload: { barrier: "transport" }, evidence: "process" },
  ],
};

const KILLED = 137;
test.each([
  ["with a code", `exit ${EXIT}`, EXIT],
  ["by a signal", "kill -KILL $$", KILLED],
])(
  "a program that ends %s has its whole life in the facts, and its replay finds the same",
  async (_, end, code) => {
    await inFolder(async (root) => {
      const program = start(root, `(exit 0); echo '3 pass'; ${end}`, { adapter: LIFE });
      program.stdin.end();
      expect(await program.exited).toBe(code);
      const frames = framesOf(`${root}/run`);
      const own = frames.flatMap((frame) => {
        if (frame.kind === "process" && frame.coverage === "partial") {
          return [frame];
        }
        return [];
      });
      const [begun, ended] = own;
      const child = String(begun?.pid);
      const facts = frames.flatMap((frame) => {
        if (frame.kind === "fact") {
          return [[frame.fact, frame.payload]];
        }
        return [];
      });
      expect(facts).toEqual([
        ["processStarted", { process: child, parent: null }],
        ["progress", { metric: "pass", value: 3 }],
        ["processExited", { process: child, code }],
        ["outputClosed", { process: child, isComplete: true }],
        ["usage", expect.objectContaining({ scope: child, quantity: Number(ended?.at) - Number(begun?.at) })],
        ["progress", { metric: "code", value: code }],
        ["drain", { barrier: "transport" }],
        ["launcherClosed", { isComplete: true }],
      ]);
      expect(await replayed(root, LIFE, "--conformance")).toEqual({ code: 0, said: "" });
    });
  },
);

test.each(["passthrough", "filter"])(
  "a fact of the end that the profile has wrong costs that fact alone under %s",
  async (translator) => {
    await inFolder(async (root) => {
      const wrong = { name: "progress", payload: { metric: "finished" }, evidence: "process" };
      const right = { name: "drain", payload: { barrier: "transport" }, evidence: "process" };
      const adapter = { ...LIFE, atEnd: [wrong, right] };
      const program = start(root, "exit 0", { translator, adapter });
      program.stdin.end();
      expect(await program.exited).toBe(0);
      expect(measured(root).slice(1)).toEqual([
        { process: expect.any(String), code: 0 },
        { process: expect.any(String), isComplete: true },
        { barrier: "transport" },
        { isComplete: true },
      ]);
      expect(framesOf(`${root}/run`)).toContainEqual(
        expect.objectContaining({
          kind: "gap",
          reason: "unreadable",
          detail: expect.stringContaining("progress"),
        }),
      );
    });
  },
);

test("a program whose output was cut is told to have ended, and nothing more is said of its end", async () => {
  await inFolder(async (root) => {
    const script = `sleep 60 & echo $! > "${root}/holder"; exit ${EXIT}`;
    const program = start(root, script, { adapter: LIFE });
    try {
      expect(await program.exited).toBe(EXIT);
    } finally {
      process.kill(Number(readFileSync(`${root}/holder`, "utf8")), "SIGKILL");
    }
    expect(measured(root).slice(1)).toEqual([
      { process: expect.any(String), code: EXIT },
      { process: expect.any(String), isComplete: false },
      { isComplete: false },
    ]);
  });
});

const RUNNABLE = 0o700;
/**
 * Launches the program through a daemon whose scope cannot be made, so that it is started again by itself. What was to
 * make the scope leaves its output open for a while, and so is told to have ended after the program.
 */
async function launchTwice(root: string, script: string): Promise<number> {
  const program = ["--", "/bin/sh", "-c", script];
  const wrapper = `${root}/wrapper`;
  writeFileSync(wrapper, "#!/bin/sh\nsleep 1.5 &\nexit 1\n", { mode: RUNNABLE });
  const argv = [wrapper, ...program];
  const plan = { seat: SEAT, token: SEAT_TOKEN, argv, env: {}, scope: "seatd-spawn-none.scope" };
  const daemon = await standIn({ pipeSpawn: { ok: true, result: plan } });
  try {
    const asked = ["--root", daemon.root, "--name", SEAT, "--stream-v2", `${root}/run`];
    const reading = ["--adapter", JSON.stringify(LIFE), "--translator", "passthrough"];
    const launched = Bun.spawn([process.execPath, ENTRY, ...asked, ...reading, ...program], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return await launched.exited;
  } finally {
    daemon.end();
  }
}

testsOn("linux", () => {
  test("a launch that had to start its program twice is over once, after the second", async () => {
    await inFolder(async (root) => {
      expect(await launchTwice(root, `echo '3 pass'; exit ${EXIT}`)).toBe(EXIT);
      const facts = framesOf(`${root}/run`).filter((frame) => frame.kind === "fact");
      const ended = facts.filter(({ fact }) => fact === "processExited");
      expect(ended.map(({ child, payload }) => [child, payload.code])).toEqual([
        [2, EXIT],
        [1, 1],
      ]);
      const last = facts.slice(facts.findLastIndex(({ fact }) => fact === "outputClosed") + 1);
      expect(last.map(({ child, fact, payload }) => [child, fact, payload.value])).toEqual([
        [2, "usage", undefined],
        [2, "progress", EXIT],
        [2, "drain", undefined],
        [2, "launcherClosed", undefined],
      ]);
      expect(facts.filter(({ fact }) => fact === "launcherClosed")).toHaveLength(1);
    });
  });
});
