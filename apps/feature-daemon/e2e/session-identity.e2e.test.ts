import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import type { StartResult } from "@seatd/protocol/verb-results-lifecycle";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { awaitDelivery, awaitSeatGone, awaitValue } from "./_awaits.ts";
import { jsonOf, seatdAt } from "./_cli.ts";
import { drive, refusalOf, unwrap } from "./_harness.ts";
import {
  declareWriterSession,
  inspectWriter,
  resumeArgs,
  SESSION_SEAT as SEAT,
  type SessionIdentityRig,
  sessionIdentityRig,
} from "./_session-identity-rig.ts";

const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

async function startWriter(rig: SessionIdentityRig): Promise<StartResult> {
  const { daemon, home } = rig;
  unwrap(
    await daemon.host.declare({
      seat: SEAT,
      provider: "codex",
      workDir: home.dir,
      extraArgs: ["--future-arity", "resume", "--future-switch=value"],
      env: Object.fromEntries([
        ["FIRST_TRANSCRIPT", rig.firstPath],
        ["SECOND_TRANSCRIPT", rig.secondPath],
      ]),
    }),
  );
  const spawned = unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
  await awaitValue(
    daemon,
    async () => {
      const screen = unwrap(await daemon.host.readScreen(SEAT));
      if ("frame" in screen && screen.frame.includes("writer-ready")) {
        return true;
      }
    },
    { what: "the writer's open session files" },
  );
  return spawned;
}

async function bindWriter(rig: SessionIdentityRig): Promise<StartResult> {
  const spawned = await startWriter(rig);
  const inspected = await inspectWriter(rig);
  unwrap(
    await rig.daemon.host.sessionBind({
      seat: SEAT,
      sessionId: "chosen-session",
      selection: inspected.selection ?? "",
    }),
  );
  return spawned;
}

async function rebindAsRole(
  rig: SessionIdentityRig,
  inspected: SessionInspection,
): Promise<SessionInspection> {
  const operator = await rig.daemon.connect(await rig.daemon.root.readRoleToken("operator"));
  try {
    return unwrap(
      await operator.sessionBind({
        seat: SEAT,
        sessionId: "chosen-session",
        selection: inspected.selection ?? "",
      }),
    );
  } finally {
    operator.close();
  }
}

test("public CLI inspection and live binding authorize one observed candidate without restarting and confirm its message", async () => {
  await using rig = await sessionIdentityRig();
  const { daemon } = rig;
  const spawned = await startWriter(rig);
  expect(jsonOf(await seatdAt(rig.home.rootDir, ["--json", "sessionInspect", SEAT])).result).toMatchObject({
    state: "ambiguous",
  });
  const inspected = unwrap(await daemon.host.sessionInspect(SEAT));
  expect(inspected.coverage).toBe("tree");
  expect(inspected.candidates.map((candidate) => candidate.sessionId)).toEqual([
    "chosen-session",
    "first-session",
  ]);
  expect(inspected.reason).toContain("several");
  const selection = inspected.selection ?? "";
  expect(
    refusalOf(await daemon.host.sessionBind({ seat: SEAT, sessionId: "not-owned", selection })).error,
  ).toBe("MALFORMED");
  const seat = await daemon.connect(spawned.token);
  try {
    // A seat's token is refused nothing (November 11, 2026): it gets the host's answers, here to an
    // inspection, to a binding of a session the seat does not own, and to a seat that is not there.
    expect(unwrap(await seat.sessionInspect(SEAT)).state).toBe("ambiguous");
    expect(refusalOf(await seat.sessionBind({ seat: SEAT, sessionId: "not-owned", selection })).error).toBe(
      "MALFORMED",
    );
    expect(refusalOf(await seat.sessionInspect("some-other-seat")).error).toBe("UNKNOWN_SEAT");
  } finally {
    seat.close();
  }
  const bound = await seatdAt(rig.home.rootDir, ["--json", "sessionBind", SEAT, "chosen-session", selection]);
  expect(jsonOf(bound).result).toMatchObject({ state: "bound", sessionId: "chosen-session" });
  expect(unwrap(await daemon.host.list()).seats[0]?.pid).toBe(spawned.pid);
  expect(refusalOf(await daemon.host.sessionClear({ seat: SEAT, selection })).error).toBe("MALFORMED");
  const delivery = unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "binding-message" }));
  expect(
    await awaitDelivery(daemon, delivery.messageId, { states: ["confirmed", "failed", "unverifiable"] }),
  ).toMatchObject({ state: "confirmed" });
  expect(unwrap(await daemon.host.status(SEAT)).lastAssistant).toMatchObject({
    source: "transcript",
    text: "chosen-session reply",
  });
});

