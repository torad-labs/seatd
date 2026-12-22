import { closeScene } from "../acp/_acp-interaction-scene.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import { bridgeRoute, type DesktopRoute, translatorRoute } from "./_desktop-routes.ts";
import { type Shown, shownFrom } from "./_desktop-shown.ts";

/*
 * What Desktop is shown on one route beside the other, down to every field, and what each tells `agy`. Only ids and
 * times no two sessions share are left out, and how live text was cut into pieces.
 */

/** The ids of what a barrier has `agy` ask, which no scenario does. */
const FIRST_BARRIER = 900;
/** Ids and times no two sessions share. Every other field is compared. */
const UNSHARED: ReadonlySet<string> = new Set([
  "uuid",
  "session_id",
  "duration_ms",
  "duration_api_ms",
  "message.id",
  "event.message.id",
]);

function linesOf(route: DesktopRoute): readonly string[] {
  return shownFrom(route.shown).map(({ line }) => line);
}

/** Where two values differ, by path: `-` only the bridge has it, `+` only the translator, `~` they differ. */
function fieldGaps(bridge: JsonRecord, translator: JsonRecord, under = ""): readonly string[] {
  const keys = new Set([...Object.keys(bridge), ...Object.keys(translator)]);
  return [...keys].flatMap((key) => {
    const path = `${under}${key}`;
    const [ours, theirs] = [bridge[key], translator[key]];
    if (UNSHARED.has(path) || JSON.stringify(ours) === JSON.stringify(theirs)) {
      return [];
    }
    if (theirs === undefined) {
      return [`-${path}`];
    }
    if (ours === undefined) {
      return [`+${path}`];
    }
    if (isJsonRecord(ours) && isJsonRecord(theirs)) {
      return fieldGaps(ours, theirs, `${path}.`);
    }
    return [`~${path}`];
  });
}

interface Difference {
  /** What only one of the two shows, in the order Desktop would see it. */
  readonly gaps: readonly string[];
  /** What both show, but with other fields. */
  readonly fields: readonly string[];
}

/** How many lines each pair of tails has in common, in order. */
function commonLines(bridge: readonly Shown[], translator: readonly Shown[]): readonly (readonly number[])[] {
  const common = Array.from({ length: bridge.length + 1 }, () =>
    Array.from({ length: translator.length + 1 }, () => 0),
  );
  for (let i = bridge.length - 1; i >= 0; i -= 1) {
    for (let j = translator.length - 1; j >= 0; j -= 1) {
      const row = common[i] ?? [];
      const below = common[i + 1] ?? [];
      if (bridge[i]?.line === translator[j]?.line) {
        row[j] = (below[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(below[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }
  return common;
}

/** The two lists side by side, by their longest common lines. */
function differences(bridge: readonly Shown[], translator: readonly Shown[]): Difference {
  const common = commonLines(bridge, translator);
  const gaps: string[] = [];
  const fields: string[] = [];
  let [i, j] = [0, 0];
  while (i < bridge.length || j < translator.length) {
    const [ours, theirs] = [bridge[i], translator[j]];
    if (ours !== undefined && ours.line === theirs?.line) {
      const own = fieldGaps(ours.fields, theirs.fields);
      if (own.length > 0) {
        fields.push(`${ours.line}: ${own.join(" ")}`);
      }
      i += 1;
      j += 1;
    } else if (ours !== undefined && (common[i + 1]?.[j] ?? 0) >= (common[i]?.[j + 1] ?? 0)) {
      gaps.push(`- ${ours.line}`);
      i += 1;
    } else {
      gaps.push(`+ ${theirs?.line ?? ""}`);
      j += 1;
    }
  }
  return { gaps, fields };
}

/** Where two clients were shown different things, given every frame each was shown. */
function framesApart(bridge: readonly JsonRecord[], translator: readonly JsonRecord[]): Difference {
  return differences(shownFrom(bridge), shownFrom(translator));
}

/** Everything `agy` was asked and told, but for the barriers a test puts between its lines. */
function toldAgy(route: DesktopRoute): readonly unknown[] {
  return route.scene.agys.flatMap(({ calls, replies }) => [
    ...calls.map(({ method, params }) => ({ method, params })),
    ...replies.filter(({ id }) => Number(id) < FIRST_BARRIER),
  ]);
}

interface Comparison extends Difference {
  /** What each told `agy`. */
  readonly told: { readonly bridge: readonly unknown[]; readonly translator: readonly unknown[] };
}

/** The same scenario on both routes. */
async function compared(scenario: (route: DesktopRoute) => Promise<void>): Promise<Comparison> {
  const bridge = await bridgeRoute();
  const translator = await translatorRoute();
  try {
    await scenario(bridge);
    await scenario(translator);
    const comparison = {
      ...framesApart(bridge.shown, translator.shown),
      told: { bridge: toldAgy(bridge), translator: toldAgy(translator) },
    };
    await translator.gone?.();
    return comparison;
  } finally {
    await Promise.all([closeScene(bridge.scene), closeScene(translator.scene)]);
  }
}

export { compared, framesApart, linesOf };
