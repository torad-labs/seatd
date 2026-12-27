import {
  type ComposedSwitches,
  composeModelSwitches,
  type DesktopHarnessMapRead,
  type SourcedSwitch,
} from "@seatd/pipe-plan";
import { expandHomePath, type PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import { createHarnessMapFiles } from "#adapters/host-files/harness-map-files.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { HarnessMapFiles } from "#features/harnesses/harness-map-files.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { LiveHarnesses } from "./harness-profiles.ts";
import { ABSENT, type HeldMap, lookedAt } from "./model-switch-maps.ts";

/*
 * A pipe seat's model switches while the daemon runs (docs/harness-profiles.md, "Desktop model switches from Splice's
 * harness map"): each profile's own switches, with the Splice map it names laid over them. A plan looks at the map as
 * it is composed, and reads it again only when the look says it changed, so a choice made in Splice reaches the next
 * pipe seat with no reload. The start and each reload look too, for the log and `seatd doctor`. Each change in what a
 * map gives is logged once, wherever it is first seen.
 */

/** What a pipe seat's plan carries: the switch older launchers read alone, and every switch, longest prefix first. */
interface PlanSwitches {
  readonly modelSwitch: PipeModelSwitch | undefined;
  readonly modelSwitches: readonly PipeModelSwitch[] | undefined;
}

/** A change in what a map gives, as the daemon logs it. */
interface MapChange {
  readonly level: "info" | "warn";
  readonly message: string;
}

interface ModelSwitchSource {
  /** The switches a pipe seat of `executable` starts with, `~/` resolved against the host's home. */
  planSwitchesOf(executable: AbsolutePath): PlanSwitches;
  /** Looks at every map a profile names, and says, as it logs, what changed since the last look. */
  refresh(): readonly MapChange[];
  /** Each program's switches in force with the source of each, and each map's state, for `seatd doctor`. */
  describe(): readonly string[];
}

interface ModelSwitchSourceDeps {
  readonly harnesses: Pick<LiveHarnesses, "catalog" | "fileSwitchesOf">;
  /** The built-in profiles and the startup variable's: the defaults a map is laid over. */
  readonly fixed: HarnessCatalog;
  readonly homeDir: string;
  /** Under `profiles` execution policy, seat-writable `$HOME` harness maps are ignored. */
  readonly allowHomeHarnessMap?: boolean | undefined;
  /** Where each change in what a map gives is logged; absent, nowhere. */
  readonly logger?: Logger | undefined;
  /** The files a map is looked at and read through; absent, the host's. */
  readonly files?: HarnessMapFiles | undefined;
}

function stateOf(read: DesktopHarnessMapRead): string {
  switch (read.kind) {
    case "absent":
      return "is not there; the profile's own switches are in force";
    case "unusable":
      return `${read.reason}, so none of it is used; the profile's own switches are in force`;
    case "read":
      return `is read: ${read.rows.length} row(s)`;
    default: {
      const unreachable: never = read;
      return String(unreachable);
    }
  }
}

function changesOf(path: string, read: DesktopHarnessMapRead): readonly MapChange[] {
  const message = `Splice's harness map ${path} ${stateOf(read)}`;
  if (read.kind === "absent") {
    return [];
  }
  if (read.kind === "unusable") {
    return [{ level: "warn", message }];
  }
  return [{ level: "info", message }];
}

function switchLine(provider: string, entry: SourcedSwitch): string {
  const { modelSwitch, source } = entry;
  const argv = [modelSwitch.translator, ...(modelSwitch.translatorArgs ?? [])].join(" ");
  return `${provider}: ${modelSwitch.prefix} starts ${argv} (from ${source})`;
}

/** What every part of the source reads: its deps, the files maps are looked at through, and each map as last read. */
interface SourceState {
  readonly deps: ModelSwitchSourceDeps;
  readonly files: HarnessMapFiles;
  readonly held: Map<string, HeldMap>;
}

interface ProfileSwitches extends ComposedSwitches {
  readonly isMapInForce: boolean;
}

function mapPathOf(state: SourceState, profile: HarnessProfile): string | undefined {
  if (state.deps.allowHomeHarnessMap === false) {
    return undefined;
  }
  const section = profile.pipeHarnessMap;
  if (section === undefined) {
    return undefined;
  }
  return expandHomePath(section.file, state.deps.homeDir);
}

function heldMapOf(state: SourceState, profile: HarnessProfile): DesktopHarnessMapRead {
  const path = mapPathOf(state, profile);
  if (path === undefined) {
    return ABSENT;
  }
  return state.held.get(path)?.read ?? ABSENT;
}

function expandSwitch(state: SourceState, modelSwitch: PipeModelSwitch): PipeModelSwitch {
  return { ...modelSwitch, translator: expandHomePath(modelSwitch.translator, state.deps.homeDir) };
}

function composeFor(state: SourceState, profile: HarnessProfile): ProfileSwitches {
  const { deps } = state;
  const map = heldMapOf(state, profile);
  const composed = composeModelSwitches({
    live: profile.pipeModelSwitches,
    defaults: deps.fixed.profileOf(profile.provider)?.pipeModelSwitches,
    overrides: deps.harnesses.fileSwitchesOf(profile.provider),
    program: profile.pipeHarnessMap?.program,
    families: profile.pipeHarnessMap?.families ?? [],
    harnesses: profile.pipeHarnessMap?.harnesses ?? {},
    map,
  });
  const switches = composed.switches.map((entry) => ({
    ...entry,
    modelSwitch: expandSwitch(state, entry.modelSwitch),
  }));
  return { switches, notes: composed.notes, isMapInForce: map.kind === "read" };
}

/** With a map in force, the first switch is the one older launchers read; with none, the profile's own, as before. */
function planSwitchesFor(state: SourceState, executable: AbsolutePath): PlanSwitches {
  const profile = state.deps.harnesses.catalog.profileOfLaunch({ executable, isShell: false });
  if (profile === undefined) {
    return { modelSwitch: undefined, modelSwitches: undefined };
  }
  const path = mapPathOf(state, profile);
  if (path !== undefined) {
    logged(state, lookAgain(state, new Set([path])));
  }
  const composed = composeFor(state, profile);
  const all = composed.switches.map((entry) => entry.modelSwitch);
  let [modelSwitch] = all;
  if (!composed.isMapInForce) {
    modelSwitch = profile.pipeModelSwitch && expandSwitch(state, profile.pipeModelSwitch);
  }
  if (all.length === 0) {
    return { modelSwitch, modelSwitches: undefined };
  }
  return { modelSwitch, modelSwitches: all };
}

/** The rows of the maps at `changed` that a profile naming them leaves out, each said once with its profile. */
function notesOfChanged(state: SourceState, changed: ReadonlySet<string>): readonly MapChange[] {
  return state.deps.harnesses.catalog.profiles.flatMap((profile) => {
    const path = mapPathOf(state, profile);
    if (path === undefined || !changed.has(path)) {
      return [];
    }
    return composeFor(state, profile).notes.map(
      (note): MapChange => ({ level: "warn", message: `${profile.provider}: ${path}: ${note}` }),
    );
  });
}

/** Looks at each map at `paths`, reading again those whose look changed; answers what they give that changed. */
function lookAgain(state: SourceState, paths: ReadonlySet<string>): readonly MapChange[] {
  const changes: MapChange[] = [];
  const changed = new Set<string>();
  for (const path of paths) {
    const before = state.held.get(path);
    const now = lookedAt(state.files, path, before);
    if (now !== undefined) {
      state.held.set(path, now);
    }
    if (now !== undefined && JSON.stringify(before?.read) !== JSON.stringify(now.read)) {
      changed.add(path);
      changes.push(...changesOf(path, now.read));
    }
  }
  return [...changes, ...notesOfChanged(state, changed)];
}

function logged(state: SourceState, changes: readonly MapChange[]): readonly MapChange[] {
  const { logger } = state.deps;
  if (logger !== undefined) {
    for (const change of changes) {
      logger[change.level](change.message);
    }
  }
  return changes;
}

function refreshMaps(state: SourceState): readonly MapChange[] {
  const paths = new Set(
    state.deps.harnesses.catalog.profiles.flatMap((profile) => mapPathOf(state, profile) ?? []),
  );
  for (const path of state.held.keys()) {
    if (!paths.has(path)) {
      state.held.delete(path);
    }
  }
  return logged(state, lookAgain(state, paths));
}

function describeProfile(state: SourceState, profile: HarnessProfile): readonly string[] {
  const { provider } = profile;
  const path = mapPathOf(state, profile);
  const composed = composeFor(state, profile);
  if (path === undefined && composed.switches.length === 0) {
    return [];
  }
  const lines: string[] = [];
  if (path !== undefined) {
    lines.push(`${provider}: Splice's harness map ${path} ${stateOf(heldMapOf(state, profile))}`);
  }
  lines.push(...composed.notes.map((note) => `${provider}: ${note}`));
  lines.push(...composed.switches.map((entry) => switchLine(provider, entry)));
  if (composed.switches.length === 0) {
    lines.push(`${provider}: no model switches`);
  }
  return lines;
}

/** The model switches of every profile, over the Splice maps they name, as the daemon holds them. */
function createModelSwitchSource(deps: ModelSwitchSourceDeps): ModelSwitchSource {
  const state: SourceState = { deps, files: deps.files ?? createHarnessMapFiles(), held: new Map() };
  return {
    planSwitchesOf: (executable: AbsolutePath): PlanSwitches => planSwitchesFor(state, executable),
    refresh: (): readonly MapChange[] => refreshMaps(state),
    describe: (): readonly string[] =>
      deps.harnesses.catalog.profiles.flatMap((profile) => describeProfile(state, profile)),
  };
}

export type { MapChange, ModelSwitchSource, ModelSwitchSourceDeps, PlanSwitches };
export { createModelSwitchSource };
