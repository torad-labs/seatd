import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { verifyBatch, verifyReactions } from "@seatd/workflow/reactions";
import { Choices } from "../adapters/sqlite/choices.sqlite.ts";
import { fenceDrainedInPlace, fenced, inventory } from "../adapters/sqlite/drain.sqlite.ts";
import type { LinkCommand } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { Taps } from "../adapters/sqlite/taps.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { authenticate, type OwnerMatch } from "../control/authority.adapter.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { requireBoundServices, requireFit } from "../control/workflow-frames.policy.ts";
import { withDaemon } from "../run/daemon-connection.adapter.ts";
import { programWakes } from "../run/program-wakes.service.ts";
import { causalInspection } from "./causal-inspection.ts";
import { Attachments, linkCommand } from "./attachments.ts";
import { endpoints } from "./endpoints.ts";
import { Groups } from "./groups.ts";
import { type Command, IDENTIFIER, runOrdinary } from "./programs.ts";

function parse(payload: JsonObject): Command {
  const { action, id } = payload;
  if (action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  if (action === "resetWorkspace" && typeof payload.workspace === "string" && payload.workspace.length > 0) {
    return { action, id: "", workspace: payload.workspace };
  }
  if (typeof id !== "string" || !IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  return selected(payload, id);
}
function selected(payload: JsonObject, id: string): Command {
  const { action } = payload;
  if (action === "abandon" && typeof payload.slotId === "string" && typeof payload.originalRun === "string") {
    return { action, id, slotId: payload.slotId, originalRun: payload.originalRun };
  }
  if (action === "batch" && isJsonObjectValue(payload.objective)) {
    const plan = verifyReactions(payload.plan, JSON.parse(JSON.stringify(payload.objective)));
    requireFit(plan);
    requireBoundServices(plan);
    return { action, id, plan, batch: verifyBatch(plan, payload.batch) };
  }
  if (action === "project" && isJsonObjectValue(payload.projection)) {
    return {
      action,
      id,
      ...(typeof payload.slotId === "string" && { slotId: payload.slotId }),
      projection: JSON.parse(JSON.stringify(payload.projection)),
    };
  }
  if (action === "cursors") {
    return { action, id, ...(typeof payload.slotId === "string" && { slotId: payload.slotId }) };
  }
  if (
    typeof payload.slotId === "string" &&
    typeof action === "string" &&
    ["withdraw", "observe", "show", "replay", "project", "cursors"].includes(action)
  ) {
    return { ...follow(id, payload), slotId: payload.slotId };
  }
  if (action === "run") {
    return admission(id, payload);
  }
  return follow(id, payload);
}
function admission(id: string, payload: JsonObject): Command {
  const objective = payload.objective === undefined && isJsonObjectValue(payload.plan)
    ? payload.plan.objective : payload.objective;
  const subject = payload.subject === undefined ? "" : payload.subject;
  if (!isJsonObjectValue(objective) || typeof subject !== "string") {
    throw new Error("Expected a program, launch objective and subject");
  }
  const plan = verifyReactions(payload.plan, JSON.parse(JSON.stringify(objective)));
  requireFit(plan);
  requireBoundServices(plan);
  return { action: "run", id, plan, subject };
}
function parseAwakeableOrKeyed(id: string, payload: JsonObject): Command | undefined {
  const { action } = payload;
  if (
    action === "awakeable" &&
    typeof payload.awakeableId === "string" &&
    isJsonObjectValue(payload.payload)
  ) {
    return {
      action: "awakeable",
      id,
      awakeable: {
        awakeableId: payload.awakeableId,
        payload: JSON.parse(JSON.stringify(payload.payload)),
        ...(typeof payload.callbackToken === "string" && { callbackToken: payload.callbackToken }),
      },
    };
  }
  if (
    action === "keyed" &&
    typeof payload.scope === "string" &&
    typeof payload.key === "string" &&
    typeof payload.event === "string" &&
    isJsonObjectValue(payload.payload)
  ) {
    return {
      action: "keyed",
      id,
      keyed: {
        scope: payload.scope,
        key: payload.key,
        event: payload.event,
        payload: JSON.parse(JSON.stringify(payload.payload)),
      },
    };
  }
  return undefined;
}
function follow(id: string, payload: JsonObject): Command {
  const { action } = payload;
  if (action === "observe" && isJsonObjectValue(payload.observation)) {
    return { action, id, observation: JSON.parse(JSON.stringify(payload.observation)) };
  }
  if ((action === "answer" || action === "recover") && isJsonObjectValue(payload.receipt)) {
    return { action, id, receipt: JSON.parse(JSON.stringify(payload.receipt)) };
  }
  if (action === "recover" && payload.receipt === undefined) {
    return { action, id };
  }
  const structured = parseAwakeableOrKeyed(id, payload);
  if (structured !== undefined) {
    return structured;
  }
  if (
    action === "withdraw" ||
    action === "show" ||
    action === "inspect" ||
    action === "cancel" ||
    action === "archive" ||
    action === "replay"
  ) {
    return { action, id };
  }
  throw new Error("Unsupported program request");
}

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
  | { command: Command }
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
  const link = linkCommand(payload);
  const { token: _token, role: _role, ...side } = payload;
  const actor = await principal(root, token, role, matches);
  if (typeof side.action === "string" && sides.has(side.action)) {
    return { side, actor };
  }
  if (link && (actor === "host" || ["ready", "activate", "trigger"].includes(link.action))) {
    return { link, actor };
  }
  if (actor !== "host") {
    throw new Error("Program command requires host credentials");
  }
  return { command: parse(expand(journal, payload)) };
}

function auxiliary(
  store: WorkflowStore,
  managed: ReturnType<typeof endpoints>,
): (payload: JsonObject, actor: string) => unknown {
  const choices = new Choices(store);
  const taps = new Taps(store);
  return function sideCommand(payload: JsonObject, actor: string): unknown {
    if (payload.action === "decisions" && actor === "host" && typeof payload.id === "string") {
      return choices.inspect(payload.id);
    }
    if (payload.action !== "menu" && payload.action !== "select") {
      return taps.submit(payload, actor);
    }
    const { reply, resume } = choices.submit(payload, actor);
    if (resume !== undefined) {
      managed.wake(resume);
    }
    return reply;
  };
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
  const changed = programWakes(journal, options.failed, {
    resources,
    onReady: (run: string): void => wakeRun?.(run),
  });
  const lifetime = new AbortController();
  const managed = endpoints(store, root, { signal: lifetime.signal, changed, failed: options.failed });
  wakeRun = (run: string): void => managed.wake(run);
  const children = new Attachments(store, managed, { signal: lifetime.signal, failed: options.failed });
  children.restore();
  const groups = new Groups(store, managed, lifetime.signal);
  async function dispatch(command: Command): Promise<unknown> {
    if (command.action === "inspect") {
      const inspection = causalInspection(store, command.id);
      if (inspection !== null) {
        return inspection;
      }
      return withDaemon(root, async (client) => {
        const status = await client.status(command.id);
        if (!status.ok) {
          throw new Error(status.error.reason);
        }
        return { id: command.id, kind: "terminal", ...status.value };
      });
    }
    const guarded = children.guard(command);
    if (guarded !== undefined) {
      return await guarded;
    }
    const group = groups.submit(command);
    if (group !== undefined) {
      return await group;
    }
    if (command.projection) {
      return journal.project(command.id, command.projection.consumer, command.projection.through);
    }
    if (command.action === "cursors") {
      return journal.cursors(command.id);
    }
    return (await managed.submit(command)) ?? (await runOrdinary(store, journal, changed, command));
  }
  const sideCommand = auxiliary(store, managed);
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
      return dispatch(request.command);
    }),
  );
  resources.defer(() => lifetime.abort());
  return resources.move();
}

export { programHost };
