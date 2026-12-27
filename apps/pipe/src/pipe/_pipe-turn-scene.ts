import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopStartSession } from "./pipe-desktop.port.ts";

const { isJsonRecord, recordField, stringField }: DesktopStartSession =
  pipeBindings.process.desktop.startSession;

/*
 * The Desktop session the model-switch turn tests drive (docs/architecture.md section 2.1): plain Claude on Fable resuming
 * a session, Desktop's own lines to it, the programs' lines of a turn, and how a test reads what Desktop was sent.
 */

const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const SESSION_ID = "cfb182dd-0000-4000-8000-000000000001";
const PLAIN_ARGS = ["--input-format", "stream-json", "--model", "claude-fable-5-2", `--resume=${SESSION_ID}`];
const TRANSLATOR_MODEL = "claude-antigravity--gem-4-carbon";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_TRANSLATOR = `{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"${TRANSLATOR_MODEL}"}}`;
const BRIEF = '{"type":"user","message":{"role":"user","content":"Run the brief"}}';
const OLD_INIT = `{"type":"system","subtype":"init","session_id":"${SESSION_ID}"}`;
const NEW_INIT = `{"type":"system","subtype":"init","session_id":"${SESSION_ID}","model":"${TRANSLATOR_MODEL}"}`;

/** What Desktop reads in one line: its type, its subtype or answer's subtype, the request it is about, its state. */
function summaryOf(line: string | undefined): string {
  const parsed: unknown = JSON.parse(line ?? "{}");
  if (!isJsonRecord(parsed)) {
    return "";
  }
  const response = recordField(parsed, "response");
  const parts = [
    stringField(parsed, "type"),
    stringField(response, "subtype") ?? stringField(parsed, "subtype"),
    stringField(response, "request_id") ?? stringField(parsed, "request_id"),
    stringField(parsed, "state"),
    stringField(parsed, "session_id"),
  ];
  return parts.filter((part) => part !== undefined).join(" ");
}

export {
  BRIEF,
  DESKTOP_SESSION,
  INITIALIZE,
  NEW_INIT,
  OLD_INIT,
  PLAIN_ARGS,
  SESSION_ID,
  SET_TRANSLATOR,
  summaryOf,
  TRANSLATOR_MODEL,
};
