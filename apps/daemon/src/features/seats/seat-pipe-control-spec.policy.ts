import type { PipeControlCapabilityName, PipeControlCommandDraft } from "./seat-pipe-input.types.ts";

/* What each control command asks of a launcher: the capability that carries it, and how long its answer may take. */

const DESKTOP_CONTROL_WINDOW_MS = 20_000;
const PIPE_CONTROL_WINDOW_MS = 35_000;
const QUESTION_CONTROL_WINDOW_MS = 10_000;

function controlSpecOf(kind: PipeControlCommandDraft["kind"]): {
  readonly capability: PipeControlCapabilityName;
  readonly resultWindowMs: number;
} {
  if (kind === "desktopSetModel") {
    return { capability: "desktop-set-model", resultWindowMs: DESKTOP_CONTROL_WINDOW_MS };
  }
  if (kind === "pipeSetModel") {
    return { capability: "pipe-set-model", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  if (kind === "desktopSetEffort") {
    return { capability: "desktop-set-effort", resultWindowMs: DESKTOP_CONTROL_WINDOW_MS };
  }
  if (kind === "pipeSetEffort") {
    return { capability: "pipe-set-effort", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  if (kind === "stopTask") {
    return { capability: "stop-task", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  if (kind === "answerPermission") {
    return { capability: "answer-permission", resultWindowMs: QUESTION_CONTROL_WINDOW_MS };
  }
  return { capability: "answer-question", resultWindowMs: QUESTION_CONTROL_WINDOW_MS };
}

export { controlSpecOf };
