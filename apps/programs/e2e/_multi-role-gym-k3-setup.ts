import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { acquireExclusiveLease, releaseExclusiveLease } from "../src/run/lease-fence.adapter.ts";
import { BUILDER_PRELUDE } from "./_confined-k3.ts";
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
    ...BUILDER_PRELUDE,
    "const validDenials = new Set(['ENOENT', 'EACCES', 'EPERM', 'ECONNREFUSED', 'ENOTDIR']);",
    "const allDenied = Object.values(probes).every((status) => status !== 'LEAKED' && status !== 'EISDIR' && validDenials.has(status));",
    "writeFileSync(process.cwd() + '/gym-recipe.json', JSON.stringify({ probes, allDenied }));",
    "const claimed = rpc({ op: 'claim' });",
    "if (!claimed.ok) { throw new Error('claim failed'); }",
    "const content = JSON.stringify({ outcome: 'gym.built', fields: { allDenied, ref: 'recipe:' + claimed.binding.operationId.slice(0, 8), probes } });",
    "const completed = rpc({ op: 'complete', kind: 'json', content, mediaType: 'application/json', path: 'gym-recipe.json' });",
    "if (!completed.ok) { throw new Error('complete failed'); }",
  ].join("\n");
}

async function prepareGymK3Paths(daemon: PlainDaemon): Promise<GymK3Paths> {
  const { root, home } = daemon.place;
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
    sockets: { seatdSock: daemon.socketPath },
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
  const cleanOutcome = await releaseExclusiveLease(root, leaseClean, { shouldReset: true, isClean: true });
  const leaseDirty = await acquireExclusiveLease(root, {
    seat: "practice-dirty-check",
    runId: crypto.randomUUID(),
    episodeId: crypto.randomUUID(),
    environmentId: envId,
    ttlMs: LEASE_TTL_MS,
  });
  const dirtyOutcome = await releaseExclusiveLease(root, leaseDirty, { shouldReset: true, isClean: false });
  await daemon.host.kill("practice-dirty-check");
  return { isSpawned: spawned.ok, cleanOutcome, dirtyOutcome };
}

export { prepareGymK3Paths, runAttemptLeaseChecks };
