import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { Registration } from "./managed.port.ts";
import { retire } from "./managed-launch.service.ts";
import { liveEpisode } from "./managed-observation.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

// Older launchers acknowledge queue abandonment even when the input has already
// entered a turn. A fresh drain, outside the now-cancelled work, must account for
// the live interaction as well. Raw capture has no turn driver: the receiver's
// cancellation fence covers its input queue, and unresolved writes force retirement.
async function handover(deps: ManagedDeps, record: Registration, cancel: PipeAction): Promise<boolean> {
  if (record.request.template.adapter === "raw") {
    return true;
  }
  const { workId: _work, ...control } = cancel;
  const id = `daemon:handover:${deps.io.ids.uuid()}`;
  const action = { ...control, kind: "drain", id };
  let receipt = await deps.io.exchange(record, { action });
  // Admission returns the original receipt. The synchronous drain's result is
  // committed by the receiver before it answers the following lookup.
  if (receipt?.outcome === "accepted") {
    receipt = await deps.io.exchange(record, { lookup: { sender: action.sender, id } });
  }
  return (
    receipt?.generation === cancel.expectedGeneration &&
    receipt?.outcome === "applied" &&
    receipt.drain?.transport === true &&
    receipt.drain.settlement &&
    receipt.drain.handover
  );
}

async function abandon(deps: ManagedDeps, record: Registration, work: string): Promise<boolean> {
  const { generation, child } = record.receipt;
  if (!liveEpisode(deps, record) || generation === undefined || child === undefined) {
    return false;
  }
  const action: PipeAction = {
    sender: record.seat,
    source: record.source,
    expectedGeneration: generation,
    expectedChild: child,
    class: "control",
    kind: "cancel_work",
    payload: {},
    workId: work,
    id: `daemon:cancel:${work}`,
  };
  const receipt = await deps.io.exchange(record, { action });
  return (
    receipt?.generation === generation &&
    receipt.outcome === "applied" &&
    receipt.cancellation?.workId === work &&
    receipt.cancellation.disposition === "abandoned" &&
    (await handover(deps, record, action))
  );
}

async function cancelInput(
  deps: ManagedDeps,
  store: TaskStore,
  record: Registration,
  work: string,
): Promise<boolean> {
  const pending = { ...record, cancelling: work, canReuse: false };
  store.saveLaunch(pending);
  let isSafe = false;
  try {
    isSafe = await abandon(deps, pending, work);
  } catch (error) {
    deps.io.logger.warn("managed cancellation unconfirmed; retiring", {
      seat: record.seat,
      kind: typeof error,
    });
  }
  const current = store.launch(record.request.launchKey);
  if (current?.cancelling !== work) {
    return false;
  }
  if (
    isSafe &&
    current.receipt.status === "ready" &&
    current.receipt.episode === record.receipt.episode &&
    current.receipt.generation === record.receipt.generation &&
    current.lastAdmission === record.lastAdmission
  ) {
    return true;
  }
  await retire(deps, store, current);
  return false;
}

export { cancelInput };
