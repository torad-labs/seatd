import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { scrubbedLine } from "./check-scrub.policy.ts";

/*
 * `seatd-pipe --check-record ARGS...`: the agent, recorded. A check run puts a script named for the agent first on
 * the translator's PATH that starts this in the agent's place (`check-launch.policy.ts`); this starts the real agent
 * with the same arguments, passes every byte between the translator and the agent through unchanged, and appends
 * each line, each way, with the time it passed and every credential in it scrubbed (`check-scrub.policy.ts`), to
 * the run's wire record. The translator runs exactly as it does for a person, and the record is what the check reads
 * the agent's side from, and what a kept run keeps. The record starts with this recorder's own pid, so the check can
 * end the agent as a person's kill would: a stop signal sent here is passed on to the agent (`endAgent`).
 */

const RECORD_FILE_VARIABLE: string = SEATD_VARIABLE.checkRecordWire.current;
const REAL_AGENT_VARIABLE: string = SEATD_VARIABLE.checkRecordAgent.current;
/** The recorder's own variables, which the real agent never sees; the run's mark stays, so its processes are known. */
const RECORDER_VARIABLES: ReadonlySet<string> = new Set(
  [
    SEATD_VARIABLE.checkRecordSelf,
    SEATD_VARIABLE.checkRecordLead,
    SEATD_VARIABLE.checkRecordWire,
    SEATD_VARIABLE.checkRecordAgent,
  ].map((variable) => variable.current),
);
const USAGE_EXIT = 2;
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
/** The source of the wire record's line that names the recorder's own pid. */
const RECORDER_SOURCE = "recorder";

type WireSource = "toAgent" | "fromAgent";

function recordLine(file: string, entry: { readonly source: WireSource; readonly line: string }): void {
  const line = scrubbedLine(entry.line);
  appendFileTextSync(file, `${JSON.stringify({ at: Date.now(), source: entry.source, line })}\n`);
}

/** Copies `source` to `write` as it arrives, recording each complete line, and the last one when it ends. */
async function pump(
  source: ReadableStream<Uint8Array>,
  options: { readonly file: string; readonly from: WireSource; write(bytes: Uint8Array): void },
): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of source) {
    options.write(chunk);
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      recordLine(options.file, { source: options.from, line });
    }
  }
  if (pending.length > 0) {
    recordLine(options.file, { source: options.from, line: pending });
  }
}

function agentEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(Bun.env)) {
    if (value !== undefined && !RECORDER_VARIABLES.has(name)) {
      env[name] = value;
    }
  }
  return env;
}

async function runCheckRecorder(args: readonly string[]): Promise<number> {
  const file = Bun.env[RECORD_FILE_VARIABLE];
  const agent = Bun.env[REAL_AGENT_VARIABLE];
  if (file === undefined || agent === undefined || file === "" || agent === "") {
    process.stderr.write(
      `seatd-pipe --check-record runs only under seatd-pipe --check, which sets ${RECORD_FILE_VARIABLE}\n`,
    );
    return USAGE_EXIT;
  }
  const child = Bun.spawn([agent, ...args], {
    env: agentEnvironment(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  for (const name of FORWARDED_SIGNALS) {
    process.on(name, () => child.kill(name));
  }
  appendFileTextSync(
    file,
    `${JSON.stringify({ at: Date.now(), source: RECORDER_SOURCE, pid: process.pid })}\n`,
  );
  const toAgent = pump(Bun.stdin.stream(), {
    file,
    from: "toAgent",
    write: (bytes: Uint8Array): void => {
      child.stdin.write(bytes);
      child.stdin.flush();
    },
  }).then(
    () => child.stdin.end(),
    (error: unknown) => process.stderr.write(`seatd-pipe --check-record: input: ${String(error)}\n`),
  );
  const fromAgent = pump(child.stdout, {
    file,
    from: "fromAgent",
    write: (bytes: Uint8Array): void => {
      process.stdout.write(bytes);
    },
  });
  const code = await child.exited;
  await fromAgent;
  void toAgent.then(
    () => undefined,
    (error: unknown) => process.stderr.write(`seatd-pipe --check-record: ${String(error)}\n`),
  );
  return code;
}

export { REAL_AGENT_VARIABLE, RECORD_FILE_VARIABLE, RECORDER_SOURCE, runCheckRecorder };
