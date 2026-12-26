import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { DecodedChildLine } from "./pipe-open-turn-output.service.ts";
import { createQuestionTracker, type QuestionTracker } from "./pipe-questions.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

/*
 * A Desktop pipe seat's question tracker for its tests: the real stdout relay and open-turn watch, with the lines
 * that reach Desktop and the program kept for the test to read.
 */

function wireOf(
  entries: Parameters<typeof pipeBindings.process.desktop.startSession.wireObject>[0],
): DesktopRecord {
  return pipeBindings.process.desktop.startSession.wireObject(entries);
}

/** A line of the program's own turn, which opens one. */
const TURN_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]}}';
const RESULT_TYPE = '"type":"result"';

/**
 * A result line made a subagent's by a `parent_tool_use_id` key whose underscore is written as an escape: the same
 * key once the line is decoded, and one a search of the line's bytes does not find.
 */
function asEscapedChild(line: string): string {
  const key = ["parent", "tool_use_id"].join("\\u005f");
  return line.replace(RESULT_TYPE, `${RESULT_TYPE},"${key}":"child"`);
}

function askUserQuestionLine(input: {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly questions: readonly { readonly question: string }[];
  /** The subagent that asks, when it is not the conversation itself. */
  readonly agentId?: string;
}): string {
  return JSON.stringify({
    type: "control_request",
    ...wireOf([["request_id", input.requestId]]),
    request: {
      subtype: "can_use_tool",
      ...wireOf([
        ["tool_name", "AskUserQuestion"],
        ["tool_use_id", input.toolUseId],
        ["agent_id", input.agentId],
      ]),
      input: { questions: input.questions },
    },
  });
}

function desktopReplyLine(requestId: string, behavior: "allow" | "deny"): string {
  return JSON.stringify({
    type: "control_response",
    response: { subtype: "success", ...wireOf([["request_id", requestId]]), response: { behavior } },
  });
}

interface QuestionScene {
  readonly tracker: QuestionTracker;
  readonly toDesktop: string[];
  readonly toChild: string[];
  readonly openTurn: OpenTurnWatch;
}

/** A tracker over the real stdout relay and open-turn watch; `timer` bounds its waits, the system clock when absent. */
function createScene(timer?: PipeTimer): QuestionScene {
  const decoder = new TextDecoder();
  const toDesktop: string[] = [];
  const toChild: string[] = [];
  const stdout = createStdoutRelay((bytes: Uint8Array): void => {
    for (const line of decoder.decode(bytes).split("\n")) {
      if (line.length > 0) {
        toDesktop.push(line);
      }
    }
  });
  const openTurn = createOpenTurnWatch(stdout, {
    frames: pipeBindings.process.desktop.frames,
    // As the launcher does: each line of the running program the watch took goes on to the tracker.
    onCurrentLine: (line: string, decoded?: DecodedChildLine): void => tracker.onChildLine(line, decoded),
  });
  const tracker = createQuestionTracker({
    bridge: pipeBindings.process.desktop.startSession,
    frames: pipeBindings.process.desktop.frames,
    stdout,
    openTurn,
    timer,
  });
  // As the relay does, a line is written only if it is still wanted when its turn comes.
  tracker.bindInsert((line: string, isCurrent: () => boolean) => {
    if (!isCurrent()) {
      return Promise.resolve("replaced");
    }
    toChild.push(line);
    return Promise.resolve("written");
  });
  return { tracker, toDesktop, toChild, openTurn };
}

export type { QuestionScene };
export { asEscapedChild, askUserQuestionLine, createScene, desktopReplyLine, TURN_LINE, wireOf };
