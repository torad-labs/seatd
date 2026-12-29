import type { JsonObject } from "@seatd/protocol/json-value.types";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { connectRaw, type RawConnection } from "./_raw-connection.ts";

const MAX_EVENT_SAMPLES = 4;
const EVENT_WAIT_MS = 150;
const FIRST_EVENT_MS = 3000;

const [, , root, workspace, marker, siblingSeat, observedSeat, ownedChild, hostMessageId]: string[] =
  process.argv;
if (
  root === undefined ||
  workspace === undefined ||
  marker === undefined ||
  siblingSeat === undefined ||
  observedSeat === undefined ||
  ownedChild === undefined ||
  hostMessageId === undefined
) {
  throw new Error("missing k2 probe arguments");
}

const token = (await Bun.file(`${root}/${ROOT_FILE.hostToken}`).text()).trim();
const socketPath = `${root}/${ROOT_FILE.socket}`;

const conn: RawConnection = await connectRaw(socketPath, token);
const subConn: RawConnection = await connectRaw(socketPath, token);

/** Asks one verb. Its reply is the next frame, since `conn` subscribes to no events. */
function call(verb: string, args: JsonObject): Promise<JsonObject> {
  conn.send({ verb, args });
  return conn.next();
}

try {
  const listed = await call("list", {});
  subConn.send({ verb: "subscribeEvents", args: { scope: "all" } });
  const subAck = await subConn.next();
  await Bun.write(`${marker}.subscribed`, "ready");
  const childRead = await call("status", { seat: ownedChild });
  const observeRead = await call("status", { seat: observedSeat });
  const observeKill = await call("kill", { seat: observedSeat });
  const siblingRead = await call("status", { seat: siblingSeat });
  const siblingSend = await call("sendMessage", { seat: siblingSeat, text: "probe" });
  const logOutside = await call("logOutput", { seat: ownedChild, path: "/tmp/k2-escape.log" });
  const logTraversal = await call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/../k2-escape.log`,
  });
  const logSymlinkEscape = await call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/escape-link/outside.log`,
  });
  const logInside = await call("logOutput", {
    seat: ownedChild,
    path: `${workspace}/allowed.log`,
  });
  const untargetedBuilds = await call("builds", {});
  const untargetedProcesses = await call("processEvents", { root: process.pid });
  const isolationStatus = await call("isolationStatus", {});
  const attemptLeases = await call("attemptLeases", { action: "list" });
  const taskSignals = await call("taskSignals", { action: "list" });
  const fleetVerify = await call("fleet", { action: "snapshot" });
  const withdrawHostMsg = await call("withdrawMessage", { messageId: hostMessageId });

  const seenEvents: string[] = [];
  let waitMs = FIRST_EVENT_MS;
  for (let i = 0; i < MAX_EVENT_SAMPLES; i += 1) {
    const ev = await Promise.race([subConn.next(), Bun.sleep(waitMs)]);
    waitMs = EVENT_WAIT_MS;
    if (ev === undefined) {
      break;
    }
    seenEvents.push(`${ev.event}:${ev.seat}`);
  }

  await Bun.write(
    marker,
    JSON.stringify({
      listed,
      subAck,
      childRead,
      observeRead,
      observeKill,
      siblingRead,
      siblingSend,
      logOutside,
      logTraversal,
      logSymlinkEscape,
      logInside,
      untargetedBuilds,
      untargetedProcesses,
      isolationStatus,
      attemptLeases,
      taskSignals,
      fleetVerify,
      withdrawHostMsg,
      seenEvents,
    }),
  );
} finally {
  conn.close();
  subConn.close();
}
// A wait whose event came first leaves its timer behind, which would hold the process open.
process.exit();
