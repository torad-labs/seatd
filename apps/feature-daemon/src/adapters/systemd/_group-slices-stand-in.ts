import type { GroupContainment } from "#features/groups/group-containment.port.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { ran } from "./_process-runs.ts";
import { createSystemdGroupSlices } from "./group-slices.adapter.ts";

/*
 * A stand-in `systemctl` that records what it was asked and answers as systemd does, and a folder standing in for
 * `/sys/fs/cgroup`, for the group slice adapter's integration test.
 */

/** The cgroup path systemd gives the user's slice for group `space`. */
const CONTROL_GROUP =
  "/user.slice/user-1000.slice/user@1000.service/app.slice/app-seatd.slice/app-seatd-space.slice";

/** What `systemctl show` prints for a running slice with no cap set. */
const SHOWN_DEFAULTS: readonly (readonly [property: string, value: string])[] = [
  ["ControlGroup", CONTROL_GROUP],
  ["ActiveState", "active"],
  ["MemoryHigh", "infinity"],
  ["MemoryMax", "infinity"],
  ["CPUQuotaPerSecUSec", "infinity"],
  ["TasksMax", "infinity"],
  ["CPUWeight", "[not set]"],
  ["IOWeight", "[not set]"],
];

interface StandIn {
  readonly binaries: string;
  readonly cgroupRoot: string;
  /** Each command line the stand-in ran, as its arguments. */
  asked(): Promise<readonly (readonly string[])[]>;
}

interface StandInOptions {
  /** Where the stand-in's files go: a folder the test removes. */
  readonly folder: string;
  /** What it prints for `show`. */
  readonly shown?: string;
  readonly exit?: number;
  readonly stderr?: string;
}

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`test group ${raw} is refused`);
  }
  return group.value;
}

/** A `systemctl` that records its arguments and prints `shown` for `show`, exiting `exit` with `stderr` said. */
async function standIn(options: StandInOptions): Promise<StandIn> {
  const at = `${options.folder}/${crypto.randomUUID()}`;
  const binaries = `${at}/bin`;
  await Bun.write(`${at}/shown`, options.shown ?? "");
  await Bun.write(`${at}/stderr`, options.stderr ?? "");
  await Bun.write(
    `${binaries}/systemctl`,
    [
      "#!/bin/sh",
      `for argument in "$@"; do printf '%s\\n' "$argument"; done >> "${at}/asked"`,
      `printf '\\n' >> "${at}/asked"`,
      `cat "${at}/stderr" >&2`,
      `case " $* " in *" show "*) cat "${at}/shown" ;; esac`,
      `exit ${options.exit ?? 0}`,
      "",
    ].join("\n"),
  );
  await ran(["chmod", "+x", `${binaries}/systemctl`]);
  return {
    binaries,
    cgroupRoot: `${at}/cgroup`,
    asked: async (): Promise<readonly (readonly string[])[]> => {
      const file = Bun.file(`${at}/asked`);
      if (!(await file.exists())) {
        return [];
      }
      return (await file.text())
        .split("\n\n")
        .filter((command) => command.length > 0)
        .map((command) => command.split("\n").filter((argument) => argument.length > 0));
    },
  };
}

function slicesOver(stand: StandIn): GroupContainment {
  return createSystemdGroupSlices({
    controlEnv: undefined,
    binaryDirectories: [stand.binaries],
    cgroupRoot: stand.cgroupRoot,
  });
}

/** What `systemctl show` prints for the slice, each property given replacing its default. */
function shownFor(lines: readonly (readonly [property: string, value: string])[]): string {
  const all = new Map([...SHOWN_DEFAULTS, ...lines]);
  return `${[...all].map(([property, value]) => `${property}=${value}`).join("\n")}\n`;
}

/** Writes the slice's cgroup files under the stand-in root, and an empty folder for each scope path given. */
async function cgroupHolding(
  stand: StandIn,
  options: { readonly files: Readonly<Record<string, string>>; readonly scopes: readonly string[] },
): Promise<void> {
  const slice = `${stand.cgroupRoot}${CONTROL_GROUP}`;
  for (const [name, text] of Object.entries(options.files)) {
    await Bun.write(`${slice}/${name}`, text);
  }
  for (const scope of options.scopes) {
    await Bun.write(`${slice}/${scope}/cgroup.procs`, "");
  }
}

export type { StandIn };
export { cgroupHolding, groupNamed, shownFor, slicesOver, standIn };
