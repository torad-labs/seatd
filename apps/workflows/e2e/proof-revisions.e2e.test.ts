import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type CheckObjective, compileReactions } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { rules } from "../src/composition/_inspection.ts";
import { exchange } from "../src/control/socket.adapter.ts";

const timeoutMs = 30_000;
const objective: CheckObjective = {
  action: "inspect",
  timeoutMs,
  requires: [{ id: "reading", producer: "meter", generation: 1, after: [] }],
};
const plan = compileReactions("measurement", rules, { objective });
const first = {
  id: "reading",
  producer: "meter",
  generation: 1,
  sequence: 1,
  subject: "sample",
  reference: "initial",
  version: 1,
  isPositive: true,
};
const replacement: typeof first = { ...first, reference: "next", sequence: 2, version: 2 };

test(
  "only the authenticated host can revise a reading; a late retry survives a daemon restart without dispatch",
  async () => {
    const place = await plainPlace("private");
    const settings = { [SEATD_VARIABLE.roles.current]: "viewer" };
    let daemon = await bootPlainDaemon(place, settings);
    try {
      const id = "inspection";
      const launch = { id, plan: JSON.parse(JSON.stringify(plan)), subject: first.subject };
      await daemon.host.runProgram(launch);
      const { dispatch } = JSON.parse(
        JSON.stringify(await daemon.host.programs.observe({ id, observation: first })),
      );
      expect(dispatch.action).toBe("inspect");
      const token = (await Bun.file(`${place.root}/viewer.token`).text()).trim();
      expect(
        await exchange(daemon.socketPath, {
          action: "observe",
          id,
          observation: replacement,
          token,
          role: "viewer",
        }),
      ).toMatchObject({ ok: false });
      const receipt = { request: dispatch, application: "measurement", outcome: "check.passed" };
      expect(await daemon.host.programs.answer({ id, receipt })).toMatchObject({
        cut: { disposition: "success" },
      });
      const historical = await daemon.host.programs.show({ id });
      const correction = { id, observation: replacement };
      const opened = await daemon.host.programs.observe(correction);
      expect(opened).toMatchObject({
        proofRevision: { state: "open", ordinal: 1, input: { reason: "superseded", fact: replacement } },
      });
      expect(opened).not.toHaveProperty("dispatch");
      await daemon.kill();
      daemon = await bootPlainDaemon(place, settings);
      expect(await daemon.host.programs.observe(correction)).toEqual(opened);
      expect(await daemon.host.programs.show({ id })).toEqual(historical);
      expect(await daemon.host.replayProgram({ id })).toMatchObject({ disposition: "success" });
      const active = { ...launch, id: "active" };
      await daemon.host.runProgram(active);
      await daemon.host.programs.observe({ id: active.id, observation: first });
      expect(await daemon.host.programs.observe({ id: active.id, observation: replacement })).toMatchObject({
        cut: { disposition: "invalidated" },
      });
      expect(await daemon.host.replayProgram({ id: active.id })).toMatchObject({ invalidated: "superseded" });
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  timeoutMs,
);
