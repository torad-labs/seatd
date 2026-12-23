/** Both Bun file streams and subprocess pipes supply single reads. Neither needs a bulk reader or an EOF value. */
type ByteRead = { readonly done: false; readonly value: Uint8Array } | { readonly done: true };

interface ByteReader {
  read(): Promise<ByteRead>;
}

interface OutputReader extends ByteReader {
  cancel(): Promise<void>;
}

export type { ByteRead, ByteReader, OutputReader };
