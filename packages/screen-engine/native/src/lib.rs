//! seatd screen engine: rio-vt behind a flat C surface for bun:ffi.
//! Only integers and caller-owned byte buffers cross the boundary.

use std::cell::RefCell;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::rc::Rc;

use rio_vt::ansi::CursorShape;
use rio_vt::config::colors::{AnsiColor, ColorRgb, NamedColor};
use rio_vt::crosswords::pos::{Column, Line, Pos};
use rio_vt::crosswords::grid::{Dimensions, Grid};
use rio_vt::crosswords::pos::{CharsetIndex, Charsets, Cursor};
use rio_vt::crosswords::square::{Square, Wide};
use rio_vt::crosswords::style::{Style, StyleFlags, UnderlineKind};
use rio_vt::crosswords::{Crosswords, CrosswordsSize, Mode};
use rio_vt::event::{EventListener, RioEvent, WindowId, WindowSize};
use rio_vt::performer::handler::Processor;
use rio_vt::performer::parser::Pending;
use rio_vt::time::Instant;

mod input_modes;

/// Every color slot a query can name: the 256 palette entries (OSC 4), then the foreground,
/// background and cursor (OSC 10, 11 and 12), which rio-vt numbers 256, 257 and 258.
const QUERYABLE_COLORS: usize = NamedColor::Cursor as usize + 1;
/// Hard ceiling on pending PTY replies accumulated before `sd_take_replies` drains them, preventing
/// terminal query amplification from exhausting daemon memory or flooding the PTY.
const MAX_REPLY_BYTES: usize = 1_048_576;
/// Most bytes kept of a sequence the parser is inside of, so a checkpoint can carry them. A longer one is
/// not carried, and the checkpoint says it cannot be redrawn.
const MAX_PENDING_BYTES: usize = 4096;
/// Most history rows a checkpoint carries, and the byte count at which it stops adding them: the bounds of
/// `sd_capture`'s public reads, so a screen rebuilt from the rows truncates a capture exactly when this one does.
const MAX_HISTORY_ROWS: usize = 10_000;
const MAX_HISTORY_BYTES: usize = 131_072;
/// More history bytes than a checkpoint may carry. Reaching this means a row too long to keep, and it is not redrawable.
const MAX_HISTORY_REPORT_BYTES: usize = 262_144;
/// Sentinel returned by `sd_feed`, `sd_tick`, and `sd_resize` when a panic occurs or a screen is already poisoned.
const NATIVE_ERROR_U32: u32 = u32::MAX;
/// Sentinel returned by `sd_sync_deadline_ms` when a panic occurs or a screen is already poisoned.
const NATIVE_ERROR_I32: i32 = i32::MIN;
/// Sentinel returned by length-reporting FFI calls when a panic occurs or a screen is already poisoned.
const NATIVE_ERROR_USIZE: usize = usize::MAX;

/// The sixteen ANSI colors of @xterm/headless's default theme, the engine D3 in
/// 13-decisions-and-open-questions.md replaced (xterm.js `DEFAULT_ANSI_COLORS`).
const ANSI_COLORS: [(u8, u8, u8); 16] = [
    (0x2e, 0x34, 0x36),
    (0xcc, 0x00, 0x00),
    (0x4e, 0x9a, 0x06),
    (0xc4, 0xa0, 0x00),
    (0x34, 0x65, 0xa4),
    (0x75, 0x50, 0x7b),
    (0x06, 0x98, 0x9a),
    (0xd3, 0xd7, 0xcf),
    (0x55, 0x57, 0x53),
    (0xef, 0x29, 0x29),
    (0x8a, 0xe2, 0x34),
    (0xfc, 0xe9, 0x4f),
    (0x72, 0x9f, 0xcf),
    (0xad, 0x7f, 0xa8),
    (0x34, 0xe2, 0xe2),
    (0xee, 0xee, 0xec),
];
/// The six levels of each axis of the 6x6x6 color cube, entries 16 to 231.
const CUBE_LEVELS: [u8; 6] = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
const CUBE_FIRST: usize = 16;
const GRAY_FIRST: usize = 232;
const PALETTE_SIZE: usize = 256;

/// The color a query is answered with when the program has not set that slot. A headless screen
/// has no theme of its own, so it answers the default theme of @xterm/headless, the engine it
/// replaced: the sixteen ANSI colors, the cube, the 24 grays from 8 in steps of 10, white text
/// on black, and a white cursor (xterm.js `ThemeService` and `DEFAULT_ANSI_COLORS`).
fn default_color(index: usize) -> ColorRgb {
    let (r, g, b) = if index < CUBE_FIRST {
        ANSI_COLORS[index]
    } else if index < GRAY_FIRST {
        let cube = index - CUBE_FIRST;
        (CUBE_LEVELS[cube / 36], CUBE_LEVELS[(cube / 6) % 6], CUBE_LEVELS[cube % 6])
    } else if index < PALETTE_SIZE {
        let level = 8 + 10 * (index - GRAY_FIRST) as u8;
        (level, level, level)
    } else if index == NamedColor::Background as usize {
        (0x00, 0x00, 0x00)
    } else {
        // The foreground and the cursor. rio-vt's other named slots (the dim and light variants)
        // are never named by a query, and answer as the foreground if one ever is.
        (0xff, 0xff, 0xff)
    };
    ColorRgb { r, g, b }
}

/// What the screen owes the seat's own process, filled by rio-vt's events in the order the
/// parser raised them.
struct ReplyState {
    /// The answers not yet drained by `sd_take_replies`.
    bytes: Vec<u8>,
    /// Latched once a reply cannot fit `MAX_REPLY_BYTES`, preventing smaller later replies from landing out of order.
    reply_overflowed: bool,
    /// The colors the program set through OSC 4, 10, 11 or 12, and `None` where it never set one
    /// or reset it. Mirrored from rio-vt's `ColorChange` events, which follow every set and reset
    /// in parse order, so a query answers what was set before it in the same chunk.
    set_colors: [Option<ColorRgb>; QUERYABLE_COLORS],
    /// The grid, in cells, for a text-area size answer.
    cols: u16,
    rows: u16,
}

