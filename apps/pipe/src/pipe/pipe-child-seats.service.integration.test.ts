import { expect, test } from "bun:test";
import { KILL_EPISODE_CAPABILITY } from "@seatd/protocol/verb-kill-episode";
import { connectTo, startRecordingDaemon } from "../../../../packages/client/src/_fake-daemon.ts";
import { clientOfSeatd } from "./pipe-child-seats.service.ts";

test("an exact Stop sends only its episode and passes on only an observed exit from a successful delivery", async () => {
  const hello = {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities: [KILL_EPISODE_CAPABILITY],
      writeEnc: [],
    },
  };
  const answers = [
    { ok: true, result: { killed: false } },
    { ok: true, result: { killed: true, observedExit: { signal: 9 } } },
    { ok: true, result: { killed: true } },
    { ok: true, result: { killed: true, observedExit: { signal: "SIGKILL" } } },
  ];
  const { daemon, seen } = startRecordingDaemon(answers, hello);
  try {
    const client = await connectTo(daemon);
    try {
      const stops = clientOfSeatd(client);
      expect((await stops.killEpisode("seat_41")).ok).toBe(false);
      expect(seen).toEqual([{ verb: "killEpisode", args: { episodeId: "seat_41" } }]);
      expect(await stops.killEpisode("seat_41")).toEqual({
        ok: true,
        value: { exitCode: undefined, signal: 9 },
      });
      expect(await stops.killEpisode("seat_41")).toEqual({ ok: true, value: undefined });
      expect(await stops.killEpisode("seat_41")).toEqual({ ok: true, value: undefined });
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
});

test("a daemon without exact Stop receives no destructive request", async () => {
  const { daemon, seen } = startRecordingDaemon([]);
  try {
    const client = await connectTo(daemon);
    try {
      const stopped = await clientOfSeatd(client).killEpisode("seat_41");
      expect(stopped.ok).toBe(false);
      expect(seen).toEqual([]);
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
});
