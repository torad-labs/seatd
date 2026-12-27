import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootTransportDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";
import { client } from "../src/control/client.adapter.ts";
import { buildGymK3Campaign } from "./_multi-role-gym-k3.ts";
import { TIMEOUT_MS, W2_CLEAN, W3_CLEAN, W4_CLEAN } from "./_multi-role-gym-k3-env.ts";
import { replayGymK3Campaign, runLiveGymK3Campaign } from "./_multi-role-gym-k3-runner.ts";
import { prepareGymK3Paths, runAttemptLeaseChecks } from "./_multi-role-gym-k3-setup.ts";

const HOLDER_ENV = "SEATD_TERMINAL_HOLDER";
const EXPECTED_EXAM_WAVES = 3;
const FORBIDDEN_LAYER2 = /gym|signal|allocation|credit|reward|episode/iu;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));

test(
  "Gate 2: four-role @seatd/gym campaign with real K3 OS confinement, attempt-leases reset/quarantine, sealed examiner, GymViewProjector, and zero-dispatch replay",
  async () => {
    const place = await plainPlace("private");
    const holder = await startRealHolder(place.root);
    const daemon = await bootTransportDaemon(place, {
      [HOLDER_ENV]: "on",
      [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "student,analyst",
    });
    try {
      await client(["init", "--program-root", place.root]);
      const paths = await prepareGymK3Paths(place.root, place.home);
      const campaign = buildGymK3Campaign(paths);
      expect(await runAttemptLeaseChecks(daemon)).toEqual({
        isSpawned: true,
        cleanOutcome: "reset",
        dirtyOutcome: "quarantined",
      });
      const ran = await runLiveGymK3Campaign(daemon, paths, campaign);
      expect(ran.pausedCut).toMatchObject({ phase: "choosing", values: { labels: [1, 0, 1], clean: 2 } });
      expect({ isDupAccepted: ran.isDupAccepted, dupRevDelta: ran.dupRevDelta }).toEqual({
        isDupAccepted: false,
        dupRevDelta: 0,
      });
      expect(ran.practiceCount).toBeGreaterThan(0);
      expect(ran.menuOptions).toEqual(["propose", "halt"]);
      expect(ran.finalCut).toMatchObject({
        phase: "closed",
        disposition: "success",
        values: { allDenied: true },
        monitors: { examiner: { state: "passed", kind: "cold" } },
      });
      expect(ran.builderGrantStatus).toEqual({ state: "committed", isRevoked: true });
      expect({ seed: ran.seedDispatchCount, exams: ran.examCount, student: ran.studentCount }).toEqual({
        seed: 1,
        exams: EXPECTED_EXAM_WAVES,
        student: 1,
      });
      expect(ran.examinerRows.map((row) => row.checkpoint)).toEqual(["w2", "w3", "w4"]);
      expect(ran.examinerRows.map((row) => row.clean)).toEqual([W2_CLEAN, W3_CLEAN, W4_CLEAN]);
      expect(ran.snap1.labels.filter((row) => row.rule === "warmup-verdict").map((row) => row.label)).toEqual(
        ["clean", "wrong", "clean"],
      );
      expect(ran.snap1.allocations).toMatchObject([{ sign: 1, rule: "curriculum-credit", value: 1 }]);
      expect(ran.snap2.allocations).toMatchObject([{ sign: -1, rule: "curriculum-credit", value: 1 }]);
      expect(ran.tables.filter((table) => FORBIDDEN_LAYER2.test(table))).toEqual([]);

      const replayed = await replayGymK3Campaign(daemon, paths);
      expect(replayed).toEqual({
        replayed: ran.finalCut,
        dispatches: ran.dispatches,
        practiceCount: ran.practiceCount,
        examinerCount: ran.examinerCount,
      });
    } finally {
      await daemon.close();
      await holder.stop();
      await removePlace(place);
    }
  },
  TIMEOUT_MS,
);