/// The listener rio-vt reports to. Three events carry an answer for the PTY: `PtyWrite`, whose
/// text rio-vt already formatted (cursor position, device attributes, mode reports, the cell and
/// character sizes of CSI 16 t and 18 t), and `ColorRequest` and `TextAreaSizeRequest`, which
/// leave the value to the embedder. Rio's own frontend fills those from its window; this one
/// fills them from the colors above and a text area of zero pixels, since a headless screen
/// draws no pixels and already reports a zero-pixel cell to CSI 16 t. Every other event (titles,
/// bells, clipboard requests, notifications) is for a window this screen does not have.
#[derive(Clone)]
struct Replies(Rc<RefCell<ReplyState>>);

impl Replies {
    fn new(cols: usize, rows: usize) -> Self {
        let state = ReplyState {
            bytes: Vec::new(),
            reply_overflowed: false,
            set_colors: [None; QUERYABLE_COLORS],
            cols: 0,
            rows: 0,
        };
        let replies = Replies(Rc::new(RefCell::new(state)));
        replies.set_grid(cols, rows);
        replies
    }

    fn set_grid(&self, cols: usize, rows: usize) {
        let mut state = self.0.borrow_mut();
        state.cols = u16::try_from(cols).unwrap_or(u16::MAX);
        state.rows = u16::try_from(rows).unwrap_or(u16::MAX);
    }
}

/// Appends one complete reply in order only if the queue has not overflowed and the reply fits `MAX_REPLY_BYTES`.
fn append_reply(state: &mut ReplyState, chunk: &[u8]) {
    if state.reply_overflowed {
        return;
    }
    if MAX_REPLY_BYTES.saturating_sub(state.bytes.len()) >= chunk.len() {
        state.bytes.extend_from_slice(chunk);
    } else {
        state.reply_overflowed = true;
    }
}

impl EventListener for Replies {
    fn send_event(&self, event: RioEvent, _id: WindowId) {
        let mut state = self.0.borrow_mut();
        match event {
            RioEvent::PtyWrite(_, text) => append_reply(&mut state, text.as_bytes()),
            RioEvent::ColorChange(_, index, color) => {
                if let Some(slot) = state.set_colors.get_mut(index) {
                    *slot = color;
                }
            }
            RioEvent::ColorRequest(_, index, format) => {
                let color = state.set_colors.get(index).copied().flatten().unwrap_or_else(|| default_color(index));
                let formatted = format(color);
                append_reply(&mut state, formatted.as_bytes());
            }
            RioEvent::TextAreaSizeRequest(_, format) => {
                let size = WindowSize { cols: state.cols, rows: state.rows, width: 0, height: 0 };
                let formatted = format(size);
                append_reply(&mut state, formatted.as_bytes());
            }
            _ => {}
        }
    }
}

pub struct Screen {
    term: Crosswords<Replies>,
    parser: Processor,
    replies: Replies,
    /// The bytes of the sequence or character the parser is inside of, from its first byte: what a
    /// checkpoint must carry because the redraw cannot say it. Empty between sequences.
    pending: Vec<u8>,
    /// The sequence the parser is inside of is longer than `MAX_PENDING_BYTES` or began out of sight.
    pending_lost: bool,
    text_dirty: bool,
    poisoned: bool,
    frame: String,
    hash: u32,
}

const FNV_OFFSET: u32 = 0x811c9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

impl Screen {
    fn new(cols: usize, rows: usize, scrollback: usize) -> Self {
        let replies = Replies::new(cols, rows);
        let term = Crosswords::new(
            CrosswordsSize::new(cols, rows),
            CursorShape::Block,
            replies.clone(),
            WindowId::from(0),
            0,
            scrollback,
        );
        let mut s = Screen {
            term,
            parser: Processor::default(),
            replies,
            pending: Vec::new(),
            pending_lost: false,
            text_dirty: true,
            poisoned: false,
            frame: String::new(),
            hash: 0,
        };
        s.refresh();
        s
    }

    /// Feeds raw PTY bytes to the parser. Overline (SGR 53/55) is handled by rio-vt itself (the
    /// vendored patch in vendor/rio-vt/PATCHES.md), so the attribute lands at the parser's SGR
    /// execution point, inside synchronized updates and their deadline flush too, and no byte
    /// scanning or buffering happens here.
    fn feed(&mut self, data: &[u8]) {
        self.parser.advance(&mut self.term, data);
        self.track_pending(data);
    }

    /// Keeps the bytes of what the parser is inside of after `data`. An ESC restarts the parser from
    /// every state, so the sequence it is inside of begins at the last ESC in `data`, or goes on from
    /// the bytes already kept when `data` has none. Bytes a synchronized update holds back are not
    /// the parser's yet, and are left out.
    fn track_pending(&mut self, data: &[u8]) {
        match self.parser.pending() {
            Pending::None => {
                self.pending.clear();
                self.pending_lost = false;
            }
            Pending::Utf8 { bytes, len } => {
                self.pending.clear();
                self.pending_lost = false;
                self.pending.extend_from_slice(&bytes[..len]);
            }
            Pending::Sequence | Pending::String => {
                match data.iter().rposition(|byte| *byte == 0x1b) {
                    Some(start) => {
                        self.pending.clear();
                        self.pending_lost = false;
                        self.keep_pending(&data[start..]);
                    }
                    None if self.pending.is_empty() => self.pending_lost = true,
                    None => self.keep_pending(data),
                }
            }
        }
    }

    /// The bytes from the last ESC of `held`, cut just past the most a checkpoint keeps, which is all
    /// `track_pending` needs of bytes the parser is about to take.
    fn pending_tail(&self, held: &[u8]) -> Vec<u8> {
        let Some(start) = held.iter().rposition(|byte| *byte == 0x1b) else {
            return Vec::new();
        };
        let tail = &held[start..];
        tail[..tail.len().min(MAX_PENDING_BYTES + 1)].to_vec()
    }

    fn keep_pending(&mut self, bytes: &[u8]) {
        if self.pending_lost {
            return;
        }
        if self.pending.len() + bytes.len() > MAX_PENDING_BYTES {
            self.pending.clear();
            self.pending_lost = true;
            return;
        }
        self.pending.extend_from_slice(bytes);
    }

