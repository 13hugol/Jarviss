// Stealth text capture: the talk chord arms an invisible capture instead of opening any UI. Keystrokes are
// swallowed by a low-level keyboard hook (they never reach the foreground app), Enter submits the instruction,
// Esc or the chord again cancels. While the instruction's task runs, the system cursor shows the busy
// (app-starting) animation so the user can see Jarvis is working; the scheme cursor is restored afterwards.
// Windows only; other platforms no-op (the chord keeps its usual behaviour there). No UI, no TTS, no extra
// detection: the hook thread is the whole mechanism.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// One captured instruction while typing.
#[derive(Default)]
pub struct Capture {
    pub text: String,
}

#[derive(Debug, PartialEq)]
pub enum Act {
    /// Key consumed (character pushed or backspace handled).
    Swallow,
    /// Enter: submit the buffered instruction.
    Submit,
    /// Esc: drop the capture.
    Cancel,
    /// Not ours: let it through untouched.
    Ignore,
}

impl Capture {
    pub fn apply(&mut self, vk: u32, shift: bool, caps: bool) -> Act {
        match vk {
            0x0D => Act::Submit,
            0x1B => Act::Cancel,
            0x08 => {
                self.text.pop();
                Act::Swallow
            }
            0x20 => {
                self.text.push(' ');
                Act::Swallow
            }
            _ => match key_char(vk, shift, caps) {
                Some(c) => {
                    self.text.push(c);
                    Act::Swallow
                }
                None => Act::Ignore,
            },
        }
    }
}

/// A virtual-key code to its character (US layout; letters follow Shift XOR Caps).
pub fn key_char(vk: u32, shift: bool, caps: bool) -> Option<char> {
    match vk {
        0x41..=0x5A => {
            let c = (b'a' + (vk as u8 - 0x41)) as char;
            Some(if shift ^ caps { c.to_ascii_uppercase() } else { c })
        }
        0x30..=0x39 => {
            let d = vk - 0x30; // 0..=9 (VK_0..VK_9)
            Some(if shift {
                match d { 1 => '!', 2 => '@', 3 => '#', 4 => '$', 5 => '%', 6 => '^', 7 => '&', 8 => '*', 9 => '(', _ => ')' }
            } else {
                (b'0' + d as u8) as char
            })
        }
        0xBA => Some(if shift { ':' } else { ';' }),
        0xBB => Some(if shift { '+' } else { '=' }),
        0xBC => Some(if shift { '<' } else { ',' }),
        0xBD => Some(if shift { '_' } else { '-' }),
        0xBE => Some(if shift { '>' } else { '.' }),
        0xBF => Some(if shift { '?' } else { '/' }),
        0xC0 => Some(if shift { '~' } else { '`' }),
        0xDB => Some(if shift { '{' } else { '[' }),
        0xDC => Some(if shift { '|' } else { '\\' }),
        0xDD => Some(if shift { '}' } else { ']' }),
        0xDE => Some(if shift { '"' } else { '\'' }),
        0xE2 => Some(if shift { '>' } else { '<' }),
        0x6E => Some('.'),
        0x6B => Some('+'),
        0x6D => Some('-'),
        0x6F => Some('/'),
        0x6A => Some('*'),
        0x60..=0x69 => Some((b'0' + (vk as u8 - 0x60)) as char),
        _ => None,
    }
}

static ARMED: AtomicBool = AtomicBool::new(false);
static FINISHED: AtomicBool = AtomicBool::new(false);
static CAPTURE: Mutex<Capture> = Mutex::new(Capture { text: String::new() });
static TX: Mutex<Option<std::sync::mpsc::Sender<crate::Ev>>> = Mutex::new(None);

pub fn is_armed() -> bool {
    ARMED.load(Ordering::SeqCst)
}

