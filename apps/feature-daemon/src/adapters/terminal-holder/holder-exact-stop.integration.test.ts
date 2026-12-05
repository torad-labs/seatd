import { expect, test } from "bun:test";
import { encodeHeldEnd, encodeStopAnswered } from "@seatd/holder-protocol/holder-encoders";
import { EXACT_STOP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { sessionPeerRig } from "./_holder-session-peer.ts";
import { waitFor } from "./_holder-wait-peer.ts";
import { openSession } from "./holder-session.ts";

test("only this holder's reply to this terminal confirms Stop; closing the socket settles outstanding requests", async () => {
  await using rig = await sessionPeerRig();
  const opening = openSession({ ...rig, deadline: 1000 });
  const peer = await rig.peer();
  peer.welcome(1, [EXACT_STOP_CAPABILITY]);
  peer.send(encodeHeldEnd());
  const opened = await opening;
  if (!opened.ok || opened.value.stopExact === undefined) {
    throw new Error("fixture did not negotiate exact Stop");
  }
  const stopping = opened.value.stopExact(1);
  const first = await waitFor(() => peer.messages.find((message) => message.kind === "stopExact"));
  peer.send(encodeStopAnswered({ request: first.request, id: 2, isDelivered: true }));
  peer.send(encodeStopAnswered({ request: first.request, id: 1, isDelivered: false }));
  expect(await stopping).toBe(false);

  const next = opened.value.stopExact(2);
  const second = await waitFor(() => peer.messages.filter((message) => message.kind === "stopExact").at(1));
  peer.send(encodeStopAnswered({ request: second.request, id: 2, isDelivered: true }));
  expect(await next).toBe(true);
  const interrupted = opened.value.stopExact(1);
  peer.close();
  expect(await interrupted).toBe(false);
});

test("a holder that cannot acknowledge Stop is not sent a signal", async () => {
  await using rig = await sessionPeerRig();
  const opening = openSession({ ...rig, deadline: 1000 });
  const peer = await rig.peer();
  peer.handOver();
  const opened = await opening;
  if (!opened.ok) {
    throw new Error(opened.error.reason);
  }
  expect(opened.value.stopExact).toBeUndefined();
  expect(peer.messages.map((message) => message.kind)).toEqual(["hello"]);
});