    /// Rebuild the plain frame exactly like the legacy model: each visible row
    /// right-trimmed, rows joined by \n, plus a trailing \n. Hash is FNV-1a over
    /// UTF-16 code units so it matches the legacy contentHash bit for bit.
    fn refresh(&mut self) {
        let rows = self.term.screen_lines();
        let cols = self.term.columns();
        let grid = &self.term.grid;
        self.frame.clear();
        for y in 0..rows {
            let row = &grid[Line(y as i32)];
            let start = self.frame.len();
            for x in 0..cols {
                let sq = row[Column(x)];
                if matches!(sq.wide(), Wide::Spacer | Wide::LeadingSpacer) {
                    continue;
                }
                let c = sq.c();
                self.frame.push(if c == '\0' { ' ' } else { c });
                if let Some(id) = sq.extras_id_checked() {
                    if let Some(extras) = grid.extras_table.get(id) {
                        for z in &extras.zerowidth {
                            self.frame.push(*z);
                        }
                    }
                }
            }
            let trimmed = self.frame[start..].trim_end_matches(' ').len();
            self.frame.truncate(start + trimmed);
            self.frame.push('\n');
        }
        let mut h = FNV_OFFSET;
        for u in self.frame.encode_utf16() {
            h ^= u as u32;
            h = h.wrapping_mul(FNV_PRIME);
        }
        self.hash = h;
        self.text_dirty = false;
    }

    fn ensure_fresh(&mut self) {
        if self.text_dirty {
            self.refresh();
        }
    }

    /// Latest physical rows in chronological order. Work and allocation are bounded by the
    /// requested line count and byte budget, regardless of the history the terminal has retained.
    fn capture(&self, lines: usize, cap: usize) -> (String, bool) {
        let total = self.term.grid.history_size() + self.term.screen_lines();
        let count = lines.min(total);
        let mut truncated = count < total;
        let mut parts = Vec::new();
        let mut used = 0;
        for offset in 0..count {
            let line = self.term.screen_lines() as i32 - 1 - offset as i32;
            let row = plain_row(&self.term.grid, line);
            if used + row.len() > cap {
                let mut start = row.len().saturating_sub(cap - used);
                while start < row.len() && !row.is_char_boundary(start) {
                    start += 1;
                }
                parts.push(row[start..].to_owned());
                truncated = true;
                break;
            }
            used += row.len();
            parts.push(row);
        }
        parts.reverse();
        (parts.concat(), truncated)
    }

    /// The cell snapshot the viewport paint is cropped from: every visible cell with the text the
    /// legacy paint preserved (base character plus zerowidth marks, NUL dropped), its terminal
    /// width, and its resolved style. Encoded little-endian for `sd_cells`: u32 cols, u32 rows,
    /// then row-major cells of u32 text_len, text bytes, u8 width (0 continuation, 1 narrow,
    /// 2 leader), u8 fg_kind (0 default, 1 palette, 2 rgb), u32 fg (palette index or packed RGB),
    /// u8 bg_kind, u32 bg, u16 attrs (bit 0 bold, 1 dim, 2 italic, 3 underline, 4 blink,
    /// 5 inverse, 6 invisible, 7 strikethrough, 8 overline), u8 underline_style (0 none, 1 single,
    /// 2 double, 3 curly, 4 dotted, 5 dashed), u8 underline-color kind, u32 underline color,
    /// u8 has_attrs.
    ///
    /// `has_attrs` is 1 when the style differs from the untouched default in any way: a color,
    /// foreground included, or any attribute. It is the native analogue of xterm's
    /// `isAttributeDefault`, which is false for any foreground or background color, and it keys the
    /// legacy's trailing-blank trim (`screen/Viewport.kt:219-225`, `screen/Snapshot.kt:135`). So a
    /// blank with any color or attribute survives the trim, as it does there, and only an untouched
    /// blank is left for CSI K to reproduce.
    ///
    /// Overline travels in attrs bit 8. In rio-vt it is `StyleFlags::OVERLINE` (`1 << 13`), the
    /// one seatd patch to the vendored copy (vendor/rio-vt/PATCHES.md).
    ///
    /// Rebuilt per call and never cached, unlike the frame. A paint is not on the chunk path, but
    /// it is not rare either: besides an attach, every viewport stream on a seat paints in each
    /// event-loop turn the seat was written, twice when the turn also moves the hash
    /// (10-hot-path-and-performance.md).
    fn pen_snapshot(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(19);
        append_style(&mut out, self.term.grid.template_style());
        out
    }

    fn cell_snapshot(&self) -> Vec<u8> {
        grid_cells(&self.term.grid)
    }

    /// Which of the bytes the parser is inside of a checkpoint can carry, or none at all when the
    /// sequence cannot be said again: a string already acted on, one too long to keep, or one a
    /// control byte inside it has already acted on.
    fn carried_pending(&self) -> Option<&[u8]> {
        match self.parser.pending() {
            Pending::None => return Some(&[]),
            Pending::String => return None,
            Pending::Utf8 { .. } => {}
            Pending::Sequence => {
                if self.pending.iter().skip(1).any(|byte| *byte < 0x20) {
                    return None;
                }
            }
        }
        if self.pending_lost {
            return None;
        }
        Some(&self.pending)
    }

    /// True when nothing the redraw cannot say changes what the next bytes do: every character set is
    /// ASCII with the first selected, and the tab stops are the defaults.
    fn is_state_redrawable(&self) -> bool {
        let term = &self.term;
        let plain = Charsets::default();
        term.active_charset() == CharsetIndex::default()
            && term.has_default_tab_stops()
            && term.grid.cursor.charsets == plain
            && term.grid.saved_cursor.charsets == plain
            && term.inactive_grid().cursor.charsets == plain
    }

