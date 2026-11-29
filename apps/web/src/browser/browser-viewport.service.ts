import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { fitBrowserViewport } from "./browser-grid.policy.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";
import type { TerminalView } from "./terminal-view.adapter.ts";

interface NamedViewport {
  readonly seat: string;
  readonly cols: number;
  readonly rows: number;
}

export function applyBrowserViewportSize(terminal: TerminalView, ack: JsonValue): void {
  if (
    isJsonObjectValue(ack) &&
    isJsonObjectValue(ack.viewport) &&
    typeof ack.viewport.canonicalCols === "number"
  ) {
    terminal.canonicalWidth(ack.viewport.canonicalCols);
  }
}

export async function attachBrowserViewport(
  stream: BrowserWire,
  size: NamedViewport,
  options: {
    readonly isControl: boolean;
    readonly terminal: TerminalView;
    readonly shouldResizeCanonical?: boolean;
  },
): Promise<JsonValue> {
  const grid = fitBrowserViewport(size);
  const onReply = options.terminal.prepareViewportReply();
  if (options.shouldResizeCanonical ?? options.isControl) {
    await stream.call("resize", { seat: size.seat, ...grid });
  }
  return await stream.callWithReply({
    verb: "watch",
    args: { seat: size.seat, viewport: grid, inputModes: true },
    onReply,
  });
}

export async function resizeBrowserViewport(
  stream: BrowserWire,
  size: NamedViewport,
  options: {
    readonly isControl: boolean;
    readonly terminal: TerminalView;
    readonly shouldResizeCanonical?: boolean;
  },
): Promise<void> {
  const grid = { seat: size.seat, ...fitBrowserViewport(size) };
  const onReply = options.terminal.prepareViewportReply();
  if (options.shouldResizeCanonical ?? options.isControl) {
    await stream.call("resize", grid);
  }
  await stream.callWithReply({ verb: "watchResize", args: { ...grid, viewport: true }, onReply });
}
