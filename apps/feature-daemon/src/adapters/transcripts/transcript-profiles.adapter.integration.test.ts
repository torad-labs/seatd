import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import {
  assistantLine,
  claudePathFor,
  codexRolloutPath,
  codexSessionMeta,
  codexUserLine,
  pinnedIdOf,
  seatNamed,
  userLine,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { createProcessObserver, type ProcessObserver } from "./process-observation.adapter.ts";
import { createTranscriptAdapter, type TranscriptAdapterDeps } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/** A transcript adapter over these deps that reads the host's real processes as the daemon does. */
function hostAdapter(
  deps: Omit<TranscriptAdapterDeps, "processObserver">,
): ReturnType<typeof createTranscriptAdapter> {
  return createTranscriptAdapter({ ...deps, processObserver: hostObserver() });
}

/** The start each scripted process of `launchedWith` reads, offset by its pid. */
const FIRST_LAUNCHED_START = 1000;

/**
 * An observer over a scripted host whose processes, pids 1, 2 and on, were started with these environments, as each
 * seat's harness was with its launch environment.
 */
function launchedWith(environments: readonly Readonly<Record<string, string>>[]): ProcessObserver {
  const facts = createProcessFactsMemory();
  environments.forEach((environment, index) => {
    const pid = index + 1;
    const start = parseProcessStart(String(FIRST_LAUNCHED_START + pid));
    if (start === undefined) {
      throw new Error(`no start for ${pid}`);
    }
    const fact = {
      pid,
      start,
      parent: 0,
      group: pid,
      terminal: 0,
      foregroundGroup: 0,
      isSessionLeader: false,
      cpuTicks: 0,
    };
    facts.put({ ...fact, run: "sleeping", command: "codex" }, { environment });
  });
  return createProcessObserver({ facts, membership: createContainmentMembershipMemory() });
}

/** A harness seatd ships no profile for, which keeps its transcripts in folders of its own. */
const ENV_PREFIX = "$";
const QuillLayouts = new Map<string, TranscriptLayout>([
  [
    "quill",
    { format: "processRecords", recordsDir: ".quill/sessions", projectsDir: ".quill/state/projects" },
  ],
  ["quill-rollouts", { format: "dayFolders", roots: [".quill/rollouts", ".quill/agents/*/rollouts"] }],
]);
const quillLayoutOf = (provider: string): TranscriptLayout | undefined => QuillLayouts.get(provider);
const workDir = "/home/m/quill-work";
const QUILL_PID = 7101;
/** How long the quill process ran before the test looks for its record. */
const QUILL_PROCESS_AGE_MS = 10_000;
/** How long after the process started it wrote the record of its session. */
const QUILL_RECORD_DELAY_MS = 400;

describe("a configured harness's pinned session", () => {
  test("a pinned session is found under the projects folder its profile names, and nowhere else", () => {
    withHome((homeDir) => {
      const pinned = join(homeDir, ".quill", "state", "projects", slugifyWorkDir(workDir), "pinned.jsonl");
      writeTranscript(pinned, [userLine("[from lead] task"), assistantLine("on it")]);
      writeTranscript(claudePathFor(homeDir, { workDir, sessionId: "pinned" }), [
        userLine("a claude seat's turn"),
      ]);
      const adapter = hostAdapter({
        homeDir,
        layoutOf: quillLayoutOf,
        getDeclaration: () => ({ provider: "quill", workDir, harnessSessionId: "pinned" }),
      });

      const source = adapter.locate(seatNamed("quill-a"));
      expect(source).toEqual({ path: pinned });
      expect(adapter.readLatestAssistantText(pinned)).toBe("on it");
    });
  });
});

describe("a configured harness's live process", () => {
  test("a live process's record in the records folder its profile names says the session it is in now", () => {
    withHome((homeDir) => {
      const startedAtMs = Date.now() - QUILL_PROCESS_AGE_MS;
      const quillProcess = { pid: QUILL_PID, startedAtMs };
      const record = join(homeDir, ".quill", "sessions", `${QUILL_PID}.json`);
      writeTranscript(record, [
        {
          pid: QUILL_PID,
          sessionId: "after-clear",
          cwd: workDir,
          kind: "interactive",
          startedAt: startedAtMs + QUILL_RECORD_DELAY_MS,
        },
      ]);
      const now = join(homeDir, ".quill", "state", "projects", slugifyWorkDir(workDir), "after-clear.jsonl");
      writeTranscript(now, [userLine("[from lead] next task")]);
      const adapter = hostAdapter({
        homeDir,
        layoutOf: quillLayoutOf,
        getDeclaration: () => ({ provider: "quill", workDir, harnessSessionId: "before-clear" }),
        getProcess: () => quillProcess,
      });

      expect(adapter.locate(seatNamed("quill-a"))).toEqual({ path: now });
    });
  });
});

describe("a configured harness's day-folder roots", () => {
  test("a pinned rollout is found in any of its profile's day-folder roots, a `*` standing for every folder there", () => {
    withHome((homeDir) => {
      const sessionId = "019a0000-0000-7000-8000-0000000000d1";
      const otherId = "019a0000-0000-7000-8000-0000000000d2";
      const rollout = join(
        homeDir,
        ".quill",
        "agents",
        "scout",
        "rollouts",
        "2026",
        "10",
        "18",
        `rollout-2026-10-18T01-02-03-${sessionId}.jsonl`,
      );
      writeTranscript(rollout, [codexSessionMeta({ cwd: workDir }), codexUserLine("hello quill")]);
      writeTranscript(codexRolloutPath(homeDir, { day: "2026/10/18", sessionId: otherId }), [
        codexSessionMeta({ cwd: workDir }),
      ]);
      const adapter = hostAdapter({
        homeDir,
        layoutOf: quillLayoutOf,
        getDeclaration: (seat: SeatName) => ({
          provider: "quill-rollouts",
          workDir,
          harnessSessionId: pinnedIdOf(seat, { firstSeat: "quill-a", firstId: sessionId, otherId }),
        }),
      });

      expect(adapter.locate(seatNamed("quill-a"))).toEqual({ path: rollout });
      // A rollout in codex's folders is no rollout of this profile's.
      expect(adapter.locate(seatNamed("quill-b"))).toBeUndefined();
    });
  });
});

function codexHomeTests(): void {
  test("CODEX_HOME selects an absolute rollout tree without claiming another head's identical id", () => {
    withHome((homeDir) => {
      const sessionId = "019a0000-0000-7000-8000-0000000000d1";
      const paths = new Map<string, string>();
      const seats = ["head-a", "head-b"];
      const startedAtMs = Date.now();
      const layout: TranscriptLayout = {
        format: "dayFolders",
        roots: [`${ENV_PREFIX}{CODEX_HOME:-~/.codex}/sessions`],
      };
      for (const name of seats) {
        const path = join(homeDir, name, "sessions", "2026", "10", "20", `rollout-test-${sessionId}.jsonl`);
        writeTranscript(path, [codexSessionMeta({ cwd: workDir }), codexUserLine(name)]);
        paths.set(name, path);
      }
      const launchEnvOf = (seat: string): Readonly<Record<string, string>> =>
        Object.fromEntries([["CODEX_HOME", join(homeDir, seat)]]);
      const adapter = createTranscriptAdapter({
        processObserver: launchedWith(seats.map(launchEnvOf)),
        homeDir,
        layoutOf: () => layout,
        getDeclaration: () => ({ provider: "codex", workDir, harnessSessionId: sessionId }),
        getLaunchEnv: launchEnvOf,
        getProcess: (seat: SeatName) => ({ pid: seats.indexOf(seat) + 1, startedAtMs }),
        listSeatProcesses: () =>
          seats.map((name, index) => ({
            seat: seatNamed(name),
            process: { pid: index + 1, startedAtMs },
            isRunning: true,
            launchedSessionId: sessionId,
            place: {
              provider: "codex",
              workDir,
              launchEnv: launchEnvOf(name),
            },
          })),
      });
      for (const name of seats) {
        expect(adapter.locate(seatNamed(name))?.path).toBe(paths.get(name));
      }
    });
  });
}

describe("each process's launch environment selects its transcript home", () => {
  test("Claude heads with the same session id stay in their own config directories", () => {
    withHome((homeDir) => {
      const paths = new Map<string, string>();
      for (const name of ["claudex", "splice"]) {
        const path = join(homeDir, `.claude-${name}`, "projects", slugifyWorkDir(workDir), "shared-id.jsonl");
        writeTranscript(path, [userLine(name)]);
        paths.set(name, path);
      }
      const adapter = hostAdapter({
        homeDir,
        layoutOf: () => ({
          format: "processRecords",
          recordsDir: `${ENV_PREFIX}{CLAUDE_CONFIG_DIR:-~/.claude}/sessions`,
          projectsDir: `${ENV_PREFIX}{CLAUDE_CONFIG_DIR:-~/.claude}/projects`,
        }),
        getDeclaration: () => ({ provider: "claude", workDir, harnessSessionId: "shared-id" }),
        getLaunchEnv: (seat: SeatName) =>
          Object.fromEntries([["CLAUDE_CONFIG_DIR", join(homeDir, `.claude-${seat}`)]]),
      });
      for (const name of ["claudex", "splice"]) {
        expect(adapter.locate(seatNamed(name))?.path).toBe(paths.get(name));
      }
    });
  });
  codexHomeTests();
});

describe("a configured harness's sessionFiles template", () => {
  test("resolves launch-env, workDirSlug, and sessionId, and extracts both user and GenAI model turns", () => {
    withHome((homeDir) => {
      const gooseHome = join(homeDir, ".goose-custom");
      const file = join(gooseHome, "projects", slugifyWorkDir(workDir), "sess-goose-1.jsonl");
      writeTranscript(file, [
        { role: "user", parts: [{ text: "[from lead] inspect repo" }] },
        { role: "model", parts: [{ text: "goose ready" }] },
      ]);
      const adapter = hostAdapter({
        homeDir,
        layoutOf: () => ({
          format: "sessionFiles",
          path: `${ENV_PREFIX}{GOOSE_HOME:-~/.goose}/projects/{workDirSlug}/{session}.jsonl`,
        }),
        getDeclaration: () => ({ provider: "goose", workDir, harnessSessionId: "sess-goose-1" }),
        getLaunchEnv: () => Object.fromEntries([["GOOSE_HOME", gooseHome]]),
      });

      const located = adapter.locate(seatNamed("goose-a"));
      expect(located).toEqual({ path: file });
      const size = adapter.size(file) ?? 0;
      expect(
        adapter.countMatches(file, {
          fromByte: 0,
          toByte: size,
          normalized: adapter.normalize("[from lead] inspect repo"),
        }),
      ).toBe(1);
      expect(adapter.readLatestAssistantText(file)).toBe("goose ready");
    });
  });
});
