import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { awaitValue } from "./_awaits.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  SESSION_SEAT as SEAT,
  type SessionIdentityRig,
  sessionIdentityRig,
} from "./_session-identity-rig.ts";

/*
 * Binding a live seat's session writes its declaration again, with the session it chose. A row a daemon from before
 * the authority filter stored kept its caller's tokens; that write stores it without them, as every write of a row
 * does. The rig is session-identity.e2e.test.ts's: a real holder, the daemon on a SQLite file, a codex stand-in that
 * holds two session files open.
 */

const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
const CALLER_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);

/** The seat's row as the daemon's database holds it: its session, and its env cell read as JSON. */
function storedRowOf(rig: SessionIdentityRig): {
  readonly sessionId: string | null | undefined;
  readonly env: Readonly<Record<string, string>>;
} {
  using seatd = openSeatdDatabase({ path: `${rig.home.rootDir}/seatd.db` });
  const row = seatd.database
    .query<{ env: string | null; sessionId: string | null }, [string]>(
      "SELECT env, harness_session_id AS sessionId FROM seat_declarations WHERE seat = ?",
    )
    .get(SEAT);
  return { sessionId: row?.sessionId, env: JSON.parse(row?.env ?? "null") };
}

/** The row's env cell set to `env`, as a daemon from before the filter left it. */
function storeEnvAsWritten(rig: SessionIdentityRig, env: Readonly<Record<string, string>>): void {
  using seatd = openSeatdDatabase({ path: `${rig.home.rootDir}/seatd.db` });
  seatd.database.query("UPDATE seat_declarations SET env = ? WHERE seat = ?").run(JSON.stringify(env), SEAT);
}

/** The writer declared and started, once it holds both of its session files open. */
async function startWriter(rig: SessionIdentityRig): Promise<void> {
  const { daemon, home } = rig;
  unwrap(
    await daemon.host.declare({
      seat: SEAT,
      provider: "codex",
      workDir: home.dir,
      env: Object.fromEntries([
        ["FIRST_TRANSCRIPT", rig.firstPath],
        ["SECOND_TRANSCRIPT", rig.secondPath],
      ]),
    }),
  );
  unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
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
}

test("binding a session onto a row that kept its caller's tokens stores the row without them", async () => {
  await using rig = await sessionIdentityRig();
  await startWriter(rig);
  const own = storedRowOf(rig).env;
  storeEnvAsWritten(
    rig,
    Object.fromEntries([
      ...Object.entries(own),
      ["SEATD_SEAT_TOKEN", CALLER_TOKEN],
      ["TORAD_ATTACH_TOKEN", CALLER_TOKEN],
    ]),
  );

  const inspected = unwrap(await rig.daemon.host.sessionInspect(SEAT));
  unwrap(
    await rig.daemon.host.sessionBind({
      seat: SEAT,
      sessionId: "chosen-session",
      selection: inspected.selection ?? "",
    }),
  );

  expect(storedRowOf(rig)).toEqual({ sessionId: "chosen-session", env: own });
});
