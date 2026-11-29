import { type BrowserView, requiredElement } from "./browser-view.adapter.ts";
import type { TerminalView } from "./terminal-view.adapter.ts";

const KEY_BYTES: Readonly<Record<string, string>> = {
  escape: "\u001b",
  tab: "\t",
  interrupt: "\u0003",
  enter: "\r",
};

interface BrowserControlsOptions {
  readonly view: BrowserView;
  terminal(): TerminalView | undefined;
  capture(): Promise<void>;
  run(action: () => Promise<void>): void;
}

export function bindBrowserControls(options: BrowserControlsOptions): void {
  const { view } = options;
  view.keyboard.addEventListener("click", () => options.terminal()?.focus());
  view.ctrl.addEventListener("click", () => {
    view.ctrl.setAttribute("aria-pressed", String(options.terminal()?.toggleCtrl() ?? false));
    options.terminal()?.focus();
  });
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-key]")) {
    button.addEventListener("click", () => {
      const { key } = button.dataset;
      if (key === "up" || key === "down") {
        options.terminal()?.inputArrow(key);
        return;
      }
      const bytes = KEY_BYTES[key ?? ""];
      if (bytes !== undefined) {
        options.terminal()?.input(bytes);
      }
    });
  }
  view.history.addEventListener("click", () => {
    view.historyDialog.showModal();
    options.run(options.capture);
  });
  requiredElement("history-refresh").addEventListener("click", () => options.run(options.capture));
  requiredElement("history-close").addEventListener("click", () => view.historyDialog.close());
  requiredElement("history-copy").addEventListener("click", () =>
    options.run(async () => {
      await navigator.clipboard.writeText(requiredElement("history-text").textContent ?? "");
      requiredElement("history-state").textContent = "Copied.";
    }),
  );
}
