import type { DeclareRequest, StartRequest } from "@seatd/client/seatd-client";
import { resolveWorkDir } from "@seatd/client/working-directory";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { GROUP_CAP_FLAGS } from "./command-spec.policy.ts";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

/** A request while it is being filled in: what the line gave is set, and what it left out stays absent. */
type Writable<Shape> = { -readonly [Key in keyof Shape]: Shape[Key] };

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Explicit assignments only; values remain argv text, never shell source or inherited caller state. */
function environmentOf(
  tokens: CommandTokens,
): Result<{ readonly env?: Readonly<Record<string, string>> }, string> {
  const assignments = tokens.repeatedValues.get("--env");
  if (assignments === undefined) {
    return ok({});
  }
  const pairs: [string, string][] = [];
  for (const assignment of assignments) {
    const equals = assignment.indexOf("=");
    const name = assignment.slice(0, equals);
    if (equals < 1 || !ENVIRONMENT_NAME.test(name) || assignment.includes("\u0000")) {
      return err("--env needs KEY=VALUE with a valid environment name and no NUL bytes");
    }
    pairs.push([name, assignment.slice(equals + 1)]);
  }
  return ok({ env: Object.fromEntries(pairs) });
}

/**
 * The work label a declare or a start sets with `--work`, or takes off with `--clear-work`; neither keeps the stored
 * one. Whether the label is one is the daemon's to judge, so a malformed one is refused before anything is stored.
 */
function workLabelOf(
  tokens: CommandTokens,
): Result<{ readonly work?: string; readonly shouldClearWork?: boolean }, string> {
  const work = tokens.values.get("--work");
  const isCleared = tokens.switches.has("--clear-work");
  if (work !== undefined && isCleared) {
    return err("--work and --clear-work cannot be given together");
  }
  if (work !== undefined) {
    return ok({ work });
  }
  if (isCleared) {
    return ok({ shouldClearWork: true });
  }
  return ok({});
}

/**
 * The request `seatd start` sends. `workDir` is the line's `--work-dir` already made absolute, absent when
 * the line gave none, and the daemon keeps the one the seat was declared with.
 */
export function startRequestOf(input: {
  readonly tokens: CommandTokens;
  readonly workDir: string | undefined;
}): Result<StartRequest, string> {
  const { tokens, workDir } = input;
  const environment = environmentOf(tokens);
  if (!environment.ok) {
    return environment;
  }
  const workLabel = workLabelOf(tokens);
  if (!workLabel.ok) {
    return workLabel;
  }
  const request: Writable<StartRequest> = {
    ...environment.value,
    ...workLabel.value,
    seat: operandAt(tokens, 0),
  };
  const provider = tokens.values.get("--provider");
  if (provider !== undefined) {
    request.provider = provider;
  }
  if (workDir !== undefined) {
    request.workDir = workDir;
  }
  const model = tokens.values.get("--model");
  if (model !== undefined) {
    request.model = model;
  }
  const effort = tokens.values.get("--effort");
  if (effort !== undefined) {
    request.effort = effort;
  }
  if (tokens.tail !== undefined) {
    request.extraArgs = tokens.tail;
  }
  const sessionId = tokens.values.get("--session");
  if (sessionId !== undefined) {
    request.resumeSessionId = sessionId;
  }
  const group = tokens.values.get("--group");
  if (group !== undefined) {
    request.group = group;
  }
  return ok(request);
}

/** The request `seatd declare` sends. `workDir` is the line's `--work-dir`, or the caller's folder, made absolute. */
export function declareRequestOf(input: {
  readonly tokens: CommandTokens;
  readonly provider: string;
  readonly workDir: string;
}): Result<DeclareRequest, string> {
  const { tokens, provider, workDir } = input;
  const environment = environmentOf(tokens);
  if (!environment.ok) {
    return environment;
  }
  const workLabel = workLabelOf(tokens);
  if (!workLabel.ok) {
    return workLabel;
  }
  const request: Writable<DeclareRequest> = {
    ...environment.value,
    ...workLabel.value,
    seat: operandAt(tokens, 0),
    provider,
    workDir,
  };
  const model = tokens.values.get("--model");
  if (model !== undefined) {
    request.model = model;
  }
  const effort = tokens.values.get("--effort");
  if (effort !== undefined) {
    request.effort = effort;
  }
  if (tokens.switches.has("--if-absent")) {
    request.ifAbsent = true;
  }
  const harnessSessionId = tokens.values.get("--harness-session");
  if (harnessSessionId !== undefined) {
    request.harnessSessionId = harnessSessionId;
  }
  const endpoint = tokens.values.get("--endpoint");
  if (endpoint !== undefined) {
    request.endpoint = endpoint;
  }
  const group = tokens.values.get("--group");
  if (group !== undefined) {
    request.group = group;
  }
  if (tokens.tail !== undefined) {
    request.extraArgs = tokens.tail;
  }
  return ok(request);
}

/** The caps `seatd groupSet` asks for: each flag given, as written, under its cap's name. The daemon judges each. */
export function groupCapsOf(tokens: CommandTokens): Readonly<Record<string, string>> {
  const caps: Record<string, string> = {};
  for (const [flag, cap] of Object.entries(GROUP_CAP_FLAGS)) {
    const written = tokens.values.get(flag);
    if (written !== undefined) {
      caps[cap] = written;
    }
  }
  return caps;
}

/** `declare <seat> --provider <p>`: the declaration, its folder taken from the caller's when the line names none. */
export function buildDeclare(
  tokens: CommandTokens,
  cwd: string,
): Result<{ readonly name: "declare"; readonly request: DeclareRequest }, string> {
  const provider = tokens.values.get("--provider");
  if (provider === undefined) {
    return err("declare needs --provider");
  }
  const workDir = resolveWorkDir({ path: tokens.values.get("--work-dir") ?? ".", cwd });
  const request = declareRequestOf({ tokens, provider, workDir });
  if (!request.ok) {
    return request;
  }
  return ok({ name: "declare", request: request.value });
}
