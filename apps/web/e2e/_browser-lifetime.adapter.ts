import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { afterAll, afterEach } from "@seatd/host/_seated-tests";
import { reportStillWaiting, withinDeadline } from "./_browser-observed.adapter.ts";
import type { typeMarker } from "./_terminal-journey.adapter.ts";

type Page = Parameters<typeof typeMarker>[0];
interface BrowserLaunchOptions {
  readonly executablePath: string;
  readonly headless: true;
  readonly chromiumSandbox: true;
}

interface BrowserContextOptions {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly isMobile?: boolean;
  readonly hasTouch?: boolean;
  readonly permissions?: string[];
}

interface BrowserContext {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

interface Browser {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>;
  close(): Promise<void>;
}

interface BrowserType {
  launch(options: BrowserLaunchOptions): Promise<Browser>;
}

/** Where each platform keeps the Chrome the journeys drive, unless SEATD_WEB_TEST_CHROMIUM names another. */
const CHROME_PATH = ofThisPlatform({
  linux: "/usr/bin/google-chrome",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});

/** How much sooner than the journey's teardown budget the browser's own close deadline ends, so it is what fails. */
const CLOSE_MARGIN_MS = 10_000;

/** One lazy browser per journey file, one isolated context per viewer. Close it within the journey's own
 * teardown budget: Playwright's graceful close alone can consume the entire default Bun hook deadline. */
function journeyContexts(
  browserType: BrowserType,
  stopWorld: () => Promise<void>,
  cleanupMs: number,
): (options?: BrowserContextOptions) => Promise<BrowserContext> {
  let browser: Promise<Browser> | undefined;
  // The runner stops a test at its limit without saying what it waited for; this says it.
  afterEach(reportStillWaiting);
  afterAll(async () => {
    // Bun stops running subsequent hooks when one fails. Neither owner may strand the other.
    const closed = withinDeadline(closeBrowser(browser), {
      limitMs: cleanupMs - CLOSE_MARGIN_MS,
      description: "Chrome to finish launching and then close",
    });
    const results = await Promise.allSettled([stopWorld(), closed]);
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        "Browser journey cleanup failed",
      );
    }
  }, cleanupMs);

  return async (options?: BrowserContextOptions): Promise<BrowserContext> => {
    browser ??= browserType.launch({
      executablePath: Bun.env.SEATD_WEB_TEST_CHROMIUM ?? CHROME_PATH,
      headless: true,
      chromiumSandbox: true,
    });
    return await (await browser).newContext(options);
  };
}

async function closeBrowser(browser: Promise<Browser> | undefined): Promise<void> {
  // A rejected launch already failed its caller; there is no browser to close in that case.
  const [launch] = await Promise.allSettled([browser]);
  if (launch.status === "fulfilled") {
    await launch.value?.close();
  }
}

export { journeyContexts };
