import { messageOf } from "@seatd/protocol/thrown-error";
import type { AcpSessionDeps, AgyRoster } from "../../acp/acp.types.ts";
import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.adapter.ts";
import { stripChildCredentials } from "../../child-credentials.policy.ts";
import { killedReasonOf } from "./agy-ended-early.policy.ts";
import { agyRosterOf, pickerRosterOf } from "./agy-roster.policy.ts";
import { startSignedIn } from "./agy-sign-in.service.ts";

/* Asks `agy` which models it serves. */

interface RosterOptions extends Pick<AgyState, "retryPasswordStore"> {
  readonly binary: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly children: AgyChildren;
  log(line: string): void;
}

async function readRoster(options: RosterOptions): Promise<AgyRoster> {
  if (!options.children.mayStart()) {
    throw new Error("agy was not asked for its models: the launcher is gone");
  }
  const proc = Bun.spawn({
    cmd: [Bun.which(options.binary) ?? options.binary, "models"],
    env: stripChildCredentials(options.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  options.children.own(proc);
  const [listed, words] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const roster = agyRosterOf(listed);
  if (roster.models.length === 0) {
    const reason = killedReasonOf(proc.signalCode) ?? (words.trim() || listed.trim());
    throw new Error(`agy listed no models: ${reason}`);
  }
  return roster;
}

/**
 * The models, asked for at once so a session need not wait for them; asked again after a failure, or when the caller
 * wants what `agy` serves now, which later callers are then given too.
 */
function agyRosterReader(options: RosterOptions): AcpSessionDeps["readAgyRoster"] {
  let reading: Promise<AgyRoster> | undefined;
  const read: AcpSessionDeps["readAgyRoster"] = (wanted?: {
    readonly isFresh: boolean;
  }): Promise<AgyRoster> => {
    if (wanted?.isFresh === true) {
      reading = undefined;
    }
    reading ??= startSignedIn(() => readRoster(options), options).then(
      pickerRosterOf,
      (error: unknown): never => {
        reading = undefined;
        throw error;
      },
    );
    return reading;
  };
  read().catch((error: unknown): void => options.log(`seatd-pipe: ${messageOf(error)}`));
  return read;
}

export { agyRosterReader, readRoster };
