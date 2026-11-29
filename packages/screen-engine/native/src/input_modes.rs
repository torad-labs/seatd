//! Query-free input state for an attached terminal after bounded raw replay.

use crate::Screen;
use rio_vt::crosswords::Mode;

const PRIVATE_MODES: [(u16, Mode); 11] = [
    (1, Mode::APP_CURSOR),
    (9, Mode::MOUSE_REPORT_X10),
    (1000, Mode::MOUSE_REPORT_CLICK),
    (1002, Mode::MOUSE_DRAG),
    (1003, Mode::MOUSE_MOTION),
    (1004, Mode::FOCUS_IN_OUT),
    (1005, Mode::UTF8_MOUSE),
    (1006, Mode::SGR_MOUSE),
    (1015, Mode::URXVT_MOUSE),
    (1007, Mode::ALTERNATE_SCROLL),
    (2004, Mode::BRACKETED_PASTE),
];

/// Reset first, then set: resetting any mouse protocol clears the active protocol in rio-vt.
/// CAN ends any incomplete replay sequence. No query, screen clear or cursor move is emitted.
pub(super) fn checkpoint(screen: &Screen) -> Vec<u8> {
    let mode = screen.term.mode();
    let mut bytes = String::from("\x18");
    for (number, _) in PRIVATE_MODES {
        bytes.push_str(&format!("\x1b[?{number}l"));
    }
    for (number, flag) in PRIVATE_MODES {
        if mode.contains(flag) {
            bytes.push_str(&format!("\x1b[?{number}h"));
        }
    }
    bytes.push_str(if mode.contains(Mode::APP_KEYPAD) { "\x1b=" } else { "\x1b>" });
    bytes.push_str(if mode.contains(Mode::LINE_FEED_NEW_LINE) { "\x1b[20h" } else { "\x1b[20l" });
    bytes.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_modes_abi_does_not_write_a_partial_checkpoint() {
        let mut screen = Screen::new(80, 24, 10);
        let mut short = [0xaa; 1];
        // SAFETY: the screen is live and the output has exactly the capacity passed.
        let needed = unsafe { crate::sd_input_modes(&mut screen, short.as_mut_ptr(), short.len()) };
        assert!(needed > short.len());
        assert_eq!(short, [0xaa]);
        let mut enough = vec![0; needed];
        // SAFETY: the screen is live and the output has the reported capacity.
        let written = unsafe { crate::sd_input_modes(&mut screen, enough.as_mut_ptr(), enough.len()) };
        assert_eq!(written, needed);
        assert_eq!(enough, checkpoint(&screen));
    }

    #[test]
    fn input_modes_round_trip_after_setup_leaves_replay() {
        let mut original = Screen::new(80, 24, 10);
        original.feed(b"\x1b[?1;1002;1006;1004;2004h\x1b=\x1b[20h");
        original.feed(&vec![b'x'; 40_000]);
        let bytes = checkpoint(&original);
        let mut attached = Screen::new(80, 24, 10);
        attached.feed(b"\x1b[?1003;1005h");
        attached.feed(&bytes);
        assert_eq!(attached.term.mode().bits(), original.term.mode().bits());
        assert!(bytes.len() < 200);
        assert!(attached.replies.0.borrow().bytes.is_empty());
        assert!(original.replies.0.borrow().bytes.is_empty());
    }

    #[test]
    fn urxvt_coordinates_round_trip_as_one_encoding_among_three() {
        let mut original = Screen::new(80, 24, 10);
        original.feed(b"\x1b[?1003;1006h\x1b[?1015h");
        let text = String::from_utf8(checkpoint(&original)).unwrap();
        assert!(text.ends_with("\x1b[?1003h\x1b[?1015h\x1b>\x1b[20l"), "{text:?}");
        original.feed(b"\x1b[?1006h");
        let text = String::from_utf8(checkpoint(&original)).unwrap();
        assert!(text.contains("\x1b[?1006h") && !text.contains("\x1b[?1015h"), "{text:?}");
    }

    #[test]
    fn alternate_scroll_is_on_only_when_the_program_asked() {
        let mut screen = Screen::new(80, 24, 10);
        assert!(!String::from_utf8(checkpoint(&screen)).unwrap().contains("\x1b[?1007h"));
        screen.feed(b"\x1b[?1007h");
        assert!(String::from_utf8(checkpoint(&screen)).unwrap().contains("\x1b[?1007h"));
        screen.feed(b"\x1bc");
        assert!(!String::from_utf8(checkpoint(&screen)).unwrap().contains("\x1b[?1007h"));
    }

    #[test]
    fn default_modes_clear_stale_terminal_input_state() {
        let original = Screen::new(80, 24, 10);
        let mut attached = Screen::new(80, 24, 10);
        attached.feed(b"\x1b[?1;1000;1006;1004;2004h\x1b=\x1b[20h");
        attached.feed(&checkpoint(&original));
        assert_eq!(attached.term.mode().bits(), original.term.mode().bits());
        assert!(attached.replies.0.borrow().bytes.is_empty());
    }
}
