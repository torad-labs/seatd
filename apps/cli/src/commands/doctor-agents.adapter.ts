import type { Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "../cli/cli-environment.types.ts";
import type { DoctorCheck } from "../cli/doctor.policy.ts";
import { agentLinesOf, isStatusOffered, predatesChecks } from "../cli/doctor-agents.policy.ts";

/*
 * Asks the `seatd-pipe` on this PATH what its agent checks found (`seatd-pipe --check --status --json`), which only
 * reads files: the records under the root, the agent's file, and on Linux which build each running pipe session
 * runs. With no `seatd-pipe` on PATH no Desktop pipe session can start here, and doctor says nothing of agents.
 *
 * Its usage (`--help`) is read first. A `seatd-pipe` from before the checks takes an unknown first word for the
 * program to launch, so it is never sent `--check`: doctor would otherwise start a pipe seat.
 */

const PIPE = "seatd-pipe";
/** It reads a few small files; one that takes longer than this is said to have not answered. */
const ANSWER_MS = 10_000;

async function answerOf(
  argv: readonly string[],
  env: Environment,
): Promise<{ readonly code: number; readonly text: string; readonly errors: string }> {
  const asked = Bun.spawn([...argv], { env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => asked.kill("SIGKILL"), ANSWER_MS);
  try {
    const [text, errors] = await Promise.all([
      new Response(asked.stdout).text(),
      new Response(asked.stderr).text(),
    ]);
    const code = await asked.exited;
    return { code, text, errors };
  } finally {
    clearTimeout(timer);
  }
}

async function agentCheckLines(
  env: Environment,
  root: Result<string, string>,
): Promise<readonly DoctorCheck[]> {
  const pipe = Bun.which(PIPE, Object.fromEntries([["PATH", env.PATH ?? ""]]));
  if (pipe === null) {
    return [];
  }
  const usage = await answerOf([pipe, "--help"], env);
  if (!isStatusOffered(`${usage.text}${usage.errors}`)) {
    return predatesChecks(pipe);
  }
  const argv = [pipe, "--check", "--status", "--json"];
  if (root.ok) {
    argv.push("--root", root.value);
  }
  return agentLinesOf(pipe, await answerOf(argv, env));
}

export { agentCheckLines };
