/** Authenticated program control host multiplexed onto the daemon's Unix socket (`seatd.sock`). */
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { fenceDrainedInPlace, fenced, inventory } from "../adapters/sqlite/drain.sqlite.ts";
import type { LinkCommand } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { authenticate, lifecycleCaller, type OwnerMatch } from "../control/authority.adapter.ts";
import { parse } from "../control/program-request.adapter.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { linkCommand } from "./attachment-selection.ts";
import { programRoster } from "./prebind-inspection.ts";
import { startProgramCoordinators } from "./program-coordinators.ts";
import type { Command } from "./program-router.ts";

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
  options: { readonly role: JsonValue | undefined; readonly matches: OwnerMatch },
): Promise<string> {
  const { matches, role } = options;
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
  const actor = await principal(root, token, { role, matches });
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
  const { lifetimeSignal, taps, children, dispatch, sideCommand } = startProgramCoordinators(store, root, {
    journal,
    resources,
    failed: options.failed,
  });
  resources.use(
    options.bind(async (payload, authenticated, matches) => {
      const request = await authorized(root, payload, { journal, matches });
      lifetimeSignal.throwIfAborted();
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
