import { expect, test } from "bun:test";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { submitSocketAction } from "../../stream-v2/_stream-v2-input.ts";
import {
  brief,
  ENTRY,
  env,
  framesOf,
  launch,
  parent,
  registered,
  send,
  sender,
  source,
  until,
} from "./_managed-launch.ts";

test.each(["claude-stream", "acp"])(
  "%s input is driven without launcher stdin and entered only with evidence",
  async (adapter) => {
    const root = parent();
    const dir = `${root}/run`;
    const child = launch(root, adapter);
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

test("work the program did of its own during a turn is on nobody's account", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "claude-stream", "stray");
  try {
    const token = await registered(root);
    expect(await send(dir, token, { workId: "task:1" })).toMatchObject({ outcome: "accepted" });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(`${dir}/usage.json`).json()).toMatchObject({
      attempts: { "task:1": { turnsEnded: 1, tokens: 2 }, unassigned: { turnsEnded: 0, tokens: 2 } },
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a held ACP handshake fences ordinary input; permission passes it once for the exact call", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "acp", "hold");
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
    const waiting = await Bun.file(`${dir}/usage.json`).json();
    expect(waiting.attempts).toMatchObject({ "task:1": { openApprovals: 1, turnsEnded: 0 } });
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
    const result = await launch(root, "unknown").exited;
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

test("the program's own exit is recorded, also when the launcher fails for a reason of its own", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const flags = ["--managed-v2", dir, "--record-program", "--name", sender, "--root", root];
  const child = Bun.spawn([process.execPath, ENTRY, ...flags, "--", "/bin/sh", "-c", "exit 4"], {
    cwd: root,
    env: {
      ...env,
      [SEATD_VARIABLE.managedSource.current]: source,
      [SEATD_VARIABLE.managedAdapter.current]: "acp",
    },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    expect(await child.exited).toBe(1);
    expect(await Bun.file(`${dir}/program.json`).json()).toMatchObject({ exit: { code: 4 } });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
