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
    if (command.kind === "stopTask") {
      const phase = routes.tasks.stopChild(command);
      if (phase !== undefined) {
        return phase;
      }
    }
    const deliver = (response: Parameters<Observe>[0]): void => {
      if (this.identity === undefined) {
        return;
      }
      if (command.kind === "stopTask" && response.kind === "ack" && response.facts.stopped === true) {
        routes.tasks.stoppedCommand(command.target);
      }
      routes.observe(response);
    };
    const failure = (): void => {
      deliver({ kind: "unavailable", id: command.id, reason: "io_error" });
    };
    this.resolveQuery(command, identity).then(deliver, failure);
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