/// Cancel an armed capture (chord pressed again): the hook thread unhooks and reports StealthCancel.
pub fn cancel() {
    if ARMED.load(Ordering::SeqCst) {
        FINISHED.store(true, Ordering::SeqCst);
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::mpsc::Sender;
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, LoadCursorW, PeekMessageW, SetSystemCursor, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK,
        IDC_APPSTARTING, IDC_ARROW, KBDLLHOOKSTRUCT, MSG, OCR_NORMAL, PM_REMOVE, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN,
    };

    static HOOK: Mutex<Option<usize>> = Mutex::new(None);
    static CURSOR_BUSY: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && (wparam == WM_KEYDOWN as usize || wparam == WM_SYSKEYDOWN as usize) {
            let vk = (*(lparam as *const KBDLLHOOKSTRUCT)).vkCode;
            let shift = (GetAsyncKeyState(0x10) as u16 & 0x8000) != 0; // VK_SHIFT
            let caps = (GetAsyncKeyState(0x14) as u16 & 1) != 0; // VK_CAPITAL toggled
            let mut cap = CAPTURE.lock().unwrap();
            match cap.apply(vk, shift, caps) {
                Act::Submit => {
                    if let Some(tx) = TX.lock().unwrap().as_ref() {
                        let _ = tx.send(crate::Ev::StealthSubmit(std::mem::take(&mut cap.text)));
                    }
                    FINISHED.store(true, Ordering::SeqCst);
                    return 1;
                }
                Act::Cancel => {
                    if let Some(tx) = TX.lock().unwrap().as_ref() {
                        let _ = tx.send(crate::Ev::StealthCancel);
                    }
                    FINISHED.store(true, Ordering::SeqCst);
                    return 1;
                }
                Act::Swallow => return 1,
                Act::Ignore => {}
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    pub fn arm(tx: Sender<crate::Ev>) {
        if ARMED.swap(true, Ordering::SeqCst) {
            return;
        }
        FINISHED.store(false, Ordering::SeqCst);
        *CAPTURE.lock().unwrap() = Capture::default();
        *TX.lock().unwrap() = Some(tx);
        std::thread::spawn(|| unsafe {
            let hmod = GetModuleHandleW(std::ptr::null());
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), hmod, 0);
            if hook.is_null() {
                crate::log("stealth: hook failed, capture off");
                ARMED.store(false, Ordering::SeqCst);
                return;
            }
            *HOOK.lock().unwrap() = Some(hook as usize);
            let start = std::time::Instant::now();
            let mut msg = MSG::default();
            loop {
                if FINISHED.load(Ordering::SeqCst) {
                    break;
                }
                if start.elapsed().as_secs() > 60 {
                    if let Some(tx) = TX.lock().unwrap().as_ref() {
                        let _ = tx.send(crate::Ev::StealthCancel);
                    }
                    break;
                }
                if PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    DispatchMessageW(&msg);
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
            if let Some(v) = HOOK.lock().unwrap().take() {
                let _ = UnhookWindowsHookEx(v as HHOOK);
            }
            ARMED.store(false, Ordering::SeqCst);
        });
    }

    pub fn busy_cursor(on: bool) {
        unsafe {
            if on && !CURSOR_BUSY.swap(true, Ordering::SeqCst) {
                let c = LoadCursorW(std::ptr::null_mut(), IDC_APPSTARTING);
                if !c.is_null() {
                    let _ = SetSystemCursor(c, OCR_NORMAL);
                }
            } else if !on && CURSOR_BUSY.swap(false, Ordering::SeqCst) {
                let c = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
                if !c.is_null() {
                    let _ = SetSystemCursor(c, OCR_NORMAL);
                }
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{arm, busy_cursor};

#[cfg(not(windows))]
pub fn arm(_tx: std::sync::mpsc::Sender<crate::Ev>) {}
#[cfg(not(windows))]
pub fn busy_cursor(_on: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_follow_shift_and_caps() {
        assert_eq!(key_char(0x41, false, false), Some('a'));
        assert_eq!(key_char(0x41, true, false), Some('A'));
        assert_eq!(key_char(0x41, false, true), Some('A'));
        assert_eq!(key_char(0x41, true, true), Some('a'));
        assert_eq!(key_char(0x5A, false, false), Some('z'));
    }

    #[test]
    fn digits_and_shifted_symbols() {
        assert_eq!(key_char(0x31, false, false), Some('1'));
        assert_eq!(key_char(0x31, true, false), Some('!'));
        assert_eq!(key_char(0x30, true, false), Some(')'));
        assert_eq!(key_char(0xBA, false, false), Some(';'));
        assert_eq!(key_char(0xBA, true, false), Some(':'));
        assert_eq!(key_char(0xDE, true, false), Some('"'));
    }

    #[test]
    fn capture_typing_backspace_submit_cancel() {
        let mut c = Capture::default();
        for vk in [0x48u32, 0x49] { assert_eq!(c.apply(vk, false, false), Act::Swallow); }
        assert_eq!(c.text, "hi");
        assert_eq!(c.apply(0x08, false, false), Act::Swallow);
        assert_eq!(c.text, "h");
        assert_eq!(c.apply(0x20, false, false), Act::Swallow);
        assert_eq!(c.text, "h ");
        assert_eq!(c.apply(0x0D, false, false), Act::Submit);
        assert_eq!(c.apply(0x1B, false, false), Act::Cancel);
        assert_eq!(c.apply(0x10, true, false), Act::Ignore, "bare Shift is not captured");
    }
}
