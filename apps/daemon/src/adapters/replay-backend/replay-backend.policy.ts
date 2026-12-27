import { err, ok, type Result } from "#kernel/result.ts";

/** A cast line is a triple: elapsed seconds, the event's type, and its data. */
const CAST_EVENT_FIELDS = 3;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

/** The text of a value, or nothing when the sidecar left it out or null. */
function optionalText(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  return String(value);
}

function parseCastEventLine(line: string): Result<CastEvent, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return err(`malformed cast line: ${describeError(error)}`);
  }
  if (!Array.isArray(parsed) || parsed.length < CAST_EVENT_FIELDS) {
    return err("a cast line is not an [elapsed, type, data] triple");
  }
  const [elapsed, type, text] = parsed;
  if (typeof elapsed !== "number") {
    return err("a cast event's elapsed time is not a number");
  }
  return ok({ elapsedSeconds: elapsed, type: String(type), text: String(text) });
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseMarkerLine(line: string): Result<RecordedMarker, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return err(`malformed marker line: ${describeError(error)}`);
  }
  if (!isObject(parsed)) {
    return err("a marker line is not an object");
  }
  const record = parsed;
  if (typeof record.seq !== "number" || typeof record.outputEventCount !== "number") {
    return err("a marker's seq and outputEventCount must be numbers");
  }
  return ok({
    seq: Math.trunc(record.seq),
    marker: String(record.marker),
    outputEventCount: Math.trunc(record.outputEventCount),
    screenModelHash: optionalText(record.screenModelHash),
  });
}

/** One recorded event (`backends/replay/ReplayCast.kt:13-26`). */
interface CastEvent {
  readonly elapsedSeconds: number;
  readonly type: string;
  readonly text: string;
}

/** One marker from a `.markers.jsonl` sidecar (`backends/replay/ReplayCast.kt:13-26`). */
interface RecordedMarker {
  readonly seq: number;
  readonly marker: string;
  readonly outputEventCount: number;
  readonly screenModelHash: string | undefined;
}

interface LoadedCast {
  readonly header: unknown;
  readonly events: readonly CastEvent[];
}

/**
 * Parses an asciicast v2 recording: line 0 is the header object, the rest are
 * `[elapsed, type, data]` events (`backends/replay/ReplayCast.kt:28-36`). Pure over the cast's
 * text — the caller reads the file, because `spawn` is synchronous (docs/architecture.md).
 */
function parseCast(text: string): Result<LoadedCast, string> {
  const lines = nonEmptyLines(text);
  const [headerLine] = lines;
  if (headerLine === undefined) {
    return err("empty cast file");
  }
  let header: unknown;
  try {
    header = JSON.parse(headerLine);
  } catch (error) {
    return err(`malformed cast header: ${describeError(error)}`);
  }
  const events: CastEvent[] = [];
  for (const line of lines.slice(1)) {
    const event = parseCastEventLine(line);
    if (!event.ok) {
      return err(event.error);
    }
    events.push(event.value);
  }
  return ok({ header, events });
}

/** Every output event's data joined, the reference stream a replay must reproduce (`Fidelity.kt:19`). */
function outputOnly(cast: LoadedCast): string {
  return cast.events
    .filter((event) => event.type === "o")
    .map((event) => event.text)
    .join("");
}

/** Verbatim fidelity: the observed output is the recording's output, byte for byte (`Fidelity.kt:30`). */
function verifyVerbatim(observedOutput: string, cast: LoadedCast): boolean {
  return observedOutput === outputOnly(cast);
}

/**
 * Behavioral fidelity: every recorded marker was reached, in its recorded order, a repeated kind as
 * often as it was recorded (`Fidelity.kt:37`).
 */
function verifyBehavioral(reachedMarkers: readonly string[], markers: readonly RecordedMarker[]): boolean {
  const expected = markers.map((marker) => marker.marker);
  return (
    reachedMarkers.length === expected.length &&
    expected.every((kind, index) => reachedMarkers[index] === kind)
  );
}

/**
 * Parses a `.markers.jsonl` sidecar (`backends/replay/ReplayCast.kt:45-54`). An absent sidecar
 * is the caller's business (it passes no text); a present one must parse whole.
 */
function parseMarkers(text: string): Result<readonly RecordedMarker[], string> {
  const markers: RecordedMarker[] = [];
  for (const line of nonEmptyLines(text)) {
    const marker = parseMarkerLine(line);
    if (!marker.ok) {
      return err(marker.error);
    }
    markers.push(marker.value);
  }
  return ok(markers);
}

export type { CastEvent, LoadedCast, RecordedMarker };
export { parseCast, parseMarkers, verifyBehavioral, verifyVerbatim };