    /// Everything a redraw needs beyond the visible cells and the modes `sd_mode` reports. Layout,
    /// little-endian: u8 redrawable; u8 flags (bit 0 autowrap, 1 origin mode, 2 insert mode,
    /// 3 alternate screen active); u16 first scroll row and u16 one past the last; the active cursor
    /// and its saved cursor, each u16 column, u16 row, u8 wrap pending, the 19-byte style; u16 count
    /// and the bytes the parser is inside of; u32 count and u32 length of the primary screen's newest
    /// history rows, oldest first, as their text with each row's newline (`history_rows`); and, only on the
    /// alternate screen, the primary screen's cursor and then its cells in the `sd_cells` layout.
    fn checkpoint_report(&self) -> Vec<u8> {
        let term = &self.term;
        let mode = term.mode();
        let carried = self.carried_pending();
        let is_alt = mode.contains(Mode::ALT_SCREEN);
        let mut flags = 0u8;
        if mode.contains(Mode::LINE_WRAP) {
            flags |= 1;
        }
        if mode.contains(Mode::ORIGIN) {
            flags |= 2;
        }
        if mode.contains(Mode::INSERT) {
            flags |= 4;
        }
        if is_alt {
            flags |= 8;
        }
        let region = term.scroll_region();
        // The primary screen keeps the history, whichever screen the program is drawing on.
        let primary = if is_alt { term.inactive_grid() } else { &term.grid };
        let (history, is_history_whole) = history_rows(primary);
        let mut out = Vec::with_capacity(96);
        out.push(u8::from(carried.is_some() && is_history_whole && self.is_state_redrawable()));
        out.push(flags);
        out.extend_from_slice(&(region.start.0.max(0) as u16).to_le_bytes());
        out.extend_from_slice(&(region.end.0.max(0) as u16).to_le_bytes());
        append_cursor(&mut out, &term.grid.cursor);
        append_cursor(&mut out, &term.grid.saved_cursor);
        let carried = carried.unwrap_or(&[]);
        out.extend_from_slice(&(carried.len() as u16).to_le_bytes());
        out.extend_from_slice(carried);
        out.extend_from_slice(&(history.len() as u32).to_le_bytes());
        let text = history.concat();
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
        out.extend_from_slice(text.as_bytes());
        if is_alt {
            append_cursor(&mut out, &term.inactive_grid().cursor);
            out.extend_from_slice(&grid_cells(term.inactive_grid()));
        }
        out
    }

    /// Reads and clears the damage the last parse left. True when visible text may have changed.
    fn take_damage(&mut self) -> bool {
        let changed = match self.term.peek_damage_event() {
            Some(rio_vt::event::TerminalDamage::CursorOnly) | None => false,
            Some(_) => true,
        };
        self.term.reset_damage();
        if changed {
            self.text_dirty = true;
        }
        changed
    }
}

/// One physical row of `grid` as plain text, including combining marks and excluding wide spacers.
fn plain_row(grid: &Grid<Square>, line: i32) -> String {
    let row = &grid[Line(line)];
    let mut text = String::new();
    for x in 0..grid.columns() {
        let sq = row[Column(x)];
        if matches!(sq.wide(), Wide::Spacer | Wide::LeadingSpacer) {
            continue;
        }
        let c = sq.c();
        text.push(if c == '\0' { ' ' } else { c });
        if let Some(extras) = sq.extras_id_checked().and_then(|id| grid.extras_table.get(id)) {
            text.extend(&extras.zerowidth);
        }
    }
    text.truncate(text.trim_end_matches(' ').len());
    text.push('\n');
    text
}

/// The newest complete history rows of `grid`, oldest first, each with its newline, and false when they are
/// too long to carry. It takes at most `MAX_HISTORY_ROWS`, and stops once the rows alone reach
/// `MAX_HISTORY_BYTES`, the last of them whole, so the visible rows after them push a capture past its bound.
fn history_rows(grid: &Grid<Square>) -> (Vec<String>, bool) {
    let mut rows = Vec::new();
    let mut bytes = 0;
    for age in 1..=grid.history_size().min(MAX_HISTORY_ROWS) {
        let row = plain_row(grid, -(age as i32));
        bytes += row.len();
        rows.push(row);
        if bytes >= MAX_HISTORY_BYTES {
            break;
        }
    }
    rows.reverse();
    (rows, bytes <= MAX_HISTORY_REPORT_BYTES)
}

