import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { Evidence } from "./pipe-evidence.service.ts";

/** What a tool said, as text. A picture or a document in it is not repeated here: the raw line has it. */
function outputOf(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  return content
    .filter(isObject)
    .flatMap((block) => {
      if (block.type === "text" && typeof block.text === "string") {
        return [block.text];
      }
      return [];
    })
    .join("\n");
}

/** Blocks of one message that are of a type, in order. */
function blocksOf(message: unknown, type: string): Readonly<Record<string, unknown>>[] {
  if (!(isObject(message) && Array.isArray(message.content))) {
    return [];
  }
  return message.content.filter(isObject).filter((block) => block.type === type);
}

/** The tool calls of the seat's own turns, from the call Claude Code writes to the result it gives the model. */
class ClaudeTools {
  readonly source: Evidence;
  /** The fact that started each call still running, by the call's id. */
  readonly running = new Map<string, string>();
  constructor(source: Evidence) {
    this.source = source;
  }
  started(message: unknown, turn: { readonly turn: string; readonly id: string } | undefined): AdapterFact[] {
    const parents: string[] = [];
    if (turn !== undefined) {
      parents.push(turn.id);
    }
    return blocksOf(message, "tool_use").flatMap(({ id: call, name: tool, input }) => {
      if (!(isName(call) && isName(tool)) || this.running.has(call)) {
        return [];
      }
      const payload = { call, tool, turn: turn?.turn ?? null, ...(isObject(input) && { input }) };
      const fact = this.source.fact("toolStarted", payload, { parents });
      this.running.set(call, fact.id);
      return [fact];
    });
  }
  ended(message: unknown): AdapterFact[] {
    return blocksOf(message, "tool_result").flatMap(({ tool_use_id: call, is_error: isError, content }) => {
      if (!isName(call)) {
        return [];
      }
      let result = "ok";
      if (isError === true) {
        result = "error";
      }
      return this.#end(call, { result, output: outputOf(content) });
    });
  }
  /** The turn is over, so a call without a result will have none. */
  lost(): AdapterFact[] {
    return [...this.running.keys()].flatMap((call) => this.#end(call, { result: "lost", output: undefined }));
  }
  #end(call: string, end: { readonly result: string; readonly output: string | undefined }): AdapterFact[] {
    const start = this.running.get(call);
    if (start === undefined) {
      return [];
    }
    this.running.delete(call);
    const { result, output } = end;
    const payload = { call, result, ...(output !== undefined && { output }) };
    return [this.source.fact("toolEnded", payload, { parents: [start] })];
  }
}

export { blocksOf, ClaudeTools };
