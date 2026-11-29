import type { CliEnvironment } from "./cli-environment.types.ts";
import {
  type RemoteInvocation,
  type RemoteProgram,
  remoteInvocationOf,
  sshCommandOf,
  withoutSeatdAuthority,
} from "./remote-ssh.policy.ts";
import { terminalSafeOutput } from "./terminal-safe.policy.ts";

const SSH_FAILURE = 255;
const USAGE_FAILURE = 2;
const FORWARDED_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/** SSH owns authentication, host keys, terminal modes, window changes, and all three byte streams. */
async function relay(invocation: RemoteInvocation, environment: CliEnvironment): Promise<number> {
  const child = Bun.spawn([...sshCommandOf(invocation)], {
    env: withoutSeatdAuthority(environment.env),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const listeners = FORWARDED_SIGNALS.map((signal) => {
    const forward = (): void => {
      child.kill(signal);
    };
    process.on(signal, forward);
    return { signal, forward };
  });
  try {
    return await child.exited;
  } finally {
    for (const { signal, forward } of listeners) {
      process.off(signal, forward);
    }
  }
}

interface RemoteRequest {
  readonly program: RemoteProgram;
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}

/** Intercept only SSH routing; the corresponding installed remote CLI parses every forwarded word. */
export async function runRemoteIfRequested(input: RemoteRequest): Promise<number | undefined> {
  const { environment } = input;
  const invocation = remoteInvocationOf({ ...input, isStdinTty: environment.isStdinTty });
  const output = terminalSafeOutput(environment.output);
  if (invocation.kind === "local") {
    return;
  }
  if (invocation.kind === "usage") {
    output.err(`${input.program}: ${invocation.reason}`);
    if (invocation.isJson) {
      const refusal = { ok: false, command: null, error: "USAGE", reason: invocation.reason };
      if (input.program === "seatd") {
        output.out(JSON.stringify({ ...refusal, suggestion: null }));
      } else {
        output.out(JSON.stringify(refusal));
      }
    }
    return USAGE_FAILURE;
  }
  try {
    return await relay(invocation, environment);
  } catch (error) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    output.err(`${input.program}: cannot start SSH: ${reason}`);
    return SSH_FAILURE;
  }
}
