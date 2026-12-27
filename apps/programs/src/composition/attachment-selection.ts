import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, LinkCommand, Links } from "../adapters/sqlite/links.sqlite.ts";

const OPERATIONS = new Set(["attach", "prepare", "ready", "barrier", "activate", "trigger", "links"]);

function linkCommand(payload: JsonObject): LinkCommand | undefined {
  const { action, id } = payload;
  if (
    typeof action !== "string" ||
    !(OPERATIONS.has(action) || (action === "cancel" && payload.port !== undefined))
  ) {
    return;
  }
  if (typeof id !== "string") {
    throw new Error("Missing parent identity");
  }
  const { port, trigger, revision, epoch, child } = payload;
  return JSON.parse(JSON.stringify({ id, action, port, trigger, revision, epoch, child }));
}

function summary(
  link: Link,
): Pick<Link, "id" | "child" | "trigger" | "epoch" | "state" | "port" | "digest" | "result"> {
  const { id, child, trigger, epoch, state, port, digest } = link;
  return { id, child, trigger, epoch, state, port, digest, ...(link.result && { result: link.result }) };
}

function listAttachments(links: Links, rows: Endpoints, id: string): unknown[] {
  return links.list(id).map((entry) => {
    const description = summary(entry);
    if (entry.state === "returned" && entry.plan.endpoint?.confinement) {
      return { ...description, artifact: rows.broker.artifact(entry.child) };
    }
    return description;
  });
}

function cancellationTarget(links: Links, command: LinkCommand, actor: string): Link {
  const { id, port } = command;
  const selected = links.list(id).find((entry) => entry.port === port && entry.trigger === command.trigger);
  if (!selected || selected.epoch !== command.epoch || (actor !== "host" && actor !== selected.owner)) {
    throw new Error("Missing or stale child cancellation authority");
  }
  return selected;
}

export { cancellationTarget, linkCommand, listAttachments, summary };
