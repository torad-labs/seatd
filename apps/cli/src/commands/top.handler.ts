import { createTtyAdapter } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { TOP_JSON_REASON, TOP_TERMINAL_REASON, type TopCommand } from "../cli/top-command.policy.ts";
import { reportUsage } from "../cli/usage-report.service.ts";
import type { Looks } from "../style/look.policy.ts";
import { runTopView } from "../top/top-run.service.ts";
import { createTopScreen } from "../top/top-screen.service.ts";

/** Why the view cannot be drawn here, or undefined where it can. */
function refusalOf(
  environment: CliEnvironment,
  isJson: boolean,
): typeof TOP_JSON_REASON | typeof TOP_TERMINAL_REASON | undefined {
  if (isJson) {
    return TOP_JSON_REASON;
  }
  if (environment.streams?.out.isTty !== true || !environment.isStdinTty) {
    return TOP_TERMINAL_REASON;
  }
  return undefined;
}

/**
 * `seatd top`: the live view, on a terminal of its own. Asked for JSON, or without a terminal to draw on and read
 * keys from, it refuses as every bad invocation is refused, pointing to `seatd list`, which prints the seats anywhere.
 */
export async function topCommand(input: {
  readonly command: TopCommand;
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  readonly looks: Looks;
  readonly isJson: boolean;
}): Promise<number> {
  const { environment } = input;
  const refusal = refusalOf(environment, input.isJson);
  if (refusal !== undefined) {
    return reportUsage({ command: "top", reason: refusal, isJson: input.isJson, environment });
  }
  const tty = createTtyAdapter();
  const screen = createTopScreen(tty, environment.output);
  screen.open();
  try {
    return await runTopView({ ...input, look: input.looks.out, tty, screen });
  } finally {
    screen.close();
    screen.release();
  }
}
