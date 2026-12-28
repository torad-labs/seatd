/**
 * Authenticated program control host multiplexed onto the daemon's Unix socket (`seatd.sock`).
 *
 * Authenticates host and delegated role tokens on each frame and dispatches requests to
 * `runCoordinator` (managed runs), `BatchRunner` (batches), `Attachments` (child links),
 * `Choices` (policy menus) and `Taps` (read-only observer streams and annotations).
 */
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Choices } from "../adapters/sqlite/choices.sqlite.ts";
import { fenceDrainedInPlace, fenced, inventory } from "../adapters/sqlite/drain.sqlite.ts";
import type { LinkCommand } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { Taps } from "../adapters/sqlite/taps.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { authenticate, lifecycleCaller, type OwnerMatch } from "../control/authority.adapter.ts";
import { parse } from "../control/program-request.adapter.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { withDaemon } from "../run/daemon-connection.adapter.ts";
import { programWakes } from "../run/program-wakes.service.ts";
import { linkCommand } from "./attachment-selection.ts";
import { Attachments } from "./attachments.ts";
import { BatchRunner } from "./batch-runner.ts";
import { causalInspection } from "./causal-inspection.ts";
import { programRoster } from "./prebind-inspection.ts";
import { type Command, runOrdinary } from "./program-router.ts";
import { runCoordinator } from "./run-coordinator.ts";

type Journal = ReturnType<typeof reactions>;
function expand(journal: Journal, payload: JsonObject): JsonObject {
  if (payload.requestDigest === undefined) {
    return payload;
  }
  const { id, operation, receipt, requestDigest } = payload;
  if (
    typeof id !== "string" ||
    typeof operation !== "string" ||
    !isJsonObjectValue(receipt) ||
    receipt.request !== undefined
  ) {
    throw new Error("Invalid operation reference");
  }
  const entry = journal
    .history(id)
    .entries.find((row) => row.input.kind === "dispatch" && row.cut.request?.operation === operation);
  const request = entry?.cut.request;
  if (!request || Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex") !== requestDigest) {
    throw new Error("Conflicting operation reference");
  }
  return { ...payload, receipt: { ...receipt, request: JSON.parse(JSON.stringify(request)) } };
}
const sides = new Set(["subscribe", "annotate", "deltas", "ack", "revoke", "menu", "select", "decisions"]);
type Authorized =
  | { side: JsonObject; actor: string }
  | { command: Command; lifecycleOnly?: true }
  | { link: LinkCommand; actor: string };
async function principal(
  root: string,
  token: string,
  role: JsonValue | undefined,
  matches: OwnerMatch,
): Promise<string> {
  if (role !== undefined && typeof role !== "string") {
    throw new Error("Invalid program role");
  }
  const actor = await authenticate(root, { token, ...(role !== undefined && { role }) }, matches);
  if (actor.kind === "role") {
    return actor.role;
  }
  if (actor.kind !== "host") {
    throw new Error("Only the host may drive this program root");
  }
  return "host";
}
async function authorized(
  root: string,
  payload: JsonValue,
  { journal, matches }: { journal: Journal; matches: OwnerMatch },
): Promise<Authorized> {
  if (!isJsonObjectValue(payload) || typeof payload.token !== "string") {
    throw new Error("Program command requires host credentials");
  }
  const { token, role } = payload;
  if (
    role === undefined &&
    !matches.accepts(token) &&
    (payload.action === "list" ||
      (payload.action === "cancel" && payload.port === undefined) ||
      (payload.action === "run" && payload.argv !== undefined))
  ) {
    await lifecycleCaller(root, token);
    return { command: parse(payload), lifecycleOnly: true };
  }
  const link = linkCommand(payload);
  const { token: _token, role: _role, ...side } = payload;
  const actor = await principal(root, token, role, matches);
  if (typeof side.action === "string" && sides.has(side.action)) {
    return { side, actor };
  }
  if (link && (actor === "host" || ["ready", "activate", "trigger", "cancel"].includes(link.action))) {
    return { link, actor };
  }
  if (actor !== "host") {
    throw new Error("Program command requires host credentials");
  }
  return { command: parse(expand(journal, payload)) };
}

function resolveSlotTarget(batches: Batches, payload: JsonObject): JsonObject {
  if (typeof payload.slotId !== "string" || typeof payload.id !== "string") {
    return payload;
  }
  const group = batches.read(payload.id);
  if (!group) {
    throw new Error("Unknown batch");
  }
  const slot = group.slots.find((candidate) => candidate.id === payload.slotId);
  if (!slot) {
    throw new Error("Missing batch slotId");
  }
  const { slotId: _slotId, ...rest } = payload;
  const { selection } = payload;
  if (isJsonObjectValue(selection) && selection.run === payload.id) {
    return { ...rest, id: slot.run, selection: { ...selection, run: slot.run } };
  }
  return { ...rest, id: slot.run };
}

