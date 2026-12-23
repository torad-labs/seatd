import type { ProcessFacts, ProcessUse } from "@seatd/host/process-facts.port";

/*
 * What a process used, kept while it runs since it cannot be read once it has ended. Its owner looks once a second. Each
 * look reads the CPU time, which costs microseconds. Memory can cost far more (process-facts.port.ts), so the looks
 * between two reads of it double from one up to thirty: the memory kept is at most about as old as half the process's
 * run and a second, and as thirty seconds. Memory the host refuses is asked for again at each look, and stays as last
 * read.
 */

const MOST_LOOKS_APART = 30;

class MeasuredUse {
  readonly #processes: ProcessFacts;
  #use: ProcessUse | undefined;
  #looksApart = 1;
  #looksLeft = 0;

  constructor(processes: ProcessFacts) {
    this.#processes = processes;
  }

  get last(): ProcessUse | undefined {
    return this.#use;
  }

  look(pid: number): void {
    if (this.#looksLeft > 0) {
      this.#looksLeft -= 1;
    } else {
      const read = this.#processes.use(pid);
      if (read.kind === "known") {
        this.#use = read.value;
        this.#looksLeft = this.#looksApart - 1;
        this.#looksApart = Math.min(this.#looksApart * 2, MOST_LOOKS_APART);
        return;
      }
    }
    const cpu = this.#processes.cpu(pid);
    if (cpu.kind === "known" && this.#use !== undefined) {
      this.#use = { ...this.#use, ...cpu.value };
    }
  }

  /** It became another program, whose memory is not what the one before it had. */
  becameAnother(): void {
    this.#looksApart = 1;
    this.#looksLeft = 0;
  }
}

export { MeasuredUse };
