import type { Sandbox } from "#features/seats/seat-isolation.types.ts";

const MAX_OUTPUT = 1_048_576;
const CONTROL_MS = 5000;
function environment(spec: Sandbox): Readonly<Record<string, string>> {
  const entries = [
    ["HOME", spec.home],
    ["PATH", "/usr/local/bin:/usr/bin:/bin"],
    ["LANG", "C.UTF-8"],
    ["NO_COLOR", "1"],
  ];
  if (spec.configDir !== undefined) {
    entries.push(["XDG_CONFIG_HOME", spec.configDir]);
  }
  return Object.fromEntries(entries);
}
async function capture(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let output = "";
  for await (const bytes of stream) {
    output += decoder.decode(bytes, { stream: true });
    if (output.length > MAX_OUTPUT) {
      throw new Error("provider_output_limit");
    }
  }
  return output + decoder.decode();
}
interface Control {
  readonly spec: Sandbox;
  readonly signal?: AbortSignal;
  readonly deadline: number;
}
interface Reply {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}
async function command(control: Control, argv: readonly string[]): Promise<Reply> {
  const { spec, signal, deadline } = control;
  signal?.throwIfAborted();
  const remaining = Math.min(CONTROL_MS, Math.ceil(deadline - performance.now()));
  if (remaining <= 0) {
    throw new Error("provider_timeout");
  }
  const child = Bun.spawn({
    cmd: [spec.executable, ...argv],
    cwd: "/",
    env: environment(spec),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: remaining,
    killSignal: "SIGKILL",
  });
  const abort = (): void => child.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      capture(child.stdout),
      capture(child.stderr),
    ]);
    signal?.throwIfAborted();
    if (child.signalCode !== null) {
      throw new Error("provider_timeout");
    }
    return { code, stdout, stderr };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) {
      abort();
    }
  }
}

export type { Control, Reply };
export { command, environment };
