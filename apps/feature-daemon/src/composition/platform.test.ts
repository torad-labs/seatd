import { expect, test } from "bun:test";
import { holderMissingOf } from "./platform.ts";

const UID = 501;

test("a missing holder identifies the platform's service and the user-specific launchd command", () => {
  expect(holderMissingOf("linux", UID)).toBe("seatd-holder.service is not running");
  expect(holderMissingOf("darwin", UID)).toBe(
    "ai.torad.seatd-holder is not loaded (`launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.torad.seatd-holder.plist` loads it)",
  );
});
