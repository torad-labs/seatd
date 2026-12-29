import type { StartRequest } from "@seatd/client/seatd-client";
import { resolveWorkDir } from "@seatd/client/working-directory";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { startRequestOf } from "./command-requests.policy.ts";
import type { CommandTokens } from "./command-tokens.policy.ts";

/*
 * `start`'s line as parsed: its request, and how `--attach` is to run. `--raw`, `--safe` and
 * `--read-only` shape the attached terminal only, so they are refused without it.
 */

/** The `--work-dir` of the line made absolute, or nothing when the line gave none. */
function workDirOf(tokens: CommandTokens, cwd: string): string | undefined {
  const workDir = tokens.values.get("--work-dir");
  if (workDir === undefined) {
    return undefined;
  }
  return resolveWorkDir({ path: workDir, cwd });
}

/** How `attach` is to run. Interactive attach passes raw bytes; read-only watching is a cropped viewport. */
export interface AttachChoice {
  readonly isRawTransport: boolean;
  readonly isSafeRender: boolean;
  readonly isReadOnly?: boolean;
}

/** `start` as parsed: the request, and how its `--attach` runs, when it attaches. */
export interface StartCommand {
  readonly name: "start";
  readonly request: StartRequest;
  readonly attach: AttachChoice | undefined;
}

/** How `attach` is to run. Interactive attach passes raw bytes; read-only watching is a cropped viewport. */
export function attachChoiceOf(tokens: CommandTokens): AttachChoice {
  const isSafeRender = tokens.switches.has("--safe");
  if (tokens.switches.has("--read-only")) {
    return { isRawTransport: false, isSafeRender, isReadOnly: true };
  }
  return { isRawTransport: true, isSafeRender };
}

/** `start <seat> [options] [-- <extra args...>]`, with `--attach` carrying its own terminal choices. */
export function buildStart(tokens: CommandTokens, cwd: string): Result<StartCommand, string> {
  const isAttach = tokens.switches.has("--attach");
  if (
    !isAttach &&
    (tokens.switches.has("--raw") || tokens.switches.has("--safe") || tokens.switches.has("--read-only"))
  ) {
    return err("--raw, --safe and --read-only only apply with --attach");
  }
  const request = startRequestOf({ tokens, workDir: workDirOf(tokens, cwd) });
  if (!request.ok) {
    return request;
  }
  if (isAttach) {
    return ok({ name: "start", request: request.value, attach: attachChoiceOf(tokens) });
  }
  return ok({ name: "start", request: request.value, attach: undefined });
}
