import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { ChildWire } from "./agy-direct-child.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { openOwner } from "./agy-direct-launch.adapter.ts";
import { DirectOutput } from "./agy-direct-output.adapter.ts";
import { submit } from "./agy-direct-send.adapter.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import { limits } from "./agy-operation-limits.policy.ts";

/** One owner process. Only the outstanding reply addresses can be correlated on this unnumbered wire. */
class DirectAgy extends DirectOutput implements OperationAdapter {
  readonly tools = new DirectTools();
  readonly childWire = new ChildWire();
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
    return openOwner(this, command, routes);
  }
  submit(command: Extract<Command, { kind: "submit" | "steer" | "defer" }>): Dispatch {
    return submit(this, command);
  }
  reviewPending: { id: string; isWithdrawn: boolean } | undefined;

  private withdraw(command: Extract<Command, { kind: "withdraw" }>, routes: DirectHooks): Dispatch {
    const { id, target } = command;
    if (command.task !== undefined) {
      return "scope_mismatch";
    }
    // This is the existing, cancellable UserPromptSubmit handoff. Do not
    // extend its lifetime to wait for a possible click or retain its body.
    const pending = this.reviewPending;
    if (pending?.id === target && !pending.isWithdrawn) {
      pending.isWithdrawn = true;
      routes.withdrawReview();
      this.inFlightInputs.delete(target);
      if (this.input === target) {
        this.input = undefined;
        this.submittedAt = undefined;
      }
      routes.observe({ kind: "withdrawal", id, target, disposition: "before_dispatch" });
      return "local";
    }
    if (this.input === target || this.inFlightInputs.has(target)) {
      // AGY print accepts user records, with no mutable message handle.
      // A false answer neither claims AGY refused nor authorizes a replay.
      let selectedValue: "already_read" | "handoff_started";
      if (this.reading === target) {
        selectedValue = "already_read";
      } else {
        selectedValue = "handoff_started";
      }
      routes.observe({
        kind: "withdrawal",
        id,
        target,
        disposition: selectedValue,
      });
      return "local";
    }
    return "internal_only";
  }
  sending: Promise<void> | undefined;
  writable(command: Command): Promise<void> | undefined {
    // Decisions and interrupts address live hooks. They never use process stdin.
    if (
      command.kind === "close" ||
      command.kind === "submit" ||
      command.kind === "defer" ||
      (command.kind === "steer" && !(this.input !== undefined))
    ) {
      return this.sending;
    }
    return undefined;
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
      case "selectModel":
        // The print owner has no live selector. Never convert this control to chat.
        return "launch_only";

      case "replaceTools":
        return this.replace(command, routes);
      case "waiting":
        return DirectAgy.waiting(command, routes);
      case "withdraw":
        return this.withdraw(command, routes);
      case "queueUpdate":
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
        return this.inspect(command, routes, this.owner?.program.isOver() === false);
      case "hostReply":
      case "decision":
      case "cancel":
        return this.tools.answer(command) ?? routes.answer(command);
      case "defer":
      case "steer":
      case "submit":
        return this.inputCommand(command, routes);
      case "invalid":
        return "invalid";
      case "interrupt":
        return this.interrupt(command, routes);
      default:
        return "unsupported";
    }
  }
  private replace(command: Extract<Command, { kind: "replaceTools" }>, routes: DirectHooks): Dispatch {
    if (!this.identity) {
      return "unavailable";
    }
    if ("capture" in this.options) {
      this.options.capture({ channel: "registration", names: command.names, manifests: {} });
      return "isolated";
    }
    return this.tools.replace(command.id, routes.observe, {
      names: command.names,
      external: command.external,
      errors: command.errors,
    });
  }
  private static waiting(command: Extract<Command, { kind: "waiting" }>, routes: DirectHooks): "local" {
    // Acknowledge this notice locally. No queue, echo, wakeup or prompt.
    routes.observe({
      kind: "ack",
      id: command.id,
      facts: { [wireNames.seatdSource]: "seatd", [wireNames.noticeOnly]: true },
    });
    return "local";
  }
  private interrupt(command: Extract<Command, { kind: "interrupt" }>, routes: DirectHooks): Dispatch {
    if (this.input === undefined || (command.target !== undefined && command.target !== this.input)) {
      return "expired";
    }
    const omitted: string[] = [];
    if (command.shouldCancelQueued === true) {
      omitted.push("cancel_queued");
    }
    if (command.shouldCancelLoopWakeups === true) {
      omitted.push("cancel_loop_wakeups");
    }
    return routes.interrupt(command.id, this.address?.root, omitted);
  }
  private inputCommand(
    command: Extract<Command, { kind: "defer" | "steer" | "submit" }>,
    routes: DirectHooks,
  ): Dispatch {
    switch (command.kind) {
      case "defer":
        // Print accepts one next message per record. A waiting notice gives
        // us neither the contents nor ownership of any other Desktop message.
        if (command.priority === "next") {
          return this.submit(command);
        }
        return "unsupported";
      case "steer":
        if (this.input === undefined) {
          return this.submit(command);
        }
        return routes.steer(command.parts);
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
    // EOF is an owner request, not evidence that the outstanding turn ended.
    this.owner.program.finishInput();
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
    for (const id of this.inFlightInputs.keys()) {
      this.routes?.observe({ kind: "lost", id });
    }
    this.inFlightInputs.clear();
    this.identity = undefined;
    this.reading = undefined;
    this.address = undefined;
    this.reviewPending = undefined;
    this.sending = undefined;
    this.submittedAt = undefined;
    this.tools.close();
    this.childWire.cursors.clear();
    this.routes?.close();
    this.owner?.hooks.close();
    this.actions?.launches.close();
    this.finished.resolve();
  }

  close(): void {
    this.tools.close();
    this.childWire.cursors.clear();
    this.routes?.close();
    if (this.owner === undefined) {
      this.disconnect();
    } else {
      this.owner.program.close();
    }
  }
}

export { DirectAgy };
