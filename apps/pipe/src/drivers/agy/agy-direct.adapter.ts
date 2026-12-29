import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { agyCommand } from "./agy-command.policy.ts";
import { startNativeAgy } from "./agy-connection.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectQueries } from "./agy-direct-queries.adapter.ts";
import { limits } from "./agy-operation-limits.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { messageLineOf } from "./agy-pipe-lines.policy.ts";

/** One owner process. Only the outstanding reply addresses can be correlated on this unnumbered wire. */
class DirectAgy extends DirectQueries implements OperationAdapter {
  readonly finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  bind(observe: Observe): void {
    if (this.routes !== undefined) {
      throw new Error("A direct adapter binds once");
    }
    let ids: (() => string) | undefined;
    if ("capture" in this.options) {
      ids = this.options.uuid;
    }
    this.routes = new DirectHooks(observe, ids);
    this.routes.tasks.witness = (task: string, call: string): boolean =>
      this.actions?.matches(task, call) === true;
  }

  open(command: Extract<Command, { kind: "open" }>, routes: DirectHooks): Dispatch {
    const { id } = command;
    const original = this.options.opening;
    if (
      (command.model !== undefined && original.model !== undefined && command.model !== original.model) ||
      (command.effort !== undefined && original.effort !== undefined && command.effort !== original.effort)
    ) {
      return "scope_mismatch";
    }
    const opening = {
      ...original,
      model: command.model ?? original.model,
      effort: command.effort ?? original.effort,
      folders: [...(original.folders ?? []), ...(command.folders ?? [])],
    };
    if (this.owner !== undefined || this.identity !== undefined) {
      return "busy";
    }
    routes.review = command.review;
    if ("capture" in this.options) {
      const { binary, hookDirectory } = this.options;
      this.options.capture({
        channel: "launch",
        argv: agyCommand(
          { binary, folders: [hookDirectory], hasNativeApproval: true },
          { settings: opening, conversation: opening.conversation },
        ),
      });
      return "isolated";
    }
    const { binary, witness, children } = this.options;
    this.opening = id;
    try {
      const owner = startNativeAgy({
        binary,
        witness,
        children,
        started: {
          conversation: opening.conversation,
          settings: opening,
          onLine: (line: string): void => this.line(line, routes.observe),
        },
        hook: (run: AgyHookRun): void => {
          if (
            run.root !== this.identity?.conversation ||
            (run.process !== undefined && run.process !== owner.program.id)
          ) {
            run.answer({ decision: "deny", reason: "Unknown owner" });
            return;
          }
          routes.take(run);
        },
        onWords: (line: string): void => {
          if (line.includes("closed its input")) {
            this.owner?.program.close();
          }
        },
      });
      this.owner = owner;
      const ended = (): void => this.disconnect();
      owner.program.exited.then(ended, ended);
      return "requested";
    } catch (error: unknown) {
      this.opening = undefined;
      throw error;
    }
  }

  submit(command: Extract<Command, { kind: "submit" | "steer" }>): Dispatch {
    if (this.identity === undefined) {
      return "unavailable";
    }
    if (this.input !== undefined) {
      return "busy";
    }
    const line = messageLineOf({ text: command.parts.join("") });
    if ("capture" in this.options) {
      this.options.capture({ channel: "stdin", line });
      return "isolated";
    }
    if (this.owner === undefined) {
      return "unavailable";
    }
    this.input = command.id;
    this.submittedAt = performance.now();
    if (!this.owner.program.say(line)) {
      this.submittedAt = undefined;
      this.input = undefined;
      this.owner.program.close();
      return "uncertain";
    }
    return "written";
  }
  dispatch(command: Command): Dispatch {
    const { routes } = this;
    if (routes === undefined) {
      return "unavailable";
    }
    switch (command.kind) {
      case "open":
        return this.open(command, routes);
      case "boundary":
        return limits[command.intent];
      case "waiting":
        routes.transfer.notice(command);
        // Acknowledge this notice locally. No queue, echo, wakeup or prompt.
        routes.observe({ kind: "ack", id: command.id, facts: {} });
        return "local";
      case "queueUpdate":
      case "withdraw":
        routes.transfer.invalidate(command.target);
        return "internal_only";
      case "promoteByInterrupt":
        return "no_transport";
      case "close":
        return this.finishInput(command, routes);
      case "version":
      case "stopTask":
      case "taskOutput":
      case "hooks":
      case "settings":
      case "usage":
      case "context":
      case "status":
        return this.inspect(command, routes);
      case "hostReply":
      case "decision":
      case "cancel":
        return routes.answer(command);
      case "defer":
      case "steer":
      case "submit":
        return this.inputCommand(command, routes);
      case "invalid":
        if (command.isInput === true) {
          routes.transfer.invalidate();
        }
        return "invalid";
      case "interrupt":
        if (this.input === undefined || (command.target !== undefined && command.target !== this.input)) {
          return "expired";
        }
        return routes.interrupt(command.id);
      default:
        return "unsupported";
    }
  }

  private inputCommand(
    command: Extract<Command, { kind: "defer" | "steer" | "submit" }>,
    routes: DirectHooks,
  ): Dispatch {
    switch (command.kind) {
      case "defer":
        if (this.input === undefined) {
          return "unsupported";
        }
        return routes.transfer.fragment(command);
      case "steer":
        if (this.input !== undefined) {
          const attempt = routes.transfer.fragment(command);
          if (attempt !== "unsupported") {
            return attempt;
          }
          return routes.steer(command.parts);
        }
        return "unavailable";
      case "submit":
        return this.submit(command);
      default:
        return "unsupported";
    }
  }
  finishInput(command: Extract<Command, { kind: "close" }>, routes: DirectHooks): Dispatch {
    if (!this.identity) {
      return "unavailable";
    }
    if (
      this.input !== undefined ||
      routes.replies.size > 0 ||
      routes.children.size > 0 ||
      routes.opportunity
    ) {
      return "busy";
    }
    if ("capture" in this.options) {
      this.options.capture({
        channel: "eof",
        reason: command.reason,
        conversation: this.identity.conversation,
      });
      return "isolated";
    }
    if (this.owner === undefined || this.owner.program.isOver()) {
      return "unavailable";
    }
    this.owner.program.finishInput();
    this.identity = undefined;
    routes.observe({ kind: "ack", id: command.id, facts: { requested: true } });
    return "local";
  }
  disconnect(): void {
    if (this.opening !== undefined) {
      this.routes?.observe({ kind: "unavailable", id: this.opening, reason: "unavailable" });
      this.opening = undefined;
    }
    if (this.input !== undefined) {
      this.routes?.observe({ kind: "lost", id: this.input });
      this.input = undefined;
    }
    this.identity = undefined;
    this.submittedAt = undefined;
    this.routes?.close();
    this.owner?.hooks.close();
    this.actions?.launches.close();
    this.finished.resolve();
  }

  close(): void {
    this.routes?.close();
    if (this.owner === undefined) {
      this.disconnect();
    } else {
      this.owner.program.close();
    }
  }
}

export { DirectAgy };