/// The cells of one grid in the `sd_cells` layout: every visible cell with its text, width and style.
fn grid_cells(grid: &Grid<Square>) -> Vec<u8> {
    let rows = grid.screen_lines();
    let cols = grid.columns();
    let mut out = Vec::with_capacity(8 + rows * cols * 24);
    out.extend_from_slice(&(cols as u32).to_le_bytes());
    out.extend_from_slice(&(rows as u32).to_le_bytes());
    for y in 0..rows {
        let line = Line(y as i32);
        let row = &grid[line];
        for x in 0..cols {
            let column = Column(x);
            let sq = row[column];
            let width = match sq.wide() {
                Wide::Wide => 2,
                Wide::Narrow => 1,
                Wide::Spacer | Wide::LeadingSpacer => 0,
            };
            // A continuation owns no glyph; the crop blanks it at an edge and skips it inside.
            let text: String = if width == 0 {
                String::new()
            } else {
                grid.cell_text(Pos::new(line, column)).filter(|c| *c != '\0').collect()
            };
            let text_bytes = text.as_bytes();
            out.extend_from_slice(&(text_bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(text_bytes);
            out.push(width);
            append_style(&mut out, grid.style_of(&sq));
        }
    }
    out
}

/// One cursor of a checkpoint: column, row, whether the next character wraps first, and its pen.
fn append_cursor(out: &mut Vec<u8>, cursor: &Cursor<Square>) {
    out.extend_from_slice(&(cursor.pos.col.0 as u16).to_le_bytes());
    out.extend_from_slice(&(cursor.pos.row.0.max(0) as u16).to_le_bytes());
    out.push(u8::from(cursor.should_wrap));
    append_style(out, cursor.pending_style);
}

/// Appends the style layout shared by the cell snapshot and the current SGR pen: foreground and
/// background color kind/value, attributes, underline style/color and non-default marker.
fn append_style(out: &mut Vec<u8>, style: Style) {
    let (fg_kind, fg) = color_code(style.fg);
    let (bg_kind, bg) = color_code(style.bg);
    let (ul_kind, ul) = style.underline_color.map(color_code).unwrap_or((0, 0));
    let mut attrs: u16 = 0;
    if style.flags.contains(StyleFlags::BOLD) {
        attrs |= 1;
    }
    if style.flags.contains(StyleFlags::DIM) {
        attrs |= 2;
    }
    if style.flags.contains(StyleFlags::ITALIC) {
        attrs |= 4;
    }
    let underline_style = match style.flags.underline_kind() {
        None => 0,
        Some(UnderlineKind::Single) => 1,
        Some(UnderlineKind::Double) => 2,
        Some(UnderlineKind::Curly) => 3,
        Some(UnderlineKind::Dotted) => 4,
        Some(UnderlineKind::Dashed) => 5,
    };
    if underline_style != 0 {
        attrs |= 8;
    }
    if style.flags.intersects(StyleFlags::ALL_BLINK) {
        attrs |= 16;
    }
    if style.flags.contains(StyleFlags::INVERSE) {
        attrs |= 32;
    }
    if style.flags.contains(StyleFlags::HIDDEN) {
        attrs |= 64;
    }
    if style.flags.contains(StyleFlags::STRIKEOUT) {
        attrs |= 128;
    }
    if style.flags.contains(StyleFlags::OVERLINE) {
        attrs |= 256;
    }
    out.push(fg_kind);
    out.extend_from_slice(&fg.to_le_bytes());
    out.push(bg_kind);
    out.extend_from_slice(&bg.to_le_bytes());
    out.extend_from_slice(&attrs.to_le_bytes());
    out.push(underline_style);
    out.push(ul_kind);
    out.extend_from_slice(&ul.to_le_bytes());
    out.push(u8::from(style != Style::default()));
}

/// Maps a grid color to the snapshot's (kind, value): 0 default, 1 palette index, 2 packed RGB.
/// The cursor color has no SGR name, so it reads as default rather than as a wrong color; the dim
/// named variants never reach the grid as stored styles and fall back to their base index.
fn color_code(color: AnsiColor) -> (u8, u32) {
    match color {
        AnsiColor::Named(named) => match named {
            NamedColor::Black => (1, 0),
            NamedColor::Red => (1, 1),
            NamedColor::Green => (1, 2),
            NamedColor::Yellow => (1, 3),
            NamedColor::Blue => (1, 4),
            NamedColor::Magenta => (1, 5),
            NamedColor::Cyan => (1, 6),
            NamedColor::White => (1, 7),
            NamedColor::LightBlack => (1, 8),
            NamedColor::LightRed => (1, 9),
            NamedColor::LightGreen => (1, 10),
            NamedColor::LightYellow => (1, 11),
            NamedColor::LightBlue => (1, 12),
            NamedColor::LightMagenta => (1, 13),
            NamedColor::LightCyan => (1, 14),
            NamedColor::LightWhite => (1, 15),
            NamedColor::Foreground | NamedColor::Background => (0, 0),
            NamedColor::Cursor => (0, 0),
            NamedColor::DimBlack => (1, 0),
            NamedColor::DimRed => (1, 1),
            NamedColor::DimGreen => (1, 2),
            NamedColor::DimYellow => (1, 3),
            NamedColor::DimBlue => (1, 4),
            NamedColor::DimMagenta => (1, 5),
            NamedColor::DimCyan => (1, 6),
            NamedColor::DimWhite => (1, 7),
            NamedColor::LightForeground => (1, 15),
            NamedColor::DimForeground => (0, 0),
        },
        AnsiColor::Spec(rgb) => (2, (u32::from(rgb.r) << 16) | (u32::from(rgb.g) << 8) | u32::from(rgb.b)),
        AnsiColor::Indexed(index) => (1, u32::from(index)),
    }
}

/// Creates a screen. The returned pointer must be released with `sd_free` exactly once.
/// Returns NULL if construction panics.
#[unsafe(no_mangle)]
pub extern "C" fn sd_new(cols: u32, rows: u32, scrollback: u32) -> *mut Screen {
    catch_unwind(AssertUnwindSafe(|| {
        Box::into_raw(Box::new(Screen::new(cols.max(1) as usize, rows.max(1) as usize, scrollback as usize)))
    }))
    .unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// `s` must come from `sd_new` and not be used afterwards.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_free(s: *mut Screen) {
    if !s.is_null() {
        // SAFETY: the caller guarantees `s` came from `sd_new` and is not used again.
        let _ = catch_unwind(AssertUnwindSafe(|| drop(unsafe { Box::from_raw(s) })));
    }
}

/// Feed raw PTY bytes. Returns 1 when visible text may have changed, 0 when unchanged, or
/// `u32::MAX` if a pointer is invalid, the screen is poisoned, or parsing panicked.
/// # Safety
/// `s` must be live and `bytes` must point to `len` readable bytes when `len > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_feed(s: *mut Screen, bytes: *const u8, len: usize) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    if len == 0 {
        return 0;
    }
    if bytes.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: both pointers are non-null and `len > 0` as checked above.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    let data = unsafe { std::slice::from_raw_parts(bytes, len) };
    match catch_unwind(AssertUnwindSafe(|| {
        s.feed(data);
        s.take_damage() as u32
    })) {
        Ok(damaged) => damaged,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// Milliseconds until the buffered synchronized update (DECSET 2026 without its end) expires,
/// rounded up so a timer armed for this long fires at or after the deadline. 0 when it has
/// already passed, -1 when no update is buffered. rio-vt checks the deadline only when fed, so
/// the caller arms a timer from this after each feed and calls `sd_tick` when it fires.
/// # Safety
/// `s` must be live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_sync_deadline_ms(s: *mut Screen) -> i32 {
    if s.is_null() {
        return NATIVE_ERROR_I32;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_I32;
    }
    match catch_unwind(AssertUnwindSafe(|| match s.parser.sync_timeout().sync_timeout() {
        None => -1,
        Some(deadline) => {
            let left = deadline.saturating_duration_since(Instant::now());
            left.as_nanos().div_ceil(1_000_000).min(i32::MAX as u128) as i32
        }
    })) {
        Ok(ms) => ms,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_I32
        }
    }
}

/// `sd_tick` bit: the tick parsed bytes a synchronized update had held back.
const TICK_FLUSHED: u32 = 1;
/// `sd_tick` bit: visible text may have changed, as `sd_feed`'s 1 means.
const TICK_DAMAGED: u32 = 2;

