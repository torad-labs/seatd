import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import {
  APPLETS,
  type BuildSays,
  buildScript,
  makeInstalled,
  pictureOf,
} from "../adapters/host-files/_install-tree.ts";
import type { DiskFlush } from "../adapters/host-files/durable-files.adapter.ts";
import type { Output } from "../cli/cli-environment.types.ts";
import type { UpgradeMode } from "../cli/upgrade-command.policy.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { upgradeCommand } from "./upgrade.handler.ts";

/*
 * The world `seatd upgrade`'s tests run it in: a release served over HTTP from the test, built as a real tar.gz laid
 * out as pack-release.sh lays one out; an installed folder of an older build; and a root whose seatd.db a test may set.
 * The stand-in systemctl is _systemd-stand-in.ts.
 */

const PLATFORM = "linux-x86_64";
const NEWER = "99.1.0";
const OLD_BUILD = "0.0.1";
/** What a release built now says of itself: its schema, and that its library loads. */
const RELEASE_SAYS: BuildSays = { schema: DATABASE_SCHEMA, loads: true };
const REDIRECT = 302;
const NOT_FOUND = 404;

const folders: string[] = [];
const servers: { stop(isForced: boolean): unknown }[] = [];

/** Stops every server and removes every folder the tests made. */
async function cleanUpWorld(): Promise<void> {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  await Promise.all(folders.splice(0).map((folder) => Bun.spawn(["rm", "-rf", folder]).exited));
}

async function run(command: readonly string[], cwd = "/"): Promise<void> {
  const child = Bun.spawn([...command], { cwd, stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) {
    throw new Error(`${command.join(" ")} exited ${code}: ${stderr}`);
  }
}

/** A unit file, as the archive carries one beside the build, which an upgrade never installs. */
const UNIT_FILE = ["[Unit]", "Description=seatd", ""].join("\n");

/** A build that cannot run on this host, as one built for a newer C library than it has. */
const BROKEN_BUILD = "#!/bin/sh\necho 'version GLIBC_2.99 not found' >&2\nexit 1\n";

/** How a test's release is made: what its build says, whether it runs at all, and any applets beyond today's. */
interface ReleaseShape {
  readonly says?: BuildSays | undefined;
  readonly isBroken?: boolean | undefined;
  readonly linkTarget?: string | undefined;
  readonly extraApplets?: readonly string[] | undefined;
}

/** A release's archive, as pack-release.sh makes one: one folder holding the build, its links, a unit and a notice. */
async function releaseArchive(home: string, version: string, shape: ReleaseShape): Promise<Uint8Array> {
  const name = `seatd-${version}-${PLATFORM}`;
  const tree = `${home}/pack-${version}-${crypto.randomUUID()}`;
  let executable = buildScript(version, shape.says ?? RELEASE_SAYS);
  if (shape.isBroken === true) {
    executable = BROKEN_BUILD;
  }
  await Bun.write(`${tree}/${name}/seatd`, executable);
  await Bun.write(`${tree}/${name}/libseatd_screen.so`, `library ${version}`);
  await Bun.write(`${tree}/${name}/seatd.service`, UNIT_FILE);
  await Bun.write(`${tree}/${name}/LICENSE`, "MIT\n");
  await run(["chmod", "755", `${tree}/${name}/seatd`]);
  const applets = [...APPLETS, ...(shape.extraApplets ?? [])];
  const target = shape.linkTarget ?? "seatd";
  await Promise.all(applets.map((applet) => run(["ln", "-s", target, `${tree}/${name}/${applet}`])));
  await run(["tar", "-czf", `${tree}/${name}.tar.gz`, name], tree);
  return await Bun.file(`${tree}/${name}.tar.gz`).bytes();
}

/** A releases page and what a test saw of it: its base, every path asked for, and when the archive was first asked. */
interface ReleaseServer {
  readonly base: string;
  readonly asked: string[];
  readonly archiveAsked: Promise<void>;
}

/**
 * A releases page whose latest is `latest`, serving the archive of `serves` (the latest unless named), its checksums
 * true or not. With `gate`, the archive's answer waits for it, so a test can hold a run part way.
 */
async function releaseServer(
  home: string,
  options: ReleaseShape & {
    readonly latest: string;
    readonly serves?: string | undefined;
    readonly isChecksumWrong?: boolean | undefined;
    readonly gate?: Promise<void> | undefined;
    /** Where the archive's download redirects instead of answering, as a release host hands it to its storage. */
    readonly archiveRedirect?: string | undefined;
  },
): Promise<ReleaseServer> {
  const version = options.serves ?? options.latest;
  const archive = await releaseArchive(home, version, options);
  const file = `seatd-${version}-${PLATFORM}.tar.gz`;
  let digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (options.isChecksumWrong === true) {
    digest = new Bun.CryptoHasher("sha256").update("other bytes").digest("hex");
  }
  const asked: string[] = [];
  const archiveAsked = Promise.withResolvers<void>();
  const download = `/releases/download/v${version}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      if (pathname === "/releases/latest") {
        return new Response(null, {
          status: REDIRECT,
          headers: { location: `/releases/tag/v${options.latest}` },
        });
      }
      if (pathname === `${download}/sha256sums.txt`) {
        return new Response(`${digest}  ${file}\n`);
      }
      if (pathname === `${download}/${file}` && options.archiveRedirect !== undefined) {
        return new Response(null, { status: REDIRECT, headers: { location: options.archiveRedirect } });
      }
      if (pathname === `${download}/${file}`) {
        archiveAsked.resolve();
        await options.gate;
        return new Response(archive.slice());
      }
      return new Response("not found", { status: NOT_FOUND });
    },
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}/releases`, asked, archiveAsked: archiveAsked.promise };
}

