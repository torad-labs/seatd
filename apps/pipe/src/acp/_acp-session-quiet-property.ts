import fc from "fast-check";
import { checkLimitsOf, type Orderings, orderingsOf, passOf } from "./_acp-model-runs.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import { quietSessionArb } from "./_acp-session-quiet-ops.ts";

/*
 * Shared property harness for the watched (`acp-session-model-quiet.service.test.ts`) and unwatched
 * (`acp-session-model-quiet-unwatched.service.test.ts`) quiet-session suites so CI shards can run both 5,000-ordering
 * properties across separate workers without altering draws, replay flags, or deadlines.
 */

const QUIET_MAX_OPS = 30;
const QUIET_DEFAULT_RUNS = 5000;

interface QuietPropertyRequest {
  readonly hasTranscript: boolean;
  readonly orderings: Orderings;
  readonly seed: number;
  readonly file: string;
}

function drawQuietSeed(): number {
  const [drawn = 0] = fc.sample(fc.noBias(fc.integer()), 1);
  return drawn;
}

function quietSeedOf(text: string | undefined): number {
  if (text === undefined) {
    return drawQuietSeed();
  }
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed)) {
    throw new Error(`ACP_QUIET_SEED must be an integer; got "${text}"`);
  }
  return seed;
}

function quietOrderingsOf(text: string | undefined): Orderings {
  return orderingsOf(QUIET_DEFAULT_RUNS, { name: "ACP_QUIET_RUNS", text });
}

/** Runs the property over drawn sessions, transcript watched or not; throws a find with its replay; says how many. */
async function checkQuietModel(request: QuietPropertyRequest): Promise<number> {
  const { hasTranscript, orderings, seed, file } = request;
  const details = await passOf(
    fc.check(
      // Whether an `agy` reads what one before it was lost holding is not known of a real one: drawn each way.
      fc.asyncProperty(quietSessionArb(QUIET_MAX_OPS), fc.boolean(), async (ops, isRead) => {
        const { broken } = await runQuietModel(ops, hasTranscript, isRead);
        if (broken.length > 0) {
          throw new Error(broken.join("; "));
        }
      }),
      { ...checkLimitsOf(orderings), seed },
    ),
    () => `ACP_QUIET_SEED=${seed} ACP_QUIET_RUNS=${orderings.runs} bun test ${file}`,
  );
  return details.numRuns;
}

export { checkQuietModel, QUIET_MAX_OPS, quietOrderingsOf, quietSeedOf };
