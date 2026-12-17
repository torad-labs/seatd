import { strictOptionalStringArrayField, strictOptionalStringField } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { commandInput } from "./command-input.policy.ts";
import { EXIT_CODE, usageFailure } from "./exit-codes.policy.ts";
import { withoutSeatdAuthority } from "./remote-ssh.policy.ts";
import { type ReportContext, reportFailure, reportSuccess, viewOf } from "./report.service.ts";

interface LegacyRequest {
  readonly args: readonly string[];
  readonly socket: string | undefined;
  readonly input: string | undefined;
}
interface LegacyResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function legacyRequest(source: JsonObject): Result<LegacyRequest, string> {
  const args = strictOptionalStringArrayField(source, "args");
  if (!args.ok) {
    return err(args.error.reason);
  }
  if (args.value === undefined) {
    return err("legacy args must be an array of strings");
  }
  const socket = strictOptionalStringField(source, "socket");
  if (!socket.ok) {
    return err(`legacy ${socket.error.reason}`);
  }
  const input = strictOptionalStringField(source, "input");
  if (!input.ok) {
    return err(`legacy ${input.error.reason}`);
  }
  return ok({ args: args.value, socket: socket.value, input: input.value });
}

async function invokeLegacy(request: LegacyRequest, environment: CliEnvironment): Promise<LegacyResult> {
  const argv = [environment.env[SEATD_VARIABLE.legacyTmuxBin.current] ?? "tmux"];
  if (request.socket !== undefined) {
    argv.push("-L", request.socket);
  }
  argv.push(...request.args);
  let stdin: "ignore" | Blob = "ignore";
  if (request.input !== undefined) {
    stdin = new Blob([request.input]);
  }
  const child = Bun.spawn(argv, {
    cwd: environment.cwd,
    // tmux needs none of seatd's own variables, and a server it starts copies these into every pane it runs.
    env: withoutSeatdAuthority(environment.env),
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, complaint] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err: complaint };
}

/** An explicit compatibility boundary for already-running tmux seats, never a fallback for native failures. */
export async function legacyTmuxCommand(input: {
  readonly environment: CliEnvironment;
  readonly report: ReportContext;
}): Promise<number> {
  const parsed = commandInput(await input.environment.readStdin());
  if (!parsed.ok) {
    return reportFailure(input.report, { failure: usageFailure(parsed.error) });
  }
  const request = legacyRequest(parsed.value);
  if (!request.ok) {
    return reportFailure(input.report, { failure: usageFailure(request.error) });
  }
  let result: LegacyResult;
  try {
    result = await invokeLegacy(request.value, input.environment);
  } catch (error) {
    return reportFailure(input.report, {
      failure: { exitCode: EXIT_CODE.refused, error: "LEGACY_START_FAILED", reason: String(error) },
    });
  }
  const wire = { code: result.code, err: result.err, out: result.out };
  if (result.code !== 0) {
    return reportFailure(input.report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "LEGACY_FAILED",
        reason: result.err || `tmux exited ${result.code}`,
      },
      result: wire,
    });
  }
  return reportSuccess(input.report, viewOf({ wire, out: [JSON.stringify(wire)] }));
}
