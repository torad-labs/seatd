import { expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unwatchFile,
  watchFile,
} from "node:fs";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { submitSocketAction } from "../../stream-v2/_stream-v2-input.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
const source = "launcher-test";
const sender = "managed";
const brief = "  exact\ntext  ";
const env: Record<string, string> = {};
env.PATH = "/bin:/usr/bin";
function launch(dir: string, adapter: string, gate = "run"): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return Bun.spawn(
    [
      process.execPath,
      ENTRY,
      "--managed-v2",
      dir,
      "--name",
      sender,
      "--root",
      dir,
      "--",
      process.execPath,
      PEER,
      adapter,
      gate,
    ],
    {
      env: {
        ...env,
        [SEATD_VARIABLE.managedSource.current]: source,
        [SEATD_VARIABLE.managedAdapter.current]: adapter,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

// Subscribe before checking the condition; atomic renames and appends both wake us.
async function until<T>(dir: string, read: () => T | undefined): Promise<T> {
  const found = Promise.withResolvers<T>();
  const check = (): void => {
    const value = read();
    if (value !== undefined) {
      found.resolve(value);
    }
  };
  const interval = 25;
  watchFile(dir, { interval }, check);
  try {
    check();
    return await found.promise;
  } finally {
    unwatchFile(dir, check);
  }
}
function parent(): string {
  return mkdtempSync(`${realpathSync("/tmp")}/pv2-`);
}
async function registered(root: string): Promise<string> {
  const dir = `${root}/run`;
  await until(`${dir}/owner.token`, () => {
    if (existsSync(`${dir}/owner.token`)) {
      return true;
    }
  });
  return (await Bun.file(`${dir}/owner.token`).text()).trim();
}
async function send(dir: string, token: string, fields: JsonObject): Promise<JsonValue> {
  return await submitSocketAction(`${dir}/actions.sock`, {
    token,
    action: {
      source,
      sender,
      id: "input-id",
      class: "ordinary",
      kind: "input",
      expectedGeneration: 1,
      expectedChild: 1,
      payload: { text: brief },
      ...fields,
    },
  });
}
function framesOf(dir: string): readonly PipeStreamV2Frame[] {
  return openPipeJournalReader(dir).reader.after(0);
}

test.each(["codex", "claude-stream", "acp"])(
  "%s input is driven without launcher stdin and entered only with evidence",
  async (adapter) => {
    const root = parent();
    const dir = `${root}/run`;
    const child = launch(dir, adapter);
    try {
      const token = await registered(root);
      expect(await send(dir, token, { workId: "task:1" })).toMatchObject({ outcome: "accepted" });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
      const frames = framesOf(dir);
      expect(frames[0]).toMatchObject({ kind: "catalog", adapter, source });
      expect(frames.at(-1)).toMatchObject({ kind: "closed", isSealed: true });
      const facts = frames.filter((frame) => frame.kind === "fact");
      expect(facts.filter((frame) => frame.fact === "turnEnded")).toMatchObject([
        { payload: { opener: "input-id", reply: brief, status: "succeeded", unconfirmed: [] } },
      ]);
      const entry = facts.find((frame) => frame.fact === "input" && frame.payload.status === "entered");
      const outcome = frames.find((frame) => frame.kind === "outcome" && frame.status === "entered");
      expect(entry?.payload.input).toBe("input-id");
      expect(outcome?.seq).toBeGreaterThan(entry?.seq ?? Number.MAX_SAFE_INTEGER);
      expect(await Bun.file(`${dir}/usage.json`).json()).toMatchObject({
        attempts: { "task:1": { turnsEnded: 1 } },
      });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a held ACP handshake fences ordinary input; permission passes it once for the exact call", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(dir, "acp", "hold");
  try {
    const token = await registered(root);
    const identity = await Bun.file(`${dir}/identity.json`).json();
    expect(identity).toMatchObject({ source, seat: sender, driverGeneration: 0, child: 1 });
    expect(await send(dir, token, { workId: "task:1" })).toMatchObject({ outcome: "accepted" });
    expect(await release(dir)).toBe(false);
    const prompt = await until(`${dir}/journal.ndjson`, () =>
      framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "promptOpened"),
    );
    if (prompt.kind !== "fact" || !isJsonObjectValue(prompt.payload)) {
      throw new Error("no permission");
    }
    const { native, call, prompt: id, callFingerprint } = prompt.payload;
    if (
      typeof native !== "string" ||
      typeof call !== "string" ||
      typeof id !== "string" ||
      typeof callFingerprint !== "string"
    ) {
      throw new Error("incomplete prompt identity");
    }
    const targetEntity = { kind: "prompt", id, expectedState: "open" };
    const answer = {
      class: "control",
      kind: "answer_prompt",
      targetEntity,
      payload: { native, call, prompt: id, callFingerprint, decision: "allow" },
    };
    const payload = { ...answer.payload, callFingerprint: "wrong" };
    expect(await send(dir, token, { ...answer, id: "wrong", payload })).toMatchObject({ outcome: "refused" });
    const { activeOwner, attempts } = await Bun.file(`${dir}/usage.json`).json();
    expect({ activeOwner, attempts }).toEqual({ activeOwner: undefined, attempts: {} });
    const result = await deliverGrant(dir, token, answer);
    expect(result.wrong).toEqual({ error: "forbidden" });
    expect(result.delivered).toMatchObject({ outcome: "accepted", sender: "delegate" });
    expect(await child.exited).toBe(0);
    const owner = { owner: sender, attemptId: "task:1", workId: "task:1" };
    const usage = await Bun.file(`${dir}/usage.json`).json();
    expect(usage).toMatchObject({ activeOwner: owner, records: [owner] });
    expect(await replayAcp(dir)).toEqual({ code: 0, stderr: "" });
    expect(framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "turnEnded")).toMatchObject({
      payload: { opener: "input-id", reply: `${brief} approved` },
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

async function replayAcp(dir: string): Promise<{ code: number; stderr: string }> {
  const command = [process.execPath, ENTRY, "adapter", "test", "acp", `${dir}/journal.ndjson`];
  const replay = Bun.spawn(command, { env, stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(replay.stderr).text();
  return { code: await replay.exited, stderr };
}

async function release(dir: string): Promise<boolean> {
  const held = await until(`${dir}/journal.ndjson`, () =>
    framesOf(dir).find(
      (frame) => frame.kind === "output" && "text" in frame && frame.text.includes("test/holding"),
    ),
  );
  const earlyInput = framesOf(dir).some(
    (frame) => frame.kind === "fact" && frame.fact === "input" && frame.seq <= held.seq,
  );
  const proc = framesOf(dir).find((frame) => frame.kind === "process");
  if (proc?.kind !== "process") {
    throw new Error("child not registered");
  }
  process.kill(proc.pid, "SIGUSR1");
  return earlyInput;
}

test("crash recovery requires the live capture lease and never certifies or relaunches a torn run", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--managed-v2", dir, "--name", sender, "--root", root, "--", "/bin/cat"],
    {
      stdin: "pipe",
      stderr: "pipe",
      stdout: "pipe",
      env: { ...env, [SEATD_VARIABLE.managedSource.current]: source },
    },
  );
  const recover = (): Promise<number> =>
    Bun.spawn([process.execPath, ENTRY, "--recover-v2", dir], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
  try {
    const token = await registered(root);
    const pid = await Bun.file(`${dir}/launcher.pid`).json();
    expect(pid).toBe(launcher.pid);
    expect(await send(dir, token, {})).toMatchObject({ outcome: "accepted" });
    await until(`${dir}/journal.ndjson`, () => framesOf(dir).find((frame) => frame.kind === "output"));
    expect(await recover()).toBe(1);
    launcher.kill("SIGKILL");
    await launcher.exited;
    appendFileSync(`${dir}/journal.ndjson`, '{"torn":');
    expect(await recover()).toBe(2);
    const repaired = framesOf(dir);
    expect(repaired.at(-2)).toMatchObject({ kind: "gap", reason: "torn-tail" });
    expect(repaired.at(-1)).toMatchObject({ kind: "closed", isSealed: false });
    expect(await recover()).toBe(2);
    expect(framesOf(dir)).toEqual(repaired);
  } finally {
    launcher.kill("SIGKILL");
    await launcher.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("unrecognized adapters never launch the requested program unseated", async () => {
  const root = parent();
  const dir = `${root}/run`;
  try {
    const result = await launch(dir, "unknown").exited;
    expect(result).not.toBe(0);
    expect(existsSync(`${dir}/owner.token`)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function deliverGrant(
  dir: string,
  token: string,
  answer: JsonObject,
): Promise<{ wrong: JsonValue; delivered: JsonValue }> {
  const grant = {
    ...answer,
    id: "input-id",
    workId: "other:1",
    expectedGeneration: 1,
    expectedChild: 1,
    sender: "delegate",
    source,
  };
  const result = await submitSocketAction(`${dir}/actions.sock`, { token, grant });
  if (!isJsonObjectValue(result) || typeof result.granted !== "string") {
    throw new Error("approval delivery not authorized");
  }
  const wrong = await send(dir, result.granted, { ...grant, payload: { decision: "deny" } });
  const delivered = await send(dir, result.granted, grant);
  return { wrong, delivered };
}
