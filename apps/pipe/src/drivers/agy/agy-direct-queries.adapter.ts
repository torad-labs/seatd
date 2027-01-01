import type { Command, Dispatch, Observe } from "../../stream/operation.types.ts";
import type { DirectOptions } from "./agy-direct.types.ts";
import { DirectActions } from "./agy-direct-actions.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import { directReport } from "./agy-direct-report.service.ts";

type Query = Extract<
  Command,
  { kind: "stopTask" | "taskOutput" | "settings" | "status" | "usage" | "context" }
>;
class DirectQueries {
  readonly options: DirectOptions;
  identity: { readonly conversation: string; readonly model: string | undefined } | undefined;
  readonly actions: DirectActions;

  constructor(options: DirectOptions) {
    this.options = options;
    this.actions = new DirectActions(options);
  }

  inspect(command: Query, routes: DirectHooks): Dispatch {
    const { identity } = this;
    if (!identity) {
      return "unavailable";
    }
    if (command.kind === "stopTask" && command.target !== identity.conversation) {
      const result = routes.tasks.stopChild(command, routes.children);
      if (result !== undefined) {
        return result;
      }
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
    switch (command.kind) {
      case "taskOutput":
      case "stopTask":
        return this.actions.task(command, identity.conversation);
      default:
        return directReport(command, { ...identity, source: this.options.state.whole });
    }
  }
}

export { DirectQueries };
