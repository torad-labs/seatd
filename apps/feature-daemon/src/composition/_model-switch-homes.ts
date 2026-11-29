import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import { createHarnessProfilesFile } from "#adapters/host-files/harness-profiles-file.adapter.ts";
import { absolute, load } from "./_daemon-config-rig.ts";
import { loadLiveHarnesses } from "./harness-profiles.ts";
import { createModelSwitchSource, type ModelSwitchSource } from "./model-switch-source.ts";

/*
 * What the model switch tests share: a home of each test's own under /tmp, holding Splice's map at the path the
 * shipped Claude profile names and seatd's own `harness-profiles.json`, and the shared fixture, the map exactly as
 * Splice's version 1 writer renders it (fixtures/splice-harness-map/README.md).
 */

const FIXTURE = new URL("../../../../fixtures/splice-harness-map/desktop-harnesses.v1.json", import.meta.url);
const MAP_IN_HOME = ".splice/state/desktop-harnesses.json";

export const CLAUDE = absolute("/usr/local/bin/claude");
export const AGY_PREFIX = "claude-antigravity--";
/** The prefixes the shipped Claude profile gives Codex, longest first. */
export const CODEX_PREFIXES: readonly string[] = ["claude-openai--", "claude-codex--", "claude-oai--"];

/** The shared fixture's bytes. */
export function fixtureText(): Promise<string> {
  return Bun.file(FIXTURE).text();
}

/** A family row as the map holds it. */
export interface FamilyRow {
  readonly family: string;
  readonly harness: string;
  readonly enabled: unknown;
}

/** The fixture with its `families` rows replaced, every other key as Splice wrote it. */
export async function fixtureWithFamilies(families: readonly FamilyRow[]): Promise<string> {
  const map: Readonly<Record<string, unknown>> = JSON.parse(await fixtureText());
  return JSON.stringify({ ...map, families });
}

export interface Home {
  readonly path: string;
  /** Where the shipped Claude profile reads Splice's map in this home. */
  readonly mapPath: string;
  writeMap(text: string): Promise<void>;
  write(relative: string, text: string): Promise<void>;
  /** The source over this home's files, its maps read once. */
  source(): Promise<ModelSwitchSource>;
}

/** A new home, with `profiles` as its `harness-profiles.json` when given. */
export async function newHome(options: { readonly profiles?: unknown } = {}): Promise<Home> {
  const path = `/tmp/seatd-model-switches-${crypto.randomUUID()}`;
  const profilesPath = absolute(`${path}/harness-profiles.json`);
  const write = async (relative: string, text: string): Promise<void> => {
    await Bun.write(`${path}/${relative}`, text);
  };
  await write(".keep", "");
  if (options.profiles !== undefined) {
    await write("harness-profiles.json", JSON.stringify(options.profiles));
  }
  return {
    path,
    mapPath: `${path}/${MAP_IN_HOME}`,
    writeMap: (text: string): Promise<void> => write(MAP_IN_HOME, text),
    write,
    source: async (): Promise<ModelSwitchSource> => {
      const config = load(["HOME", path]);
      const live = await loadLiveHarnesses({
        fixed: config.harnesses,
        trustSettings: config.trustSettings,
        file: createHarnessProfilesFile(profilesPath),
      });
      if (!live.ok) {
        throw new Error(live.error);
      }
      const source = createModelSwitchSource({
        harnesses: live.value,
        fixed: config.harnesses,
        homeDir: config.trustSettings.homeDir,
      });
      source.refresh();
      return source;
    },
  };
}

/** The switch the shipped Claude profile gives `prefix`, started as `seatd-pipe <mode>` from this home. */
export function seatdPipe(
  home: Home,
  options: { readonly mode: string; readonly prefix: string },
): PipeModelSwitch {
  const { mode, prefix } = options;
  return {
    prefix,
    translator: `${home.path}/.local/bin/seatd-pipe`,
    translatorArgs: [mode],
    standInFlag: "--stands-in-for",
  };
}
