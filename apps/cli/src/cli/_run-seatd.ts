import { sink } from "../commands/_messaging-run-fixtures.ts";
import { runSeatd } from "./seatd-run.service.ts";

/** Runs `seatd` with `argv` in this process, from a terminal with an empty environment, and keeps what it printed. */
async function run(
  ...argv: string[]
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const { out, err, output } = sink();
  const code = await runSeatd({
    argv,
    environment: { env: {}, cwd: "/work/here", isStdinTty: true, output, readStdin: async () => "" },
  });
  return { code, out, err };
}

export { run };
