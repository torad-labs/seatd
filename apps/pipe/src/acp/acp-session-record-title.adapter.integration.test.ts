import { expect, test } from "bun:test";
import type { UserSessionTitle } from "./acp.types.ts";
import { isJsonRecord } from "./acp-json.policy.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";

const NAME_SINCE = 240;
const TITLE: UserSessionTitle = { name: "Renamed live session", since: NAME_SINCE };

test("an initially unnamed record publishes the user rename and keeps it through status writes", async () => {
  const root = `/tmp/seatd-named-record-${crypto.randomUUID()}`;
  const path = `${root}/record.json`;
  const record = createSessionRecordStore({
    path,
    cwd: root,
    version: "fixture",
    hostSessionId: undefined,
    canNamePeerSocket: false,
  });
  try {
    await record.write({ isBusy: true, sessionId: "fixture" });
    const original: unknown = await Bun.file(path).json();
    if (!isJsonRecord(original)) {
      throw new Error("expected a live session record");
    }
    expect(original).toHaveProperty("status", "busy");
    expect(original).not.toHaveProperty("name");

    await record.rename?.(TITLE);
    expect(await Bun.file(path).json()).toMatchObject({
      name: TITLE.name,
      nameSince: NAME_SINCE,
      nameSource: "user",
      status: "busy",
      statusUpdatedAt: original.statusUpdatedAt,
    });
    expect(await Bun.file(path).json()).not.toHaveProperty("messagingSocketPath");
    await record.write({ isBusy: false, sessionId: "fixture" });
    expect(await Bun.file(path).json()).toMatchObject({
      name: TITLE.name,
      nameSince: NAME_SINCE,
      nameSource: "user",
      status: "idle",
    });
  } finally {
    await record.remove();
    await Bun.$`rmdir ${root}`.quiet();
  }
});
