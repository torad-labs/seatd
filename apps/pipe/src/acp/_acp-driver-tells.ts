import { newsOf } from "../adapters-v2/agy/agy-news.policy.ts";
import { AgyOutput } from "../adapters-v2/agy/agy-pipe-output.service.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";

/*
 * What `agy` does on its own, as a session hears it: `agy` writes each step to its transcript, which the session reads
 * and which the driver tells the session of (`agy-pipe-output.service.ts`). Either may read a step first.
 */

type FirstReader = "driver" | "session";
const FIRST_READERS: readonly FirstReader[] = ["driver", "session"];

/** `agy` at work on its own: each step it is given is read by both, in the order asked for. */
function agyAtWork(
  scene: { readonly agy: FakeAgy; readonly wakeup: { emit(step: WakeupTranscriptStep): void } },
  first: FirstReader,
): (...steps: readonly WakeupTranscriptStep[]) => Promise<void> {
  const { agy, wakeup } = scene;
  const output = new AgyOutput((event) => agy.emit(newsOf(event)));
  const tell = async (step: WakeupTranscriptStep): Promise<void> => {
    output.step(step);
    if (step.kind === "planner" && step.stepIndex !== undefined) {
      for (const [at, { name, input }] of step.toolCalls.entries()) {
        output.call({ id: `call-${step.stepIndex}-${at}`, name, input }, step.stepIndex + at + 1);
      }
    }
    await waitUntil(() => agy.isHeard(), "what the driver told heard");
  };
  return async (...steps): Promise<void> => {
    for (const step of steps) {
      if (first === "driver") {
        await tell(step);
        wakeup.emit(step);
      } else {
        wakeup.emit(step);
        await tell(step);
      }
    }
  };
}

export type { FirstReader };
export { agyAtWork, FIRST_READERS };
