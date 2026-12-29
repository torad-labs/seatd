import { expect, test } from "@seatd/host/_linux-tests";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import {
  type HolderActivityRig,
  holderActivityRig,
  statusWhen,
  until,
  unwrap,
} from "./_holder-activity-rig.ts";
import { identityOf } from "./_real-holder.ts";

const TEST_MS = 30_000;
const QUIET_MS = 2500;
const HOLDER_REASON = /\bholder\b/u;
const SEAT_SCOPE = /seatd-spawn-ordinary-bash-.*\.scope/u;

function isIdle(status: StatusResult): boolean {
  const evidence = status.activity?.evidence;
  return (
    evidence?.state === "idle" &&
    evidence.cpuDeltaTicks === 0 &&
    evidence.coverage === "scope" &&
    evidence.processCount === 1 &&
    evidence.terminalInputCount === 1 &&
    evidence.uncertainties.length === 0 &&
    status.activity?.source === "process" &&
    HOLDER_REASON.test(evidence.reason)
  );
}

async function spawnCounterexamples(rig: HolderActivityRig, url: string): Promise<void> {
  const programs = [
    { seat: "quiet-cpu", argv: ["-c", "while :; do :; done"] },
    {
      seat: "quiet-child",
      argv: ["-c", "trap 'kill $child 2>/dev/null' EXIT; (while :; do :; done) & child=$!; read -r input"],
    },
    { seat: "network", argv: ["-c", "printf 'ready\\n'; exec /usr/bin/curl --silent \"$1\"", "--", url] },
  ];
  for (const program of programs) {
    unwrap(
      await rig.host.spawn({
        seat: program.seat,
        provider: "/usr/bin/bash",
        extraArgs: ["--noprofile", "--norc", ...program.argv],
        workDir: `${rig.home}/work`,
      }),
    );
  }
  unwrap(
    await rig.host.spawn({
      seat: "unreadable",
      provider: "/usr/bin/python3",
      workDir: `${rig.home}/work`,
      extraArgs: [
        "-c",
        "import ctypes,sys; ctypes.CDLL(None).prctl(4,0,0,0,0); print('ready',flush=True); sys.stdin.readline()",
      ],
    }),
  );
}

test(
  "independent holder proves ordinary default-readline Bash idle through public status and daemon restart",
  async () => {
    const rig = await holderActivityRig();
    try {
      const { pid } = unwrap(
        await rig.host.spawn({
          seat: "ordinary-bash",
          provider: "/usr/bin/bash",
          extraArgs: ["--noprofile", "--norc"],
          workDir: `${rig.home}/work`,
        }),
      );
      const identity = identityOf(pid);
      expect(identity).toBeDefined();
      expect(pid).not.toBe(rig.holderPid);
      expect(pid).not.toBe(rig.daemonPid);
      const cgroup = await until(async () => {
        const current = await Bun.file(`/proc/${pid}/cgroup`).text();
        if (current.includes("seatd-spawn-ordinary-bash-")) {
          return current;
        }
      }, "the real unique seat scope");
      expect(cgroup).toMatch(SEAT_SCOPE);
      const first = await statusWhen(rig, "ordinary-bash", { accepts: isIdle });
      const second = await statusWhen(rig, "ordinary-bash", {
        accepts: (status: StatusResult) =>
          isIdle(status) &&
          (status.activity?.evidence?.sampledAt ?? 0) > (first.activity?.evidence?.sampledAt ?? 0),
      });
      expect(second.activity?.evidence?.sampledAt).toBeGreaterThan(first.activity?.evidence?.sampledAt ?? 0);
      unwrap(await rig.host.write({ seat: "ordinary-bash", bytes: "printf 'live-round-trip\\n'\r" }));
      await until(async () => {
        const screen = unwrap(await rig.host.readScreen("ordinary-bash"));
        if ("frame" in screen && screen.frame.includes("live-round-trip")) {
          return true;
        }
      }, "the public terminal round-trip");
      await rig.restart();
      const adopted = await statusWhen(rig, "ordinary-bash", { accepts: isIdle });
      expect(adopted.process.pid).toBe(pid);
      expect(identityOf(pid)).toBe(identity);
      expect(adopted.activity?.evidence?.sampledAt).toBeGreaterThan(
        second.activity?.evidence?.sampledAt ?? 0,
      );
      unwrap(await rig.host.write({ seat: "ordinary-bash", bytes: "exit\r" }));
      expect(
        (
          await statusWhen(rig, "ordinary-bash", {
            accepts: (status: StatusResult) => status.process.hasExited,
          })
        ).activity?.evidence?.state,
      ).toBe("dead");
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "public holder-backed quiet CPU, child work, network and unreadable input never become idle",
  async () => {
    const rig = await holderActivityRig();
    const gate = Promise.withResolvers<Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (): Promise<Response> => gate.promise,
    });
    try {
      await spawnCounterexamples(rig, `http://127.0.0.1:${server.port}/`);
      await Bun.sleep(QUIET_MS);
      for (const seat of ["quiet-cpu", "quiet-child"]) {
        const working = await statusWhen(rig, seat, {
          accepts: (status: StatusResult) => (status.activity?.evidence?.cpuDeltaTicks ?? 0) > 0,
        });
        expect(working.activity?.evidence).toMatchObject({ state: "working", coverage: "scope" });
      }
      for (const seat of ["network", "unreadable"]) {
        const unknown = await statusWhen(rig, seat, {
          accepts: (status: StatusResult) =>
            status.activity?.evidence?.state === "unknown" && status.activity.evidence.cpuDeltaTicks === 0,
        });
        expect(unknown.activity).toMatchObject({
          state: "working",
          evidence: { state: "unknown", terminalInputCount: 0 },
        });
        expect(unknown.activity?.evidence?.uncertainties.length).toBeGreaterThan(0);
      }
    } finally {
      gate.resolve(new Response("finished"));
      server.stop(true);
      await rig.close();
    }
  },
  TEST_MS,
);
