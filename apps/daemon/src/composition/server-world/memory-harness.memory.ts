import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { harnessCatalogFrom } from "#composition/harness-profile-config.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { ProviderFileFacts, ProviderTrustSettings } from "#features/seats/provider-trust.types.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";

/** The executables the seat's trust looks for on this machine. */
const MACHINE_FILES: ReadonlySet<string> = new Set(["/usr/bin/claude", "/usr/bin/codex", "/bin/bash"]);
/** The local harness, where the local profile looks first, on a machine that has one installed. */
const LOCAL_HARNESS_FILE = "/usr/bin/openclaw";

/** The daemon's own environment, which a declared seat inherits. Its names are data, as the test root keeps them. */
export const SEAT_ENV: Readonly<Record<string, string>> = Object.fromEntries([["SHELL", "/bin/bash"]]);

/** This legacy fleet world explicitly opts into lifecycle wakes and profile allowlisting. */
export function harnessesOf(harnessProfiles: string | undefined): HarnessCatalog {
  const wakeProfiles = [
    { provider: "claude", wakeText: "seat lifecycle wake — reply ok" },
    { provider: "codex", wakeText: "seat lifecycle wake — reply ok" },
    { provider: "shell", executable: { kind: "loginShell", fallback: "/bin/sh" } },
    {
      provider: "local",
      executable: { kind: "localHarness", basename: "openclaw" },
      endpointEnv: "OPENAI_BASE_URL",
    },
  ];
  const configured: unknown[] = JSON.parse(harnessProfiles ?? "[]");
  const catalog = harnessCatalogFrom(JSON.stringify([...wakeProfiles, ...configured]));
  if (!catalog.ok) {
    throw new Error(`${SEATD_VARIABLE.harnessProfiles.current} ${catalog.error}`);
  }
  return catalog.value;
}

/** Trust's settings, with its allowlist and local harness from the profiles. */
export function trustSettingsOf(harnesses: HarnessCatalog): ProviderTrustSettings {
  return {
    execPolicy: "profiles",
    allowlist: harnesses.allowlist,
    localHarnessBasename: harnesses.localHarnessBasename,
    localHarnessOverride: undefined,
    providerBinDirOverride: undefined,
    daemonExecutableDir: undefined,
    homeDir: "/home/op",
  };
}

/**
 * The executables on the machine. Every harness a profile names is installed in /usr/bin, the local
 * one only when the test says so.
 */
export function machineFilesOf(harnesses: HarnessCatalog, hasLocalHarness: boolean): ReadonlySet<string> {
  const files = new Set<string>(MACHINE_FILES);
  for (const name of harnesses.allowlist) {
    files.add(`/usr/bin/${name}`);
  }
  if (hasLocalHarness) {
    files.add(LOCAL_HARNESS_FILE);
  }
  return files;
}

/** The machine's files as trust and a declared start look them up: its executables are regular files, nothing is a directory. */
export function machineLookupOf(machineFiles: ReadonlySet<string>): ProviderFileFacts {
  return {
    isRegularFile: (path: AbsolutePath): boolean => machineFiles.has(path),
    isExecutableFile: (path: AbsolutePath): boolean => machineFiles.has(path),
    isDirectory: (): boolean => false,
    realPathOf: (path: AbsolutePath): AbsolutePath | undefined => {
      if (machineFiles.has(path)) {
        return path;
      }
      return undefined;
    },
  };
}