test("a persisted live binding survives real holder adoption and authorized clear returns to ambiguous discovery", async () => {
  await using rig = await sessionIdentityRig();
  const spawned = await bindWriter(rig);
  await rig.restart();
  const { daemon } = rig;
  const adopted = unwrap(await daemon.host.sessionInspect(SEAT));
  expect(adopted).toMatchObject({ state: "bound", sessionId: "chosen-session" });
  expect(unwrap(await daemon.host.list()).seats[0]?.pid).toBe(spawned.pid);
  const cleared = await seatdAt(rig.home.rootDir, ["--json", "sessionClear", SEAT, adopted.selection ?? ""]);
  expect(jsonOf(cleared).result).toMatchObject({ state: "ambiguous" });
  expect(await rebindAsRole(rig, unwrap(await daemon.host.sessionInspect(SEAT)))).toMatchObject({
    state: "bound",
  });
});

test("replacing a bound transcript cannot silently select that file or another live candidate", async () => {
  await using rig = await sessionIdentityRig();
  const spawned = await bindWriter(rig);
  await Bun.file(rig.secondPath).delete();
  await Bun.write(
    rig.secondPath,
    `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "foreign reply" }],
      },
    })}\n`,
  );
  expect(unwrap(await rig.daemon.host.sessionInspect(SEAT))).toMatchObject({
    state: "unknown",
    sessionId: null,
  });
  expect(unwrap(await rig.daemon.host.status(SEAT)).lastAssistant?.source).not.toBe("transcript");
  expect(unwrap(await rig.daemon.host.list()).seats[0]?.pid).toBe(spawned.pid);
});

test("clearing a resumed writer restores the original session with or without a fresh bind, but rejects stale selections", async () => {
  for (const isRebound of [false, true]) {
    const row = `rebound=${isRebound}`;
    await using rig = await sessionIdentityRig();
    const spawned = await startWriter(rig);
    await declareWriterSession(rig, { sessionId: "first-session", model: "original-model" });
    await rebindAsRole(rig, await inspectWriter(rig));
    const { daemon } = rig;
    const bound = unwrap(await daemon.host.sessionInspect(SEAT));
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    await awaitSeatGone(daemon, SEAT, { what: "the old episode to end" });
    const resumed = unwrap(await drive(daemon.root, daemon.host.resume(SEAT)));
    expect(resumed.pid, row).not.toBe(spawned.pid);
    expect(
      refusalOf(
        await daemon.host.sessionBind({
          seat: SEAT,
          sessionId: "chosen-session",
          selection: bound.selection ?? "",
        }),
      ).error,
      row,
    ).toBe("MALFORMED");
    expect(await resumeArgs(rig, { pid: resumed.pid, sessionId: "chosen-session" }), row).toContain(
      "chosen-session",
    );
    let restarted = await inspectWriter(rig);
    expect(restarted.state, row).not.toBe("bound");
    expect(unwrap(await daemon.host.status(SEAT)).lastAssistant?.source, row).not.toBe("transcript");
    if (isRebound) {
      await rebindAsRole(rig, restarted);
      restarted = await inspectWriter(rig);
    }
    unwrap(await daemon.host.sessionClear({ seat: SEAT, selection: restarted.selection ?? "" }));
    expect(unwrap(await daemon.host.list()).seats[0]?.pid, row).toBe(resumed.pid);
    await rig.restart();
    unwrap(await drive(rig.daemon.root, rig.daemon.host.stop(SEAT)));
    await awaitSeatGone(rig.daemon, SEAT, { what: "the cleared restarted process to stop" });
    const restored = unwrap(await drive(rig.daemon.root, rig.daemon.host.resume(SEAT)));
    const args = await resumeArgs(rig, { pid: restored.pid, sessionId: "first-session" });
    expect(
      args.filter((arg) => ["first-session", "chosen-session"].includes(arg)),
      row,
    ).toEqual(["first-session"]);
  }
});

