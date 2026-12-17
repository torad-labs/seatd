import { createFlockPathLease } from "../darwin/flock-path-lease.adapter.ts";
import type { HostPlatform } from "../host-platform.ts";
import { createAbstractPathLease } from "../linux/abstract-path-lease.adapter.ts";
import type { PathLeaseHolder, PathLeaseWorld } from "../path-lease.contract.ts";
import type { PathLease, PathLeaseRefused } from "../path-lease.port.ts";
import { run, testFolder } from "./_socket-files.ts";

/*
 * The world for the path lease's suite on Linux and macOS alike: a folder of the test's own with a second link to
 * it, and other processes that act on the platform's lease through _path-lease-holder-child.ts, all ended with the
 * world.
 */

const CHILD = `${import.meta.dir}/_path-lease-holder-child.ts`;

type Answer = PathLeaseRefused["reason"] | "taken";

interface Said {
  readonly answer: Answer;
  readonly child?: number;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    throw error;
  }
}

function leaseOf(options: PathLeaseWorldOptions): PathLease {
  if (options.platform === "darwin") {
    return createFlockPathLease();
  }
  return createAbstractPathLease({ prefix: options.prefix });
}

interface Started {
  readonly child: Bun.Subprocess<"ignore", "pipe", "inherit">;
  readonly said: Said;
}

/** Starts another process that acts on the lease, and reads the one line it says. */
async function startChild(
  options: PathLeaseWorldOptions,
  asked: { readonly path: string; readonly how: "begin" | "take"; readonly hasChild: boolean },
): Promise<Started> {
  let withChild = "";
  if (asked.hasChild) {
    withChild = "with-child";
  }
  const argv = [process.execPath, CHILD, options.platform, asked.path, options.prefix, asked.how, withChild];
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  const said: Said = JSON.parse(new TextDecoder().decode(first.value ?? new Uint8Array()));
  return { child, said };
}

async function holderOf(
  options: PathLeaseWorldOptions,
  asked: { readonly path: string; readonly hasChild: boolean; readonly started: number[] },
): Promise<PathLeaseHolder> {
  const { child, said } = await startChild(options, { ...asked, how: "begin" });
  asked.started.push(child.pid);
  if (said.answer !== "taken") {
    throw new Error(`the holder could not begin the lease on ${asked.path}: ${said.answer}`);
  }
  if (said.child !== undefined) {
    asked.started.push(said.child);
  }
  return {
    hang: (): void => {
      child.kill("SIGSTOP");
    },
    kill: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
    isChildAlive: (): Promise<boolean> => Promise.resolve(said.child !== undefined && isAlive(said.child)),
  };
}

/** Which lease the world's processes take: the platform's, and on Linux the name `prefix` gives. */
export interface PathLeaseWorldOptions {
  readonly platform: HostPlatform;
  readonly prefix: string;
}

export function pathLeaseWorld(options: PathLeaseWorldOptions): PathLeaseWorld {
  const folder = testFolder("path-lease");
  const started: number[] = [];
  let link: Promise<string> | undefined;
  /** A second name for the world's folder, made on first use. */
  const linkOf = async (): Promise<string> => {
    const inside = await folder.path("");
    const target = inside.slice(0, -1);
    await run(["ln", "-s", "--", target, `${target}.link`]);
    return `${target}.link`;
  };
  return {
    lease: (): PathLease => leaseOf(options),
    path: (name: string): Promise<string> => folder.path(name),
    linked: async (name: string): Promise<string> => {
      link ??= linkOf();
      return `${await link}/${name}`;
    },
    holder: (path: string, asked: { readonly hasChild: boolean } = { hasChild: false }) =>
      holderOf(options, { path, hasChild: asked.hasChild, started }),
    contender: async (path: string): Promise<Answer> => {
      const { child, said } = await startChild(options, { path, how: "take", hasChild: false });
      await child.exited;
      return said.answer;
    },
    end: async (): Promise<void> => {
      for (const pid of started.filter(isAlive)) {
        process.kill(pid, "SIGKILL");
      }
      await folder.remove();
      if (link !== undefined) {
        await run(["rm", "-f", "--", await link]);
      }
    },
  };
}
