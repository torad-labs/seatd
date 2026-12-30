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
import type { DirectHooks } from "./agy-direct-hooks.service.ts";

import { DirectQueries } from "./agy-direct-queries.adapter.ts";

class DirectOutput extends DirectQueries {
  owner: ReturnType<typeof startNativeAgy> | undefined;
  routes: DirectHooks | undefined;
  opening: string | undefined;
  input: string | undefined;
  submittedAt: number | undefined;
  // Reply addresses only, after the native stdin write. No payload, scheduling or replay.
  readonly inFlightInputs = new Map<string, number>();
  reading: string | undefined;
  address: { root: string; step: number } | undefined;

  endStep(root: string, step: number | undefined): void {
    // A terminal hook retires only the native steering address. It has
    // no Desktop UUID and cannot complete or move a print result.
    if (this.address?.root === root && (step === undefined || step >= this.address.step)) {
      this.address = undefined;
    }
  }

  releaseUnnumbered(observe: Observe): void {
    // Multiple writes without matching reads have no indexed reply on
    // this wire. A future submission must not inherit those addresses.
    for (const id of this.inFlightInputs.keys()) {
      observe({ kind: "unresolvedInput", id });
    }
    this.inFlightInputs.clear();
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
      const cwd = stringField(init, "cwd");
      const permission = stringField(init, "permission_mode");
      const tools = arrayField(init, "tools").filter((name): name is string => typeof name === "string");
      this.identity = { conversation, model: stringField(init, "model") };
      if (this.routes) {
        this.routes.cwd = cwd;
      }
      observe({
        kind: "ready",
        ...(this.routes?.omitted && { omitted: this.routes.omitted }),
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
    const detail = recordField(frame, "step_update");
    const result = recordField(frame, "result");
    const owner = this.identity?.conversation;
    const source = stringField(result ?? detail, "conversation_id");
    if (
      owner === undefined ||
      [conversation, source].some((value) => value !== undefined && value !== owner)
    ) {
      return;
    }
    if (frame.event === "step_update" && detail) {
      const isAddressed = source === owner || conversation === owner;
      // A command can finish after the parent has become idle.
      if (isAddressed) {
        this.routes?.tasks.step(detail, owner);
      }
      const step = numberField(detail, "step_index");
      if (
        detail.step_type === "user_input" &&
        detail.state === "DONE" &&
        this.reading === undefined &&
        step !== undefined &&
        Number.isSafeInteger(step) &&
        step >= 0 &&
        isAddressed
      ) {
        this.readInput(owner, step, observe);
      }
      if (this.input !== undefined) {
        DirectOutput.step(detail, this.input, owner, observe);
      }
    } else if (frame.event === "result" && result && this.input !== undefined) {
      this.finishResult(this.input, result, observe);
    }
  }
  private readInput(root: string, step: number, observe: Observe): void {
    // An additional write may get its own native read after a result.
    // Only a new read can supply that address, never the prior result.
    if (this.input === undefined) {
      const [only, another] = this.inFlightInputs;
      if (!only || another) {
        this.releaseUnnumbered(observe);
        return;
      }
      this.input = only[0];
      this.submittedAt = only[1];
      this.inFlightInputs.delete(only[0]);
    }
    this.reading = this.input;
    this.address = { root, step };
    observe({ kind: "ownerRead", id: this.input, step });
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
    // The owner's result never waits for a pending correlation or a transcript lookup.
    if (this.input !== id) {
      return;
    }
    this.address = undefined;
    this.input = undefined;
    this.reading = undefined;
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
