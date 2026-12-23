import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { SEAT, SEAT_TOKEN } from "../../pipe/_pipe-scene.ts";
import { standIn } from "../../pipe/_pipe-stand-in.ts";
import { validTurns } from "../../stream-v2/pipe-live-check.service.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
const HOST = "CLAUDE_CODE_HOST_SESSION_ID";

test("Desktop's normal adapter/translator path preserves the wire and proves entry only for its echoed input", async () => {
  const root = mkdtempSync(`${realpathSync("/tmp")}/pv2-d-`);
  try {
    const env: Record<string, string> = { [HOST]: `local_${crypto.randomUUID()}` };
    env.HOME = root;
    env.PATH = "/usr/bin:/bin";
    const path = `${root}/wire`;
    const message = { type: "user", uuid: "mine", message: { role: "user", content: "hello" } };
    const argv = command(root, path);
    const proc = Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    await proc.stdin.write(`${JSON.stringify(message)}\n`);
    await proc.stdin.end();
    const [code, output, error] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect({ code, error }).toMatchObject({ code: 0 });
    const wire = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(wire).toEqual([
      { ...message, uuid: "foreign" },
      message,
      { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
      { type: "result", subtype: "success", uuid: "result-id", result: "" },
    ]);
    const frames = openPipeJournalReader(path).reader.after(0);
    expect(frames.filter((frame) => frame.kind === "action")).toMatchObject([
      { action: "input", actionId: "mine", generation: 1 },
    ]);
    expect(frames.filter((frame) => frame.kind === "outcome").map((frame) => frame.status)).toEqual([
      "accepted",
      "uncertain",
      "entered",
    ]);
    expect(validTurns(frames)).toBe(true);
    expect(validTurns(frames.filter((frame) => frame.kind !== "outcome"))).toBe(false);
    const facts = frames.filter((frame) => frame.kind === "fact");
    expect(frames[0]).toMatchObject({ kind: "catalog", adapter: "claude-stream" });
    expect(facts.filter((f) => f.fact === "input" && f.payload.status === "entered")).toMatchObject([
      { child: 1, generation: 1, payload: { input: "mine" } },
    ]);
    expect(facts.filter((f) => f.fact === "turnEnded")).toMatchObject([
      { payload: { opener: "mine", status: "succeeded", reply: "hello" } },
    ]);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", isSealed: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop keeps its adapter and its unread input when the seat wrapper cannot start", async () => {
  const program = [process.execPath, PEER, "claude-stream"];
  const plan = { seat: SEAT, token: SEAT_TOKEN, argv: ["/missing/seatd-wrapper", "--", ...program], env: {} };
  const daemon = await standIn({ pipeSpawn: { ok: true, result: plan } });
  try {
    const root = realpathSync(daemon.root);
    const path = `${root}/wire`;
    const env: Record<string, string> = { [HOST]: `local_${crypto.randomUUID()}` };
    env.HOME = root;
    env.PATH = "/usr/bin:/bin";
    const proc = Bun.spawn(command(root, path), { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    await proc.stdin.write(
      `${JSON.stringify({ type: "user", uuid: "fallback", message: { role: "user", content: "hello" } })}\n`,
    );
    await proc.stdin.end();
    const [code, output, error] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(error).toContain("could not be started in its scope");
    expect(code).toBe(0);
    expect(output).toContain('"uuid":"fallback"');
    const frames = openPipeJournalReader(path).reader.after(0);
    expect(frames.filter((frame) => frame.kind === "action")).toMatchObject([
      { action: "input", actionId: "fallback" },
    ]);
    expect(validTurns(frames)).toBe(true);
  } finally {
    daemon.end();
  }
});

function command(root: string, path: string): string[] {
  return [
    process.execPath,
    ENTRY,
    "--stream-v2",
    path,
    "--root",
    root,
    "--",
    process.execPath,
    PEER,
    "claude-stream",
  ];
}
