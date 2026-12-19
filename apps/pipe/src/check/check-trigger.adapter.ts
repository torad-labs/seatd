import { placeRoot } from "@seatd/client/root-finder";
import { openToAppendSync } from "../adapters/host-files/append-file.adapter.ts";
import { closeFileSync } from "../adapters/host-files/check-files.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { hostLinuxPid } from "../composition/platform.ts";
import { agentFileOn, readAttempt, readRecords, thisBuild, triggerLogsOf } from "./check-host.adapter.ts";
import { CHECK_RUN_VARIABLE } from "./check-launch.policy.ts";
import { loadChecks } from "./check-load.adapter.ts";
import { dueAt } from "./check-trigger.policy.ts";

/*
 * The session-start hook: when `seatd-pipe --acp` starts for a session, it looks, without waiting on it, whether the
 * agent it runs has changed since its latest check (`check-trigger.policy.ts`), and if so starts
 * `seatd-pipe --check <harness> --trigger agentChange` on its own, detached from the session, its output in the
 * records folder. The session never waits for it and nothing it does can fail the session. The check's own
 * translator never starts one, nor does a translator given an agent other than the check's (`--acp-bin`).
 */

const ACP_FLAG = "--acp";
const OTHER_AGENT_FLAG = "--acp-bin";

/**
 * Starts the check on its own, its output added to the end of its logs: two sessions starting at once may both
 * start one (the second finds the lock and says so), and neither cuts what the other wrote.
 */
function startDetached(
  env: Readonly<Record<string, string | undefined>>,
  input: { readonly root: string; readonly harness: string },
): void {
  const self = ownSelfCommand(hostLinuxPid());
  const logs = triggerLogsOf(input.root, input.harness);
  const output = openToAppendSync(logs.output);
  try {
    const errors = openToAppendSync(logs.errors);
    try {
      const started = Bun.spawn(
        [self.path, ...self.leadingArgs, "--check", input.harness, "--trigger", "agentChange"],
        { env, stdin: "ignore", stdout: output, stderr: errors, detached: true },
      );
      started.unref();
    } finally {
      closeFileSync(errors);
    }
  } finally {
    closeFileSync(output);
  }
}

async function startIfChanged(argv: readonly string[]): Promise<void> {
  const env: Readonly<Record<string, string | undefined>> = { ...Bun.env };
  if (env[CHECK_RUN_VARIABLE] !== undefined || argv.some((arg) => arg.startsWith(OTHER_AGENT_FLAG))) {
    return;
  }
  const placed = await placeRoot({ rootFlag: undefined, env });
  if (!placed.ok) {
    return;
  }
  const root = placed.value;
  const checks = Object.values(loadChecks(root).checks).filter((check) => check.launch[0] === ACP_FLAG);
  for (const check of checks) {
    const agentFile = agentFileOn(check.agent, env.PATH);
    const records = readRecords(root, check.harness);
    const attempted = readAttempt(root, check.harness);
    if (agentFile !== undefined) {
      const due = dueAt("agentChange", { check, records, attempted, build: thisBuild(), agentFile });
      if (due.isDue) {
        startDetached(env, { root, harness: check.harness });
      }
    }
  }
}

/** Starts a check in the background when the agent changed; never waits, never throws. */
function startCheckOnAgentChange(argv: readonly string[]): void {
  startIfChanged(argv).then(
    () => undefined,
    (error: unknown) =>
      process.stderr.write(`seatd-pipe: the agent check's session-start hook: ${String(error)}\n`),
  );
}

export { startCheckOnAgentChange };