/** A fresh home: an installed folder of an older build, whose seatd-holder is a copy, as an older hand install made. */
function newHome(): {
  readonly home: string;
  readonly installed: string;
  readonly root: string;
} {
  const home = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-upgrade-${crypto.randomUUID()}`;
  folders.push(home);
  const installed = `${home}/lib/seatd`;
  makeInstalled(installed, {
    executable: buildScript(OLD_BUILD),
    library: `library ${OLD_BUILD}`,
    copies: ["seatd-holder"],
  });
  return { home, installed, root: `${home}/root` };
}

/** What says systemd booted in a test's world: a folder made when it did, one never made when it did not. */
async function systemdMarker(home: string, isSystemdHere: boolean): Promise<string> {
  const marker = `${home}/run-systemd-system`;
  if (isSystemdHere) {
    await run(["mkdir", "-p", marker]);
  }
  return marker;
}

/** How a run ended, and the one JSON line it printed. */
interface UpgradeRun {
  readonly exitCode: number;
  readonly reply: Record<string, unknown>;
}

/**
 * `seatd --json upgrade` in the world: the installed folder, this platform's archives, the stand-in systemctl, and a
 * process table of the test's own (none running unless it gives one), so nothing of this machine's processes, user
 * manager or seatd is read. Systemd booted only where `isSystemdHere` says so.
 */
async function upgrade(input: {
  readonly mode: UpgradeMode;
  readonly home: string;
  readonly installed: string;
  readonly base: string;
  readonly systemctl: string;
  readonly processes?: ProcessFacts | undefined;
  readonly isSystemdHere?: boolean | undefined;
  /** The platform the installed build is of, when it is not this machine's. */
  readonly builtPlatform?: string | undefined;
  /** How writes reach the disk: this host's own unless a test gives one. */
  readonly disk?: DiskFlush | undefined;
  readonly shouldAbandonLegacyWorkflows?: boolean;
}): Promise<UpgradeRun> {
  const out: string[] = [];
  const output: Output = {
    out: (line: string): void => {
      out.push(line);
    },
    err: (line: string): void => {
      out.push(line);
    },
  };
  const env = Object.fromEntries([
    ["SEATD_RELEASE_URL", input.base],
    ["XDG_RUNTIME_DIR", `${input.home}/run`],
  ]);
  const exitCode = await upgradeCommand(
    {
      name: "upgrade",
      mode: input.mode,
      shouldAbandonLegacyWorkflows: input.shouldAbandonLegacyWorkflows === true,
    },
    {
      environment: { env, cwd: input.home, isStdinTty: false, output, readStdin: () => Promise.resolve("") },
      rootFlag: `${input.home}/root`,
      report: { command: "upgrade", isJson: true, output, looks: PLAIN_LOOKS },
      host: {
        install: { folder: input.installed, executable: `${input.installed}/seatd` },
        platform: PLATFORM,
        builtPlatform: input.builtPlatform,
        systemctlFolders: [input.systemctl],
        systemdBooted: await systemdMarker(input.home, input.isSystemdHere === true),
        processes: input.processes ?? createProcessFactsMemory(),
        disk: input.disk,
      },
    },
  );
  if (out.length !== 1) {
    throw new Error(`upgrade printed ${out.length} lines, not one JSON line: ${JSON.stringify(out)}`);
  }
  return { exitCode, reply: JSON.parse(out[0] ?? "") };
}

/** What a folder holds with the build of `version` installed in it, every applet a link. */
function installedBuild(version: string, says: BuildSays = RELEASE_SAYS): Readonly<Record<string, string>> {
  return {
    "/libseatd_screen.so": `file 644: library ${version}`,
    "/seatd": `file 755: ${buildScript(version, says)}`,
    ...Object.fromEntries(APPLETS.map((applet) => [`/${applet}`, "link -> seatd"])),
  };
}

/** `picture` moved under the kept build's folder, with the schema it opens written beside it when it was kept. */
function keptAs(
  picture: Readonly<Record<string, string>>,
  schema: number = DATABASE_SCHEMA,
): Readonly<Record<string, string>> {
  return {
    "/.seatd-previous": "folder",
    "/.seatd-previous/.database-schema": `file 644: ${schema}\n`,
    ...Object.fromEntries(Object.entries(picture).map(([path, entry]) => [`/.seatd-previous${path}`, entry])),
  };
}

/** The upgrade lock's file, which a run that took the lock leaves empty beside the build for the next run. */
const LOCK_FILE = "/.seatd-upgrade.lock";

/** Every entry of an installed folder but the lock's file: the build, the kept build, and anything a run left. */
function buildPicture(folder: string): Readonly<Record<string, string>> {
  const { [LOCK_FILE]: lock, ...rest } = pictureOf(folder);
  if (lock !== undefined && !lock.endsWith(": ")) {
    throw new Error(`the lock's file holds something: ${lock}`);
  }
  return rest;
}

export type { UpgradeRun };
export {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  PLATFORM,
  RELEASE_SAYS,
  releaseServer,
  run,
  upgrade,
};
