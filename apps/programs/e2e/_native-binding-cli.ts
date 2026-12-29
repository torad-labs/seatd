import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("./_native-binding-peer.ts", import.meta.url));
const LIMIT_MS = 60_000;
const ENV: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

export { ENV, LIMIT_MS, PEER };
