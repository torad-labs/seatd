import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { harnessLayoutOf } from "./_transcript-layouts.ts";
import { SECOND_MS } from "./_transcript-moments.ts";
import type { ProcessObserver } from "./process-observation.adapter.ts";
import {
  createTranscriptAdapter,
  type KnownSeatProcess,
  type ProcessPlace,
  type TranscriptAdapterDeps,
} from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

type TranscriptAdapter = ReturnType<typeof createTranscriptAdapter>;
type Declaration = ReturnType<TranscriptAdapterDeps["getDeclaration"]>;

interface SeatFixture {
  readonly provider: string;
  readonly workDir: string;
  readonly harnessSessionId?: string;
  readonly process?: SeatProcess;
  /** Its process was started fresh under its pin, as the host's spawn verb starts one, rather than resuming it. */
  readonly isLaunchedFresh?: boolean;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

/**
 * A fresh temp home, named by its canonical path: a path the host reads from an open descriptor is canonical, and on
 * macOS the temp folder is under /var, a link to /private/var.
 */
function canonicalTempHome(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "seatd-transcript-locator-")));
}

/** Runs `run` over a fresh temp home, and gives back what it returns once the home is gone. */
function withHomeResult<Result>(run: (homeDir: string) => Result): Result {
  const homeDir = canonicalTempHome();
  try {
    return run(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function withHome(run: (homeDir: string) => void): void {
  withHomeResult(run);
}

async function withAsyncHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  const homeDir = canonicalTempHome();
  try {
    await run(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function writeFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
}

function jsonLines(lines: readonly Record<string, unknown>[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

function setModifiedAt(path: string, wallMs: number): void {
  utimesSync(path, wallMs / SECOND_MS, wallMs / SECOND_MS);
}

/** A configured harness that files day-folder rollouts in folders of its own. */
const ROLLOUTS_ELSEWHERE = "rollouts-elsewhere";
/** A configured harness that files day-folder rollouts in one of codex's folders, beside one of its own. */
const ROLLOUTS_BESIDE_CODEX = "rollouts-beside-codex";
/** A configured harness that files day-folder rollouts in one openclaw agent's codex home, which codex's `*` root names too. */
const ROLLOUTS_IN_ONE_AGENT = "rollouts-in-one-agent";
/** A configured harness whose rollouts folder is reached through a link the tests make to codex's home. */
const ROLLOUTS_THROUGH_LINK = "rollouts-through-link";

/** The folder of the one openclaw agent whose codex home a configured harness files its rollouts in. */
const SCOUT_AGENT_ROOT = ".openclaw/agents/scout/agent/codex-home/sessions";

/** The layouts of the configured harnesses, beside those of the providers the seats declare. */
const CONFIGURED_LAYOUTS = new Map<string, TranscriptLayout>([
  [ROLLOUTS_ELSEWHERE, { format: "dayFolders", roots: [".elsewhere/sessions"] }],
  [ROLLOUTS_BESIDE_CODEX, { format: "dayFolders", roots: [".beside/sessions", ".codex/sessions"] }],
  [ROLLOUTS_IN_ONE_AGENT, { format: "dayFolders", roots: [SCOUT_AGENT_ROOT] }],
  [ROLLOUTS_THROUGH_LINK, { format: "dayFolders", roots: [".linked/sessions"] }],
]);

function layoutOf(provider: string): TranscriptLayout | undefined {
  return CONFIGURED_LAYOUTS.get(provider) ?? harnessLayoutOf(provider);
}

/**
 * Where the root reads a process launched for a provider as working: the provider whose profile its
 * executable belongs to, in the directory its launch names. Reading that from the launch is the
 * profiles' own work, tested beside them.
 */
function placeOf(provider: SeatFixture["provider"], workDir: string | undefined): ProcessPlace {
  return { provider, workDir };
}

/** What the daemon knows beyond the declared seats' running processes. */
interface KnownBeyond {
  readonly processObserver?: ProcessObserver;
  /** Processes listed besides the running ones: exited ones, or ones of a seat with no declaration. */
  readonly others?: readonly KnownSeatProcess[];
  /** Seats whose declaration cannot be read. */
  readonly damaged?: readonly string[];
  /** Replaces the whole listing of seat processes. */
  listing?(): readonly KnownSeatProcess[];
  /** Takes each session the adapter records for a running seat, as `<seat>:<session>`. */
  readonly recordsInto?: string[];
}

/** The process the daemon knows for a declared seat, launched as the seat is declared. */
function runningProcessOf(seat: string, fixture: SeatFixture): KnownSeatProcess[] {
  if (fixture.process === undefined) {
    return [];
  }
  const launched: { launchedSessionId?: string } = {};
  if (fixture.harnessSessionId !== undefined && fixture.isLaunchedFresh !== true) {
    launched.launchedSessionId = fixture.harnessSessionId;
  }
  return [
    {
      seat: seatNamed(seat),
      process: fixture.process,
      place: placeOf(fixture.provider, fixture.workDir),
      isRunning: true,
      ...launched,
    },
  ];
}

function declarationOf(fixture: SeatFixture | undefined): Declaration {
  if (fixture === undefined) {
    return undefined;
  }
  const declaration: { provider: string; workDir: string; harnessSessionId?: string } = {
    provider: fixture.provider,
    workDir: fixture.workDir,
  };
  if (fixture.harnessSessionId !== undefined) {
    declaration.harnessSessionId = fixture.harnessSessionId;
  }
  return declaration;
}

function recorderInto(recorded: string[]): NonNullable<TranscriptAdapterDeps["recordRunningSession"]> {
  return (seat: SeatName, sessionId: string): void => {
    recorded.push(`${seat}:${sessionId}`);
  };
}

/**
 * An adapter over seats declared in `seats`, each with the process the daemon knows for it. The seats
 * with a process are the running ones, launched as they are declared: one pinned to a session resumed
 * it, as the declarations service's resume launches one, unless it was launched fresh. The daemon lists
 * them with `others`.
 */
function adapterFor(
  homeDir: string,
  seats: Readonly<Record<string, SeatFixture>>,
  beyond: KnownBeyond = {},
): TranscriptAdapter {
  const running = Object.entries(seats).flatMap(([seat, fixture]): KnownSeatProcess[] =>
    runningProcessOf(seat, fixture),
  );
  const deps: TranscriptAdapterDeps = {
    processObserver: beyond.processObserver ?? hostObserver(),
    homeDir,
    layoutOf,
    getDeclaration: (seat: SeatName): Declaration => {
      if (beyond.damaged?.includes(seat) === true) {
        throw new Error(`declaration of ${seat} is damaged`);
      }
      return declarationOf(seats[seat]);
    },
    getProcess: (seat: SeatName): SeatFixture["process"] => seats[seat]?.process,
    listSeatProcesses: (): readonly KnownSeatProcess[] =>
      beyond.listing?.() ?? [...running, ...(beyond.others ?? [])],
  };
  if (beyond.recordsInto === undefined) {
    return createTranscriptAdapter(deps);
  }
  return createTranscriptAdapter({ ...deps, recordRunningSession: recorderInto(beyond.recordsInto) });
}

/** A real directory in the temp home, and a symlink beside it that names it. */
function symlinkedWorkDir(homeDir: string): { readonly realDir: string; readonly linkDir: string } {
  const target = join(homeDir, "checkouts", "shared-checkout");
  mkdirSync(target, { recursive: true });
  const linkDir = join(homeDir, "seat-link");
  symlinkSync(target, linkDir);
  return { realDir: realpathSync(target), linkDir };
}

function claudeTranscriptPath(homeDir: string, workDir: string, sessionId: string): string {
  return join(homeDir, ".claude", "projects", slugifyWorkDir(workDir), `${sessionId}.jsonl`);
}

/** The record a Claude process keeps under its pid, as `~/.claude/sessions/<pid>.json` holds it. */
function writeClaudeRecord(
  homeDir: string,
  record: {
    readonly pid: number;
    readonly sessionId: string;
    readonly cwd: string;
    readonly startedAt?: number;
    readonly writtenAtMs: number;
  },
): void {
  const path = join(homeDir, ".claude", "sessions", `${record.pid}.json`);
  const body: { pid: number; sessionId: string; cwd: string; kind: string; startedAt?: number } = {
    pid: record.pid,
    sessionId: record.sessionId,
    cwd: record.cwd,
    kind: "interactive",
  };
  if (record.startedAt !== undefined) {
    body.startedAt = record.startedAt;
  }
  writeFile(path, JSON.stringify(body));
  setModifiedAt(path, record.writtenAtMs);
}

function claudeTurns(user: string, assistant: string): string {
  return jsonLines([
    { type: "user", message: { role: "user", content: user } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: assistant }] } },
  ]);
}

export type { SeatFixture, TranscriptAdapter };
export {
  adapterFor,
  claudeTranscriptPath,
  claudeTurns,
  jsonLines,
  layoutOf,
  placeOf,
  ROLLOUTS_BESIDE_CODEX,
  ROLLOUTS_ELSEWHERE,
  ROLLOUTS_IN_ONE_AGENT,
  ROLLOUTS_THROUGH_LINK,
  SCOUT_AGENT_ROOT,
  seatNamed,
  setModifiedAt,
  symlinkedWorkDir,
  withAsyncHome,
  withHome,
  withHomeResult,
  writeClaudeRecord,
  writeFile,
};
