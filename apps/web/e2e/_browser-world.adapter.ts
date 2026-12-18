import { SHUTDOWN_DEADLINE_MS } from "../../feature-daemon/src/features/daemon/daemon.types.ts";
import { HOLDER_STOP_BUDGET_MS } from "../../terminal-holder/src/server/holder-stop.service.ts";
import { builtPrograms } from "./_browser-build.adapter.ts";
import { forgetBrowserFolder, ownedBrowserFolder } from "./_browser-folders.adapter.ts";
import { type Invitations, readInvitations } from "./_browser-invitations.adapter.ts";
import { withinDeadline } from "./_browser-observed.adapter.ts";

const BUILD_TIMEOUT_MS = 240_000;
const COMMAND_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 10_000;
const SERVICE_EXIT_MARGIN_MS = 2000;
const DRAIN_AFTER_KILL_TIMEOUT_MS = 10_000;
const POLL_MS = 50;
const LOG_LIMIT = 32_768;
const SEAT = "browser-acceptance";
const BASH_FLAGS = ["--provider", "/bin/bash", "--json", "--", "--noprofile", "--norc"];
interface BrowserWorld {
  readonly origin: string;
  readonly invitations: Invitations;
  command?(args: readonly string[]): Promise<string>;
  controlInvitation?(): Promise<string>;
  watchInvitation?(): Promise<string>;
  stop(): Promise<void>;
}
interface Child {
  readonly process: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly exited: Promise<number>;
  readonly drained: Promise<void>;
  readonly log: string;
}
interface Service {
  readonly child: Child;
  readonly name: string;
  readonly stopTimeoutMs: number;
}
interface Fixture {
  readonly folder: string;
  readonly out: string;
  readonly state: string;
  readonly env: Record<string, string>;
  readonly services: Service[];
}
interface CommandOptions {
  readonly command: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd: string;
  readonly timeout?: number;
}
async function externalWorld(): Promise<BrowserWorld | undefined> {
  const origin = Bun.env.SEATD_WEB_TEST_URL;
  const invitations = Bun.env.SEATD_WEB_TEST_INVITATIONS;
  if (origin === undefined && invitations === undefined) {
    return undefined;
  }
  if (origin === undefined || invitations === undefined) {
    throw new Error("Supply both SEATD_WEB_TEST_URL and SEATD_WEB_TEST_INVITATIONS, or neither");
  }
  return {
    origin,
    invitations: readInvitations(await Bun.file(invitations).json()),
    stop: () => Promise.resolve(),
  };
}
async function collect(stream: ReadableStream<Uint8Array>, child: { log: string }): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    child.log = `${child.log}${decoder.decode(chunk, { stream: true })}`.slice(-LOG_LIMIT);
  }
}
function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}
function startChild(options: CommandOptions): Child {
  const child = Bun.spawn([...options.command], {
    cwd: options.cwd,
    env: options.env ?? Bun.env,
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = { log: "" };
  const timer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), options.timeout ?? BUILD_TIMEOUT_MS);
  return {
    process: child,
    exited: child.exited.finally(() => clearTimeout(timer)),
    drained: Promise.all([collect(child.stdout, output), collect(child.stderr, output)]).then(
      () => undefined,
    ),
    get log(): string {
      return output.log;
    },
  };
}
async function endGroup(child: Child, program: string): Promise<void> {
  signalGroup(child.process.pid, "SIGKILL");
  const description = `the output of ${program} (pid ${child.process.pid}) to close after its process group was killed, so a process outside the group still holds it open`;
  await withinDeadline(child.drained, { limitMs: DRAIN_AFTER_KILL_TIMEOUT_MS, description });
}
async function runCommand(options: CommandOptions): Promise<{ exitCode: number; text: string }> {
  const child = startChild({ ...options, timeout: options.timeout ?? COMMAND_TIMEOUT_MS });
  const exitCode = await child.exited;
  await endGroup(child, options.command.join(" "));
  return { exitCode, text: child.log.trim() };
}
async function requireCommand(options: CommandOptions): Promise<string> {
  const result = await runCommand(options);
  if (result.exitCode !== 0) {
    throw new Error(
      `Browser fixture command ${options.command[0]} exited ${result.exitCode}: ${result.text}`,
    );
  }
  return result.text;
}
function environmentOf(folder: string): Record<string, string> {
  const env = Object.fromEntries([
    ["HOME", folder],
    ["PATH", "/usr/bin:/bin"],
    ["TERM", "xterm-256color"],
    ["SEATD_ROOT", `${folder}/state`],
    // The daemon cannot detach another holder; this fixture owns the separately started child.
    ["INVOCATION_ID", "seatd-browser-acceptance"],
  ]);
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = Bun.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}
function startService(
  fixture: Fixture,
  name: string,
  args: readonly string[] = [],
  stopTimeoutMs = STOP_TIMEOUT_MS,
): Child {
  const command = [`${fixture.out}/${name}`, ...args];
  const child = startChild({ command, env: fixture.env, cwd: fixture.folder });
  fixture.services.push({ child, name, stopTimeoutMs });
  return child;
}
async function waitForDoctor(fixture: Fixture): Promise<void> {
  const { out, state, env, folder } = fixture;
  const deadline = performance.now() + START_TIMEOUT_MS;
  while (performance.now() < deadline) {
    const result = await runCommand({
      command: [`${out}/seatd`, "doctor", "--root", state],
      env,
      cwd: folder,
    });
    if (result.exitCode === 0) {
      return;
    }
    if (fixture.services.some(({ child }) => child.process.exitCode !== null)) {
      break;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(
    `Browser fixture daemon did not become ready: ${fixture.services.map(({ child }) => child.log).join("\n")}`,
  );
}
function reserveOrigin(): string {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => undefined },
  });
  const origin = `http://127.0.0.1:${listener.port}`;
  listener.stop(true);
  return origin;
}
async function waitForGateway(origin: string, child: Child): Promise<void> {
  const deadline = performance.now() + START_TIMEOUT_MS;
  let lastError: unknown;
  while (performance.now() < deadline && child.process.exitCode === null) {
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) })).ok) {
        return;
      }
    } catch (error: unknown) {
      lastError = error;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Browser fixture gateway did not become ready (${String(lastError)}): ${child.log}`);
}
async function stopService({ child, name, stopTimeoutMs }: Service): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (child.process.exitCode === null) {
    signalGroup(child.process.pid, "SIGTERM");
    timer = setTimeout(() => signalGroup(child.process.pid, "SIGKILL"), stopTimeoutMs);
  }
  const exitCode = await child.exited.finally(() => clearTimeout(timer));
  await endGroup(child, name);
  if (exitCode !== 0) {
    throw new Error(`Browser fixture service ${name} exited ${exitCode}: ${child.log.trim()}`);
  }
}
async function stopFixture(fixture: Fixture): Promise<void> {
  const failures: unknown[] = [];
  // The owned holder closes every seat on SIGTERM, even when a test deadline has stopped the daemon.
  for (const service of fixture.services.toReversed()) {
    await stopService(service).catch((error: unknown) => failures.push(error));
  }
  await requireCommand({ command: ["/bin/rm", "-rf", fixture.folder], cwd: "/tmp" })
    .then(() => forgetBrowserFolder(fixture.folder))
    .catch((error: unknown) => failures.push(error));
  if (failures.length > 0) {
    throw new AggregateError(failures, "Browser fixture cleanup failed");
  }
}
function fixtureCommand(fixture: Fixture, args: readonly string[]): Promise<string> {
  return requireCommand({
    command: [`${fixture.out}/seatd`, "--root", fixture.state, "--json", ...args],
    env: fixture.env,
    cwd: fixture.folder,
  });
}
function invitationLink(fixture: Fixture, flags: readonly string[]): Promise<string> {
  return requireCommand({
    command: [`${fixture.out}/seatd-web`, "link", "--root", fixture.state, ...flags],
    env: fixture.env,
    cwd: fixture.folder,
  });
}
async function startFixture(fixture: Fixture): Promise<BrowserWorld> {
  startService(fixture, "seatd-holder", [], HOLDER_STOP_BUDGET_MS + SERVICE_EXIT_MARGIN_MS);
  startService(fixture, "seatd-daemon", [], SHUTDOWN_DEADLINE_MS + SERVICE_EXIT_MARGIN_MS);
  await waitForDoctor(fixture);
  await requireCommand({
    command: [
      `${fixture.out}/seatd`,
      "start",
      SEAT,
      "--root",
      fixture.state,
      "--work-dir",
      fixture.folder,
      ...BASH_FLAGS,
    ],
    env: fixture.env,
    cwd: fixture.folder,
  });
  const origin = reserveOrigin();
  const gateway = startService(fixture, "seatd-web", [
    "serve",
    "--root",
    fixture.state,
    "--port",
    new URL(origin).port,
    "--public-origin",
    origin,
  ]);
  await waitForGateway(origin, gateway);
  const control = await invitationLink(fixture, ["--control"]);
  const controlPeer = await invitationLink(fixture, ["--control"]);
  const watch = await invitationLink(fixture, []);
  let stopping: Promise<void> | undefined;
  return {
    origin,
    invitations: { control, controlPeer, watch, seat: SEAT },
    command: (args: readonly string[]): Promise<string> => fixtureCommand(fixture, args),
    controlInvitation: (): Promise<string> => invitationLink(fixture, ["--control"]),
    watchInvitation: (): Promise<string> => invitationLink(fixture, []),
    stop(): Promise<void> {
      stopping ??= stopFixture(fixture);
      return stopping;
    },
  };
}
async function startBrowserWorld(): Promise<BrowserWorld> {
  const external = await externalWorld();
  if (external !== undefined) {
    return external;
  }
  const out = await builtPrograms(requireCommand);
  const services: Service[] = [];
  const folder = await ownedBrowserFolder(() => services.map(({ child }) => child.process));
  await requireCommand({ command: ["/bin/mkdir", "-m", "700", folder], cwd: "/tmp" });
  const fixture: Fixture = { folder, out, state: `${folder}/state`, env: environmentOf(folder), services };
  try {
    return await startFixture(fixture);
  } catch (error) {
    await stopFixture(fixture).catch((cleanup: unknown) => {
      throw new AggregateError([error, cleanup], String(error));
    });
    throw error;
  }
}

export { startBrowserWorld };
