import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { AgyOpening } from "../../acp/agy-connection.types.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.types.ts";
import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import { startNativeAgy } from "./agy-connection.adapter.ts";
import { DirectActions, directHookListing } from "./agy-direct-actions.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { directReport } from "./agy-direct-report.service.ts";
import { limits } from "./agy-operation-limits.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { messageLineOf } from "./agy-pipe-lines.policy.ts";
import { agyCommand } from "./agy-process.adapter.ts";

type BoundaryRead =
  | { readonly channel: "eof"; readonly reason: string; readonly conversation: string }
  | { readonly channel: "launch"; readonly argv: readonly string[] }
  | { readonly channel: "stdin"; readonly line: string }
  | { readonly channel: "version"; readonly argv: readonly string[] }
  | {
      readonly channel: "transcript" | "taskWitness";
      readonly conversation: string;
      readonly operation: string;
      readonly target?: string;
    };

interface IsolatedBoundary {
  readonly opening: AgyOpening;
  readonly binary: string;
  readonly hookDirectory: string;
  readonly uuid: () => string;
  capture(effect: BoundaryRead): void;
}

interface DirectOptions {
  readonly state: AgyState;
  log(line: string): void;
  readonly binary: string;
  readonly children: AgyChildren;
  readonly witness: LaunchWitness;
  readonly opening: AgyOpening;
}

/** One owner process. Only the outstanding reply addresses can be correlated on this unnumbered wire. */
class DirectAgy implements OperationAdapter {
  readonly actions: DirectActions | undefined;
  readonly options: DirectOptions | IsolatedBoundary;
  readonly finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  owner: ReturnType<typeof startNativeAgy> | undefined;
  routes: DirectHooks | undefined;
  opening: string | undefined;
  input: string | undefined;
  submittedAt: number | undefined;
  identity: { readonly conversation: string; readonly model: string | undefined } | undefined;

  constructor(options: DirectOptions | IsolatedBoundary) {
    this.options = options;
    this.actions = "capture" in options ? undefined : new DirectActions(options);
  }

  bind(observe: Observe): void {
    if (this.routes !== undefined) {
      throw new Error("A direct adapter binds once");
    }
    this.routes = new DirectHooks(observe, "capture" in this.options ? this.options.uuid : undefined);
  }

