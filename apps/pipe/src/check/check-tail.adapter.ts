/*
 * Follows a file another process appends lines to (the recorder's wire record, the agent's transcript): each poll
 * reads only what was added since the last one and hands on each complete line once. A poll while one is still
 * reading waits for it, so a line is never read twice.
 */

interface Tail {
  poll(): Promise<void>;
}

function tailFile(path: string, onLine: (line: string) => void): Tail {
  let offset = 0;
  let pending = "";
  let reading: Promise<void> = Promise.resolve();
  const readMore = async (): Promise<void> => {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      return;
    }
    const { size } = file;
    if (size <= offset) {
      return;
    }
    const added = await file.slice(offset, size).text();
    offset = size;
    pending += added;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) {
        onLine(line);
      }
    }
  };
  return {
    poll: (): Promise<void> => {
      reading = reading.then(readMore, (error: unknown) => {
        process.stderr.write(`seatd-pipe --check: reading ${path}: ${String(error)}\n`);
        return readMore();
      });
      return reading;
    },
  };
}

export type { Tail };
export { tailFile };
