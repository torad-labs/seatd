import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { verifyReactions } from "@seatd/workflow/reactions";
import { inventory } from "../adapters/sqlite/drain.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { authenticate } from "../control/authority.adapter.ts";
import { serve } from "../control/socket.adapter.ts";
import { requireFit } from "../control/workflow-frames.policy.ts";
import { programWakes } from "../run/program-wakes.service.ts";
import { type Command, execute } from "./programs.ts";

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/u;

function parse(payload: JsonObject): Command {
  const { action, id } = payload;
  if (action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  if (typeof id !== "string" || !IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  if (action === "run") {
    return admission(id, payload);
  }
  return follow(id, payload);
}
function admission(id: string, payload: JsonObject): Command {
  if (!isJsonObjectValue(payload.objective) || typeof payload.subject !== "string") {
    throw new Error("Expected a program, launch objective and subject");
  }
  const plan = verifyReactions(payload.plan, JSON.parse(JSON.stringify(payload.objective)));
  requireFit(plan);
  return { action: "run", id, plan, subject: payload.subject };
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
  if (action === "show" || action === "cancel" || action === "archive" || action === "replay") {
    return { action, id };
  }
  throw new Error("Unsupported program request");
}

async function authorized(root: string, payload: JsonValue): Promise<Command> {
  if (!isJsonObjectValue(payload) || typeof payload.token !== "string" || payload.role !== undefined) {
    throw new Error("Program command requires host credentials");
  }
  const actor = await authenticate(root, { token: payload.token });
  if (actor.kind !== "host") {
    throw new Error("Only the host may drive this program root");
  }
  return parse(payload);
}

/** This host and the graph coordinator are mutually exclusive under the same writer lease. */
function programHost(
  store: WorkflowStore,
  root: string,
  options: { failed(error: unknown): void },
): Disposable {
  if (inventory(store).blockers.length > 0) {
    throw new Error("Drain the graph before starting a program writer");
  }
  const journal = reactions(store);
  using resources = new DisposableStack();
  const changed = programWakes(journal, options.failed, { resources });
  const lifetime = new AbortController();
  resources.use(
    serve(`${root}/workflows.sock`, async (payload, authenticated) => {
      const command = await authorized(root, payload);
      lifetime.signal.throwIfAborted();
      authenticated().throwIfAborted();
      const result = await execute(store, command);
      if (command.id && command.action !== "archive") {
        changed(command.id);
      }
      return result;
    }),
  );
  resources.defer(() => lifetime.abort());
  return resources.move();
}

export { programHost };
