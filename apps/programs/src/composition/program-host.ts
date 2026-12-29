/** Authenticated program control host multiplexed onto the daemon's Unix socket (`seatd.sock`). */
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { fenceDrainedInPlace, fenced, inventory } from "../adapters/sqlite/drain.sqlite.ts";
import type { LinkCommand } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Starter } from "../adapters/sqlite/starters.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  authenticate,
  lifecycleCaller,
  type OwnerMatch,
  type Principal,
} from "../control/authority.adapter.ts";
import { parse } from "../control/program-request.adapter.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { linkCommand } from "./attachment-selection.ts";
import { programRoster } from "./prebind-inspection.ts";
import { startProgramCoordinators } from "./program-coordinators.ts";
import type { Command } from "./program-router.ts";
import { RunStarters, startsRun } from "./run-starters.ts";

type Journal = ReactionStore;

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
  const entry = journal.queries.dispatch(id, operation);
  const request = entry?.cut.request;
  if (!request || Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex") !== requestDigest) {
    throw new Error("Conflicting operation reference");
  }
  return { ...payload, receipt: { ...receipt, request: JSON.parse(JSON.stringify(request)) } };
}

const sides = new Set(["subscribe", "annotate", "deltas", "ack", "revoke", "menu", "select", "decisions"]);
type Authorized = (
  | { side: JsonObject; actor: string }
  | { command: Command; lifecycleOnly?: true }
  | { link: LinkCommand; actor: string }
) & { seat?: Starter; heldBy?: string };

function principal(
  root: string,
  token: string,
  options: { readonly role: JsonValue | undefined; readonly matches: OwnerMatch },
): Promise<Principal> {
  const { matches, role } = options;
  if (role !== undefined && typeof role !== "string") {
    throw new Error("Invalid program role");
  }
  return authenticate(root, { token, ...(role !== undefined && { role }) }, matches);
}

/** The requests a role's token may send without naming its role: it lists, cancels and starts a plain command. */
function isLifecycle(payload: JsonObject): boolean {
  return (
    payload.action === "list" ||
    (payload.action === "cancel" && payload.port === undefined) ||
    (payload.action === "run" && payload.argv !== undefined)
  );
}

/**
 * Who sent a request. A token that is not the host's and names no role is a seat's, or a role's own token sent
 * bare: `lifecycle` then, which gets the lifecycle requests and their short answers and nothing else.
 */
async function callerOf(
  root: string,
  payload: JsonObject & { token: string },
  matches: OwnerMatch,
): Promise<Principal | "lifecycle"> {
  const { token, role } = payload;
  if (role !== undefined || matches.accepts(token) || !isLifecycle(payload)) {
    return principal(root, token, { role, matches });
  }
  const caller = await lifecycleCaller(root, token);
  if (caller.kind === "role") {
    return "lifecycle";
  }
  return caller;
}

function hasToken(payload: JsonValue): payload is JsonObject & { token: string } {
  return isJsonObjectValue(payload) && typeof payload.token === "string";
}

/**
 * The seat a request came from, and the run that started it when it is a program's own. Such a seat's lifecycle
 * requests are answered as they always were. It starts a program, and sends anything on a run it started, as any
 * seat does. The rest is refused with whose run it is (`RunStarters`).
 */
function seatOf(
  caller: Principal,
  payload: JsonObject,
  starters: RunStarters,
): { seat?: Starter; heldBy?: string; lifecycleOnly?: true } {
  if (caller.kind !== "seat") {
    return {};
  }
  const seat = { seat: caller.seat, episode: caller.episode };
  const heldBy = starters.holderOf(caller.seat);
  if (heldBy === undefined) {
    return { seat };
  }
  if (isLifecycle(payload)) {
    return { seat, heldBy, lifecycleOnly: true };
  }
  if (startsRun(payload.action) || starters.isStarter(seat, payload.id)) {
    return { seat, heldBy };
  }
  throw starters.refusal(seat, heldBy, payload);
}

/**
 * What a request may do. The host and a seat act as the host: a seat drives a program root as the host does, and its
 * start names it as the run's starter (`RunStarters`). A role acts as itself, on the side and link requests open to it.
 */
async function authorized(
  root: string,
  payload: JsonValue,
  { journal, matches, starters }: { journal: Journal; matches: OwnerMatch; starters: RunStarters },
): Promise<Authorized> {
  if (!hasToken(payload)) {
    throw new Error("Program command requires host credentials");
  }
  const caller = await callerOf(root, payload, matches);
  if (caller === "lifecycle") {
    return { command: parse(payload), lifecycleOnly: true };
  }
  const link = linkCommand(payload);
  const { token: _token, role: _role, ...side } = payload;
  let actor = "host";
  if (caller.kind === "role") {
    actor = caller.role;
  }
  const seat = seatOf(caller, side, starters);
  if (seat.lifecycleOnly) {
    return { command: parse(payload), ...seat };
  }
  if (typeof side.action === "string" && sides.has(side.action)) {
    return { side, actor, ...seat };
  }
  if (link && (actor === "host" || ["ready", "activate", "trigger", "cancel"].includes(link.action))) {
    return { link, actor, ...seat };
  }
  if (actor !== "host") {
    throw new Error("Program command requires host credentials");
  }
  return { command: parse(expand(journal, payload)), ...seat };
}

/** What `inspect` says of a run seats started or changed: the same, with who started it and what they did. */
function withSeats(starters: RunStarters, command: Command, result: unknown): unknown {
  if (
    command.action !== "inspect" ||
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result)
  ) {
    return result;
  }
  return { ...result, ...starters.of(command.id) };
}

/** What a request acts on: the run it names and the action it asks for. */
function targetOf(request: Authorized): { readonly id?: unknown; readonly action?: unknown } {
  if ("side" in request) {
    return request.side;
  }
  if ("link" in request) {
    return request.link;
  }
  return request.command;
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
  const journal = new ReactionStore(store);
  const starters = new RunStarters(store);
  using resources = new DisposableStack();
  const { lifetimeSignal, taps, children, dispatch, sideCommand } = startProgramCoordinators(store, root, {
    journal,
    resources,
    failed: options.failed,
  });
  const serve = async (request: Authorized): Promise<unknown> => {
    if ("side" in request) {
      return sideCommand(request.side, request.actor);
    }
    if ("link" in request) {
      return children.submit(request.link, request.actor);
    }
    if (request.command.action === "list") {
      return programRoster(store, Boolean(request.lifecycleOnly));
    }
    const result = await starters.run(request, () => dispatch(request.command));
    if (request.lifecycleOnly) {
      return { id: request.command.id, action: request.command.action };
    }
    if (request.command.action === "run") {
      taps.activate(request.command.id);
    }
    return withSeats(starters, request.command, result);
  };
  resources.use(
    options.bind(async (payload, authenticated, matches) => {
      const request = await authorized(root, payload, { journal, matches, starters });
      lifetimeSignal.throwIfAborted();
      authenticated().throwIfAborted();
      const reply = await serve(request);
      starters.acted(request.seat, targetOf(request));
      return reply;
    }),
  );
  return resources.move();
}

export { programHost };
