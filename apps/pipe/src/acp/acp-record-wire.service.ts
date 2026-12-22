import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { askedLineOf, recordActionOf } from "./acp-record-actions.policy.ts";

/*
 * The session as an adapter runs it (`--acp-wire=record`, `adapters-v2/agy`): each line it writes is a fact of the
 * interaction trace, or the answer to an action by the action's id, and each line it reads is an action. The session
 * itself is the one Desktop gets, asked the same way. What it would draw for Desktop goes nowhere, since the trace is
 * told the same things where the session decides them.
 */

type Edges = Pick<AcpSessionDeps, "writeLine" | "observeInteraction" | "log">;

interface RecordWire<Deps extends Edges> {
  readonly deps: Deps;
  /** The adapter's lines as the session's own. */
  read(lines: AsyncIterable<string>): AsyncIterable<string>;
}

function answerLine(action: string, refusal: string | undefined): JsonRecord {
  let status = "done";
  if (refusal !== undefined) {
    status = "refused";
  }
  return wireObject([
    ["kind", "answer"],
    ["action", action],
    ["status", status],
    ["detail", refusal],
  ]);
}

function recordWireOf<Deps extends Edges>(deps: Deps): RecordWire<Deps> {
  /** The actions the session has been asked and has not answered. */
  const asked = new Set<string>();
  const write = (line: JsonRecord): void => deps.writeLine(line);

  function answered(line: JsonRecord): void {
    const response = recordField(line, "response");
    const id = stringField(response, "request_id") ?? "";
    if (line.type !== "control_response" || !asked.delete(id)) {
      return;
    }
    let refusal: string | undefined;
    if (stringField(response, "subtype") !== "success") {
      refusal = stringField(response, "error") ?? "the session refused it";
    }
    write(answerLine(id, refusal));
  }

  function lineOf(text: string): string | undefined {
    const record = parseJsonRecordLine(text);
    const action = recordActionOf(record ?? {});
    if (action === undefined) {
      if (text.trim().length > 0) {
        deps.log("seatd-pipe: a line that is no action was not read");
      }
      return undefined;
    }
    const line = askedLineOf(action);
    if (line === undefined) {
      write(answerLine(action.id, `${action.name} is not something this session can be asked`));
      return undefined;
    }
    if (line.isAnswered) {
      asked.add(action.id);
    }
    return JSON.stringify(line.line);
  }

  async function* read(lines: AsyncIterable<string>): AsyncIterable<string> {
    for await (const text of lines) {
      const line = lineOf(text);
      if (line !== undefined) {
        yield line;
      }
    }
  }

  const observe = (fact: SessionFact): void => {
    deps.observeInteraction?.(fact);
    write(wireObject(Object.entries(fact)));
  };
  return { deps: { ...deps, writeLine: answered, observeInteraction: observe }, read };
}

export { recordWireOf };
