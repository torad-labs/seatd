import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  DAMAGED_REASON,
  isAlive,
  kindOf,
  LOOPBACK_ENDPOINT,
  lastArgOf,
  launchesOf,
  NEW_PIN,
  newestOf,
  reasonOf,
  runningAdHoc,
  seatNamed,
  storedBy,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

const Unsafe = ["../../../tmp/x", "a/b", ".hidden", "-flag", "bad\u0000id", " padded", "name with space"];
/** An agent CLI seatd ships no profile for: it pins and resumes sessions, and reads its endpoint from its own variable. */
const QuillProfiles = JSON.stringify([
  {
    provider: "quill",
    executable: "quill",
    endpointEnv: "QUILL_BASE_URL",
    sessions: { pin: ["--session", "{session}"], resume: ["--resume", "{session}"] },
  },
]);
const RemoteEndpoint = "http://models.example.com:8080/v1";
const RemoteRefusal =
  "providerUntrusted: declared endpoint must be loopback http(s)://<host>:<port> or unix:<absolute path>";
/** The endpoints a quill row may be left with that its start must refuse, and what the refusal says. */
const REFUSED_ENDPOINTS = [
  [RemoteEndpoint, RemoteRefusal],
  ["", RemoteRefusal],
  ["unix:relative/path", RemoteRefusal],
] as const;

/** The seat's newest process, begun as the world's clock stands: nothing in these tests moves it. */
function processOf(
  world: MemoryFeatures,
  seatRaw: string,
): { readonly pid: number; readonly startedAtMs: number } {
  return { pid: newestOf(world, seatRaw).pid, startedAtMs: world.clock.now() };
}

/** A quill row with a session to resume, and the endpoint a hand edit, or a profile that took an endpoint later, left it. */
function storedQuill(world: MemoryFeatures, endpoint: string | undefined): void {
  world.declarationRows.put({
    seat: seatNamed("quill-a"),
    provider: "quill",
    workDir: "/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: "quill-session-1",
    endpoint,
    declaredAt: 0,
    updatedAt: 0,
  });
}

describe("a codex seat resumes the session it runs, as the daemon finds it on disk", () => {
  test("a session given on the call wins over the one the seat runs", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    world.runningSessions.set(seatNamed("builder-a"), {
      sessionId: "current",
      process: newestOf(world, "builder-a"),
    });

    await world.drive(world.declarations.restart({ seat: "builder-a", sessionId: "given" }));

    expect(argsOf(world, "builder-a")[1]).toEqual(["resume", "given"]);
  });

  test("a live codex seat whose session cannot be told, with none stored, is refused and keeps running", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    const running = newestOf(world, "builder-a");

    const restarted = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));

    expect(restarted).toEqual(
      err({ kind: "resumeRefused", reason: "picker-only resume is not automatable" }),
    );
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
  });
});

describe("a session found running is stored only as a plain file name, onto a whole row", () => {
  test("a session found running that is not a plain file name is never stored", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    const running = processOf(world, "builder-a");
    world.declarations.recordRunningSession(seatNamed("builder-a"), "rollout-1", running);

    world.declarations.recordRunningSession(seatNamed("builder-a"), "../../escape", running);

    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe("rollout-1");
  });

  test("a session found for a seat whose row is gone or damaged since it started changes neither", async () => {
    const world = createMemoryFeatures();
    const seats = ["gone", "damaged"];
    for (const seat of seats) {
      world.declarations.declare({ seat, provider: "codex", workDir: "/x" });
    }
    await Promise.all(seats.map((seat) => world.drive(world.declarations.start({ seat }))));
    world.declarations.undeclare("gone");
    world.declarationRows.damage(seatNamed("damaged"), DAMAGED_REASON);

    world.declarations.recordRunningSession(seatNamed("gone"), "rollout-1", processOf(world, "gone"));
    world.declarations.recordRunningSession(seatNamed("damaged"), "rollout-2", processOf(world, "damaged"));

    expect(world.declarationRows.has(seatNamed("gone"))).toBe(false);
    const damaged = world.declarationRows.get(seatNamed("damaged"));
    expect(damaged !== undefined && !damaged.ok && damaged.error.reason).toBe(DAMAGED_REASON);
  });
});

describe("a session id is a plain file name, so the transcript path made from it stays in its folder", () => {
  for (const sessionId of Unsafe) {
    test(`${JSON.stringify(sessionId)} is refused by declare, start, resume and restart, and nothing is stored or spawned`, async () => {
      const world = createMemoryFeatures();
      world.declarations.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/x",
        harnessSessionId: "kept",
      });
      const running = await runningAdHoc(world, "live");
      world.declarations.declare({ seat: "live", provider: "claude", workDir: "/x" });

      const declared = world.declarations.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/x",
        harnessSessionId: sessionId,
      });
      const pinned = await answeredAtOnce(
        world.declarations.start({ seat: "builder-a", harnessSessionId: sessionId }),
      );
      const discarded = await answeredAtOnce(
        world.declarations.start({ seat: "builder-a", resumeSessionId: sessionId }),
      );
      const resumed = await answeredAtOnce(world.declarations.resume({ seat: "builder-a", sessionId }));
      const restarted = await answeredAtOnce(world.declarations.restart({ seat: "live", sessionId }));

      expect([declared, pinned, discarded, resumed, restarted].map(kindOf)).toEqual([
        "malformed",
        "malformed",
        "malformed",
        "malformed",
        "malformed",
      ]);
      expect(storedBy(world, "builder-a")?.harnessSessionId).toBe("kept");
      expect(world.launcher.processes).toHaveLength(1);
      expect(running.signals).toEqual([]);
    });
  }
});

