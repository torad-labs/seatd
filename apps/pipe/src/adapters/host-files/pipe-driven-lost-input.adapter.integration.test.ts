import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CATALOG, inFolder, lingering, ofKind, pipe, RUNNER } from "./_driven-scene.ts";
import { ENTRY, env, framesOf, until } from "./_managed-launch.ts";

/* An adapter, a record or a program that gives out while messages are under way. The program always hears the end. */

const EXIT = 5;
const MORE_THAN_A_PIPE = 1_000_000;
/** As long as a message may well be. Three of them are more than a pipe holds. */
const LONG = 200_000;
const CONVERSATION = Object.fromEntries(
  ["input", "queue", "turnOpened", "turnEnded"].map((name) => [name, { type: "object" }]),
);
const WORDS = 60_000;
const WORD_CHARS = 100;
const WORD = "x".repeat(WORD_CHARS);

function say(id: string, text: string, name = "say"): string {
  return `${JSON.stringify({ name, id, payload: { text } })}\n`;
}

function shell(script: string): string[] {
  return ["--", "/bin/sh", "-c", script];
}

function adapterStoppedIn(directory: string): Promise<boolean> {
  return until(`${directory}/journal.ndjson`, () => {
    // The receipt is written after the file is there.
    const isThere = existsSync(`${directory}/identity.json`);
    if (isThere && framesOf(directory).some((frame) => frame.kind === "gap")) {
      return true;
    }
  });
}

test("a message behind one that was never confirmed is refused once the adapter is gone, whatever it said", async () => {
  await inFolder(async (root) => {
    const catalog = {
      ...CATALOG,
      interfaces: ["conversation@1"],
      facts: CONVERSATION,
      actions: { input: { type: "object", required: ["text"] } },
    };
    const answer = (sequence: number, outcome: string, input: readonly string[]): string =>
      `read -r line; printf '%s\\n' '${JSON.stringify({ sequence, facts: [], input, outcome })}'`;
    const helper = [
      `echo '${JSON.stringify(catalog)}'`,
      answer(1, "accepted", []),
      answer(2, "uncertain", ["first\n"]),
      // More than a record of it may hold twice.
      "read -r line; head -c 3000000 /dev/zero | tr '\\0' x >&2; echo >&2; exit 3",
    ].join("; ");
    const adapter = JSON.stringify({ kind: "executable", argv: ["/bin/sh", "-c", helper] });
    const args = ["--stream-v2", `${root}/run`, "--adapter", adapter, "--translator", "filter"];
    const ran = await pipe(
      [...args, ...shell(`read -r word; echo "$word"; cat; exit ${EXIT}`)],
      lingering(say("a", "first", "input") + say("b", "second", "input"), () =>
        adapterStoppedIn(`${root}/run`),
      ),
    );
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "gap")).toMatchObject([{ reason: "adapter-stopped" }]);
    expect(ofKind(ran, "refused")).toMatchObject([
      { id: "b", reason: expect.stringContaining("the adapter stopped") },
    ]);
  });
});

/** An adapter of the user's own that answers each request with the next of some lines, running `late` before the second. */
async function answering(path: string, answers: readonly unknown[], late = ""): Promise<string> {
  await Bun.write(path, JSON.stringify(answers.map((answer) => `${JSON.stringify(answer)}\n`)));
  const code = `const answers = await Bun.file(${JSON.stringify(path)}).json();
    let asked = 0;
    process.stdout.write(answers.shift());
    for await (const line of console) {
      asked += 1;
      if (asked === 2) { ${late} }
      process.stdout.write(answers.shift() ?? "");
    }`;
  return JSON.stringify({ kind: "executable", argv: [process.execPath, "-e", code] });
}

interface Unread {
  readonly code: number;
  readonly gaps: readonly unknown[];
  readonly outcomes: readonly unknown[];
}

