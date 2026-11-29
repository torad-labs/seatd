import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { TOKEN_HEX_LENGTH } from "./_cli.ts";
import { type HolderActivityRig, holderActivityRig } from "./_holder-activity-rig.ts";
import { cliOn, type PipeShape, type PtyShape, type RichRun } from "./_rich-cli.ts";
import { rowsOf, type SeatGroupsCli, seatGroupsCli } from "./_seat-groups-cli.ts";

/*
 * What the seat-roster tests run on. A real daemon and terminal holder on a private root under /tmp, which
 * `seatd` commands reach as their caller would, and a daemon played by hand on a private root of its own, which
 * answers `list` with the rows a test gives it and records every frame a command sends it. Neither ever reaches
 * the fleet's daemon or its seats: every root is a fresh folder, and the commands carry no principal of the caller.
 */

/** The seat cap counts every seat scope of the user, the fleet's too, so a private daemon takes the most it may. */
const PRIVATE_SETTINGS: Readonly<Record<string, string>> = Object.fromEntries([["SEATD_MAX_SEATS", "256"]]);
const STAND_IN_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);
/** How many times, and how far apart, list's activity is read against status's, which may move between reads. */
const ACTIVITY_ATTEMPTS = 8;
const ACTIVITY_PAUSE_MS = 300;

/** A real daemon and holder on a private root, the `seatd --json` commands a test sends it, and its rows. */
interface RosterDaemon {
  readonly rig: HolderActivityRig;
  readonly cli: SeatGroupsCli;
  /** A folder of the daemon's home made for the test, by its absolute path. */
  folder(name: string): Promise<string>;
  /** The seat's row as `seatd list --json` prints it. */
  row(seat: string): Promise<JsonObject>;
  /** The rows of `list` as the daemon itself sends them, read through the client without its reader. */
  rawRows(): Promise<readonly JsonObject[]>;
  /** The activity state `seatd status --json` reports for the seat, or undefined when it reports none. */
  statusActivity(seat: string): Promise<JsonValue | undefined>;
  /**
   * The seat's activity in `seatd list --json` beside the status read before and after it, read again until one of
   * them agrees: each reading that did not, then the one that did, which ends with "matches".
   */
  activityReadings(seat: string): Promise<readonly string[]>;
}

/** The activity a `status` result reports, or undefined when it reports none. */
function stateOf(result: JsonValue): JsonValue | undefined {
  if (!(isJsonObjectValue(result) && isJsonObjectValue(result.activity))) {
    return undefined;
  }
  return result.activity.state;
}

async function activityReadingsOf(
  readers: Pick<RosterDaemon, "statusActivity" | "row">,
  seat: string,
): Promise<readonly string[]> {
  const seen: string[] = [];
  for (let attempt = 0; attempt < ACTIVITY_ATTEMPTS; attempt += 1) {
    const before = await readers.statusActivity(seat);
    const listed = (await readers.row(seat)).activity;
    const after = await readers.statusActivity(seat);
    if (listed === before || listed === after) {
      return [...seen, `${JSON.stringify(listed)} matches`];
    }
    seen.push(
      `status ${JSON.stringify(before)}, list ${JSON.stringify(listed)}, status ${JSON.stringify(after)}`,
    );
    await Bun.sleep(ACTIVITY_PAUSE_MS);
  }
  return seen;
}

/** Starts the daemon and holder, the daemon under `settings` too, such as where it keeps the seats' terminals. */
async function rosterDaemon(settings: Readonly<Record<string, string>> = {}): Promise<RosterDaemon> {
  const rig = await holderActivityRig({ ...PRIVATE_SETTINGS, ...settings });
  const cli = seatGroupsCli(() => rig);
  const readers = {
    row: async (seat: string): Promise<JsonObject> => {
      const found = (await cli.rows()).find((row) => row.seat === seat);
      if (found === undefined) {
        throw new Error(`list --json has no row for ${seat}`);
      }
      return found;
    },
    statusActivity: async (seat: string): Promise<JsonValue | undefined> =>
      stateOf(await cli.succeeded(["status", seat])),
  };
  return {
    rig,
    cli,
    ...readers,
    activityReadings: (seat: string): Promise<readonly string[]> => activityReadingsOf(readers, seat),
    folder: async (name: string): Promise<string> => {
      const path = `${rig.home}/${name}`;
      await Bun.spawn(["mkdir", "-p", path]).exited;
      return path;
    },
    rawRows: async (): Promise<readonly JsonObject[]> => {
      const listed = await rig.host.call("list", {
        read: (result: JsonValue): { readonly ok: true; readonly value: JsonValue } => ({
          ok: true,
          value: result,
        }),
      });
      if (!listed.ok) {
        throw new Error(`list failed: ${JSON.stringify(listed.error)}`);
      }
      return rowsOf(listed.value);
    },
  };
}

