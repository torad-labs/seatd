import { APPLETS, buildScript, makeInstalled } from "../adapters/host-files/_install-tree.ts";
import type { Output } from "../cli/cli-environment.types.ts";
import type { UpgradeMode } from "../cli/upgrade-command.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { upgradeCommand } from "./upgrade.handler.ts";

/*
 * The world `seatd upgrade`'s tests run it in: a release served over HTTP from the test, built as a real tar.gz laid
 * out as the release workflow lays one out; an installed folder of an older build; and a stand-in `systemctl`, the one
 * fake, which says which units are running and writes down every call.
 */

const PLATFORM = "linux-x86_64";
const NEWER = "99.1.0";
const OLD_BUILD = "0.0.1";
const REDIRECT = 302;
const NOT_FOUND = 404;
/** The units the stand-in reports running: the daemon, the gateway and the holder; the mirror is not. */
const RUNNING_UNITS: readonly string[] = ["seatd.service", "seatd-web.service", "seatd-holder.service"];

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

/** A release's archive, as pack-release.sh makes one: one folder holding the build, its links, a unit and a notice. */
async function releaseArchive(
  home: string,
  input: { readonly version: string; readonly isBroken: boolean },
): Promise<Uint8Array> {
  const { version } = input;
  const name = `seatd-${version}-${PLATFORM}`;
  const tree = `${home}/pack-${version}`;
  let executable = buildScript(version);
  if (input.isBroken) {
    executable = BROKEN_BUILD;
  }
  await Bun.write(`${tree}/${name}/seatd`, executable);
  await Bun.write(`${tree}/${name}/libseatd_screen.so`, `library ${version}`);
  await Bun.write(`${tree}/${name}/seatd.service`, UNIT_FILE);
  await Bun.write(`${tree}/${name}/LICENSE`, "MIT\n");
  await run(["chmod", "755", `${tree}/${name}/seatd`]);
  await Promise.all(APPLETS.map((applet) => run(["ln", "-s", "seatd", `${tree}/${name}/${applet}`])));
  await run(["tar", "-czf", `${tree}/${name}.tar.gz`, name], tree);
  return await Bun.file(`${tree}/${name}.tar.gz`).bytes();
}

/** A releases page whose latest is `latest`, its checksums true or not, and every path it was asked for. */
async function releaseServer(
  home: string,
  options: { readonly latest: string; readonly isChecksumWrong?: boolean; readonly isBroken?: boolean },
): Promise<{ readonly base: string; readonly asked: string[] }> {
  const archive = await releaseArchive(home, {
    version: options.latest,
    isBroken: options.isBroken === true,
  });
  const file = `seatd-${options.latest}-${PLATFORM}.tar.gz`;
  let digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (options.isChecksumWrong === true) {
    digest = new Bun.CryptoHasher("sha256").update("other bytes").digest("hex");
  }
  const asked: string[] = [];
  const download = `/releases/download/v${options.latest}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request: Request): Response {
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
      if (pathname === `${download}/${file}`) {
        return new Response(archive.slice());
      }
      return new Response("not found", { status: NOT_FOUND });
    },
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}/releases`, asked };
}

/** A `systemctl` that says the running units are active, fails a restart of `failing`, and writes down every call. */
async function systemdStandIn(
  home: string,
  failing = "",
): Promise<{ readonly folder: string; readonly log: string }> {
  const folder = `${home}/systemd`;
  const log = `${home}/systemctl.log`;
  await Bun.write(
    `${folder}/systemctl`,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      "shift",
      'case "$1" in',
      `  is-active) for unit in ${RUNNING_UNITS.join(" ")}; do [ "$unit" = "$3" ] && exit 0; done; exit 3 ;;`,
      `  restart) [ "$2" = '${failing}' ] && { echo "Job for $2 failed." >&2; exit 1; }; exit 0 ;;`,
      "esac",
      "exit 1",
      "",
    ].join("\n"),
  );
  await run(["chmod", "755", `${folder}/systemctl`]);
  await Bun.write(log, "");
  return { folder, log };
}

/** A fresh home: an installed folder of an older build, whose seatd-holder is a copy, as an older hand install made. */
function newHome(): { readonly home: string; readonly installed: string } {
  const home = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-upgrade-${crypto.randomUUID()}`;
  folders.push(home);
  const installed = `${home}/lib/seatd`;
  makeInstalled(installed, {
    executable: buildScript(OLD_BUILD),
    library: `library ${OLD_BUILD}`,
    copies: ["seatd-holder"],
  });
  return { home, installed };
}

/** How a run ended, and the one JSON line it printed. */
interface UpgradeRun {
  readonly exitCode: number;
  readonly reply: Record<string, unknown>;
}

/** `seatd --json upgrade` in the world: the installed folder, this platform's archives and the stand-in systemctl. */
async function upgrade(input: {
  readonly mode: UpgradeMode;
  readonly home: string;
  readonly installed: string;
  readonly base: string;
  readonly systemctl: string;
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
  const env = Object.fromEntries([["SEATD_RELEASE_URL", input.base]]);
  const exitCode = await upgradeCommand(
    { name: "upgrade", mode: input.mode },
    {
      environment: { env, cwd: input.home, isStdinTty: false, output, readStdin: () => Promise.resolve("") },
      rootFlag: `${input.home}/root`,
      report: { command: "upgrade", isJson: true, output, looks: PLAIN_LOOKS },
      host: {
        install: { folder: input.installed, executable: `${input.installed}/seatd` },
        platform: PLATFORM,
        systemctlFolders: [input.systemctl],
      },
    },
  );
  if (out.length !== 1) {
    throw new Error(`upgrade printed ${out.length} lines, not one JSON line: ${JSON.stringify(out)}`);
  }
  return { exitCode, reply: JSON.parse(out[0] ?? "") };
}

/** What a folder holds with the build of `version` installed in it, every applet a link. */
function installedBuild(version: string): Readonly<Record<string, string>> {
  return {
    "/libseatd_screen.so": `file 644: library ${version}`,
    "/seatd": `file 755: ${buildScript(version)}`,
    ...Object.fromEntries(APPLETS.map((applet) => [`/${applet}`, "link -> seatd"])),
  };
}

/** `picture` with every path moved under the kept build's folder, as it is once kept. */
function keptAs(picture: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return {
    "/.seatd-previous": "folder",
    ...Object.fromEntries(Object.entries(picture).map(([path, entry]) => [`/.seatd-previous${path}`, entry])),
  };
}

/** Every call the stand-in systemctl took, in order. */
async function systemctlCalls(log: string): Promise<readonly string[]> {
  return (await Bun.file(log).text()).split("\n").filter((line) => line !== "");
}

export {
  cleanUpWorld,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  releaseServer,
  systemctlCalls,
  systemdStandIn,
  upgrade,
};
