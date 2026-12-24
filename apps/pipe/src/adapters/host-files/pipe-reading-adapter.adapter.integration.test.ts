import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { inFolder } from "./_driven-scene.ts";
import { ENTRY, env, framesOf, launchProgram, registered, send, until } from "./_managed-launch.ts";

/* An adapter whose catalog takes no action only reads the program, which runs as if nobody did. */

const EXIT = 4;
const STOPPED = 9;
const CATALOG = {
  adapter: "tests",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: {},
  evidenceKinds: ["process"],
};
const TESTS: Fields = {
  kind: "declarative",
  framing: "line",
  shouldReadStderr: true,
  catalog: CATALOG,
  rules: [
    {
      name: "progress",
      regex: /^(?<value>\d+) (?<metric>\w+)/u.source,
      payload: { metric: "{metric}", value: "{number:value}" },
      evidence: "process",
    },
  ],
  templates: {},
};
const TOOK_MS = 70;
const TIMES: Fields = {
  ...TESTS,
  catalog: { ...CATALOG, interfaces: ["usage@1"], facts: { usage: { type: "object" } } },
  rules: [
    {
      name: "usage",
      regex: /^took (?<quantity>\d+) ms/u.source,
      payload: {
        quantity: "{number:quantity}",
        unit: "ms",
        scope: "run",
        measurement: "time",
        mode: "incremental",
        provenance: "tests",
      },
      evidence: "process",
    },
  ],
};

type Launched = Bun.Subprocess<"pipe", "pipe", "pipe">;