/** A daemon played by hand on a private root: it answers `list` with `listResult`, and records every frame. */
interface StandInDaemon {
  /** The private root its socket and host token are in. */
  readonly root: string;
  /** The verb frames a caller sent, without the token. */
  verbs(): readonly JsonObject[];
  /** One `seatd` run against it in a pipe, as a person's shell runs it. */
  run(args: readonly string[], shape?: PipeShape): Promise<RichRun>;
  /** One `seatd` run against it on a terminal of its own. */
  pty(args: readonly string[], shape?: PtyShape): Promise<RichRun>;
  /** A host client of it, which the caller closes. */
  client(): Promise<SeatdClient>;
  close(): Promise<void>;
}

/** What the stand-in answers a frame: the hello to the token, the rows to `list`, and a refusal to the rest. */
function standInAnswer(
  request: JsonObject,
  answers: { readonly hello: JsonValue; readonly list: JsonValue },
): JsonValue {
  if (typeof request.token === "string") {
    return answers.hello;
  }
  if (request.verb === "list") {
    return { ok: true, result: answers.list };
  }
  return {
    ok: false,
    error: "MALFORMED",
    reason: `${JSON.stringify(request.verb)} is not served by this stand-in`,
  };
}

/** The hello of a daemon that lists these capabilities. */
function helloListing(capabilities: readonly string[]): JsonValue {
  return {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities: [...capabilities],
      writeEnc: ["latin1", "base64"],
    },
  };
}

/** A stand-in that lists the capabilities and answers `list` with `listResult`, its commands run with `home`. */
async function standInDaemon(options: {
  readonly capabilities: readonly string[];
  readonly listResult?: JsonValue;
  readonly home?: string;
}): Promise<StandInDaemon> {
  const root = `/tmp/seatd-roster-stand-in-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-m", "700", "-p", root]).exited;
  await Bun.write(`${root}/host.token`, `${STAND_IN_TOKEN}\n`);
  await Bun.spawn(["chmod", "600", `${root}/host.token`]).exited;
  const seen: JsonObject[] = [];
  const answers = { hello: helloListing(options.capabilities), list: options.listResult ?? { seats: [] } };
  const server = Bun.listen<{ decoder: FrameDecoder }>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<{ decoder: FrameDecoder }>): void {
        socket.data = { decoder: new FrameDecoder() };
      },
      data(socket: Bun.Socket<{ decoder: FrameDecoder }>, chunk: Uint8Array): void {
        for (const frame of socket.data.decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            seen.push(frame.payload);
            const encoded = encodeFrame(standInAnswer(frame.payload, answers));
            if (encoded.ok) {
              socket.write(encoded.value);
            }
          }
        }
      },
    },
  });
  const { pipe, pty } = cliOn({ home: options.home ?? root, root });
  return {
    root,
    verbs: (): readonly JsonObject[] => seen.filter((frame) => frame.token === undefined),
    run: pipe,
    pty,
    client: async (): Promise<SeatdClient> => {
      const opened = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token: STAND_IN_TOKEN });
      if (!opened.ok) {
        throw new Error(`the client did not connect: ${JSON.stringify(opened.error)}`);
      }
      return opened.value;
    },
    close: async (): Promise<void> => {
      server.stop(true);
      await Bun.spawn(["rm", "-rf", "--", root]).exited;
    },
  };
}

export type { RosterDaemon };
export { rosterDaemon, standInDaemon };
