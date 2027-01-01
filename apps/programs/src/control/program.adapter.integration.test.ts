import { expect, it } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { buildProgram, buildSource } from "@seatd/program/compiler";
import { isRecord } from "@seatd/program/schema";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../composition/program-host.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import { client } from "./client.adapter.ts";

// CLI subprocesses depend on both the program host and peer lookup running on this test event loop.
const test: typeof it.serial = it.serial;

const SEATD_CLI_ENTRY = Bun.fileURLToPath(new URL("../../../cli/src/cli/seatd-entry.ts", import.meta.url));

const TYPED_INPUT_PROGRAM_TS = `import { callerAction, on, port, program, reduce, stop } from "@seatd/program";
const Dispatched = port<{ summary: string }>("Dispatched", { summary: "string" });
const executeTask = callerAction("executeTask", {
  subject: "string",
  repo: "string",
  maxRounds: "number",
  tag: "string",
});

export default program({
  name: "typed-admission",
  input: {
    repo: "string",
    maxRounds: "number",
    tag: { kind: "nullable", of: "string" },
  },
  limit: 2,
  timeoutMs: 15_000,
  effects: {
    executeTask: {
      caller: true,
      input: { subject: "string", repo: "string", maxRounds: "number", tag: "string" },
      outcomes: { Dispatched: Dispatched.schema },
    },
  },
  initial: { recordedRepo: "", recordedRounds: 0, recordedTag: "" },
  reducers: [
    reduce("program.started", (_state, ev) => ({
      recordedRepo: ev.repo,
      recordedRounds: ev.maxRounds,
      recordedTag: ev.tag ?? "untagged",
    })),
  ],
  rules: [
    on({ when: "program.started", requests: [executeTask] }, (ev, ctx) =>
      executeTask({
        subject: ev.subject,
        repo: ctx.state.recordedRepo,
        maxRounds: ctx.state.recordedRounds,
        tag: ctx.state.recordedTag,
      }),
    ),
    on({ when: Dispatched, stops: ["success"] }, (ev) => stop("success", { summary: ev.summary })),
  ],
});`;

const LEGACY_SUBJECT_ONLY_TS = `import { callerAction, on, port, program, stop } from "@seatd/program";
const Echoed = port("Echoed", {});
const ping = callerAction("ping", { subject: "string" });
export default program({
  name: "legacy-subject-only",
  effects: { ping: { caller: true, input: { subject: "string" }, outcomes: { Echoed: {} } } },
  rules: [
    on({ when: "program.started", requests: [ping] }, (ev) => ping({ subject: ev.subject })),
    on({ when: Echoed, stops: ["success"] }, () => stop("success")),
  ],
});`;

type ProgramResponder = NonNullable<Parameters<typeof standIn>[2]["program"]>;

function startTestHost(store: WorkflowStore, rootPath: string): ReturnType<typeof programHost> {
  return programHost(store, rootPath, {
    failed(error: unknown): never {
      throw error;
    },
    bind: (respond: ProgramResponder): ReturnType<typeof standIn> =>
      standIn(rootPath, [MANAGED_CAPABILITY.peerAuthority], { program: respond }),
  });
}

function readDispatchedArguments(reply: unknown): unknown {
  if (!(isRecord(reply) && isRecord(reply.dispatch))) {
    throw new Error(`Expected caller dispatch reply, got: ${JSON.stringify(reply)}`);
  }
  const rawPayload = reply.dispatch.payload;
  if (typeof rawPayload !== "string") {
    throw new Error("Expected serialized dispatch payload string");
  }
  return JSON.parse(rawPayload).arguments;
}

