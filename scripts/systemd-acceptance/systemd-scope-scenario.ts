import type { SeatdClient } from "../../packages/client/src/seatd-client.ts";
import type { StatusResult } from "../../packages/protocol/src/verb-results-status.ts";
import {
  assertDetached,
  inspectWhen,
  readWorker,
  statusWhen,
  type WorkerRecord,
  waitForGone,
} from "./systemd-scope-observations.ts";
import {
  processRecord,
  requireProof,
  runCommand,
  SCOPE_PROGRAM,
  type ScopeProofRig,
  scopeOf,
  servicePid,
  unwrap,
} from "./systemd-scope-rig.ts";

const QUIET_MS = 3000;
type Evidence = Record<string, unknown>;
interface OwnedProcesses {
  readonly pid: number;
  readonly writer: WorkerRecord;
  readonly leaderStart: string;
  readonly writerStart: string;
  readonly holderPid: number;
}

async function launchOwned(
  client: SeatdClient,
  rig: ScopeProofRig,
  evidence: Evidence,
): Promise<OwnedProcesses> {
  requireProof(client.hasCapability("session-identity"), "Daemon lacks session-identity");
  requireProof(client.hasCapability("activity-evidence"), "Daemon lacks activity-evidence");
  unwrap(
    await client.declare({
      seat: rig.seat,
      provider: "/usr/bin/python3",
      extraArgs: [SCOPE_PROGRAM, "--future-arity", "resume", "--future-switch=value"],
      workDir: rig.work,
      env: Object.fromEntries([["SCOPE_PROOF_ROOT", rig.work]]),
    }),
  );
  const { pid } = unwrap(await client.start({ seat: rig.seat }));
  const writer = await readWorker(rig);
  const leaderRecord = await processRecord(pid);
  const workerRecord = await processRecord(writer.pid);
  const leaderScope = await scopeOf(pid);
  requireProof(leaderScope === (await scopeOf(writer.pid)), "Detached writer left its authoritative scope");
  const unit = leaderScope.split("/").at(-1);
  requireProof(unit?.startsWith(`seatd-spawn-${rig.seat}-`) === true, "Leader is not in its own seat scope");
  const holderPid = await servicePid(rig.holderUnit);
  requireProof(
    (await scopeOf(holderPid)) !== leaderScope,
    "Shared holder scope was mistaken for seat ownership",
  );
  evidence.ownership = {
    leader: { pid, ...leaderRecord },
    writer: { ...writer, ...workerRecord },
    ancestry: await assertDetached(pid, writer.pid),
    leaderScope,
    holderPid,
    scopeProperties: await runCommand([
      "systemctl",
      "--user",
      "show",
      unit,
      "--property=ActiveState,ControlGroup,MemoryHigh,MemoryMax,TasksMax,CPUQuotaPerSecUSec",
    ]),
  };
  return { pid, writer, leaderStart: leaderRecord.start, writerStart: workerRecord.start, holderPid };
}

async function bindOwned(
  client: SeatdClient,
  rig: ScopeProofRig,
  context: { readonly owned: OwnedProcesses; readonly evidence: Evidence },
): Promise<void> {
  const { evidence, owned } = context;
  const inspected = await inspectWhen(client, { seat: rig.seat, state: "ambiguous" });
  requireProof(inspected.coverage === "scope", "Inspection did not establish complete scope coverage");
  requireProof(
    inspected.candidates.map((candidate) => candidate.sessionId).join(",") === "chosen-session,first-session",
    "Detached session candidates are incomplete",
  );
  requireProof(
    inspected.candidates.every((candidate) => owned.writer.paths.includes(candidate.path)),
    "Inspection attributed a foreign transcript",
  );
  evidence.inspection = inspected;
  evidence.cliInspection = JSON.parse(await rig.cli(["sessionInspect", rig.seat]));
  const selected = unwrap(
    await client.sessionBind({
      seat: rig.seat,
      sessionId: "chosen-session",
      selection: inspected.selection ?? "",
    }),
  );
  requireProof(
    selected.state === "bound" && selected.sessionId === "chosen-session",
    "Live session binding failed",
  );
  const stale = await client.sessionClear({ seat: rig.seat, selection: inspected.selection ?? "" });
  requireProof(!stale.ok, "A stale selection mutated the binding");
  evidence.binding = selected;
  evidence.staleSelection = stale;
  evidence.boundStatus = await statusWhen(client, {
    seat: rig.seat,
    accepts: (status: StatusResult) =>
      status.lastAssistant.source === "transcript" &&
      status.lastAssistant.text === "chosen-session detached reply",
  });
}