function auxiliary(
  store: WorkflowStore,
  wake: (run: string) => void,
  taps: Taps,
): (payload: JsonObject, actor: string) => unknown {
  const choices = new Choices(store);
  const batches = new Batches(store);
  return function sideCommand(rawPayload: JsonObject, actor: string): unknown {
    const payload = resolveSlotTarget(batches, rawPayload);
    if (payload.action === "decisions" && actor === "host" && typeof payload.id === "string") {
      return choices.inspect(payload.id);
    }
    if (payload.action !== "menu" && payload.action !== "select") {
      return taps.submit(payload, actor);
    }
    const { reply, resume } = choices.submit(payload, actor);
    if (resume !== undefined) {
      wake(resume);
    }
    return reply;
  };
}
async function inspect(id: string, store: WorkflowStore, { root }: { root: string }): Promise<unknown> {
  const inspection = causalInspection(store, id);
  if (inspection !== null) {
    return inspection;
  }
  return await withDaemon(root, async (client) => {
    const status = await client.status(id);
    if (!status.ok) {
      throw new Error(status.error.reason);
    }
    return { ...status.value, id, kind: "terminal", seatKind: status.value.kind };
  });
}
function priorCallback(journal: Journal, command: Command): unknown {
  if (command.awakeable) {
    const { callbackToken, awakeableId, payload } = command.awakeable;
    const prior = journal.priorWake(command.id, callbackToken ?? awakeableId, payload);
    if (prior) {
      return { cut: prior };
    }
  }
  return null;
}
function observationResult(journal: Journal, command: Command, result: unknown): unknown {
  if (command.observation) {
    const { proofRevision } = journal.cursors(command.id);
    if (proofRevision) {
      return { ...journal.read(command.id), proofRevision };
    }
  }
  return result;
}
function dispatcher(
  store: WorkflowStore,
  root: string,
  {
    journal,
    children,
    groups,
    managed,
    changed,
  }: {
    journal: Journal;
    children: Attachments;
    groups: BatchRunner;
    managed: ReturnType<typeof runCoordinator>;
    changed(run: string): void;
  },
): (command: Command) => Promise<unknown> {
  async function dispatch(command: Command): Promise<unknown> {
    if (command.action === "inspect") {
      return inspect(command.id, store, { root });
    }
    const prior = priorCallback(journal, command);
    if (prior !== null) {
      return prior;
    }
    const handled = children.guard(command) ?? groups.submit(command);
    if (handled !== undefined) {
      return await handled;
    }
    if (command.projection) {
      return journal.project(command.id, command.projection.consumer, command.projection.through);
    }
    if (command.action === "cursors") {
      return journal.cursors(command.id);
    }
    const result = (await managed.submit(command)) ?? (await runOrdinary(store, journal, changed, command));
    return observationResult(journal, command, result);
  }
  return dispatch;
}
function ensureFencedHost(store: WorkflowStore): void {
  if (!fenced(store.db)) {
    fenceDrainedInPlace(store);
  }
  if (inventory(store).blockers.length > 0) {
    throw new Error("Drain the graph before starting a program writer");
  }
}

/** This host and the graph coordinator are mutually exclusive under the same writer lease. */
function programHost(
  store: WorkflowStore,
  root: string,
  options: { failed(error: unknown): void; bind(respond: Respond): Disposable },
): Disposable {
  ensureFencedHost(store);
  const journal = reactions(store);
  using resources = new DisposableStack();
  let wakeRun: ((id: string) => void) | undefined;
  const taps = new Taps(store);
  for (const id of journal.list()) {
    taps.activate(id);
  }
  const notify = programWakes(journal, options.failed, {
    resources,
    onReady: (run: string): void => wakeRun?.(run),
  });
  const changed = (id: string): void => {
    taps.activate(id);
    notify(id);
  };
  const lifetime = new AbortController();
  resources.defer(() => lifetime.abort());
  const managed = runCoordinator(store, root, { signal: lifetime.signal, changed, failed: options.failed });
  const groups = new BatchRunner(store, managed, lifetime.signal);
  wakeRun = (run: string): void => {
    if (run.startsWith("batch:")) {
      groups.wakeSlot(run);
      return;
    }
    managed.wake(run);
  };
  const children = new Attachments(store, managed, {
    signal: lifetime.signal,
    failed: options.failed,
    groups,
  });
  children.restore();
  const dispatch = dispatcher(store, root, { journal, children, groups, managed, changed });
  const sideCommand = auxiliary(store, wakeRun, taps);
  resources.use(
    options.bind(async (payload, authenticated, matches) => {
      const request = await authorized(root, payload, { journal, matches });
      lifetime.signal.throwIfAborted();
      authenticated().throwIfAborted();
      if ("side" in request) {
        return sideCommand(request.side, request.actor);
      }
      if ("link" in request) {
        return children.submit(request.link, request.actor);
      }
      if (request.command.action === "list") {
        return programRoster(store, Boolean(request.lifecycleOnly));
      }
      const result = await dispatch(request.command);
      if (request.lifecycleOnly) {
        return { id: request.command.id, action: request.command.action };
      }
      if (request.command.action === "run") {
        taps.activate(request.command.id);
      }
      return result;
    }),
  );
  return resources.move();
}

export { programHost };
