/** `agy` ended as it started, and gave no reason on its pipe. */
class AgyEndedEarly extends Error {}

/** Why an `agy` that a signal ended did not run on: what it wrote before is no reason. None when it ended by itself. */
function killedReasonOf(signal: NodeJS.Signals | number | null | undefined): string | undefined {
  if (signal === null || signal === undefined) {
    return undefined;
  }
  return `agy was killed (${signal})`;
}

export { AgyEndedEarly, killedReasonOf };
