import { expect, test } from "@seatd/host/_seated-tests";
import {
  inbox,
  mismatchIdentityFields,
  processWithEnvironment,
  register,
} from "#adapters/transcripts/_message-channel-files.ts";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import type { ProcessObserver } from "#adapters/transcripts/process-observation.types.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import { OWNED_ROOT_KEY, ownedRootMessaging } from "./_message-channel-fixtures.ts";

const CHILD_ROLE_KEY = "SEATD_TEST_CHILD_ROLE";
const PROCESS_PID_FIELD = "runnerPid";
const PROCESS_START_FIELD = "runnerStart";
const OWNED_SESSION = "direct-root-session";
const OWNED_MESSAGE = "the direct root receives this native message";
const ONE_TOOL_CHILD = 1;
const SEVERAL_TOOL_CHILDREN = 3;
const TOOL_CHILD_COUNTS = [ONE_TOOL_CHILD, SEVERAL_TOOL_CHILDREN] as const;
const OVER_DESCRIPTOR_BUDGET = 4097;
const RECORD_ROOT_CASES = [
  [0, "ready"],
  [OVER_DESCRIPTOR_BUDGET, "refused"],
] as const;

function childWithRole(
  observer: ProcessObserver,
  owner: { readonly pid: number; readonly startedAtMs: number },
  role: string,
): { readonly pid: number; readonly identity: string } {
  const snapshot = observer.observe(owner, { isFresh: true });
  if (snapshot.kind !== "known") {
    throw new Error(snapshot.reason);
  }
  const leader = snapshot.processes.find((entry) => entry.pid === owner.pid);
  const children = (leader?.children ?? []).flatMap((pid) => {
    const child = snapshot.processes.find((entry) => entry.pid === pid);
    if (child === undefined) {
      return [];
    }
    return [child];
  });
  const child = processWithEnvironment(children, CHILD_ROLE_KEY, role);
  if (child === undefined) {
    throw new Error(`the harness did not establish its ${role} child`);
  }
  return { pid: child.pid, identity: child.identity };
}

function directRootMessaging(
  home: string,
  observer: ProcessObserver,
  process: SeatProcess,
  launchRoot: string,
): ReturnType<typeof ownedRootMessaging> {
  return ownedRootMessaging(
    { home, observer, process, launchRoot },
    {
      seat: "direct-root",
      provider: "configured-direct",
      sessionId: OWNED_SESSION,
      pidField: PROCESS_PID_FIELD,
      procStartField: PROCESS_START_FIELD,
    },
  );
}

function afterStaleIdentity(
  world: ReturnType<typeof directRootMessaging>,
  options: { readonly root: string; readonly pid: number },
): { readonly path: string | undefined; readonly kind: string } {
  mismatchIdentityFields(`${options.root}/.claude/sessions/${options.pid}.json`, {
    pidField: PROCESS_PID_FIELD,
    procStartField: PROCESS_START_FIELD,
  });
  return {
    path: world.sessions.locate(world.seat)?.path,
    kind: world.channel.prepare(
      {
        recipient: world.seat,
        messageId: "stale-identity",
        text: OWNED_MESSAGE,
        session: undefined,
      },
      0,
    ).kind,
  };
}

function registerIdentity(root: string, process: { readonly pid: number; readonly identity: string }): void {
  writeFile(
    `${root}/.claude/sessions/${process.pid}.json`,
    JSON.stringify({ [PROCESS_PID_FIELD]: process.pid, [PROCESS_START_FIELD]: process.identity }),
  );
}

