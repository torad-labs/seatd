import { createSeatdClient } from "@seatd/client/seatd-client";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

const [, , root, marker]: string[] = process.argv;
if (root === undefined || marker === undefined) {
  throw new Error("missing probe arguments");
}
const token = (await Bun.file(`${root}/${ROOT_FILE.hostToken}`).text()).trim();
const opened: Awaited<ReturnType<typeof createSeatdClient>> = await createSeatdClient({
  socketPath: `${root}/${ROOT_FILE.socket}`,
  token,
});
if (opened.ok) {
  opened.value.close();
  throw new Error("the scoped program connected as the host");
}
const { current, former }: typeof SEATD_VARIABLE.seatToken = SEATD_VARIABLE.seatToken;
const hasToken = [current, ...former].some((key) => Bun.env[key] !== undefined);
await Bun.write(marker, JSON.stringify({ ...opened.error, hasToken }));
