import { afterAll } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { removeBuiltPrograms } from "./_browser-build.adapter.ts";
import type { typeMarker } from "./_terminal-journey.adapter.ts";

type Page = Parameters<typeof typeMarker>[0];
interface BrowserLaunchOptions {
  readonly executablePath: string;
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

/** Where each platform keeps the Chrome the journeys drive, unless `SEATD_WEB_TEST_CHROMIUM` names another. */
const CHROME_PATH = ofThisPlatform({
  linux: "/usr/bin/google-chrome",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});

let browser: Promise<Browser> | undefined;
let stopping: Promise<void> | undefined;

function browserForSuite(browserType: BrowserType): Promise<Browser> {
  const options = {
    executablePath: Bun.env.SEATD_WEB_TEST_CHROMIUM ?? CHROME_PATH,
    headless: true,
    chromiumSandbox: true,
  };
  browser ??= browserType.launch(options);
  return browser;
}

async function newBrowserContext(
  browserType: BrowserType,
  options?: BrowserContextOptions,
): Promise<BrowserContext> {
  return (await browserForSuite(browserType)).newContext(options);
}

function stopBrowser(): Promise<void> {
  if (browser === undefined) {
    return Promise.resolve();
  }
  stopping ??= browser.then((current) => current.close());
  return stopping;
}

// This module is preloaded once, so its root afterAll runs after the complete Bun test invocation. bun test runs no
// exit handler, so this is where the programs every browser world shared are removed.
afterAll(stopBrowser);
afterAll(removeBuiltPrograms);

export { newBrowserContext };
