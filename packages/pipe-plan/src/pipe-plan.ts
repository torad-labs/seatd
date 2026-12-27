import type {
  ComposedSwitches,
  DesktopHarnessMapRead,
  DesktopHarnessRow,
  PipeHarness,
  SourcedSwitch,
  SwitchLayers,
  SwitchSource,
} from "./pipe-plan.types.ts";
import { isFields } from "./pipe-profile-fields.policy.ts";

/*
 * Splice's `desktop-harnesses.json` as seatd reads it (docs/harness-profiles.md, "Desktop model switches from Splice's
 * harness map"): its `version`, 1 as a number or the string "1", and its `families` rows, each a `family`, a
 * `harness` and whether it is `enabled`. The file is Splice's and grows, so every other key, at either level, is
 * passed over without a word. A file of any other version, or whose `families` is no list, is not used at all.
 */

/** The one version of the map this seatd reads. */
const MAP_VERSION = 1;

function rowOf(raw: unknown): DesktopHarnessRow | undefined {
  if (!isFields(raw)) {
    return undefined;
  }
  const { family, harness, enabled } = raw;
  if (
    typeof family !== "string" ||
    family.length === 0 ||
    typeof harness !== "string" ||
    harness.length === 0
  ) {
    return undefined;
  }
  if (typeof enabled !== "boolean") {
    return undefined;
  }
  return { family, harness, isEnabled: enabled };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function isReadVersion(version: unknown): boolean {
  return version === MAP_VERSION || version === String(MAP_VERSION);
}

/** The map's text read: its rows, each row it could not read named in a note, or why none of it is used. */
function readDesktopHarnessMap(text: string): Exclude<DesktopHarnessMapRead, { readonly kind: "absent" }> {
  const map = parsed(text);
  if (!isFields(map)) {
    return { kind: "unusable", reason: "is not a JSON object" };
  }
  if (!isReadVersion(map.version)) {
    return {
      kind: "unusable",
      reason: `has version ${JSON.stringify(map.version ?? null)}; this seatd reads version ${MAP_VERSION}`,
    };
  }
  if (!Array.isArray(map.families)) {
    return { kind: "unusable", reason: "has no `families` list" };
  }
  const rows: DesktopHarnessRow[] = [];
  const notes: string[] = [];
  for (const [index, raw] of map.families.entries()) {
    const row = rowOf(raw);
    if (row === undefined) {
      notes.push(`families[${index}] has no family, harness and enabled, so it is left out`);
    } else {
      rows.push(row);
    }
  }
  return { kind: "read", rows, notes };
}

/*
 * A program's model switches as its three sources give them (docs/harness-profiles.md, "Desktop model switches from
 * Splice's harness map"): per prefix, Splice's map over seatd's defaults, and the profiles file's own
 * `pipeModelSwitches` over both. With no map seatd can use, the switches are the profile's, exactly as before the map.
 */

function longestFirst(switches: Iterable<SourcedSwitch>): readonly SourcedSwitch[] {
  return [...switches].sort(
    (left, right) => right.modelSwitch.prefix.length - left.modelSwitch.prefix.length,
  );
}

function harnessOf(layers: SwitchLayers, harness: string): PipeHarness | undefined {
  if (!Object.hasOwn(layers.harnesses, harness)) {
    return undefined;
  }
  return layers.harnesses[harness];
}

/** With no map seatd can use: the profile's own switches, from the file when it sets them, else the defaults. */
function ownSwitches(layers: SwitchLayers): ComposedSwitches {
  let source: SwitchSource = "built-in";
  if (layers.overrides !== undefined) {
    source = "harness-profiles.json";
  }
  return { switches: (layers.live ?? []).map((modelSwitch) => ({ modelSwitch, source })), notes: [] };
}

/** Why a row is left out, or undefined when it is one seatd reads; a family is read once. */
function refusalOf(
  layers: SwitchLayers,
  row: DesktopHarnessRow,
  seen: ReadonlySet<string>,
): string | undefined {
  if (!layers.families.includes(row.family)) {
    return `the row of family '${row.family}', which pipeHarnessMap.families does not name, is left out`;
  }
  if (seen.has(row.family)) {
    return `family '${row.family}' has a second row, which is left out`;
  }
  return undefined;
}

/**
 * Splice's rows laid over `byPrefix`. Splice decides every prefix of every harness seatd can start, so those leave
 * the defaults first; a family on a harness seatd can start, while enabled, brings that harness's switches back.
 */
function laySplice(
  layers: SwitchLayers,
  rows: readonly DesktopHarnessRow[],
  byPrefix: Map<string, SourcedSwitch>,
): readonly string[] {
  for (const harness of Object.values(layers.harnesses)) {
    for (const prefix of harness.prefixes) {
      byPrefix.delete(prefix);
    }
  }
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const refusal = refusalOf(layers, row, seen);
    seen.add(row.family);
    const harness = harnessOf(layers, row.harness);
    if (refusal !== undefined) {
      notes.push(refusal);
    } else if (row.isEnabled && row.harness !== layers.program && harness === undefined) {
      notes.push(
        `family '${row.family}' runs on '${row.harness}', which pipeHarnessMap.harnesses has no translator for, so it has no switch`,
      );
    } else if (row.isEnabled && harness !== undefined) {
      const { prefixes, ...translator } = harness;
      for (const prefix of prefixes) {
        byPrefix.set(prefix, { modelSwitch: { prefix, ...translator }, source: "splice" });
      }
    }
  }
  return notes;
}

/** Each source laid over the one before it, by prefix. */
function composeModelSwitches(layers: SwitchLayers): ComposedSwitches {
  const { map } = layers;
  if (map.kind !== "read") {
    return ownSwitches(layers);
  }
  const byPrefix = new Map<string, SourcedSwitch>();
  for (const modelSwitch of layers.defaults ?? []) {
    byPrefix.set(modelSwitch.prefix, { modelSwitch, source: "built-in" });
  }
  const rowNotes = laySplice(layers, map.rows, byPrefix);
  for (const modelSwitch of layers.overrides ?? []) {
    byPrefix.set(modelSwitch.prefix, { modelSwitch, source: "harness-profiles.json" });
  }
  return { switches: longestFirst(byPrefix.values()), notes: [...map.notes, ...rowNotes] };
}

export type {
  ComposedSwitches,
  DesktopHarnessMapRead,
  PipeHarnessMap,
  SourcedSwitch,
  SwitchLayers,
} from "./pipe-plan.types.ts";
export { composeModelSwitches, readDesktopHarnessMap };
