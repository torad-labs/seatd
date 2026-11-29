import type { WebSession } from "../control/web-access.types.ts";
import { pairWithCode, restoreWebSession, signOut, takeInvitation } from "./browser-auth.adapter.ts";
import { accessLabel, failureText } from "./browser-labels.policy.ts";
import type { BrowserView } from "./browser-view.adapter.ts";
import { BrowserWire } from "./browser-wire.adapter.ts";

interface LifecycleOptions {
  readonly view: BrowserView;
  onDisconnect(): void;
  onConnected(catalog: BrowserWire): Promise<void>;
}

/** One attempt owns authentication, catalog and callbacks until the next disconnect invalidates it. */
export class BrowserSessionLifecycle {
  readonly #options: LifecycleOptions;
  #controller = new AbortController();
  #session: WebSession | undefined;
  #catalog: BrowserWire | undefined;
  #pairing: Promise<void> | undefined;

  constructor(options: LifecycleOptions) {
    this.#options = options;
  }

  get session(): WebSession | undefined {
    return this.#session;
  }

  get catalog(): BrowserWire | undefined {
    return this.#catalog;
  }

  start(): Promise<void> {
    const code = takeInvitation();
    if (code !== undefined) {
      return this.pair(code);
    }
    return this.#restore({ shouldReportExpired: false });
  }

  reconnect(): Promise<void> {
    return this.#restore({ shouldReportExpired: true });
  }

  pair(code: string): Promise<void> {
    if (this.#pairing !== undefined) {
      return this.#pairing;
    }
    const pairing = this.#connect((signal) => pairWithCode(code, signal)).finally(() => {
      if (this.#pairing === pairing) {
        this.#pairing = undefined;
      }
    });
    this.#pairing = pairing;
    return pairing;
  }

  #restore(options: { shouldReportExpired: boolean }): Promise<void> {
    if (this.#pairing !== undefined) {
      return this.#pairing;
    }
    return this.#connect(restoreWebSession, options);
  }

  run(action: () => Promise<void>): void {
    const pending = action();
    const { signal } = this.#controller;
    pending.catch((error: unknown) => {
      if (!signal.aborted) {
        this.report(error);
      }
    });
  }

  report(error: unknown): void {
    if (this.#catalog === undefined) {
      this.#options.view.connection("Disconnected", false);
    }
    this.#options.view.notice(failureText(error));
  }

  async logout(): Promise<void> {
    const session = this.#session;
    this.#session = undefined;
    this.#disconnect();
    this.#options.view.showPairing();
    this.#options.view.connection("Signed out", true);
    this.#options.view.notice();
    if (session !== undefined) {
      await signOut(session);
    }
  }

  #disconnect(): void {
    this.#controller.abort();
    this.#pairing = undefined;
    this.#controller = new AbortController();
    const catalog = this.#catalog;
    this.#catalog = undefined;
    catalog?.close();
    this.#options.onDisconnect();
  }

  #openCatalog(session: WebSession): BrowserWire {
    const catalog = new BrowserWire({
      credential: session.credential,
      onEvent: (): void => {
        /* The catalog has no attach or subscription. */
      },
      onClose: (reason: string): void => {
        if (this.#catalog !== catalog) {
          return;
        }
        this.#disconnect();
        this.#options.view.connection("Disconnected", false);
        this.#options.view.notice(reason);
      },
    });
    return catalog;
  }

  async #connect(
    restore: (signal: AbortSignal) => Promise<WebSession | undefined>,
    options = { shouldReportExpired: true },
  ): Promise<void> {
    this.#disconnect();
    const { signal } = this.#controller;
    try {
      const session = await restore(signal);
      if (signal.aborted) {
        return;
      }
      this.#session = session;
      if (session === undefined) {
        this.#options.view.showPairing();
        if (options.shouldReportExpired) {
          this.#options.view.connection("Access expired", true);
          this.#options.view.notice("Open a fresh invitation from this server to connect.");
        }
        return;
      }
      this.#options.view.notice();
      this.#options.view.showAccess(session);
      this.#options.view.connection("Connecting…", true);
      const catalog = this.#openCatalog(session);
      this.#catalog = catalog;
      await catalog.ready;
      if (signal.aborted || this.#catalog !== catalog) {
        catalog.close();
        return;
      }
      this.#options.view.connection(`${accessLabel(session.mode)} · connected`, true);
      await this.#options.onConnected(catalog);
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }
}