async function proveQuietCpu(client: SeatdClient, rig: ScopeProofRig, evidence: Evidence): Promise<void> {
  await Bun.write(`${rig.work}/cpu-start`, "go");
  evidence.quietChildActivity = await statusWhen(client, {
    seat: rig.seat,
    accepts: (status: StatusResult) => {
      const { activity } = status;
      return (
        activity?.evidence?.coverage === "scope" &&
        activity.evidence.processCount >= 2 &&
        activity.evidence.state === "working" &&
        (activity.evidence.cpuDeltaTicks ?? 0) > 0 &&
        activity.lastOutputAt !== undefined &&
        Date.now() - activity.lastOutputAt >= QUIET_MS
      );
    },
  });
  await Bun.write(`${rig.work}/cpu-stop`, "stop");
}

async function proveAdoption(
  rig: ScopeProofRig,
  context: { readonly owned: OwnedProcesses; readonly evidence: Evidence },
): Promise<SeatdClient> {
  const { owned, evidence } = context;
  const daemonPid = await servicePid(rig.daemonUnit);
  await runCommand(["systemctl", "--user", "restart", rig.daemonUnit]);
  const client = await rig.connect();
  try {
    requireProof((await servicePid(rig.daemonUnit)) !== daemonPid, "Own daemon did not restart");
    requireProof(
      (await servicePid(rig.holderUnit)) === owned.holderPid,
      "Daemon restart replaced the holder",
    );
    requireProof(
      (await processRecord(owned.pid)).start === owned.leaderStart,
      "Daemon restart replaced the seat leader",
    );
    requireProof(
      (await processRecord(owned.writer.pid)).start === owned.writerStart,
      "Daemon restart replaced the detached writer",
    );
    const adopted = unwrap(await client.sessionInspect(rig.seat));
    requireProof(
      adopted.state === "bound" && adopted.coverage === "scope" && adopted.sessionId === "chosen-session",
      "Live binding did not survive adoption with scope coverage",
    );
    evidence.adoption = {
      beforeDaemonPid: daemonPid,
      afterDaemonPid: await servicePid(rig.daemonUnit),
      inspected: adopted,
    };
    const cleared = unwrap(await client.sessionClear({ seat: rig.seat, selection: adopted.selection ?? "" }));
    requireProof(cleared.state === "ambiguous", "Clear did not restore ambiguous runtime discovery");
    evidence.cleared = cleared;
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

async function proveExit(
  client: SeatdClient,
  rig: ScopeProofRig,
  context: { readonly owned: OwnedProcesses; readonly evidence: Evidence },
): Promise<void> {
  const { owned, evidence } = context;
  await Bun.write(`${rig.work}/writer-exit`, "exit");
  await waitForGone(owned.writer.pid);
  // Record sibling /proc visibility. The holder can still prove its own terminal
  // input wait; an unproved wait remains unknown.
  evidence.terminalSyscall = await Bun.file(`/proc/${owned.pid}/syscall`).text().catch(String);
  evidence.terminalWait = await statusWhen(client, {
    seat: rig.seat,
    accepts: (status: StatusResult) =>
      status.activity?.evidence?.coverage === "scope" &&
      status.activity.evidence.processCount === 1 &&
      status.activity.evidence.cpuDeltaTicks === 0 &&
      ["idle", "waiting", "unknown"].includes(status.activity.evidence.state),
  });
  unwrap(await client.write({ seat: rig.seat, bytes: "quit\n" }));
  evidence.exited = await statusWhen(client, {
    seat: rig.seat,
    accepts: (status: StatusResult) =>
      status.process.hasExited &&
      status.process.exitCode === 0 &&
      status.activity?.evidence?.state === "dead",
  });
}

async function exercise(rig: ScopeProofRig, evidence: Evidence): Promise<void> {
  const client = await rig.connect();
  try {
    const owned = await launchOwned(client, rig, evidence);
    await bindOwned(client, rig, { owned, evidence });
    await proveQuietCpu(client, rig, evidence);
    const adopted = await proveAdoption(rig, { owned, evidence });
    try {
      await proveExit(adopted, rig, { owned, evidence });
    } finally {
      adopted.close();
    }
  } finally {
    client.close();
  }
}

export { exercise };
