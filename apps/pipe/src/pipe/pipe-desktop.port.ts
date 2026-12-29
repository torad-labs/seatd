/** Claude Desktop's side of a pipe seat: where the lines it reads are written. */
interface DesktopOutput {
  write(bytes: Uint8Array): void | Promise<void>;
}

export type { DesktopOutput };