test.each(RECORD_ROOT_CASES)(
  "custom record identity with %d extra descriptors is %s regardless of tool children",
  async (extraDescriptors, expectedKind) => {
    for (const toolChildren of TOOL_CHILD_COUNTS) {
      const row = `${toolChildren} tool children`;
      await withAsyncHome(async (home) => {
        const launchRoot = `${home}/launch-root`;
        const root = `${home}/direct-harness-root`;
        const expectedTranscript = claudeTranscriptPath(root, home, OWNED_SESSION);
        writeFile(expectedTranscript, "");
        await using harness = await holdRollouts([], [], {
          environment: { [OWNED_ROOT_KEY]: launchRoot },
          extraDescriptors,
          evidenceChildren: [
            { paths: [], environment: { [OWNED_ROOT_KEY]: root, [CHILD_ROLE_KEY]: "identity" } },
          ],
          toolChildren,
          toolEnvironment: { [OWNED_ROOT_KEY]: `${home}/tool-root` },
        });
        const observer = hostObserver();
        const identityProcess = childWithRole(observer, harness.process, "identity");
        registerIdentity(root, identityProcess);
        const socketPath = `${home}/direct-${toolChildren}.sock`;
        const receiver = inbox(socketPath);
        try {
          register(`${root}/.claude/sessions`, harness.process.pid, OWNED_SESSION, socketPath);
          const world = directRootMessaging(home, observer, harness.process, launchRoot);
          const expectedPaths = new Map<number, string | undefined>([
            [0, expectedTranscript],
            [OVER_DESCRIPTOR_BUDGET, undefined],
          ]);
          expect(world.sessions.locate(world.seat)?.path, row).toBe(expectedPaths.get(extraDescriptors));
          const prepared = world.channel.prepare(
            {
              recipient: world.seat,
              messageId: `direct-root-message-${toolChildren}`,
              text: OWNED_MESSAGE,
              session: undefined,
            },
            0,
          );
          expect(prepared.kind, row).toBe(expectedKind);
          expect(receiver.frames, row).toEqual([]);
          if (prepared.kind !== "ready") {
            return;
          }
          expect(await prepared.send(), row).toEqual({ kind: "sent" });
          await receiver.received;
          expect(receiver.frames.join(""), row).toContain(OWNED_MESSAGE);
          const stalePath = claudeTranscriptPath(launchRoot, home, OWNED_SESSION);
          const stale = afterStaleIdentity(world, { root, pid: identityProcess.pid });
          expect(stale.path, row).toBe(stalePath);
          expect(stale.kind, row).not.toBe("ready");
        } finally {
          receiver.server.stop(true);
        }
      });
    }
  },
);

test("transcript inspection and native messaging retain a direct root regardless of tool children", async () => {
  for (const toolChildren of TOOL_CHILD_COUNTS) {
    const row = `${toolChildren} tool children`;
    await withAsyncHome(async (home) => {
      const root = `${home}/direct-harness-root`;
      const expectedTranscript = claudeTranscriptPath(root, home, OWNED_SESSION);
      writeFile(expectedTranscript, "");
      await using harness = await holdRollouts([], [], {
        environment: { [OWNED_ROOT_KEY]: root },
        toolChildren,
        toolEnvironment: { [OWNED_ROOT_KEY]: `${home}/tool-root` },
      });
      const observer = hostObserver();
      const receiver = inbox(`${home}/direct-${toolChildren}.sock`);
      try {
        register(
          `${root}/.claude/sessions`,
          harness.process.pid,
          OWNED_SESSION,
          `${home}/direct-${toolChildren}.sock`,
        );
        const world = directRootMessaging(home, observer, harness.process, root);
        expect(world.sessions.locate(world.seat)?.path, row).toBe(expectedTranscript);
        const prepared = world.channel.prepare(
          {
            recipient: world.seat,
            messageId: `direct-root-message-${toolChildren}`,
            text: OWNED_MESSAGE,
            session: undefined,
          },
          0,
        );
        expect(prepared.kind, row).toBe("ready");
        if (prepared.kind !== "ready") {
          throw new Error("native messaging did not retain the direct harness root");
        }
        expect(await prepared.send(), row).toEqual({ kind: "sent" });
        await receiver.received;
        expect(receiver.frames.join(""), row).toContain(OWNED_MESSAGE);
      } finally {
        receiver.server.stop(true);
      }
    });
  }
});
