import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import type { startNativeAgy } from "./agy-connection.adapter.ts";
import type { DirectOptions, IsolatedBoundary } from "./agy-direct.types.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";

class DirectOutput {
  readonly options: DirectOptions | IsolatedBoundary;
  constructor(options: DirectOptions | IsolatedBoundary) {
    this.options = options;
  }
  owner: ReturnType<typeof startNativeAgy> | undefined;
  routes: DirectHooks | undefined;
  opening: string | undefined;
  input: string | undefined;
  submittedAt: number | undefined;
  confirming: Promise<void> | undefined;
  identity: { readonly conversation: string; readonly model: string | undefined } | undefined;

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
      const cwd = stringField(init, "cwd");
      const permission = stringField(init, "permission_mode");
      const tools = arrayField(init, "tools").filter((name): name is string => typeof name === "string");
      this.identity = { conversation, model: stringField(init, "model") };
      if (this.routes) {
        this.routes.cwd = cwd;
      }
      observe({
        kind: "ready",
        id,
        ...this.identity,
        ...(cwd !== undefined && cwd.length > 0 && { cwd }),
        ...(permission !== undefined && permission.length > 0 && { permission }),
        ...(tools.length > 0 && { tools }),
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
      this.confirming !== undefined ||
      id === undefined ||
      owner === undefined ||
      (conversation !== undefined && conversation !== owner) ||
      (source !== undefined && source !== owner)
    ) {
      return;
    }
    if (frame.event === "step_update" && detail) {
      this.routes?.tasks.step(detail, owner);
      DirectOutput.step(detail, id, owner, observe);
    } else if (frame.event === "result" && result) {
      this.finishResult(id, result, observe);
    }
  }

  static children(
    detail: JsonRecord,
    id: string,
    owner: string,
    { step, observe }: { step: number; observe: Observe },
  ): void {
    const state = "ACTIVE";
    for (const child of arrayField(recordField(detail, "subagent_info"), "subagents").filter(isJsonRecord)) {
      const childId = stringField(child, "conversation_id");
      if (childId !== undefined && childId.length > 0 && childId !== owner) {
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
  }
  static step(detail: JsonRecord, id: string, owner: string, observe: Observe): void {
    const step = numberField(detail, "step_index");
    const state = stringField(detail, "state");
    if (
      step === undefined ||
      !Number.isSafeInteger(step) ||
      step < 0 ||
      state === undefined ||
      !["ACTIVE", "DONE", "ERROR"].includes(state)
    ) {
      return;
    }
    if (detail.step_type === "tool" && state === "ACTIVE") {
      const name = stringField(detail, "tool_name") ?? stringField(recordField(detail, "tool_info"), "name");
      const elapsed = numberField(detail, "duration_seconds");
      if (name !== undefined && name.length > 0) {
        observe({ kind: "toolProgress", id, step, state, name, ...(elapsed !== undefined && { elapsed }) });
      }
    }
    if (detail.step_type === "subagent" && state === "ACTIVE") {
      DirectOutput.children(detail, id, owner, { step, observe });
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
  }
  finishResult(id: string, result: JsonRecord, observe: Observe): void {
    const { options } = this;
    const confirm = this.routes?.transfer.confirm(async (root: string): Promise<string> => {
      if ("capture" in options) {
        return "";
      }
      const log = await options.state.whole.readTranscript(root, { from: 0 });
      return new TextDecoder().decode(log?.bytes);
    });
    const finish = (): void => {
      this.confirming = undefined;
      if (this.input !== id) {
        return;
      }
      this.input = undefined;
      let elapsedMs: number | undefined;
      if (this.submittedAt !== undefined) {
        elapsedMs = Math.round(performance.now() - this.submittedAt);
      }
      this.submittedAt = undefined;
      this.routes?.settleStop(
        result.finished_reason === "interrupted",
        result.status === "SUCCESS" && result.error === undefined,
      );
      DirectOutput.terminal(id, result, { observe, elapsedMs });
    };
    if (confirm === undefined) {
      finish();
      return;
    }
    this.confirming = confirm.then(finish, finish);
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
}

export { DirectOutput };
