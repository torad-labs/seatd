import { afterAll, expect, test } from "bun:test";
import { agysIn, type FakeAgy, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { ended } from "./_acp-peer-crash-bridge.ts";
import { occurrences } from "./_acp-peer-crash-scene.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import {
  type Bridge,
  endBridges,
  peerViewOf,
  recordOf,
  SEAT_IDENTITY,
  SESSION,
  startBridge,
  transcriptRecords,
} from "./_acp-peer-seated-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The two doors into a `seatd-pipe --agy` session a seatd daemon seat holds: the seat's pipe input, which the daemon
 * fills with a line of its own carrying the identity it verified, and the peer socket, which every other program
 * reaches by the session record. Each message arrives once, through its own door, and only the daemon's door can say
 * who sent it. A daemon from before `pipe-peer-socket` is told nothing by the launcher, so its bridge names no socket
 * and that daemon keeps the one door it has always had.
 */

const PEER_TEXT = "the cache is stale";
const DAEMON_TEXT = "operator: ship it";
const DAEMON_MESSAGE_ID = "daemon-m1";
/** A process start the daemon stamps on its own line, as the daemon reads it from the host's facts. */
const VERIFIED_START = "32713329";
/** Each case runs a real bridge and its `agy` to the end, which the default per-test deadline does not cover. */
const SEATED_TEST_MS = 30_000;

afterAll(endBridges);

/**
 * The line seatd's daemon puts into a pipe seat's input for a message of its own: the Claude profile's `pipeTurn`
 * (`default-profiles.json`) filled with the envelope, and the peer origin the daemon verified itself.
 */
function daemonPipeTurnLine(pid: number): string {
  const origin = wireObject([
    ["kind", "peer"],
    ["msg_id", DAEMON_MESSAGE_ID],
    ["verifiedPeerPid", pid],
    ["verifiedPeerProcStart", VERIFIED_START],
  ]);
  return JSON.stringify(
    wireObject([
      ["type", "user"],
      [
        "message",
        {
          role: "user",
          content: `<cross-session-message from-name="seatd">\n${DAEMON_TEXT}\n</cross-session-message>`,
        },
      ],
      ["parent_tool_use_id", null],
      ["priority", "next"],
      ["origin", origin],
    ]),
  );
}

/** How many messages the bridge has given to the running turn or queued for it. */
async function queuedMessages(bridge: Bridge): Promise<number> {
  const records = await transcriptRecords(bridge);
  return records.filter((record) => stringField(record, "operation") === "enqueue").length;
}

/** The person's message opens a turn, which stays open on a file `agy` reads; the step to end the reading by. */
async function turnOnTool(bridge: Bridge): Promise<{ readonly agy: FakeAgy; readonly step: number }> {
  bridge.child.stdin.write(
    `${JSON.stringify({ type: "user", message: { role: "user", content: "run the build" } })}\n`,
  );
  await waitUntil(async () => (await bridge.prompts()) !== "", "the turn opening", { ending: bridge.ending });
  const [agy] = await agysIn(bridge.root);
  if (agy === undefined) {
    throw new Error("no agy runs");
  }
  const args = wireObject([["AbsolutePath", "notes.md"]]);
  const called = await agy.cue({ cue: "call", callId: "foreground-build", name: "view_file", args });
  return { agy, step: Number(called.step) };
}

test(
  "a seated session whose launcher says nothing names no socket in its record, and the daemon's own line still reaches agy",
  async () => {
    const bridge = await startBridge({ identity: SEAT_IDENTITY });
    try {
      const record = await recordOf(bridge);
      expect(record).toMatchObject({ pid: bridge.child.pid, bridge: "seatd-pipe", sessionId: SESSION });
      // A daemon from before the route rule would take a socket it found here and lose the sender's verified
      // identity with it, so under such a daemon the record says exactly what it always said.
      expect([record.messagingSocketPath, record.peerProtocol]).toEqual([undefined, undefined]);

      bridge.child.stdin.write(`${daemonPipeTurnLine(bridge.child.pid)}\n`);
      await waitUntil(
        async () => (await bridge.prompts()).includes(DAEMON_TEXT),
        "the daemon's own line reaching agy",
        { ending: bridge.ending },
      );
      expect(occurrences(await bridge.prompts(), DAEMON_TEXT)).toBe(1);
    } finally {
      await ended(bridge.child);
    }
  },
  SEATED_TEST_MS,
);

