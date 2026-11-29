import { afterAll, beforeAll, describe, expect, test } from "@seatd/host/_seated-tests";
import { startBrowserWorld } from "./_browser-world.adapter.ts";

let origin: string | undefined = Bun.env.SEATD_WEB_TEST_URL;
let stopWorld: (() => Promise<void>) | undefined;
const FIXTURE_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

beforeAll(async () => {
  if (origin === undefined) {
    const world = await startBrowserWorld();
    ({ origin } = world);
    stopWorld = (): Promise<void> => world.stop();
  }
}, FIXTURE_TIMEOUT_MS);

afterAll(async () => {
  await stopWorld?.();
}, CLEANUP_TIMEOUT_MS);

describe("browser authorization", () => {
  test("remote terminal page and authorization boundaries", async () => {
    if (origin === undefined) {
      throw new Error("SEATD_WEB_TEST_URL is required");
    }
    const page = await fetch(origin);
    expect(page.status).toBe(HTTP_OK);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("Take your seat.");
    expect((await fetch(new URL("/api/session", origin))).status).toBe(HTTP_UNAUTHORIZED);
    const missing = await fetch(new URL("/api/pair", origin), {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missing.ok).toBe(false);
    const foreign = await fetch(new URL("/api/pair", origin), {
      method: "POST",
      headers: { origin: "https://other.invalid", "Content-Type": "application/json" },
      body: '{"code":"invalid"}',
    });
    expect(foreign.status).toBe(HTTP_FORBIDDEN);
  });
});