/// Services an expired synchronized update the way rio-vt does on its next feed: the buffered
/// bytes are parsed, so their text reaches the frame and their queries land in the reply queue.
/// Returns 0 when it parsed nothing: before the deadline, when no update is held, or when the
/// update held no bytes. Otherwise it returns `TICK_FLUSHED`, plus `TICK_DAMAGED` when visible
/// text may have changed. Returns `u32::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_tick(s: *mut Screen) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let is_expired = s.parser.sync_timeout().sync_timeout().is_some_and(|deadline| deadline <= Instant::now());
        if !is_expired {
            return 0;
        }
        let held_bytes = s.parser.sync_bytes_count();
        // The held bytes reach the parser only now, so what it is left inside of begins in them.
        let held_tail = s.pending_tail(s.parser.sync_bytes());
        s.parser.stop_sync(&mut s.term);
        s.track_pending(&held_tail);
        let is_damaged = s.take_damage();
        if held_bytes == 0 {
            return 0;
        }
        TICK_FLUSHED | if is_damaged { TICK_DAMAGED } else { 0 }
    })) {
        Ok(bits) => bits,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// Feed and always mark dirty: the reference path that ignores damage tracking.
/// Returns 0 on success or `u32::MAX` on null/poisoned screen or panic.
/// # Safety
/// As `sd_feed`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_feed_nodamage(s: *mut Screen, bytes: *const u8, len: usize) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: `s` is non-null and live as guaranteed by caller.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    if len == 0 {
        return 0;
    }
    if bytes.is_null() {
        return NATIVE_ERROR_U32;
    }
    let data = unsafe { std::slice::from_raw_parts(bytes, len) };
    match catch_unwind(AssertUnwindSafe(|| {
        s.feed(data);
        s.text_dirty = true;
    })) {
        Ok(()) => 0,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// FNV-1a of the current frame in `0..=u32::MAX`, recomputed only when the text is dirty.
/// Returns `u64::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_hash(s: *mut Screen) -> u64 {
    if s.is_null() {
        return u64::MAX;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return u64::MAX;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        s.ensure_fresh();
        u64::from(s.hash)
    })) {
        Ok(hash) => hash,
        Err(_) => {
            s.poisoned = true;
            u64::MAX
        }
    }
}

/// Copy the UTF-8 frame into `out`. Returns the full length; if it exceeds
/// `cap`, nothing is written and the caller retries with a bigger buffer.
/// Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_frame(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        s.ensure_fresh();
        let b = s.frame.as_bytes();
        if !b.is_empty() && b.len() <= cap && !out.is_null() {
            // SAFETY: `out` is non-null with room for `cap` bytes and `b.len() <= cap`; buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), out, b.len()) };
        }
        b.len()
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// Capture the newest physical rows, including scrollback. The first output byte reports
/// truncation (0 or 1), followed by at most `cap - 1` bytes of valid UTF-8 plain text. Unlike
/// sd_frame, this never asks the caller to allocate beyond its chosen byte budget.
/// Returns `usize::MAX` on poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_capture(s: *mut Screen, lines: u32, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees both pointers, as documented above.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    if cap == 0 || out.is_null() {
        return 0;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let (text, truncated) = s.capture(lines.min(10_000) as usize, cap - 1);
        unsafe {
            out.write(truncated as u8);
            if !text.is_empty() {
                std::ptr::copy_nonoverlapping(text.as_ptr(), out.add(1), text.len());
            }
        }
        text.len() + 1
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// Copy the cell snapshot (see `cell_snapshot`) into `out`. Returns the full length; if it
/// exceeds `cap`, nothing is written and the caller retries with a bigger buffer, like `sd_frame`.
/// Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_cells(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let bytes = s.cell_snapshot();
        if !bytes.is_empty() && bytes.len() <= cap && !out.is_null() {
            // SAFETY: `out` is non-null with room for `cap` bytes and `bytes.len() <= cap`; buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
        }
        bytes.len()
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// Copies the active grid cursor's canonical SGR pen in the same 19-byte layout each cell carries.
/// Reading it leaves both the active and saved cursor untouched.
/// Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_pen(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let bytes = s.pen_snapshot();
        if !bytes.is_empty() && bytes.len() <= cap && !out.is_null() {
            // SAFETY: `out` is non-null with room for `cap` bytes and buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
        }
        bytes.len()
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// Drains up to `cap` bytes of the answers the parsed bytes' queries are owed, in query order (see
/// `Replies` for which queries are answered). Returns how many were written; a return equal to
/// `cap` may leave more for the next call. Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_take_replies(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    if cap == 0 || out.is_null() {
        return 0;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let mut state = s.replies.0.borrow_mut();
        let n = state.bytes.len().min(cap);
        if n > 0 {
            // SAFETY: `out` is non-null with room for `cap` bytes and `n <= cap`; buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(state.bytes.as_ptr(), out, n) };
            state.bytes.drain(..n);
        }
        if state.bytes.is_empty() {
            state.reply_overflowed = false;
        }
        n
    })) {
        Ok(n) => n,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// # Safety
/// `s` must be live. Returns 0 on success or `u32::MAX` on null/poisoned screen or panic.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_resize(s: *mut Screen, cols: u32, rows: u32) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let (cols, rows) = (cols.max(1) as usize, rows.max(1) as usize);
        s.term.resize(CrosswordsSize::new(cols, rows));
        s.replies.set_grid(cols, rows);
        s.text_dirty = true;
    })) {
        Ok(()) => 0,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// Packed cursor: x in bits 0..16, y in bits 16..32. Returns `u32::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_cursor(s: *mut Screen) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let c = s.term.cursor();
        (c.pos.col.0 as u32 & 0xffff) | ((c.pos.row.0.max(0) as u32 & 0xffff) << 16)
    })) {
        Ok(packed) => packed,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// Mode bits: 1 alternate screen, 2 cursor visible, 4 bracketed paste. Returns `u32::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_mode(s: *mut Screen) -> u32 {
    if s.is_null() {
        return NATIVE_ERROR_U32;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_U32;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let m = s.term.mode();
        (m.contains(Mode::ALT_SCREEN) as u32)
            | ((m.contains(Mode::SHOW_CURSOR) as u32) << 1)
            | ((m.contains(Mode::BRACKETED_PASTE) as u32) << 2)
    })) {
        Ok(bits) => bits,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_U32
        }
    }
}

/// Copy a query-free terminal input-mode checkpoint, bounded below 200 bytes. Returns its full
/// length; if it exceeds `cap`, nothing is written, as for `sd_frame`. Reading changes no state.
/// Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_input_modes(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let bytes = input_modes::checkpoint(s);
        if !bytes.is_empty() && bytes.len() <= cap && !out.is_null() {
            // SAFETY: `out` is non-null with room for `cap` bytes and buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
        }
        bytes.len()
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