test(
  "a seated session takes both doors in one agy turn: the daemon's line through its input and a peer's through the socket, each once",
  async () => {
    const bridge = await startBridge({ identity: SEAT_IDENTITY, plan: {}, peerSocket: "on" });
    try {
      const peer = await peerViewOf(bridge);
      const sender = await receivePeerReceipt(bridge.root, { ending: bridge.ending });
      try {
        const { agy, step } = await turnOnTool(bridge);
        bridge.child.stdin.write(`${daemonPipeTurnLine(bridge.child.pid)}\n`);
        await sendPeerLines(peer.socketPath, [
          peer.auth,
          peerMessage(bridge.root, "socket-m1", PEER_TEXT),
          "",
        ]);
        expect(await sender.receipt).toMatchObject({
          status: "delivered",
          ...wireObject([["orig_msg_id", "socket-m1"]]),
        });
        await waitUntil(async () => (await queuedMessages(bridge)) === 2, "both messages in the bridge", {
          ending: bridge.ending,
        });
        // The file is read, so the model is called again in the same turn.
        await agy.cue({ cue: "result", step, status: "DONE", text: "notes" });
        await waitUntil(
          async () => {
            const prompts = await bridge.prompts();
            return prompts.includes(DAEMON_TEXT) && prompts.includes(PEER_TEXT);
          },
          "both doors' messages reaching agy",
          { ending: bridge.ending },
        );
        const prompts = await bridge.prompts();
        expect([occurrences(prompts, DAEMON_TEXT), occurrences(prompts, PEER_TEXT)]).toEqual([1, 1]);
      } finally {
        sender.close();
      }

      // Each message's own origin is in the transcript: the daemon's receipt reads the identity it verified, and
      // the peer's reads the id its sender gave.
      const origins = (await transcriptRecords(bridge))
        .map((record) => recordField(record, "origin"))
        .filter((origin) => stringField(origin, "kind") === "peer");
      const originOf = (id: string): JsonRecord | undefined =>
        origins.find((origin) => stringField(origin, "msg_id") === id);
      expect(originOf(DAEMON_MESSAGE_ID)).toMatchObject({
        verifiedPeerPid: bridge.child.pid,
        verifiedPeerProcStart: VERIFIED_START,
      });
      // Only the daemon's door carries an identity the daemon verified itself. A peer at the socket is never
      // stamped with one, so no receipt of the daemon's can ever read a socket delivery as its own message.
      const overSocket = originOf("socket-m1");
      expect(overSocket).toBeDefined();
      expect([overSocket?.verifiedPeerPid, overSocket?.verifiedPeerProcStart]).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      await ended(bridge.child);
    }
  },
  SEATED_TEST_MS,
);

test(
  "Send now reaches the same conversation without waiting for another hook from a stopped turn",
  async () => {
    const bridge = await startBridge({ identity: SEAT_IDENTITY, plan: {} });
    try {
      await turnOnTool(bridge);
      const prompt = {
        type: "user",
        message: { role: "user", content: "new direction" },
        uuid: "priority-one",
        seatdInbox: true,
        priority: "now",
      };
      bridge.child.stdin.write(`${JSON.stringify(prompt)}\n`);
      await waitUntil(
        async () => (await bridge.prompts()).includes("new direction"),
        "a priority prompt during a blocked tool",
        { ending: bridge.ending },
      );
      expect(occurrences(await bridge.prompts(), "new direction")).toBe(1);
      const given = await messagesGivenIn(bridge.root);
      expect(given.map((entry) => entry.text)).toEqual(["run the build", "new direction"]);
      expect(given[1]?.conversation).toBe(given[0]?.conversation);
      const [owner] = await agysIn(bridge.root);
      await owner?.cue({ cue: "endTurn" });
    } finally {
      await ended(bridge.child);
    }
  },
  SEATED_TEST_MS,
);
