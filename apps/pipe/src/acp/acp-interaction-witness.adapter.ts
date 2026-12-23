import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { witnessRecordOf } from "../check/check-interaction-record.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { isInteractionFact } from "./acp-interaction-kinds.policy.ts";
import type { InteractionObserver, SessionFact } from "./acp-interaction-work.types.ts";

/*
 * The translator's side of a check run's driver witness: when the run that started this translator names a witness
 * file, each fact of who said what to whom is appended to it as a text-free record (`check-interaction-record.policy`)
 * with the time it was kept. The file is named only to a translator the run marked, and the name leaves this
 * process's environment as soon as it is read, so nothing started here, `agy` included, is told it; what `agy` says
 * reaches only the wire record, never this file. A witness that cannot be written is said once and the session goes
 * on without it: what is missing from it is never evidence.
 */

const WITNESS_VARIABLE: string = SEATD_VARIABLE.checkInteractionWitness.current;
const CHECK_RUN_VARIABLE: string = SEATD_VARIABLE.agentCheckRun.current;

/**
 * The observer that keeps the witness, or none when this translator was not started by a check run that asks for one.
 * The witness file's name is taken out of `env`, the environment this process gives what it starts, either way.
 */
function interactionWitnessOf(
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): InteractionObserver | undefined {
  const file = env[WITNESS_VARIABLE];
  delete env[WITNESS_VARIABLE];
  const runMark = env[CHECK_RUN_VARIABLE];
  if (file === undefined || file === "" || runMark === undefined || runMark === "") {
    return undefined;
  }
  const salt = crypto.randomUUID();
  const failure = { isSaid: false };
  return (fact: SessionFact): void => {
    if (!isInteractionFact(fact)) {
      return;
    }
    try {
      appendFileTextSync(
        file,
        `${JSON.stringify({ at: Date.now(), witness: witnessRecordOf(fact, salt) })}\n`,
      );
    } catch (error: unknown) {
      if (!failure.isSaid) {
        failure.isSaid = true;
        log(`seatd-pipe: the check run's interaction witness could not be kept: ${describeError(error)}`);
      }
    }
  };
}

export { interactionWitnessOf };