/// Copy what a redraw needs beyond `sd_cells`, `sd_cursor`, `sd_mode` and `sd_pen` (see `checkpoint_report`).
/// Returns its full length; if it exceeds `cap`, nothing is written, as for `sd_frame`. Reading changes no
/// state. Returns `usize::MAX` on null/poisoned screen or panic.
/// # Safety
/// `s` must be live and `out` must point to `cap` writable bytes when `cap > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sd_checkpoint(s: *mut Screen, out: *mut u8, cap: usize) -> usize {
    if s.is_null() {
        return NATIVE_ERROR_USIZE;
    }
    // SAFETY: the caller guarantees `s` is live.
    let s = unsafe { &mut *s };
    if s.poisoned {
        return NATIVE_ERROR_USIZE;
    }
    match catch_unwind(AssertUnwindSafe(|| {
        let bytes = s.checkpoint_report();
        if !bytes.is_empty() && bytes.len() <= cap && !out.is_null() {
            // SAFETY: `out` is non-null with room for `cap` bytes and buffers are distinct.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
        }
        bytes.len()
    })) {
        Ok(len) => len,
        Err(_) => {
            s.poisoned = true;
            NATIVE_ERROR_USIZE
        }
    }
}

#[cfg(test)]
mod ffi_safety_tests {
    use super::*;

    #[test]
    fn null_and_zero_length_ffi_calls_do_not_crash() {
        let screen = sd_new(80, 24, 100);
        assert!(!screen.is_null());
        unsafe {
            assert_eq!(sd_feed(screen, std::ptr::null(), 0), 0);
            assert_eq!(sd_feed(screen, std::ptr::null(), 4), NATIVE_ERROR_U32);
            assert_eq!(sd_feed(std::ptr::null_mut(), b"a".as_ptr(), 1), NATIVE_ERROR_U32);
            assert_eq!(sd_take_replies(screen, std::ptr::null_mut(), 0), 0);
            assert_eq!(sd_frame(screen, std::ptr::null_mut(), 0), 24);
            sd_free(screen);
        }
    }