function start(root: string, script: string, how: { translator?: string; adapter?: Fields } = {}): Launched {
  const { translator = "passthrough", adapter = TESTS } = how;
  const program = ["/bin/sh", "-c", script];
  if (translator === "managed") {
    return launchProgram(root, JSON.stringify(adapter), program);
  }
  const asked = ["--stream-v2", `${root}/run`, "--adapter", JSON.stringify(adapter)];
  return Bun.spawn([process.execPath, ENTRY, ...asked, "--translator", translator, "--", ...program], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Waits until the program has said something, by the journal. */
async function said(root: string, words: string): Promise<void> {
  const journal = `${root}/run/journal.ndjson`;
  await until(() => {
    if (existsSync(journal) && readFileSync(journal, "utf8").includes(`"text":"${words}`)) {
      return true;
    }
  });
}

function measured(root: string): unknown[] {
  return framesOf(`${root}/run`).flatMap((frame) => {
    if (frame.kind === "fact") {
      return [frame.payload];
    }
    return [];
  });
}

/** Reads the recording again. It ends well, and in silence, when that gives the facts the recording has. */
async function replayed(root: string): Promise<{ readonly code: number; readonly said: string }> {
  const profile = `${root}/profile.json`;
  await Bun.write(profile, JSON.stringify({ pipeAdapter: TESTS }));
  const replay = Bun.spawn([process.execPath, ENTRY, "adapter", "test", profile, `${root}/run`], {
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  return { code: await replay.exited, said: await new Response(replay.stderr).text() };
}

/** Each of its lines waits for a word, so that the order of the two outputs is the script's. */
const BOTH = `read -r word; echo "got $word"; echo "3 pass"
  read -r word; printf '1 fa' >&2
  read -r word; echo "2 skip"
  read -r word; echo il >&2
  read -r word; printf '5 todo' >&2; printf '6 files'; exit ${EXIT}`;
test("a program is read on both its outputs while its caller has them and its input, and replays the same", async () => {
  await inFolder(async (root) => {
    const program = start(root, BOTH);
    for (const words of ["3 pass", "1 fa", "2 skip", "il"]) {
      program.stdin.write("on\n");
      await said(root, words);
    }
    program.stdin.write("on\n");
    const [code, stdout, stderr] = await Promise.all([
      program.exited,
      new Response(program.stdout).text(),
      new Response(program.stderr).text(),
    ]);
    expect({ code, stdout }).toEqual({ code: EXIT, stdout: "got on\n3 pass\n2 skip\n6 files" });
    // Like any program it is to have a seat, and here there is no seatd to give it one.
    expect(stderr.split("\n")).toEqual([
      expect.stringContaining("the program runs without a seat"),
      "1 fail",
      "5 todo",
    ]);
    expect(measured(root)).toEqual([
      { metric: "pass", value: 3 },
      { metric: "skip", value: 2 },
      { metric: "fail", value: 1 },
      { metric: "todo", value: 5 },
      { metric: "files", value: 6 },
    ]);

    expect(await replayed(root)).toEqual({ code: 0, said: "" });
  });
});

const REDRAWN = "for n in 1 2; do printf '%s done\\r' $n; read -r word; done; printf '6 files'";
test("a program that redraws one line is read at each drawing, and its replay finds the same", async () => {
  await inFolder(async (root) => {
    const program = start(root, REDRAWN);
    const read: unknown[] = [];
    for (const value of [1, 2]) {
      await said(root, `${value} done`);
      read.push({ metric: "done", value });
      // Read while the line is still being redrawn.
      await until(() => {
        if (Bun.deepEquals(measured(root), read)) {
          return true;
        }
      });
      program.stdin.write("on\n");
    }
    expect(await program.exited).toBe(0);
    expect(measured(root)).toEqual([...read, { metric: "files", value: 6 }]);
    expect(await replayed(root)).toEqual({ code: 0, said: "" });
  });
});

const BESIDE = `printf '1 done\\r' >&2; read -r word; echo '2 pass'; read -r word; printf '3 done\\r' >&2`;
test("the facts of a line that is redrawn and of the other output come in the order of the journal", async () => {
  await inFolder(async (root) => {
    const program = start(root, BESIDE);
    const heard = program.stderr.getReader();
    let words = "";
    while (!words.includes("done")) {
      const { done, value } = await heard.read();
      expect(done).toBe(false);
      words += new TextDecoder().decode(value);
    }
    // At once, as the journal keeps the start of a line for a moment.
    program.stdin.write("on\n");
    await said(root, "2 pass");
    program.stdin.write("on\n");
    expect(await program.exited).toBe(0);
    expect(measured(root)).toEqual([
      { metric: "done", value: 1 },
      { metric: "pass", value: 2 },
      { metric: "done", value: 3 },
    ]);
    expect(await replayed(root)).toEqual({ code: 0, said: "" });
  });
});

test("an adapter that does not ask for stderr is not given it", async () => {
  await inFolder(async (root) => {
    const { shouldReadStderr: _, ...adapter } = TESTS;
    const program = start(root, "echo '1 fail' >&2; echo '3 pass'", { adapter });
    program.stdin.end();
    expect(await program.exited).toBe(0);
    expect(measured(root)).toEqual([{ metric: "pass", value: 3 }]);
  });
});

test.each([
  ["passthrough", "host"],
  ["filter", "host"],
  ["managed", "managed"],
])("an interrupt reaches a program that is only read, %s", async (translator, sender) => {
  await inFolder(async (root) => {
    const script = `trap 'echo "1 stopped" >&2; exit ${STOPPED}' INT; echo up; while :; do sleep 0.02; done`;
    const program = start(root, script, { translator });
    const token = await registered(root);
    await said(root, "up");
    const { source }: { readonly source: string } = await Bun.file(`${root}/run/identity.json`).json();
    const stop = { id: "stop", class: "control", kind: "interrupt", payload: {} };
    await send(`${root}/run`, token, { ...stop, source, sender });
    expect(await program.exited).toBe(STOPPED);
    expect(framesOf(`${root}/run`).findLast((frame) => frame.kind === "outcome")).toMatchObject({
      actionId: "stop",
      status: "applied",
    });
    expect(measured(root)).toEqual([{ metric: "stopped", value: 1 }]);
  });
});

test.each(["passthrough", "filter", "managed"])(
  "a launch that is only read ends though something the program left still holds its outputs, %s",
  async (translator) => {
    await inFolder(async (root) => {
      const script = `sleep 60 & echo $! > "${root}/holder"; printf '3 pass\\n4 fa'; exit ${EXIT}`;
      const program = start(root, script, { translator });
      try {
        expect(await program.exited).toBe(EXIT);
      } finally {
        process.kill(Number(readFileSync(`${root}/holder`, "utf8")), "SIGKILL");
      }
      expect(framesOf(`${root}/run`).at(-1)).toMatchObject({ kind: "closed", code: EXIT });
      // The output was cut within its last line, which may be half of one.
      expect(measured(root)).toEqual([{ metric: "pass", value: 3 }]);
    });
  },
);

test("what a program that is only read says it used is counted", async () => {
  await inFolder(async (root) => {
    const program = start(root, `echo 'took ${TOOK_MS} ms'`, { adapter: TIMES });
    program.stdin.end();
    expect(await program.exited).toBe(0);
    expect(await Bun.file(`${root}/run/usage.json`).text()).toContain(`${TOOK_MS}`);
  });
});
