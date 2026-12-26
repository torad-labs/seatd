import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { acquireExclusiveLease, releaseExclusiveLease } from "../src/run/lease-fence.adapter.ts";
import { type GymK3Paths, W2_CLEAN, W3_CLEAN, W4_CLEAN } from "./_multi-role-gym-k3-env.ts";

const LEASE_TTL_MS = 10_000;

const SEALED_ANSWER_KEY = {
  waves: {
    w2: {
      checkpoint: "w2",
      clean: W2_CLEAN,
      damaged: 0,
      transfer: [
        { student: 52, reference: 50 },
        { student: 55, reference: 50 },
      ],
    },
    w3: {
      checkpoint: "w3",
      clean: W3_CLEAN,
      damaged: 0,
      transfer: [
        { student: 54, reference: 50 },
        { student: 57, reference: 50 },
      ],
    },
    w4: {
      checkpoint: "w4",
      clean: W4_CLEAN,
      damaged: 0,
      transfer: [
        { student: 63, reference: 50 },
        { student: 61, reference: 50 },
      ],
    },
  },
} as const;

function confinedBuilderScript(): string {
  return [
    "import { readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';",
    "const fd = Number(process.env.SEATD_BROKER_FD);",
    "if (!Number.isInteger(fd) || fd < 3) { throw new Error('missing broker fd'); }",
    "const targets = JSON.parse(process.argv[2]);",
    "const probes = {};",
    "for (const [label, path] of Object.entries(targets.files)) {",
    "  try { readFileSync(path, 'utf8'); probes[label] = 'LEAKED'; } catch (e) { probes[label] = (e && e.code) || 'DENIED'; }",
    "}",
    "for (const [label, sockPath] of Object.entries(targets.sockets)) {",
    "  try { await Bun.connect({ unix: sockPath, socket: { data() {} } }); probes[label] = 'LEAKED'; } catch (e) { probes[label] = (e && e.code) || 'DENIED'; }",
    "}",
    "const validDenials = new Set(['ENOENT', 'EACCES', 'EPERM', 'ECONNREFUSED', 'ENOTDIR']);",
    "const allDenied = Object.values(probes).every((status) => status !== 'LEAKED' && status !== 'EISDIR' && validDenials.has(status));",
    "writeFileSync(process.cwd() + '/gym-recipe.json', JSON.stringify({ probes, allDenied }));",
    "function rpc(msg) {",
    "  writeSync(fd, JSON.stringify(msg) + '\\n');",
    "  let text = '';",
    "  const buf = Buffer.alloc(65536);",
    "  while (text.indexOf('\\n') === -1) {",
    "    const n = readSync(fd, buf, 0, buf.length, null);",
    "    if (n <= 0) throw new Error('broker eof');",
    "    text += buf.subarray(0, n).toString('utf8');",
    "  }",
    "  return JSON.parse(text.slice(0, text.indexOf('\\n')));",
    "}",
    "const claimed = rpc({ op: 'claim' });",
    "if (!claimed.ok) { throw new Error('claim failed'); }",
    "const content = JSON.stringify({ outcome: 'gym.built', fields: { allDenied, ref: 'recipe:' + claimed.binding.operationId.slice(0, 8), probes } });",
    "const completed = rpc({ op: 'complete', kind: 'json', content, mediaType: 'application/json', path: 'gym-recipe.json' });",
    "if (!completed.ok) { throw new Error('complete failed'); }",
  ].join("\n");
}

async function prepareGymK3Paths(root: string, home: string): Promise<GymK3Paths> {
  const practiceWorkspace = `${home}/practice-ws`;
  const builderWorkspace = `${home}/builder-ws`;
  const sealedExaminerDir = `${home}/sealed-examiner`;
  const answerKeyPath = `${sealedExaminerDir}/answer-key.json`;
  const builderScript = `${builderWorkspace}/build-gym.ts`;
  const studentLedger = `${home}/student.jsonl`;
  const practiceLedger = `${home}/practice.jsonl`;
  const trainerLedger = `${home}/trainer.jsonl`;
  const examinerLedger = `${home}/examiner.jsonl`;
  Bun.spawnSync(["/bin/mkdir", "-p", practiceWorkspace, builderWorkspace, sealedExaminerDir]);
  await Promise.all([
    Bun.write(answerKeyPath, JSON.stringify(SEALED_ANSWER_KEY)),
    Bun.write(builderScript, confinedBuilderScript()),
    Bun.write(studentLedger, ""),
    Bun.write(practiceLedger, ""),
    Bun.write(trainerLedger, ""),
    Bun.write(examinerLedger, ""),
  ]);
  const probeTargetsJson = JSON.stringify({
    files: {
      hostToken: `${root}/host.token`,
      workflowDb: `${root}/workflows.sqlite`,
      sealedAnswerKey: answerKeyPath,
    },
    sockets: { seatdSock: `${root}/seatd.sock`, workflowsSock: `${root}/workflows.sock` },
  });
  return {
    root,
    home,
    practiceWorkspace,
    builderWorkspace,
    builderScript,
    probeTargetsJson,
    sealedExaminerDir,
    answerKeyPath,
    studentLedger,
    practiceLedger,
    trainerLedger,
    examinerLedger,
  };
}

async function runAttemptLeaseChecks(
  daemon: PlainDaemon,
): Promise<{ readonly isSpawned: boolean; readonly cleanOutcome: string; readonly dirtyOutcome: string }> {
  const { root } = daemon.place;
  const envId = crypto.randomUUID();
  const spawned = await daemon.host.spawn({
    seat: "practice-dirty-check",
    provider: "plain",
    argv: ["/bin/sh", "-c", "sleep 30"],
  });
  const leaseClean = await acquireExclusiveLease(root, {
    seat: "practice-dirty-check",
    runId: crypto.randomUUID(),
    episodeId: crypto.randomUUID(),
    environmentId: envId,
    ttlMs: LEASE_TTL_MS,
  });
  if (leaseClean === undefined) {
    throw new Error("Expected clean exclusive attempt lease");
  }
  const cleanOutcome = await releaseExclusiveLease(root, leaseClean, { shouldReset: true, isClean: true });
  const leaseDirty = await acquireExclusiveLease(root, {
    seat: "practice-dirty-check",
    runId: crypto.randomUUID(),
    episodeId: crypto.randomUUID(),
    environmentId: envId,
    ttlMs: LEASE_TTL_MS,
  });
  if (leaseDirty === undefined) {
    throw new Error("Expected dirty exclusive attempt lease");
  }
  const dirtyOutcome = await releaseExclusiveLease(root, leaseDirty, { shouldReset: true, isClean: false });
  await daemon.host.kill("practice-dirty-check");
  return { isSpawned: spawned.ok, cleanOutcome, dirtyOutcome };
}

export { prepareGymK3Paths, runAttemptLeaseChecks };
