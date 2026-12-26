import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { PEER_PATH } from "../../adapters-v2/_stdio-peer.adapter.ts";
import { validTurns } from "../../stream-v2/pipe-live-check.service.ts";
import { TRANSLATOR_PEER_PATH } from "../../translators-v2/_stdio-translator-peer.adapter.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
interface Result {
  code: number;
  stdout: string;
  stderr: string;
}
function folder(): string {
  return mkdtempSync(`${realpathSync("/tmp")}/pvc-`);
}

async function run(root: string, args: readonly string[], input = ""): Promise<Result> {
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  env.HOME = root;
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.stdin.write(input);
  await proc.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("normal launches can be found by source after exit, with per-descriptor semantics and verified binding", async () => {
  const root = folder();
  try {
    const result = await run(
      root,
      [
        "--root",
        root,
        "--name",
        "example",
        "--",
        "/bin/sh",
        "-c",
        '[ ! -t 1 ] && cat; printf "separate" >&2',
      ],
      "abc\r\nlast",
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("abc\r\nlast");
    expect(result.stderr).toEndWith("separate");
    const listing = await run(root, ["--sources-v2"]);
    const { directory, source, seat } = JSON.parse(listing.stdout);
    expect(seat).toBe("example");
    const read = await run(root, ["--read-v2", "--source", source]);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('"sealed":true');
    const path = `${directory}/identity.json`;
    await Bun.write(path, JSON.stringify({ ...(await Bun.file(path).json()), episode: "other" }));
    expect((await run(root, ["--read-v2", "--source", source])).code).not.toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native JSON with CRLF is echoed exactly in either native mode", async () => {
  const root = folder();
  try {
    const wire = ' { "uuid":"message", "type":"user", "message":{"content":"hi"} }\r\n';
    for (const name of ["desktop", "passthrough"]) {
      const echoed = await run(
        root,
        ["--adapter", "claude-stream", "--translator", name, "--", "/bin/cat"],
        wire,
      );
      expect(echoed, name).toEqual({ code: 0, stdout: wire, stderr: "" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("passthrough preserves binary stdout without an adapter", async () => {
  const root = folder();
  try {
    const raw = await run(root, [
      "--translator",
      "passthrough",
      "--",
      "/bin/sh",
      "-c",
      'printf "\\377\\000x"',
    ]);
    expect(raw.stdout).toBe("\ufffd\u0000x");
    expect(raw.code).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const progress = {
  adapter: "count",
  revision: "5",
  interfaces: ["progress@1"],
  evidenceKinds: ["process"],
  facts: { progress: { type: "object" } },
  actions: {},
};
test("declarative profiles journal unchanged output, filter facts, replay and reject missing evidence", async () => {
  const root = folder();
  try {
    const profile = `${root}/profile.json`;
    const dir = `${root}/r`;
    const file = `${dir}/journal.ndjson`;
    await Bun.write(
      profile,
      JSON.stringify({
        pipeAdapter: {
          kind: "declarative",
          framing: "line",
          catalog: progress,
          rules: [
            {
              regex: "^(\\d+) pass",
              name: "progress",
              evidence: "process",
              payload: { metric: "pass", value: "{number:1}" },
            },
          ],
          templates: {},
        },
        pipeTranslator: { kind: "filter", facts: ["progress"] },
      }),
    );
    const reply = await run(root, ["--stream-v2", dir, "--pipe-profile", profile, "--", "/bin/cat"], "");
    expect(reply.code).toBe(0);
    const captured = await run(root, [
      "--stream-v2",
      `${root}/b`,
      "--pipe-profile",
      profile,
      "--",
      "/bin/echo",
      "17 pass",
    ]);
    expect(captured.code).toBe(0);
    expect(captured.stdout).toContain('"value":17');
    const journal = `${root}/b/journal.ndjson`;
    const testRun = await run(root, ["adapter", "test", profile, journal, "--conformance"]);
    expect(testRun.code).toBe(0);
    const replay = await run(root, ["translator", "test", profile, journal]);
    expect(replay.stdout).toBe(captured.stdout);
    expect((await run(root, ["adapter", "test", profile, file])).code).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("out-of-process adapter and stacked executable translator go through real launcher", async () => {
  const root = folder();
  try {
    const path = `${root}/profile.json`;
    await Bun.write(
      path,
      JSON.stringify({ pipeAdapter: { kind: "executable", argv: [process.execPath, PEER_PATH] } }),
    );
    const measured = await run(root, ["--pipe-profile", path, "--", "/bin/echo", "23"]);
    expect(measured.code).toBe(0);
    expect(measured.stdout).toContain('"value":23');
    const prefix = ["--check", "--v2", `${root}/typed`, "--pipe-profile", path, "--"];
    await Bun.write(
      path,
      JSON.stringify({
        pipeAdapter: "claude-stream",
        pipeTranslator: [
          { kind: "executable", argv: [process.execPath, TRANSLATOR_PEER_PATH] },
          { kind: "filter", facts: ["turnEnded"] },
        ],
      }),
    );
    const checked = await run(
      root,
      [...prefix, process.execPath, PEER, "claude-stream"],
      '{"say":"order"}\n',
    );
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain('"peer":"reply"');
    expect(checked.stdout).toContain('"name":"turnEnded"');
    const facts = openPipeJournalReader(`${root}/typed`).reader.after(0);
    expect(facts.filter((frame) => frame.kind === "action")).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ACP editor input queued before RPC readiness survives EOF and replay", async () => {
  const root = folder();
  try {
    const dir = `${root}/a`;
    const rpc = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "first" }] },
    })}\n`;
    const checked = await run(
      root,
      [
        "--check",
        "--v2",
        dir,
        "--adapter",
        "acp",
        "--translator",
        "acp",
        "--",
        process.execPath,
        PEER,
        "acp",
      ],
      rpc,
    );
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain('"text":"first"');
    expect(checked.stdout).toContain('"stopReason":"end_turn"');
    const evidence = await run(root, ["adapter", "test", "acp", `${dir}/journal.ndjson`]);
    expect(evidence.code).toBe(0);
    const live = openPipeJournalReader(dir).reader.after(0);
    expect(validTurns(live)).toBe(true);
    const replaced = live.map((frame) => {
      if (frame.kind === "outcome") {
        return { ...frame, payload: { ...frame.payload, sender: "delegate" } };
      }
      return frame;
    });
    expect(validTurns(replaced)).toBe(false);
    expect(validTurns(live.filter((f) => f.kind !== "fact" || f.fact !== "turnOpened"))).toBe(false);
    const silent = await run(root, ["--check", "--v2", `${root}/b`, "--adapter", "acp", "--", "/bin/true"]);
    expect(silent.code).not.toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a client changes the settings of a program that speaks Claude's stream, and hears it when that refuses", async () => {
  const root = folder();
  try {
    const asked = [
      { id: "m1", name: "set_model", payload: { value: "known" } },
      { id: "e1", name: "set_effort", payload: { value: "high" } },
      { id: "p1", name: "set_mode", payload: { value: "plan" } },
      { id: "m2", name: "set_model", payload: { value: "unknown" } },
    ];
    const { code, stdout } = await run(
      root,
      [
        "--adapter",
        "claude-stream",
        "--translator",
        "filter",
        "--",
        process.execPath,
        PEER,
        "claude-stream",
        "settings",
      ],
      asked.map((line) => `${JSON.stringify(line)}\n`).join(""),
    );
    expect(code).toBe(0);
    const frames = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const settled = frames.flatMap(({ fact }) => {
      if (fact?.name === "session") {
        return [[fact.payload.action, fact.payload.status]];
      }
      return [];
    });
    expect(settled).toEqual([
      ["m1", "ready"],
      ["e1", "ready"],
      ["p1", "ready"],
      ["m2", "failed"],
    ]);
    expect(frames.filter(({ kind }) => kind === "refused")).toEqual([
      { kind: "refused", id: "m2", reason: "no such model" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("JSONL with a selected field feeds a negotiated declarative translator", async () => {
  const root = folder();
  try {
    const path = `${root}/jsonl.json`;
    const catalog = { ...progress, evidenceKinds: ["protocol"] };
    const pipeAdapter = { kind: "jsonl", field: "signal", catalog };
    const requirements = {
      translator: "count",
      requiredInterfaces: ["progress@1"],
      requiredActions: [],
      optionalInterfaces: [],
      optionalActions: [],
    };
    const pipeTranslator = {
      kind: "declarative",
      requirements,
      onFact: [{ fact: "progress", frame: { measured: "{payload.value}" } }],
    };
    await Bun.write(path, JSON.stringify({ pipeAdapter, pipeTranslator }));
    const line = JSON.stringify({ signal: "progress", metric: "pass", value: 8 });
    const reply = await run(root, ["--pipe-profile", path, "--", "/bin/echo", line]);
    expect(reply).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(reply.stdout)).toEqual({ measured: 8 });
    const refused = await run(root, [
      "--pipe-profile",
      path,
      "--translator",
      "desktop",
      "--",
      "/bin/echo",
      line,
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("conversation@1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
