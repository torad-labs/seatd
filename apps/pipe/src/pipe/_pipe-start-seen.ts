import type { FakeProcess } from "./_pipe-host.ts";
import { isPlainRecord } from "./pipe-child-seats.policy.ts";

/*
 * Reading what passed between a session's program and Claude Desktop in the start scenes (docs/architecture.md section
 * 2.1, `_pipe-start-gate-scene.ts`): the calls Desktop read, and the answers the program read.
 */

/** One call Desktop read. */
interface SeenCall {
  readonly requestId: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** One answer the program read to a call of its own. */
interface ReadAnswer {
  readonly line: string;
  readonly text: string;
  readonly isError: boolean;
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> {
  if (isPlainRecord(value)) {
    return value;
  }
  return {};
}

function parsed(line: string): Readonly<Record<string, unknown>> {
  try {
    return objectOf(JSON.parse(line));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return {};
    }
    throw error;
  }
}

/** The calls Desktop read for `serverName`, in the order it read them. */
function callsOn(seen: readonly string[], serverName: string): SeenCall[] {
  const calls: SeenCall[] = [];
  for (const line of seen) {
    const frame = parsed(line);
    const request = objectOf(frame.request);
    const params = objectOf(objectOf(request.message).params);
    if (request.server_name === serverName && typeof frame.request_id === "string") {
      calls.push({
        requestId: frame.request_id,
        tool: String(params.name),
        args: objectOf(params.arguments),
      });
    }
  }
  return calls;
}

/** Every answer the program read under `requestId`. */
function answersRead(program: FakeProcess, requestId: string): ReadAnswer[] {
  const answers: ReadAnswer[] = [];
  for (const line of (program.read ?? []).join("").split("\n")) {
    const response = objectOf(parsed(line).response);
    if (response.request_id === requestId) {
      const result = objectOf(objectOf(objectOf(response.response).mcp_response).result);
      const [first] = [result.content].flat();
      answers.push({ line, text: String(objectOf(first).text ?? ""), isError: result.isError === true });
    }
  }
  return answers;
}

export type { ReadAnswer, SeenCall };
export { answersRead, callsOn };
