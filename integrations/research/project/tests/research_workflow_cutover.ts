// Integration only: bun tests/research_workflow_cutover.ts SEATD_BUILD_DIR [LEGACY_ARCHIVE]
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  watch, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { register } from "../.splice/mods/research/hooks/register.ts";
import { choose } from "../.seatd/workflows/research-policy.ts";
import { finalReceipt, readerDigest } from "../.seatd/workflows/research-checks.ts";

const seatd = realpathSync(process.argv[2]);
const archive = process.argv[3] && process.argv[3] !== "--failed-final" && realpathSync(process.argv[3]);
const place = mkdtempSync(realpathSync("/tmp") + "/rw-");
const root = place + "/s", bin = place + "/bin", repo = place + "/repo";
const source = resolve(import.meta.dir, "..");
const env = {
  PATH: bin + ":" + seatd + ":" + process.env.PATH, HOME: place, XDG_STATE_HOME: place + "/state",
  SEATD_ROOT: root, SEATD_TERMINAL_HOLDER: "off", SPLICE_PROJECT_ROOT: repo,
  SEATD_MANAGED_LAUNCHER: seatd + "/seatd-pipe",
  ...(process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
};
const db = root + "/workflows.sqlite";
const children: Bun.Subprocess[] = [];
const handlers = new Map();
register((_, { tool }, handle) => { handlers.set(tool, handle); });
const run_id = "cutover";
async function tool(action: string, args = {}, fail = false) {
  const name = ["apply", "rollback", "replay", "check"].includes(action) ? "loop_workflow" : "loop";
  const reply = await handlers.get(name)(null, { tool: name, server: "research", session: "fixture",
    caller: "model", arguments: { run_id, execute: true, action, ...args } });
  const body = reply.content[0].text;
  assert.equal(!!reply.isError, fail, action + ": " + body.slice(0, 500));
  return JSON.parse(body);
}
function python(code: string) {
  const run = Bun.spawnSync(["python3", "-I", "-B", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from test_research_workflow import *; root = Path.cwd(); " + code,
    source + "/tests"], { cwd: repo, env });
  assert.equal(run.exitCode, 0, run.stderr.toString());
  return run.stdout.toString().trim();
}
function start(entry: string) {
  const child = Bun.spawn([seatd + "/seatd-" + entry], {
    cwd: place, env, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  children.push(child);
}

// Subscribe before reading, including at startup and across an atomic file replacement.
function when<T>(description: string, read: () => T | undefined, folder = root): Promise<T> {
  return new Promise((resolve, reject) => {
    const watcher = watch(folder, () => check(false));
    // macOS can coalesce WAL notifications while the file remains open.
    // Test the committed condition once at the deadline, not the event count.
    const limit = setTimeout(() => check(true), 30_000);
    function finish(error?: unknown, value?: T) {
      clearTimeout(limit);
      watcher.close();
      if (error) reject(error);
      else resolve(value!);
    }
    function check(expired = false) {
      try {
        const value = read();
        if (value !== undefined) finish(undefined, value);
        else if (expired) finish(new Error("no " + description));
      } catch (error) { finish(error); }
    }
    check();
  });
}
async function waitFor(id: string, predicate: (graph: any) => boolean) {
  function read() {
    using store = new Database(db, { readonly: true });
    const row = store.query("SELECT graph FROM runs WHERE id=?").get(id) as { graph: string };
    const graph = JSON.parse(row.graph);
    if (graph.cases.some((c: any) => !c.answer && !c.isWithdrawn && c.reason !== "approval")) {
      throw new Error("unexpected intervention: " + graph.cases.at(-1).reason);
    }
    return graph;
  }
  try {
    return await when("workflow transition", () => {
      const graph = read();
      return predicate(graph) ? graph : undefined;
    });
  } catch (err) {
    const graph = read();
    console.error("workflow at failure:", graph.status, graph.cases.length, graph.effects.map((e: any) => [e.node, e.state, e.cleanup, e.reason]));
    throw err;
  }
}

try {
  for (const dir of [root, repo, bin]) mkdirSync(dir, { mode: 0o700 });
  for (const path of ["scripts", ".seatd"]) cpSync(source + "/" + path, repo + "/" + path, { recursive: true });
  writeFileSync(place + "/.cutover-test", "");
  for (const applet of ["seatd", "seatd-pipe", "seatd-daemon", "seatd-workflows"]) {
    assert.ok(existsSync(seatd + "/" + applet), "missing test applet: " + applet);
  }
  // Real daemon, coordinator, CLI and managed Codex bridge. The peer at the
  // other end is a local protocol fixture; no model, user account or experiment.
  const peer = bin + "/codex";
  writeFileSync(peer, "#!/usr/bin/env python3\n" + readFileSync(import.meta.dir + "/workflow_peer.py"), { mode: 0o700 });
  const planSource = repo + "/.seatd/workflows/research.ts";
  assert.equal(Bun.which("codex", { PATH: env.PATH }), peer);
  const plan = readFileSync(planSource, "utf8");
  Object.assign(process.env, env);
  if (archive) {
    const legacy = Bun.spawnSync(["python3", "-I", "-B", source + "/tests/observe_legacy.py", archive], {
      cwd: repo, env, stdout: "inherit", stderr: "inherit",
    });
    assert.equal(legacy.exitCode, 0);
    const cases = Array.from(new Bun.Glob("*.json").scanSync(archive + "/tests/fixtures/loop_cases"));
    assert.ok(cases.length > 0);
    for (const file of cases) {
      const input = JSON.parse(readFileSync(archive + "/tests/fixtures/loop_cases/" + file, "utf8"));
      const { outcome, output } = choose(input.facts, input.memory);
      assert.deepEqual(outcome === "quiet" ? [] : [outcome], input.expect.actions, file);
      for (const text of input.expect.contains) assert.ok((output.reason + output.brief).includes(text), file);
    }
    console.log("legacy fixture cases:", cases.length);
  }
  const protocol_path = python("fixture(root); print(PROTOCOL)");
  if (!process.argv.includes("--failed-final")) {
    // A delegated checkout has no pending human gate after a protocol edit.
    // The final positive supervisor receipt must still match the original binding.
    const delegated = place + "/delegated";
    cpSync(repo + "/scripts", delegated + "/scripts", { recursive: true });
    const expected = JSON.parse(python(
      'root = root.parent / "delegated"; fixture(root); ' +
      'rule = "research/review-policy/" + FIXTURE_EXP_ID.partition("/")[0] + ".json"; ' +
      '(root / rule).parent.mkdir(); (root / rule).write_text(json.dumps(dict(human_review="delegated", ' +
      'from_experiment=1, require_human=[], authority="Test delegation"))); commit(root, rule); ' +
      'print(json.dumps(framing(root, PROTOCOL, {})[1])); ' +
      'path = rt.completion_path(signals.signals_dir_for_experiment(root, FIXTURE_EXP_ID), CHANNEL); ' +
      'path.write_text(json.dumps(dict(completion_channel=CHANNEL, ok=True, mode="room")))'));
    const settings = { root: delegated, protocol: protocol_path, state: env.XDG_STATE_HOME, reader: readerDigest(delegated) };
    const turn = { channel: python("print(CHANNEL)"), next_step: "", evidence: "" };
    const read = () => finalReceipt({ inputs: [settings, turn, {}, expected] });
    assert.equal((await read()).output.ok, true);
    python('root = root.parent / "delegated"; p = root / PROTOCOL; ' +
      'p.write_text(p.read_text().replace("Synthetic hypotheses", "Changed hypotheses")); ' +
      'assert not framing(root, PROTOCOL, {})[0]["human_decision_pending"]');
    assert.equal((await read()).output.ok, false);
    console.log("unchanged delegated receipt accepted; changed protocol refused");
  }
  start("daemon");
  await when("seatd socket", () => existsSync(root + "/seatd.sock") ? true : undefined);
  start("workflows");
  await when("workflow socket", () => existsSync(root + "/workflows.sock") ? true : undefined);
  const first = await tool("start", { protocol_path });
  await waitFor(first.id, graph => graph.cases.length === 1);
  assert.equal((await tool("start", { protocol_path })).id, first.id);
  const refused = await tool("sync_approval", { approved: true }, true);
  assert.match(refused.error, /missing, uncommitted/);
  const before = await tool("status");
  assert.equal(before.cases[0].role, "research-lead");
  assert.equal(before.effects.filter((e: any) => e.node === "turn").length, 0);
  writeFileSync(planSource, plan.replace("Take one next research step", "Take one careful next research step"));
  const replay = await tool("replay", { case: "approved" });
  assert.equal(replay.status, "unknown");
  assert.equal(replay.node, "turn");
  assert.deepEqual(replay.changes, []);
  async function rejectReaderChange(action: "apply" | "rollback") {
    const path = repo + "/scripts/research_workflow_facts.py";
    const original = readFileSync(path, "utf8");
    const prior = await tool("status");
    try {
      writeFileSync(path, original + "\n# changed reader implementation\n");
      const refusal = await tool(action, {}, true);
      assert.match(refusal.error, /reader/);
      assert.deepEqual(await tool("status"), prior);
    } finally {
      writeFileSync(path, original);
    }
    console.log("changed reader refused before", action);
  }
  await rejectReaderChange("apply");
  const edited = await tool("apply");
  assert.notEqual(edited.digest, first.digest);
  await rejectReaderChange("rollback");
  const restored = await tool("rollback");
  assert.equal(restored.digest, first.digest);
  assert.deepEqual(restored.cases, before.cases);
  assert.deepEqual(restored.effects, before.effects);
  console.log("gate preserved through migration, rollback:", restored.digest);
  python("verdict(root, True); commit(root, APPROVAL)");
  await tool("sync_approval");
  await waitFor(first.id, graph => graph.accepted.some((item: any) => item.node === "turn"));
  const [state, experimentDir] = JSON.parse(python(
    'print(json.dumps([str(rt.default_state_db(root).parent), FIXTURE_EXP_ID.replace("/", "_")]))'));
  // Only the real snapshot activity creates the signal directory. Delay the
  // atomic publication until it has begun waiting for this particular room.
  await when("supervisor wait", () => existsSync(state + "/" + experimentDir)
    ? true : undefined, state);
  python("p = rt.completion_path(signals.signals_dir_for_experiment(root, FIXTURE_EXP_ID), CHANNEL); " +
    "tmp = p.with_suffix('.tmp'); tmp.write_text(json.dumps(dict(completion_channel=CHANNEL, mode='room', ok=True))); tmp.replace(p)");
  const terminal = await waitFor(first.id, graph =>
    graph.accepted.some((item: any) => item.node === "turn" && item.output.done));
  assert.equal(terminal.status, "running", "done with an outstanding supervisor must not end the run");
  const finalChannel = "research-room-fedcba9876543210";
  const ok = !process.argv.includes("--failed-final");
  python("p = rt.completion_path(signals.signals_dir_for_experiment(root, FIXTURE_EXP_ID), '" + finalChannel + "'); " +
    "tmp = p.with_suffix('.tmp'); tmp.write_text(json.dumps(dict(completion_channel=p.name.removesuffix('-result.json'), " +
    "mode='room', ok=" + (ok ? "True" : "False") + "))); tmp.replace(p)");
  await waitFor(first.id, graph => graph.status !== "running" && !graph.effects.some((e: any) => e.cleanup === "required"));
  const after = await tool("history");
  const turns = after.effects.filter((e: any) => e.node === "turn");
  const calls = readFileSync(place + "/calls", "utf8").trim().split("\n");
  assert.equal(turns.length, 2);
  assert.equal(new Set(calls).size, 2);
  assert.deepEqual(calls, turns.map((effect: any) => effect.id));
  for (const turn of turns) {
    assert.ok(turn.evidence && turn.episode && turn.source);
    assert.equal(turn.cleanup, "settled");
  }
  // The MCP history is a bounded window. Use the full frozen case evidence
  // already read while the terminal receipt was outstanding.
  const receipt = terminal.accepted.find((item: any) => item.node === "framing");
  assert.ok(receipt.output.approved && receipt.sources[0].node === "snapshot");
  assert.deepEqual(after.accepted.filter((item: any) => item.node === "policy").at(-1).output.channels,
    ["research-room-0123456789abcdef"]);
  const final = after.accepted.find((item: any) => item.node === "final-receipt");
  assert.equal(final.output.channel, finalChannel);
  assert.equal(final.output.ok, ok);
  assert.equal(after.status, ok ? "end" : "abort");
  assert.equal((await tool("start", { protocol_path })).status, after.status);
  assert.equal(readFileSync(place + "/calls", "utf8").trim().split("\n").length, 2);
  console.log("isolated cutover:", after.status, "one approved framing; two distinct turns, two settled; two supervisor receipts");
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  rmSync(place, { recursive: true, force: true });
}
