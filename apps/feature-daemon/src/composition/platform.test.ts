import { expect, test } from "bun:test";
import { holderMissingOf } from "./platform.ts";

const UID = 501;

test("a managed daemon with no holder names systemd's unit as not running on Linux", () => {
  expect(holderMissingOf("linux", UID)).toBe("seatd-holder.service is not running");
});

test("on macOS it names launchd's job as not loaded, with the line that loads it for this user", () => {
  expect(holderMissingOf("darwin", UID)).toBe(
    "ai.torad.seatd-holder is not loaded (`launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.torad.seatd-holder.plist` loads it)",
  );
});
