/** The most a profile may give a helper program to answer in. */
const MOST_MS = 600_000;

/** How long a profile gives a helper program to answer, in milliseconds; none when it does not say. */
function timeoutOf(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MOST_MS) {
    return value;
  }
  throw new Error("timeoutMs is not a number of milliseconds");
}

export { timeoutOf };
