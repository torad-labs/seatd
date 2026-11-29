import { describe, expect, test } from "bun:test";
import { decoder, encoder } from "./_screen-test-support.ts";
import { RioScreen } from "./rio-screen.ts";

const CSI = "\u001b[";
const PAST_REPLAY_BYTES = 40_000;
const CHECKPOINT_BYTE_LIMIT = 200;

describe("canonical input state after bounded terminal replay", () => {
  test("restores modes whose setup is older than replay without querying or changing cells", () => {
    using original = new RioScreen({ cols: 80, rows: 24 });
    original.feed(encoder.encode(`${CSI}?1;1000;1004;1006;2004h\u001b=${CSI}20h`));
    original.feed(encoder.encode("x".repeat(PAST_REPLAY_BYTES)));
    const checkpoint = original.inputModes();
    using attached = new RioScreen({ cols: 80, rows: 24 });
    attached.feed(encoder.encode(`${CSI}?1003;1005hretained output`));
    const frame = attached.frame();
    const cursor = attached.cursor();
    attached.feed(encoder.encode(checkpoint));
    expect(encoder.encode(checkpoint).length).toBeLessThan(CHECKPOINT_BYTE_LIMIT);
    expect(attached.frame()).toBe(frame);
    expect(attached.cursor()).toEqual(cursor);
    expect(attached.takeReplies()).toHaveLength(0);
    expect(original.takeReplies()).toHaveLength(0);
    attached.feed(
      encoder.encode(
        `${CSI}?1$p${CSI}?1000$p${CSI}?1003$p${CSI}?1004$p${CSI}?1005$p${CSI}?1006$p${CSI}?2004$p`,
      ),
    );
    expect(decoder.decode(attached.takeReplies())).toBe(
      `${CSI}?1;1$y${CSI}?1000;1$y${CSI}?1003;2$y${CSI}?1004;1$y${CSI}?1005;2$y${CSI}?1006;1$y${CSI}?2004;1$y`,
    );
    expect(checkpoint).toContain("\u001b=");
  });

  test("the normal checkpoint clears stale input modes and leaves queued answers untouched", () => {
    using original = new RioScreen({ cols: 80, rows: 24 });
    original.feed(encoder.encode(`${CSI}6n`));
    const checkpoint = original.inputModes();
    expect(decoder.decode(original.takeReplies())).toBe(`${CSI}1;1R`);
    using attached = new RioScreen({ cols: 80, rows: 24 });
    attached.feed(encoder.encode(`${CSI}?1;1000;1004;1006;2004h\u001b=${CSI}20h`));
    attached.feed(encoder.encode(checkpoint));
    attached.feed(encoder.encode(`${CSI}?1$p${CSI}?1000$p${CSI}?1004$p${CSI}?2004$p${CSI}20$p`));
    expect(decoder.decode(attached.takeReplies())).toBe(
      `${CSI}?1;2$y${CSI}?1000;2$y${CSI}?1004;2$y${CSI}?2004;2$y${CSI}20;2$y`,
    );
    expect(checkpoint).toContain("\u001b>");
  });
});