test("clear after a rebind preserves changes to either the session or its model across takeover", async () => {
  for (const { model, sessionId } of [
    { model: "original-model", sessionId: "replacement-session" },
    { model: "updated-model", sessionId: "replacement-session" },
    { model: "updated-model", sessionId: "chosen-session" },
  ]) {
    const row = `${sessionId}/${model}`;
    await using rig = await sessionIdentityRig();
    const spawned = await startWriter(rig);
    await declareWriterSession(rig, { sessionId: "first-session", model: "original-model" });
    await rebindAsRole(rig, await inspectWriter(rig));
    await declareWriterSession(rig, { sessionId, model });
    await rebindAsRole(rig, await inspectWriter(rig));
    const bound = unwrap(await rig.daemon.host.sessionInspect(SEAT));
    unwrap(await rig.daemon.host.sessionClear({ seat: SEAT, selection: bound.selection ?? "" }));
    expect(unwrap(await rig.daemon.host.list()).seats[0]?.pid, row).toBe(spawned.pid);
    await rig.restart();
    expect(unwrap(await rig.daemon.host.list()).seats[0]?.pid, row).toBe(spawned.pid);
    unwrap(await drive(rig.daemon.root, rig.daemon.host.stop(SEAT)));
    await awaitSeatGone(rig.daemon, SEAT, { what: "the rebound writer to stop" });
    const resumed = unwrap(await drive(rig.daemon.root, rig.daemon.host.resume(SEAT)));
    const args = await resumeArgs(rig, { pid: resumed.pid, sessionId });
    expect(
      args.filter((arg) => ["first-session", "chosen-session", "replacement-session"].includes(arg)),
      row,
    ).toEqual([sessionId]);
  }
});

test("redeclaration after resume takes precedence when clearing, with or without another bind", async () => {
  for (const isRebound of [false, true]) {
    for (const choice of [
      { sessionId: "replacement-session", model: "original-model" },
      { sessionId: "chosen-session", model: "updated-model" },
    ]) {
      const row = `${choice.sessionId}/${choice.model} rebound=${isRebound}`;
      await using rig = await sessionIdentityRig();
      await startWriter(rig);
      await declareWriterSession(rig, { sessionId: "first-session", model: "original-model" });
      await rebindAsRole(rig, await inspectWriter(rig));
      unwrap(await drive(rig.daemon.root, rig.daemon.host.stop(SEAT)));
      await awaitSeatGone(rig.daemon, SEAT, { what: "the bound process to stop" });
      unwrap(await drive(rig.daemon.root, rig.daemon.host.resume(SEAT)));
      await declareWriterSession(rig, choice);
      let inspected = await inspectWriter(rig);
      if (isRebound) {
        await rebindAsRole(rig, inspected);
        inspected = await inspectWriter(rig);
      }
      unwrap(await rig.daemon.host.sessionClear({ seat: SEAT, selection: inspected.selection ?? "" }));
      unwrap(await drive(rig.daemon.root, rig.daemon.host.stop(SEAT)));
      await awaitSeatGone(rig.daemon, SEAT, { what: "the cleared process to stop" });
      const resumed = unwrap(await drive(rig.daemon.root, rig.daemon.host.resume(SEAT)));
      const args = await resumeArgs(rig, { pid: resumed.pid, sessionId: choice.sessionId });
      expect(
        args.filter((arg) => ["first-session", "chosen-session", "replacement-session"].includes(arg)),
        row,
      ).toEqual([choice.sessionId]);
    }
  }
});

test("a raw argv launch can bind its live session without creating a declaration", async () => {
  await using rig = await sessionIdentityRig();
  const { daemon } = rig;
  const spawned = unwrap(
    await daemon.host.spawn({
      seat: SEAT,
      provider: "codex",
      workDir: rig.home.dir,
      env: Object.fromEntries([
        ["FIRST_TRANSCRIPT", rig.firstPath],
        ["SECOND_TRANSCRIPT", rig.secondPath],
      ]),
    }),
  );
  const inspected = await inspectWriter(rig);
  expect(inspected.state).toBe("ambiguous");
  expect(
    unwrap(
      await daemon.host.sessionBind({
        seat: SEAT,
        sessionId: "chosen-session",
        selection: inspected.selection ?? "",
      }),
    ),
  ).toMatchObject({ state: "bound" });
  expect(unwrap(await daemon.host.list()).seats[0]?.pid).toBe(spawned.pid);
  expect(unwrap(await daemon.host.status(SEAT)).declarationSource).toBe("none");
});