  open(command: Extract<Command, { kind: "open" }>, routes: DirectHooks): Dispatch {
    const { id } = command;
    const original = this.options.opening;
    if (
      (command.model && original.model && command.model !== original.model) ||
      (command.effort && original.effort && command.effort !== original.effort)
    )
      return "scope_mismatch";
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
    if (!this.owner) return "unavailable";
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
        // Acknowledge this notice locally. No queue, echo, wakeup or prompt.
        routes.observe({ kind: "ack", id: command.id, facts: {} });
        return "local";
      case "queueUpdate":
      case "withdraw":
        return "internal_only";
      case "promoteByInterrupt":
        return "no_transport";
      case "close": {
        if (!this.identity) return "unavailable";
        if (
          this.input !== undefined ||
          routes.replies.size > 0 ||
          routes.children.size > 0 ||
          routes.opportunity
        )
          return "busy";
        if ("capture" in this.options) {
          this.options.capture({
            channel: "eof",
            reason: command.reason,
            conversation: this.identity.conversation,
          });
          return "isolated";
        }
        if (!this.owner || this.owner.program.isOver()) return "unavailable";
        this.owner.program.finishInput();
        this.identity = undefined;
        routes.observe({ kind: "ack", id: command.id, facts: { requested: true } });
        return "local";
      }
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
      case "steer":
        if (this.input !== undefined) {
          return routes.steer(command.parts);
        }
        return "unavailable";
      case "submit":
        return this.submit(command);
      case "invalid":
        return "invalid";
      case "interrupt":
        if (this.input === undefined || (command.target !== undefined && command.target !== this.input)) {
          return "expired";
        }
        if (routes.interrupt() === "unavailable") {
          return "unavailable";
        }
        routes.observe({ kind: "ack", id: command.id, facts: { requested: true } });
        return "answered";
      default:
        return "unsupported";
    }
  }

  inspect(
    command: Extract<
      Command,
      { kind: "version" | "stopTask" | "taskOutput" | "hooks" | "settings" | "status" | "usage" | "context" }
    >,
    routes: DirectHooks,
  ): Dispatch {
    const { identity } = this;
    if (!identity) {
      return "unavailable";
    }
    if (
      command.kind === "stopTask" &&
      command.target !== identity.conversation &&
      routes.stopChild(command.target)
    ) {
      routes.observe({ kind: "ack", id: command.id, facts: { requested: true } });
      return "answered";
    }
    if (command.kind === "status") {
      routes.observe({
        kind: "status",
        id: command.id,
        facts: { connected: this.owner?.program.isOver() === false },
      });
      return "local";
    }
    const deliver = (response: Parameters<Observe>[0]): void => {
      if (this.identity === identity) {
        routes.observe(response);
      }
    };
    if (command.kind === "hooks") {
      routes.observe(directHookListing(command.id));
      return "local";
    }
    if ("capture" in this.options) {
      if (command.kind === "version") {
        this.options.capture({ channel: "version", argv: [this.options.binary, "--version"] });
      } else if (command.kind === "taskOutput" || command.kind === "stopTask") {
        this.options.capture({
          channel: "taskWitness",
          conversation: identity.conversation,
          operation: command.kind,
          target: command.target,
        });
      } else {
        this.options.capture({
          channel: "transcript",
          conversation: identity.conversation,
          operation: command.kind,
        });
      }
      return "isolated";
    }
    const response = this.resolveQuery(command, identity);
    response.then(deliver, (error: unknown): void => {
      if (!(error instanceof Error)) {
        throw error;
      }
      deliver({ kind: "unavailable", id: command.id, reason: "unavailable" });
    });
    return "requested";
  }
  resolveQuery(
    command: Extract<
      Command,
      { kind: "version" | "stopTask" | "taskOutput" | "hooks" | "settings" | "status" | "usage" | "context" }
    >,
    identity: { readonly conversation: string; readonly model: string | undefined },
  ): Promise<Parameters<Observe>[0]> {
    if (!this.actions || "capture" in this.options) throw new Error("No native I/O configured");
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
  line(line: string, observe: Observe): void {
    const frame = parseJsonRecordLine(line);
    if (!frame) {
      return;
    }
    const conversation = stringField(frame, "conversation_id");
    if (
      frame.event === "init" &&
      conversation !== undefined &&
      conversation.length > 0 &&
      this.opening !== undefined
    ) {
      const id = this.opening;
      this.opening = undefined;
      if (
        this.options.opening.conversation !== undefined &&
        this.options.opening.conversation !== conversation
      ) {
        observe({ kind: "unavailable", id, reason: "unavailable" });
        this.owner?.program.close();
        return;
      }
      const init = recordField(frame, "init");
      const cwd = stringField(init, "cwd"),
        permission = stringField(init, "permission_mode");
      const tools = arrayField(init, "tools").filter((name): name is string => typeof name === "string");
      this.identity = { conversation, model: stringField(init, "model") };
      if (this.routes) this.routes.cwd = cwd;
      observe({
        kind: "ready",
        id,
        ...this.identity,
        ...(cwd && { cwd }),
        ...(permission && { permission }),
        ...(tools.length && { tools }),
      });
      return;
    }
    this.report(frame, observe);
  }
  report(frame: JsonRecord, observe: Observe): void {
    const conversation = stringField(frame, "conversation_id");
    const id = this.input;
    const detail = recordField(frame, "step_update");
    const result = recordField(frame, "result");
    const owner = this.identity?.conversation;
    const source = stringField(result ?? detail, "conversation_id");
    if (
      id === undefined ||
      owner === undefined ||
      (conversation !== undefined && conversation !== owner) ||
      (source !== undefined && source !== owner)
    ) {
      return;
    }
    if (frame.event === "step_update" && detail) {
      const step = numberField(detail, "step_index");
      const state = stringField(detail, "state");
      if (
        step === undefined ||
        !Number.isSafeInteger(step) ||
        step < 0 ||
        !state ||
        !["ACTIVE", "DONE", "ERROR"].includes(state)
      )
        return;
      if (detail.step_type === "tool" && state === "ACTIVE") {
        const name =
          stringField(detail, "tool_name") ?? stringField(recordField(detail, "tool_info"), "name");
        const elapsed = numberField(detail, "duration_seconds");
        if (name)
          observe({ kind: "toolProgress", id, step, state, name, ...(elapsed !== undefined && { elapsed }) });
      }
      if (detail.step_type === "subagent" && state === "ACTIVE") {
        for (const child of arrayField(recordField(detail, "subagent_info"), "subagents").filter(
          isJsonRecord,
        )) {
          const childId = stringField(child, "conversation_id");
          if (childId && childId !== owner)
            observe({
              kind: "childProgress",
              id,
              step,
              child: childId,
              state,
              description: stringField(child, "role") ?? stringField(child, "type_name") ?? "subagent",
            });
        }
      }
      let text = "";
      if (detail.step_type === "agent_response") {
        text = stringField(detail, "text_delta") ?? "";
      }
      observe({
        kind: "progress",
        id,
        step,
        state,
        text,
        detail,
      });
    } else if (frame.event === "result" && result) {
      this.input = undefined;
      const elapsedMs =
        this.submittedAt === undefined ? undefined : Math.round(performance.now() - this.submittedAt);
      this.submittedAt = undefined;
      DirectAgy.terminal(id, result, { observe, elapsedMs });
    }
  }

  static terminal(
    id: string,
    result: JsonRecord,
    { observe, elapsedMs }: { readonly observe: Observe; readonly elapsedMs: number | undefined },
  ): void {
    if (result.finished_reason === "interrupted") {
      observe({
        kind: "terminal",
        id,
        ...(elapsedMs !== undefined && { elapsedMs }),
        status: "interrupted",
        result,
      });
    } else if (result.status === "SUCCESS" && result.error === undefined) {
      observe({
        kind: "terminal",
        id,
        ...(elapsedMs !== undefined && { elapsedMs }),
        status: "success",
        result,
      });
    } else if (result.status === "ERROR" || result.error !== undefined) {
      observe({
        kind: "terminal",
        id,
        ...(elapsedMs !== undefined && { elapsedMs }),
        status: "failed",
        result,
      });
    } else {
      observe({ kind: "lost", id });
    }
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

export type { BoundaryRead };
export { DirectAgy };
