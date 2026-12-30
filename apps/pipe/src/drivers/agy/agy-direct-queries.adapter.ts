import type { Command, Dispatch, Observe } from "../../stream/operation.types.ts";
import type { DirectOptions, IsolatedBoundary } from "./agy-direct.types.ts";
import { DirectActions, directHookListing } from "./agy-direct-actions.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import { directReport } from "./agy-direct-report.service.ts";

type Query = Extract<
  Command,
  { kind: "version" | "stopTask" | "taskOutput" | "hooks" | "settings" | "status" | "usage" | "context" }
>;
class DirectQueries {
  readonly options: DirectOptions | IsolatedBoundary;
  identity: { readonly conversation: string; readonly model: string | undefined } | undefined;
  readonly actions: DirectActions | undefined;

  constructor(options: DirectOptions | IsolatedBoundary) {
    this.options = options;
    if (!("capture" in options)) {
      this.actions = new DirectActions(options);
    }
  }

  inspect(command: Query, routes: DirectHooks, connected = false): Dispatch {
    const { identity } = this;
    if (!identity) {
      return "unavailable";
    }
    if (command.kind === "stopTask" && command.target !== identity.conversation) {
      const result = routes.tasks.stopChild(command, routes.children, routes.replies);
      if (result !== undefined) {
        return result;
      }
    }
    if (command.kind === "status") {
      routes.observe({
        kind: "status",
        id: command.id,
        facts: { connected },
      });
      return "local";
    }
    const deliver = (response: Parameters<Observe>[0]): void => {
      if (this.identity === identity) {
        if (command.kind === "stopTask") {
          if (!addresses || routes.tasks.stopping.get(command.target) !== addresses) {
            return;
          }
          routes.tasks.settleShell(
            command.target,
            response.kind === "ack" && response.facts.stopped === true,
          );
          for (const id of addresses) {
            routes.observe({ ...response, id });
          }
          return;
        }
        routes.observe(response);
      }
    };
    if (command.kind === "hooks") {
      routes.observe(directHookListing(command.id));
      return "local";
    }
    if ("capture" in this.options) {
      return isolatedQuery(command, identity.conversation, this.options);
    }
    if (command.kind === "stopTask" && !routes.tasks.beginStop(command.target, command.id)) {
      return "requested";
    }
    let addresses: Set<string> | undefined;
    if (command.kind === "stopTask") {
      addresses = routes.tasks.stopping.get(command.target);
    } else {
      addresses = undefined;
    }
    const pending = this.resolveQuery(command, identity);
    const failure = (): void => {
      deliver({ kind: "unavailable", id: command.id, reason: "io_error" });
    };
    pending.then(deliver, failure);
    return "requested";
  }
  resolveQuery(
    command: Query,
    identity: { readonly conversation: string; readonly model: string | undefined },
  ): Promise<Parameters<Observe>[0]> {
    if (!this.actions || "capture" in this.options) {
      throw new Error("No native I/O configured");
    }
    switch (command.kind) {
      case "taskOutput":
      case "stopTask":
        return this.actions.task(command, identity.conversation);
      case "version":
        return this.actions.version(command.id);
      case "hooks":
        return Promise.resolve(directHookListing(command.id));
      default:
        return directReport(command, { ...identity, source: this.options.state.whole });
    }
  }
}

function isolatedQuery(
  command: Exclude<Query, { kind: "hooks" | "status" }>,
  conversation: string,
  options: IsolatedBoundary,
): "isolated" {
  if (command.kind === "version") {
    options.capture({ channel: "version", argv: [options.binary, "--version"] });
  } else if (command.kind === "taskOutput" || command.kind === "stopTask") {
    options.capture({
      channel: "taskWitness",
      conversation,
      operation: command.kind,
      target: command.target,
    });
  } else {
    options.capture({
      channel: "transcript",
      conversation,
      operation: command.kind,
    });
  }
  return "isolated";
}

export { DirectQueries };