/** What becomes of a message whose adapter says it was entered, while `program` never reads it. */
async function unreadMessage(
  program: (root: string) => string,
  late: (root: string) => string,
): Promise<Unread> {
  return await inFolder(async (root) => {
    const base = { generation: 1, revision: "1", evidence: "protocol", parents: [], name: "input" };
    const answers = [
      {
        ...CATALOG,
        interfaces: ["conversation@1"],
        facts: { ...CONVERSATION, input: { type: "object" } },
        actions: { input: { type: "object", required: ["text"] } },
        evidenceKinds: ["protocol"],
      },
      { sequence: 1, facts: [], input: [], outcome: "accepted" },
      {
        sequence: 2,
        facts: [{ ...base, id: "f", payload: { input: "a", status: "entered" } }],
        input: [`${"x".repeat(MORE_THAN_A_PIPE)}\n`],
        outcome: "entered",
      },
      { sequence: 3, facts: [], input: [], outcome: "accepted" },
    ];
    const adapter = await answering(`${root}/answers`, answers, late(root));
    const args = ["--stream-v2", `${root}/run`, "--adapter", adapter, "--translator", "filter"];
    const ran = await pipe([...args, ...shell(program(root))], say("a", "x", "input"));
    const outcomes = framesOf(`${root}/run`).filter((frame) => frame.kind === "outcome");
    return { code: ran.code, gaps: ofKind(ran, "gap"), outcomes };
  });
}

const NOT_TAKEN: Unread = {
  code: EXIT,
  gaps: [{ reason: "dropped" }],
  outcomes: [{ status: "accepted" }, { status: "uncertain" }],
};

test("what an adapter wants written goes in though the fact that came with it is too large to record", async () => {
  await inFolder(async (root) => {
    // Many short words, since a few long ones would be cut to fit.
    const words = Object.fromEntries(Array.from({ length: WORDS }, (_, index) => [`k${index}`, WORD]));
    const base = { id: "f", generation: 1, revision: "1", evidence: "process", parents: [] };
    const fact = { ...base, name: "progress", payload: { ...words, metric: "loss", value: 1 } };
    const adapter = await answering(`${root}/answers`, [
      CATALOG,
      { sequence: 1, facts: [], input: [], outcome: "accepted" },
      { sequence: 2, facts: [fact], input: ["hello\n"], outcome: "accepted" },
      { sequence: 3, facts: [], input: [], outcome: "accepted" },
    ]);
    const args = ["--stream-v2", `${root}/run`, "--adapter", adapter, "--translator", "filter"];
    const ran = await pipe([...args, ...shell(`read -r word; exec test "$word" = hello`)], say("a", "x"));
    expect(ran.code).toBe(0);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "append-failed", detail: expect.stringContaining("exceeds") },
    ]);
  });
});

test("a message a program closed its input to is never on record as taken, whatever its adapter says", async () => {
  // It closes its input with the message part way in, and is still there when the launcher says so.
  const unread = await unreadMessage(
    (root) =>
      `head -c 1 > /dev/null; exec <&-
      while ! grep -q '"reason":"dropped"' "${root}/run/journal.ndjson"; do sleep 0.02; done; exit ${EXIT}`,
    () => "",
  );
  expect(unread).toMatchObject(NOT_TAKEN);
});

test("a message its adapter answers once the program has ended is never on record as taken either", async () => {
  const unread = await unreadMessage(
    (root) => `while [ ! -e "${root}/asked" ]; do sleep 0.02; done; exit ${EXIT}`,
    (root) => `await Bun.write(${JSON.stringify(`${root}/asked`)}, "");
      const journal = Bun.file(${JSON.stringify(`${root}/run/journal.ndjson`)});
      while (!(await journal.text()).includes('"code":${EXIT}')) await Bun.sleep(10);`,
  );
  expect(unread).toMatchObject(NOT_TAKEN);
});