async function runSeatdCli(
  args: readonly string[],
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([process.execPath, SEATD_CLI_ENTRY, ...args], {
    cwd,
    env: { ...Bun.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function writeInputFixtures(dirPath: string): Promise<{
  readonly typedPath: string;
  readonly legacyPath: string;
  readonly paramsPath: string;
}> {
  const typedPath = `${dirPath}/typed.ts`;
  const legacyPath = `${dirPath}/legacy.ts`;
  const paramsPath = `${dirPath}/params.json`;
  await Bun.write(typedPath, TYPED_INPUT_PROGRAM_TS);
  await Bun.write(legacyPath, LEGACY_SUBJECT_ONLY_TS);
  await Bun.write(paramsPath, JSON.stringify({ repo: "torad-labs/seatd", maxRounds: 4, tag: "p1" }));
  return { typedPath, legacyPath, paramsPath };
}

test("seatd run --input <json|@path> delivers typed fields on program.started and preserves compatibility when omitted", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using _host = startTestHost(store, dir.path);
  const { typedPath, legacyPath, paramsPath } = await writeInputFixtures(dir.path);

  const inlineArgs = [
    "--root",
    dir.path,
    "run",
    typedPath,
    "ticket-101",
    "--id",
    "run-1",
    "--input",
    '{"repo":"torad-labs/seatd","maxRounds":2}',
  ];
  const inlineCli = await runSeatdCli(inlineArgs, dir.path);
  expect(inlineCli.exitCode).toBe(0);
  expect(readDispatchedArguments(JSON.parse(inlineCli.stdout))).toEqual({
    subject: "ticket-101",
    repo: "torad-labs/seatd",
    maxRounds: 2,
    tag: "untagged",
  });

  const fileArgs = [
    "--root",
    dir.path,
    "run",
    "--input",
    `@${paramsPath}`,
    "--id",
    "run-2",
    typedPath,
    "t-2",
  ];
  const fileCli = await runSeatdCli(fileArgs, dir.path);
  expect(fileCli.exitCode).toBe(0);
  expect(readDispatchedArguments(JSON.parse(fileCli.stdout))).toEqual({
    subject: "t-2",
    repo: "torad-labs/seatd",
    maxRounds: 4,
    tag: "p1",
  });

  const legacyReply = await client(["--root", dir.path, "run", legacyPath, "hello-world", "--id", "leg-1"]);
  expect(readDispatchedArguments(legacyReply)).toEqual({ subject: "hello-world" });
});

test("check, run --program and socket admission accept --build-source data without an objective", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using _host = startTestHost(store, dir.path);
  const { legacyPath } = await writeInputFixtures(dir.path);
  const path = `${dir.path}/source.json`;
  const source = await buildSource(legacyPath);
  await Bun.write(path, JSON.stringify(source));

  expect(await client(["check", path])).toMatchObject({
    ok: true,
    objectiveSource: "derived",
    objective: (await buildProgram(legacyPath)).objective,
  });
  const result = await runSeatdCli(["--root", dir.path, "run", "--program", path, "hello"], dir.path);
  expect(result.exitCode).toBe(0);
  expect(readDispatchedArguments(JSON.parse(result.stdout))).toEqual({ subject: "hello" });

  const socket = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });
  const reply = await socket.run({
    id: "from-source",
    plan: JSON.parse(JSON.stringify(source)),
    subject: "sdk",
  });
  expect(readDispatchedArguments(reply)).toEqual({ subject: "sdk" });
});

const guidance = /ProgramPlan.*seatd build FILE -o plan\.json.*\.ts program.*--objective FILE/u;

test("incomplete JSON explains how to supply a plan, source or objective before dispatch", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/incomplete.json`;
  for (const raw of [{ name: "unfinished" }, { rules: [] }, null]) {
    await Bun.write(path, JSON.stringify(raw));
    await expect(client(["check", path])).rejects.toThrow(guidance);
    const result = await runSeatdCli(["--root", dir.path, "run", "--program", path], dir.path);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(guidance);
  }
});

test("ProgramClient.run({ input }) delivers typed input over the daemon socket", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using _host = startTestHost(store, dir.path);
  const { typedPath } = await writeInputFixtures(dir.path);
  const compiledPlan = await buildProgram(typedPath);

  const socketClient = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });
  const sdkReply = await socketClient.run({
    id: "run-sdk-client",
    plan: JSON.parse(JSON.stringify(compiledPlan)),
    subject: "sdk-subj",
    input: { repo: "torad-labs/rig", maxRounds: 5, tag: null },
  });
  expect(readDispatchedArguments(sdkReply)).toEqual({
    subject: "sdk-subj",
    repo: "torad-labs/rig",
    maxRounds: 5,
    tag: "untagged",
  });
});

test("typed admission input rejects missing fields, type mismatches, extra keys, conflicting subjects, and non-run verbs", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using _host = startTestHost(store, dir.path);
  const { typedPath } = await writeInputFixtures(dir.path);

  const runWith = (id: string, ...tail: string[]): Promise<unknown> =>
    client(["--root", dir.path, "run", typedPath, "subj", "--id", id, ...tail]);

  await expect(runWith("bad-1")).rejects.toThrow("does not match declared input schema");
  await expect(runWith("bad-2", "--input", '{"repo":"a","maxRounds":"four"}')).rejects.toThrow(
    "does not match declared input schema",
  );
  await expect(runWith("bad-3", "--input", '{"repo":"a","maxRounds":2,"extra":true}')).rejects.toThrow(
    "does not match declared input schema",
  );
  await expect(runWith("bad-4", "--input", '{"subject":"other","repo":"a","maxRounds":2}')).rejects.toThrow(
    "Conflicting positional subject and input.subject",
  );
  await expect(
    client(["--root", dir.path, "check", typedPath, "--input", '{"repo":"a","maxRounds":1}']),
  ).rejects.toThrow("--input goes with run");
});