describe("the session ids claude and codex really use are accepted, and an old unsafe one is replaced", () => {
  test("ids claude and codex really use are accepted", () => {
    const world = createMemoryFeatures();
    for (const sessionId of [
      "00000000-0000-4000-8000-000000000001",
      "01a13432-bddb-7501-9a6b-1221e5206dce",
      "sess_1.a-b",
    ]) {
      expect(
        world.declarations.declare({
          seat: "builder-a",
          provider: "codex",
          workDir: "/x",
          harnessSessionId: sessionId,
        }).ok,
      ).toBe(true);
      expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(sessionId);
    }
  });

  test("a stored id that is not a plain file name, from before the rule, is refused at resume, and a fresh start replaces it", async () => {
    const world = createMemoryFeatures();
    world.declarationRows.put({
      seat: seatNamed("builder-a"),
      provider: "claude",
      workDir: "/x",
      model: undefined,
      effort: "high",
      extraArgs: [],
      harnessSessionId: "../../../tmp/x",
      endpoint: undefined,
      declaredAt: 1,
      updatedAt: 1,
    });

    const resumed = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(kindOf(resumed)).toBe("malformed");
    expect(started.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(lastArgOf(world, "builder-a"));
  });
});

describe("a configured harness that resumes validates an endpoint only when supplied", () => {
  test("resume refuses a remote, blank or relative Unix endpoint and starts nothing", async () => {
    await Promise.all(
      REFUSED_ENDPOINTS.map(async ([endpoint, refusal]) => {
        const world = createMemoryFeatures({ harnessProfiles: QuillProfiles });
        storedQuill(world, endpoint);

        const result = await answeredAtOnce(world.declarations.resume({ seat: "quill-a" }));

        expect(reasonOf(result)).toBe(refusal);
        expect(world.launcher.processes).toEqual([]);
      }),
    );
  });

  test("resume of a row with its loopback endpoint continues the session, with the endpoint in the profile's variable", async () => {
    const world = createMemoryFeatures({ harnessProfiles: QuillProfiles });
    storedQuill(world, LOOPBACK_ENDPOINT);

    const result = await world.drive(world.declarations.resume({ seat: "quill-a" }));

    expect(result.ok).toBe(true);
    expect(argsOf(world, "quill-a")).toEqual([["--resume", "quill-session-1"]]);
    expect(newestOf(world, "quill-a").spec.env.QUILL_BASE_URL).toBe(LOOPBACK_ENDPOINT);
  });
});

describe("restart of a configured harness with an endpoint that left this machine keeps the live seat", () => {
  test("restart refuses a remote, blank or relative Unix endpoint and the live seat keeps running", async () => {
    await Promise.all(
      REFUSED_ENDPOINTS.map(async ([endpoint, refusal]) => {
        const world = createMemoryFeatures({ harnessProfiles: QuillProfiles });
        world.declarations.declare({
          seat: "quill-a",
          provider: "quill",
          workDir: "/x",
          endpoint: LOOPBACK_ENDPOINT,
        });
        expect((await world.drive(world.declarations.start({ seat: "quill-a" }))).ok).toBe(true);
        const running = newestOf(world, "quill-a");
        storedQuill(world, endpoint);

        const result = await answeredAtOnce(world.declarations.restart({ seat: "quill-a" }));

        expect(reasonOf(result)).toBe(refusal);
        expect(isAlive(world, "quill-a")).toBe(true);
        expect(running.signals).toEqual([]);
        expect(launchesOf(world, "quill-a")).toHaveLength(1);
      }),
    );
  });
});

test("resume continues a configured session without an optional endpoint", async () => {
  const world = createMemoryFeatures({ harnessProfiles: QuillProfiles });
  storedQuill(world, undefined);

  const result = await world.drive(world.declarations.resume({ seat: "quill-a" }));

  expect(result.ok).toBe(true);
  expect(argsOf(world, "quill-a")).toEqual([["--resume", "quill-session-1"]]);
  expect(newestOf(world, "quill-a").spec.env.QUILL_BASE_URL).toBeUndefined();
});

test("restart continues a configured session without an optional endpoint", async () => {
  const world = createMemoryFeatures({ harnessProfiles: QuillProfiles });
  storedQuill(world, undefined);
  expect((await world.drive(world.declarations.resume({ seat: "quill-a" }))).ok).toBe(true);
  const before = newestOf(world, "quill-a");

  const result = await world.drive(world.declarations.restart({ seat: "quill-a" }));

  expect(result.ok).toBe(true);
  expect(argsOf(world, "quill-a").at(-1)).toEqual(["--resume", "quill-session-1"]);
  expect(newestOf(world, "quill-a").spec.env.QUILL_BASE_URL).toBeUndefined();
  expect(wasKilled(before)).toBe(true);
  expect(newestOf(world, "quill-a").pid).not.toBe(before.pid);
});