    #[test]
    fn terminal_replies_are_bounded_at_max_reply_bytes_without_partial_sequences() {
        let screen = sd_new(80, 24, 100);
        assert!(!screen.is_null());
        let query_burst = "\x1b[6n".repeat(200_000);
        unsafe {
            assert_ne!(
                sd_feed(screen, query_burst.as_ptr(), query_burst.len()),
                NATIVE_ERROR_U32
            );
            let mut drained = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = sd_take_replies(screen, buf.as_mut_ptr(), buf.len());
                if n == 0 {
                    break;
                }
                drained.extend_from_slice(&buf[..n]);
            }
            assert!(drained.len() <= MAX_REPLY_BYTES);
            assert!(drained.len() > MAX_REPLY_BYTES - 32);
            assert!(drained.ends_with(b"R"));
            sd_free(screen);
        }
    }

    #[test]
    fn checkpoint_carries_what_the_parser_is_part_way_through_and_nothing_longer_than_it_keeps() {
        let mut screen = Screen::new(8, 3, 10);
        let report = |screen: &Screen| screen.carried_pending().map(|bytes| bytes.to_vec());
        screen.feed(b"abc");
        assert_eq!(report(&screen), Some(vec![]));
        // A character cut after two of its four bytes, then an escape, a CSI cut after its parameters.
        screen.feed(&"\u{1F30E}".as_bytes()[..2]);
        assert_eq!(report(&screen), Some("\u{1F30E}".as_bytes()[..2].to_vec()));
        screen.feed(&"\u{1F30E}".as_bytes()[2..]);
        screen.feed(b"x\x1b[3");
        screen.feed(b"1;");
        assert_eq!(report(&screen), Some(b"\x1b[31;".to_vec()));
        screen.feed(b"mz");
        assert_eq!(report(&screen), Some(vec![]));
        // A DCS string has acted on its parts; an OSC longer than the bound is not kept.
        screen.feed(b"\x1bP1$r");
        assert_eq!(report(&screen), None);
        screen.feed(b"\x1b\\");
        screen.feed(b"\x1b]0;");
        screen.feed(&vec![b't'; MAX_PENDING_BYTES]);
        assert_eq!(report(&screen), None);
        screen.feed(b"\x07");
        assert_eq!(report(&screen), Some(vec![]));
    }

    #[test]
    fn checkpoint_carries_what_a_flushed_synchronized_update_left_the_parser_inside_of() {
        let mut screen = Screen::new(8, 3, 10);
        screen.feed(b"\x1b[?2026h");
        screen.feed(b"ab\x1b[3");
        assert!(screen.parser.sync_bytes_count() > 0);
        let tail = screen.pending_tail(screen.parser.sync_bytes());
        screen.parser.stop_sync(&mut screen.term);
        screen.track_pending(&tail);
        assert_eq!(screen.carried_pending().map(|bytes| bytes.to_vec()), Some(b"\x1b[3".to_vec()));
        screen.feed(b"1mX");
        assert_eq!(screen.carried_pending().map(|bytes| bytes.to_vec()), Some(vec![]));
    }

    #[test]
    fn checkpoint_history_stops_at_the_capture_bounds_with_the_last_row_whole() {
        // Past the byte bound: 1,500 rows of 120 characters is about 181 KB of history.
        let mut wide = Screen::new(200, 3, 10_000);
        for index in 0..1_500 {
            wide.feed(format!("{index:04}{}\r\n", "x".repeat(116)).as_bytes());
        }
        let (rows, is_whole) = history_rows(&wide.term.grid);
        let bytes: usize = rows.iter().map(String::len).sum();
        assert!(is_whole);
        assert!(bytes >= MAX_HISTORY_BYTES && bytes < MAX_HISTORY_BYTES + 121);
        assert!(rows.iter().all(|row| row.len() == 121));
        assert!(rows.last().unwrap().starts_with("1497"));
        // Past the row bound: short rows, 10,500 of them, keep the newest 10,000 history rows.
        let mut tall = Screen::new(8, 3, 20_000);
        for index in 0..10_500 {
            tall.feed(format!("{index}\r\n").as_bytes());
        }
        let (rows, is_whole) = history_rows(&tall.term.grid);
        assert!(is_whole);
        assert_eq!(rows.len(), MAX_HISTORY_ROWS);
        assert_eq!(rows.last().map(String::as_str), Some("10498\n"));
        // Nothing is kept short of a bound, and the primary screen's rows are kept under the alternate one.
        let mut short = Screen::new(8, 2, 100);
        short.feed(b"one\r\ntwo\r\nthree\x1b[?1049hmenu");
        let (rows, _) = history_rows(short.term.inactive_grid());
        assert_eq!(rows, vec!["one\n".to_owned()]);
    }

    #[test]
    fn overflow_latch_blocks_shorter_replies_until_drained_and_null_resize_errors() {
        let screen = sd_new(80, 24, 100);
        assert!(!screen.is_null());
        unsafe {
            assert_eq!(sd_resize(std::ptr::null_mut(), 80, 24), NATIVE_ERROR_U32);
            assert_eq!(sd_sync_deadline_ms(std::ptr::null_mut()), NATIVE_ERROR_I32);
            let mut state = (*screen).replies.0.borrow_mut();
            state.bytes.resize(MAX_REPLY_BYTES - 2, b'x');
            // A 6-byte reply does not fit, latching overflow; a 1-byte reply must not slip past it.
            append_reply(&mut state, b"\x1b[1;1R");
            append_reply(&mut state, b"y");
            assert_eq!(state.bytes.len(), MAX_REPLY_BYTES - 2);
            drop(state);
            let mut buf = [0u8; 4096];
            while sd_take_replies(screen, buf.as_mut_ptr(), buf.len()) > 0 {}
            // After draining empty, the latch clears and new replies are accepted.
            append_reply(&mut (*screen).replies.0.borrow_mut(), b"ok");
            assert_eq!(sd_take_replies(screen, buf.as_mut_ptr(), buf.len()), 2);
            assert_eq!(&buf[..2], b"ok");
            sd_free(screen);
        }
    }

    #[test]
    fn headless_screen_ignores_kitty_graphics_and_bounds_combining_marks_and_osc() {
        let screen = sd_new(80, 24, 100);
        assert!(!screen.is_null());
        unsafe {
            // Kitty graphics file-probe (t=f) and huge chunk reservation (S=4294967295) must emit no reply and allocate nothing.
            let kitty_probe = b"\x1b_Ga=t,t=f,i=1;L2V0Yy9wYXNzd2Q=\x1b\\\x1b_Ga=t,m=1,i=2,S=4294967295;AAAA\x1b\\";
            assert_ne!(sd_feed(screen, kitty_probe.as_ptr(), kitty_probe.len()), NATIVE_ERROR_U32);
            let mut reply_buf = [0u8; 256];
            assert_eq!(sd_take_replies(screen, reply_buf.as_mut_ptr(), reply_buf.len()), 0);

            // 10,000 combining marks followed by 'b' must cap per-cell marks and still place 'b' in column 1.
            let mut marks = String::from("a");
            for _ in 0..10_000 {
                marks.push('\u{0301}');
            }
            marks.push('b');
            assert_eq!(sd_feed(screen, marks.as_ptr(), marks.len()), 1);
            let mut frame_buf = vec![0u8; 4096];
            let frame_len = sd_frame(screen, frame_buf.as_mut_ptr(), frame_buf.len());
            assert!(frame_len < 512);
            let first_row = std::str::from_utf8(&frame_buf[..frame_len]).unwrap().lines().next().unwrap();
            assert!(first_row.starts_with('a'));
            assert!(first_row.ends_with('b'));

            // Unterminated 256 KiB OSC followed by ST and normal text must not grow unboundedly or corrupt state.
            let mut big_osc = Vec::from(&b"\x1b]0;"[..]);
            big_osc.resize(262_144, b'T');
            big_osc.extend_from_slice(b"\x07ok");
            assert_eq!(sd_feed(screen, big_osc.as_ptr(), big_osc.len()), 1);
            sd_free(screen);
        }
    }

    #[test]
    fn grapheme_cluster_cap_never_swallows_subsequent_emojis_or_scripts_and_poison_reports_on_all_calls() {
        let screen = sd_new(80, 24, 100);
        assert!(!screen.is_null());
        unsafe {
            let mut seq = String::from("\u{1F468}");
            for _ in 0..15 {
                seq.push('\u{0301}');
            }
            seq.push_str("\u{200D}\u{1F469}\u{1F600}\u{1F603}\u{1F604}\r\n");
            for _ in 0..17 {
                seq.push('\u{0600}');
            }
            seq.push_str("漢字");
            assert_eq!(sd_feed(screen, seq.as_ptr(), seq.len()), 1);
            let mut frame_buf = vec![0u8; 4096];
            let frame_len = sd_frame(screen, frame_buf.as_mut_ptr(), frame_buf.len());
            let rendered = std::str::from_utf8(&frame_buf[..frame_len]).unwrap();
            let mut rows = rendered.lines();
            let row0 = rows.next().unwrap();
            let row1 = rows.next().unwrap();
            assert!(row0.contains("\u{1F469}\u{1F600}\u{1F603}\u{1F604}"));
            assert!(row1.ends_with("漢字"));

            (*screen).poisoned = true;
            let mut out = [0u8; 64];
            assert_eq!(sd_feed(screen, b"x".as_ptr(), 1), NATIVE_ERROR_U32);
            assert_eq!(sd_feed_nodamage(screen, b"x".as_ptr(), 1), NATIVE_ERROR_U32);
            assert_eq!(sd_hash(screen), u64::MAX);
            assert_eq!(sd_frame(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_capture(screen, 10, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_cells(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_pen(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_take_replies(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_resize(screen, 40, 12), NATIVE_ERROR_U32);
            assert_eq!(sd_cursor(screen), NATIVE_ERROR_U32);
            assert_eq!(sd_mode(screen), NATIVE_ERROR_U32);
            assert_eq!(sd_input_modes(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_checkpoint(screen, out.as_mut_ptr(), out.len()), NATIVE_ERROR_USIZE);
            assert_eq!(sd_sync_deadline_ms(screen), NATIVE_ERROR_I32);
            assert_eq!(sd_tick(screen), NATIVE_ERROR_U32);
            sd_free(screen);
        }
    }
}