test("a program that closes its input is read on, and whoever writes to it is told once that nothing goes in", async () => {
  await inFolder(async (root) => {
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const long = "x".repeat(LONG);
    const messages = [say("a", "one"), ...["b", "c", "d"].map((id) => say(id, long)), say("e", "last")];
    const ran = await pipe(
      [...args, ...shell(`read -r word; exec <&-; echo step=1; sleep 0.3; echo step=2; exit ${EXIT}`)],
      messages.join(""),
    );
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "fact")).toMatchObject([
      { fact: { payload: { metric: "step", value: 1 } } },
      { fact: { payload: { metric: "step", value: 2 } } },
    ]);
    expect(ofKind(ran, "gap")).toMatchObject([{ reason: "dropped" }]);
    expect(ofKind(ran, "refused").at(-1)).toMatchObject({
      id: "e",
      reason: expect.stringContaining("no more input"),
    });
    expect(framesOf(`${root}/run`).at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
  });
});

/** Answers each message and says nothing of which one it was. */
const VAGUE = `n=0; while read -r line; do n=$((n+1)); echo '{"type":"result","subtype":"success","uuid":"r","result":"ok"}'; done; exit $n`;
/** Answers nothing before it has everything. */
const LATE = "exit $(wc -l)";

test.each([VAGUE, LATE])("messages go in though the program never says it took one: %s", async (program) => {
  await inFolder(async (root) => {
    const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "filter"];
    const messages = ["a", "b", "c"].map((id) => say(id, id, "input"));
    const ran = await pipe([...args, ...shell(program)], messages.join(""));
    expect(ran.code).toBe(messages.length);
    expect(ofKind(ran, "refused")).toEqual([]);
  });
});

test("the next message goes in after a turn that named none, while the client is still there", async () => {
  await inFolder(async (root) => {
    const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "filter"];
    const gate = `${root}/gate`;
    const program = `${VAGUE.replace("done;", `[ $n = 2 ] && echo > "${gate}"; done;`)}`;
    const wait = `while [ ! -e "${gate}" ]; do sleep 0.02; done`;
    const client = `printf '%s' '${say("a", "one", "input")}${say("b", "two", "input")}'; ${wait}`;
    const quoted = [process.execPath, ENTRY, ...args, ...shell(program)];
    const proc = Bun.spawn(["/bin/sh", "-c", `(${client}) | "$@"`, "client", ...quoted], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await proc.exited).toBe(2);
  });
});

test("a program that closes its output still hears the end of its input, whatever it left open", async () => {
  await inFolder(async (root) => {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "so" } };
    const answer = (value: Readonly<Record<string, unknown>>): string =>
      `read -r line; echo '${JSON.stringify({ jsonrpc: "2.0", ...value })}'`;
    const agent = [
      answer({ id: 1, result: { protocolVersion: 1 } }),
      answer({ id: 2, result: { sessionId: "s" } }),
      answer({ method: "session/update", params: { sessionId: "s", update } }),
      `exec >&-; cat > /dev/null; exit ${EXIT}`,
    ].join("; ");
    const args = ["--stream-v2", `${root}/run`, "--adapter", "acp", "--translator", "filter"];
    const ran = await pipe([...args, ...shell(agent)], say("a", "hello", "input"));
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "fact")).toContainEqual(
      expect.objectContaining({ fact: expect.objectContaining({ name: "turnOpened" }) }),
    );
  });
});

test("passthrough gives any program its client's bytes, and is refused where the adapter speaks the protocol", async () => {
  await inFolder(async (root) => {
    const run = (name: string, adapter: string): Promise<Awaited<ReturnType<typeof pipe>>> =>
      pipe(
        [
          "--stream-v2",
          `${root}/${name}`,
          "--adapter",
          adapter,
          "--translator",
          "passthrough",
          "--",
          "/bin/cat",
        ],
        '{"loss":1}\n{"loss":2}',
      );
    expect(await run("lines", JSON.stringify(RUNNER))).toMatchObject({
      code: 0,
      said: [{ loss: 1 }, { loss: 2 }],
    });
    for (const adapter of ["acp", "agy"]) {
      expect(await run(adapter, adapter)).toMatchObject({
        code: 1,
        said: [],
        stderr: expect.stringContaining(`the ${adapter} adapter would both speak to the program`),
      });
    }
  });
});
