import { numberField, parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { stepStatusOf } from "../../acp/acp-wakeup.policy.ts";
import type { TranscriptSource } from "../../adapters/agy-state/agy-state.types.ts";
import type { Observation, Observe } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

type Item = Extract<Observation, { kind: "childMessage" }>["contentBlock"];
interface Cursor {
  offset: number;
  calls: Map<number, string>;
  parent: string;
}
/** Only a byte cursor and live tool addresses for an independently witnessed spawn.
 * The owner writes the transcript. Never search by prompt, consume a user-supplied path or expose reasoning. */
class ChildWire {
  readonly cursors = new Map<string, Cursor>();
  async atHook(
    run: AgyHookRun,
    parent: string,
    source: Pick<TranscriptSource, "readTranscript">,
    observe: Observe,
  ): Promise<void> {
    const child = run.conversation;
    const cursor = this.cursors.get(child) ?? { parent, offset: 0, calls: new Map<number, string>() };
    if (cursor.parent !== parent) {
      return;
    }
    this.cursors.set(child, cursor);
    const emit = (contentBlock: Item, index: number): void =>
      observe({ kind: "childMessage", id: child, child, parent, step: index, contentBlock });
    const fragment = await source.readTranscript(child, { from: cursor.offset }).catch((error: unknown) => {
      if (run.event === "Stop" && run.isIdle && this.cursors.get(child) === cursor) {
        this.cursors.delete(child);
      }
      throw error;
    });
    if (this.cursors.get(child) !== cursor) {
      return;
    }
    if (fragment !== undefined) {
      const end = fragment.bytes.lastIndexOf(10) + 1;
      cursor.offset += end;
      const lines = new TextDecoder().decode(fragment.bytes.subarray(0, end));
      for (const line of lines.split("\n")) {
        ChildWire.project(parseJsonRecordLine(line), cursor, emit);
      }
    }
    const { step, call } = run;
    if (run.event === "PreToolUse" && step !== undefined && call !== undefined && !cursor.calls.has(step)) {
      cursor.calls.set(step, call.id);
      emit({ kind: "tool", name: call.name, input: call.input, call: call.id }, step);
    }
    if (run.event === "Stop" && run.isIdle) {
      this.cursors.delete(child);
    }
  }
  /** The last row of an agent that AGY ended with no hook. */
  last(child: string, row: JsonRecord, observe: Observe): void {
    const cursor = this.cursors.get(child);
    this.cursors.delete(child);
    if (cursor !== undefined) {
      const { parent } = cursor;
      ChildWire.project(row, cursor, (contentBlock, step) =>
        observe({ kind: "childMessage", id: child, child, parent, step, contentBlock }),
      );
    }
  }
  static project(
    record: JsonRecord | undefined,
    cursor: Cursor,
    emit: (contentBlock: Item, step: number) => void,
  ): void {
    const step = numberField(record, "step_index");
    if (!record || step === undefined || record.source !== "MODEL") {
      return;
    }
    const text = stringField(record, "content") ?? "";
    if (record.type === "PLANNER_RESPONSE" && record.status === "DONE" && text.length > 0) {
      emit({ kind: "text", text, model: stringField(record, "model") ?? "" }, step);
    }
    const call = cursor.calls.get(step);
    if (record.type === "GENERIC" && call !== undefined && stepStatusOf(record) !== "RUNNING") {
      cursor.calls.delete(step);
      emit({ kind: "result", call, text, isError: stepStatusOf(record) !== "DONE" }, step);
    }
  }
}

export { ChildWire };
