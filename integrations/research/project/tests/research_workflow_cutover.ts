// Integration only: bun tests/research_workflow_cutover.ts SEATD_BUILD_DIR [LEGACY_ARCHIVE]
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  watch, writeFileSync } from "node:fs";
import { resolve } from "node:path";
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
function seatdWorkflow(...args: string[]) {
  const run = Bun.spawnSync([seatd + "/seatd", "workflow", ...args], {
    cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  assert.equal(run.exitCode, 0, run.stderr.toString());
  return JSON.parse(run.stdout.toString());
}

// Subscribe before reading, including at startup and across an atomic file replacement.
function when<T>(description: string, read: () => T | undefined, folder = root): Promise<T> {
  return new Promise((resolve, reject) => {
    const watcher = watch(folder, () => check(false));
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

try {
  for (const dir of [root, repo, bin]) mkdirSync(dir, { mode: 0o700 });
  for (const path of ["scripts", ".seatd"]) cpSync(source + "/" + path, repo + "/" + path, { recursive: true });
  writeFileSync(place + "/.cutover-test", "");
  for (const applet of ["seatd", "seatd-pipe", "seatd-daemon"]) {
    assert.ok(existsSync(seatd + "/" + applet), "missing test applet: " + applet);
  }
  const planSource = repo + "/.seatd/workflows/research.ts";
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

  const first = await tool("start", { protocol_path });
  assert.equal(first.status, "running");
  assert.equal(first.pending, "framing");
  assert.equal((await tool("start", { protocol_path })).id, first.id);

  const refused = await tool("sync_approval", { approved: true }, true);
  assert.match(refused.error, /missing, uncommitted/);

  const before = await tool("status");
  assert.equal(before.pending, "framing");

  writeFileSync(planSource, plan.replace('id:"inspect"', 'id:"inspect-plan"'));
  for (const [name, disposition] of Object.entries({
    approved: "success",
    rejected: "failure",
    stale: "failure",
    refused: "failure",
    "resume-and-retry": "success",
    "cancel-pause": "failure",
    "terminal-failure": "failure",
  })) {
    const replay = await tool("replay", { case: name });
    assert.equal(replay.disposition, disposition, name);
  }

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
  assert.equal(edited.replaced, first.id);
  assert.equal(edited.pending, "framing");
  assert.equal(seatdWorkflow("show", first.id).cut.phase, "closed");
  await rejectReaderChange("rollback");
  const restored = await tool("rollback");
  assert.equal(restored.digest, first.digest);
  assert.equal(restored.replaced, edited.id);
  assert.equal(restored.pending, "framing");
  const running = JSON.stringify(seatdWorkflow("show", restored.id).history.admission.plan);
  assert.ok(!running.includes("inspect-plan"), "the replacement runs the first plan");
  console.log("gate opened again through plan update and rollback:", restored.digest);

  python("verdict(root, True); commit(root, APPROVAL)");
  const afterApproval = await tool("sync_approval");
  assert.equal(afterApproval.pending, "turn");
  assert.ok(afterApproval.request);

  // Answer turn 1 with work left and an outstanding supervisor, then turn 2 with terminal completion.
  const receiptFile = place + "/receipt.json";
  const finalChannel = "research-room-fedcba9876543210";
  const ok = !process.argv.includes("--failed-final");

  writeFileSync(receiptFile, JSON.stringify({
    request: afterApproval.request,
    application: "turn-1",
    outcome: "turn.done",
    fields: { done: false, channel: python("print(CHANNEL)"), next_step: "read room", evidence: "synthetic" },
  }));
  seatdWorkflow("answer", restored.id, receiptFile);
  const waitingRoom = await tool("resume");
  assert.equal(waitingRoom.pending, "snapshot");
  python('path = Path(' + JSON.stringify(waitingRoom.waiting_for) + '); ' +
    'path.write_text(json.dumps(dict(completion_channel=CHANNEL, ok=True, mode="room")))');
  const second = await tool("resume");
  assert.equal(second.pending, "turn");
  assert.match(second.request.payload, /read room/);

  writeFileSync(receiptFile, JSON.stringify({
    request: second.request,
    application: "turn-2",
    outcome: "turn.done",
    fields: { done: true, channel: finalChannel, next_step: "", evidence: "synthetic" },
  }));
  seatdWorkflow("answer", restored.id, receiptFile);

  const waitingFinal = await tool("status");
  assert.equal(waitingFinal.status, "running", "done with an outstanding supervisor must not end the run");
  assert.equal(waitingFinal.pending, "final-receipt");

  writeFileSync(receiptFile, JSON.stringify({
    request: waitingFinal.request,
    application: "final-1",
    outcome: "final-receipt.done",
    fields: { ok },
  }));
  seatdWorkflow("answer", restored.id, receiptFile);

  const after = await tool("history");
  assert.equal(after.status, ok ? "end" : "abort");
  assert.equal(after.disposition, ok ? "success" : "failure");
  assert.equal((await tool("start", { protocol_path })).status, after.status);
  console.log("isolated cutover:", after.status, "one approved framing; program plan verified");
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  rmSync(place, { recursive: true, force: true });
}
