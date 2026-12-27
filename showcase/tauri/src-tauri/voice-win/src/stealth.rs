// Stealth text capture: the talk chord arms an invisible capture instead of opening any UI. Keystrokes are
// swallowed by a low-level keyboard hook (they never reach the foreground app), Enter submits the instruction,
// Esc or the chord again cancels. The system cursor is stealth's only face, all stock Windows cursors:
// a flipping hourglass while it listens for typing, the spinning app-starting cursor while the task runs,
// a pointing hand briefly when done, then the arrow back. Nothing announces Jarvis.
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
        self.apply_with_mods(vk, shift, caps, false, false)
    }

    pub fn apply_with_mods(&mut self, vk: u32, shift: bool, caps: bool, ctrl: bool, alt_or_win: bool) -> Act {
        if alt_or_win {
            return Act::Ignore;
        }
        if ctrl {
            return match vk {
                // Ctrl+Backspace or Ctrl+W: erase last word (plus trailing spaces) while typing blind.
                0x08 | 0x57 => {
                    let trimmed = self.text.trim_end_matches(char::is_whitespace).len();
                    self.text.truncate(trimmed);
                    if let Some(pos) = self.text.rfind(char::is_whitespace) {
                        self.text.truncate(pos + 1);
                    } else {
                        self.text.clear();
                    }
                    Act::Swallow
                }
                // Ctrl+U: clear the buffered instruction.
                0x55 => {
                    self.text.clear();
                    Act::Swallow
                }
                // Let system shortcuts (Ctrl+C, Ctrl+S, Ctrl+Shift+T, etc.) pass through untouched.
                _ => Act::Ignore,
            };
        }
        match vk {
            0x0D => {
                if self.text.trim().is_empty() {
                    self.text.clear();
                    Act::Cancel
                } else {
                    Act::Submit
                }
            }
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

/// The cursor animations by name (0 off, 1 working, 2 listening, 3 done, 4 error), kept pure for tests.
pub fn state_code(state: Option<&str>) -> u8 {
    match state {
        Some("working") => 1,
        Some("listening") => 2,
        Some("done") => 3,
        Some("error") => 4,
        _ => 0,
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
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{CreateCompatibleDC, CreateDIBSection, DeleteObject, GetDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS, HGDIOBJ, RGBQUAD};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, CopyIcon, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW, GetCursorPos, LoadCursorW, PeekMessageW, RegisterClassW, SetCursor, SetSystemCursor, SetWindowPos, SetWindowsHookExW, ShowWindow, UnhookWindowsHookEx, UpdateLayeredWindow, HHOOK, HWND_TOPMOST,
        IDC_ARROW, KBDLLHOOKSTRUCT, MSG, OCR_NORMAL, PM_REMOVE, SW_HIDE, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, ULW_ALPHA, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP, WNDCLASSW,
    };

    static HOOK: Mutex<Option<usize>> = Mutex::new(None);
    static CURSOR_STATE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
    static LAST_KEY: Mutex<Option<std::time::Instant>> = Mutex::new(None);

    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && !FINISHED.load(Ordering::SeqCst) && (wparam == WM_KEYDOWN as usize || wparam == WM_SYSKEYDOWN as usize) {
            let vk = (*(lparam as *const KBDLLHOOKSTRUCT)).vkCode;
            let shift = (GetAsyncKeyState(0x10) as u16 & 0x8000) != 0; // VK_SHIFT
            let ctrl = (GetAsyncKeyState(0x11) as u16 & 0x8000) != 0; // VK_CONTROL
            let alt = (GetAsyncKeyState(0x12) as u16 & 0x8000) != 0; // VK_MENU
            let win = (GetAsyncKeyState(0x5B) as u16 & 0x8000) != 0 || (GetAsyncKeyState(0x5C) as u16 & 0x8000) != 0;
            let caps = (GetAsyncKeyState(0x14) as u16 & 1) != 0; // VK_CAPITAL toggled
            let mut cap = CAPTURE.lock().unwrap_or_else(|e| e.into_inner());
            match cap.apply_with_mods(vk, shift, caps, ctrl, alt || win) {
                Act::Submit => {
                    if let Some(tx) = TX.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                        let _ = tx.send(crate::Ev::StealthSubmit(std::mem::take(&mut cap.text)));
                    }
                    FINISHED.store(true, Ordering::SeqCst);
                    return 1;
                }
                Act::Cancel => {
                    if let Some(tx) = TX.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                        let _ = tx.send(crate::Ev::StealthCancel);
                    }
                    FINISHED.store(true, Ordering::SeqCst);
                    return 1;
                }
                Act::Swallow => {
                    *LAST_KEY.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
                    return 1;
                }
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
        *CAPTURE.lock().unwrap_or_else(|e| e.into_inner()) = Capture::default();
        *TX.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
        *LAST_KEY.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
        std::thread::spawn(|| unsafe {
            let hmod = GetModuleHandleW(std::ptr::null());
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), hmod, 0);
            if hook.is_null() {
                crate::log("stealth: hook failed, capture off");
                if let Some(tx) = TX.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(crate::Ev::StealthCancel);
                }
                ARMED.store(false, Ordering::SeqCst);
                return;
            }
            *HOOK.lock().unwrap_or_else(|e| e.into_inner()) = Some(hook as usize);
            let start = std::time::Instant::now();
            let mut msg = MSG::default();
            loop {
                if FINISHED.load(Ordering::SeqCst) {
                    break;
                }
                let idle = LAST_KEY.lock().unwrap_or_else(|e| e.into_inner()).map(|t| t.elapsed().as_secs()).unwrap_or(0);
                // 60 s idle timeout (resets as you type) and a 5 min absolute safety cap.
                if idle >= 60 || start.elapsed().as_secs() >= 300 {
                    FINISHED.store(true, Ordering::SeqCst);
                    if let Some(tx) = TX.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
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
            if let Some(v) = HOOK.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = UnhookWindowsHookEx(v as HHOOK);
            }
            let _ = TX.lock().unwrap_or_else(|e| e.into_inner()).take();
            ARMED.store(false, Ordering::SeqCst);
        });
    }

    /// Force the scheme cursor back to the arrow, whatever the state machine thinks: a previous helper that
    /// died mid-task (app restart) leaves the busy cursor set system-wide, and the dedupe in cursor_state
    /// would never re-apply the arrow because this process's state starts at off.
    pub fn restore_cursor() {
        CURSOR_STATE.store(0, Ordering::SeqCst);
        unsafe {
            let c = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
            if !c.is_null() {
                SetCursor(c);
                // SetSystemCursor destroys the handle passed to it, so never pass LoadCursorW's shared handle directly.
                let copy = CopyIcon(c);
                if !copy.is_null() && SetSystemCursor(copy, OCR_NORMAL) == 0 {
                    let _ = DestroyIcon(copy);
                }
            }
        }
    }

    // The stealth cursor animations are drawn by a small layered window that follows the mouse; the system
    // cursor (and the user's scheme) is never changed — the real cursor is only hidden while the follower
    // is up, and it comes back the moment stealth ends. Shown only while a stealth state is active.
    const CS_W: i32 = 48;
    const CS_H: i32 = 48;
    static CURSOR_THREAD: AtomicBool = AtomicBool::new(false);
    static CURSOR_HWND: Mutex<Option<usize>> = Mutex::new(None);
    static CURSOR_LAST: Mutex<Option<std::time::Instant>> = Mutex::new(None);

    pub fn cursor_state(state: Option<&str>) {
        *CURSOR_LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
        CURSOR_STATE.store(state_code(state), Ordering::SeqCst);
        if state_code(state) != 0 && !CURSOR_THREAD.swap(true, Ordering::SeqCst) {
            std::thread::spawn(cursor_thread);
        }
    }

    unsafe extern "system" fn def_wnd_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        DefWindowProcW(hwnd, msg, wp, lp)
    }

    fn blend_px(bits: &mut [u8], x: i32, y: i32, r: u8, g: u8, b: u8, a: f32) {
        if x < 0 || y < 0 || x >= CS_W || y >= CS_H { return; }
        let i = ((y * CS_W + x) * 4) as usize;
        let da = bits[i + 3] as f32 / 255.0;
        let oa = a + da * (1.0 - a);
        if oa <= 0.0 { return; }
        let mix = |dc: u8, sc: u8| ((sc as f32 * a + dc as f32 * da * (1.0 - a)) / oa).round() as u8;
        bits[i] = mix(bits[i], b);
        bits[i + 1] = mix(bits[i + 1], g);
        bits[i + 2] = mix(bits[i + 2], r);
        bits[i + 3] = (oa * 255.0).round() as u8;
    }

    fn draw_disc(bits: &mut [u8], cx: f64, cy: f64, rad: f64, col: [u8; 3], alpha: f32) {
        let r = rad.ceil() as i32;
        for y in (cy as i32 - r)..=(cy as i32 + r) {
            for x in (cx as i32 - r)..=(cx as i32 + r) {
                let dx = x as f64 + 0.5 - cx;
                let dy = y as f64 + 0.5 - cy;
                if dx * dx + dy * dy <= rad * rad {
                    blend_px(bits, x, y, col[0], col[1], col[2], alpha);
                }
            }
        }
    }

    fn draw_frame(bits: &mut [u8], code: u8, t: f64) {
        for p in bits.chunks_exact_mut(4) { p.copy_from_slice(&[0, 0, 0, 0]); }
        // The arrow itself: white fill, black edge (two point-in-polygon passes, the inner scaled to its centre).
        let arrow: [(f64, f64); 7] = [(6.0, 3.0), (26.0, 14.0), (16.0, 14.0), (21.0, 30.0), (15.0, 32.0), (11.0, 18.0), (6.0, 22.0)];
        let inside = |x: f64, y: f64, pts: &[(f64, f64); 7]| {
            let mut c = false;
            for i in 0..7 {
                let (x1, y1) = pts[i];
                let (x2, y2) = pts[(i + 1) % 7];
                if ((y1 > y) != (y2 > y)) && (x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) { c = !c; }
            }
            c
        };
        let inner: [(f64, f64); 7] = arrow.map(|(x, y)| (11.0 + (x - 11.0) * 0.84, 16.0 + (y - 16.0) * 0.84));
        for y in 0..CS_H {
            for x in 0..CS_W {
                let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                if inside(px, py, &arrow) {
                    if inside(px, py, &inner) { blend_px(bits, x, y, 255, 255, 255, 1.0); }
                    else { blend_px(bits, x, y, 0, 0, 0, 1.0); }
                }
            }
        }
        // The badge at the arrow's tail: dark disc, ring (teal normally, coral on error), and the state's glyph.
        let (bcx, bcy) = (36.0f64, 36.0f64);
        let ring_col: [u8; 3] = if code == 4 { [255, 118, 104] } else { [120, 255, 226] };
        for y in 0..CS_H {
            for x in 0..CS_W {
                let d = ((x as f64 + 0.5 - bcx).powi(2) + (y as f64 + 0.5 - bcy).powi(2)).sqrt();
                if d <= 11.0 { blend_px(bits, x, y, 8, 20, 22, 0.92); }
                if d > 9.6 && d <= 11.4 { blend_px(bits, x, y, ring_col[0], ring_col[1], ring_col[2], 0.88); }
            }
        }
        let teal: [u8; 3] = [120, 255, 226];
        let seg = |x: f64, y: f64, a: (f64, f64), b: (f64, f64)| {
            let (vx, vy) = (b.0 - a.0, b.1 - a.1);
            let u = ((x - a.0) * vx + (y - a.1) * vy) / (vx * vx + vy * vy);
            let u = u.clamp(0.0, 1.0);
            ((x - (a.0 + u * vx)).powi(2) + (y - (a.1 + u * vy)).powi(2)).sqrt()
        };
        match code {
            1 => { // working: dots chase each other around the badge (spinning)
                for i in 0..8 {
                    let ang = t * 5.0 - i as f64 * 0.785;
                    let a = 1.0 - i as f32 / 8.0;
                    draw_disc(bits, bcx + ang.cos() * 6.0, bcy + ang.sin() * 6.0, 1.9, teal, 0.25 + 0.75 * a);
                }
            }
            2 => { // listening: a ring breathing in and out, dot in the middle
                let r = 6.5 + 1.8 * (t * 3.4).sin();
                for y in 0..CS_H {
                    for x in 0..CS_W {
                        let d = ((x as f64 + 0.5 - bcx).powi(2) + (y as f64 + 0.5 - bcy).powi(2)).sqrt();
                        if (d - r).abs() < 1.7 { blend_px(bits, x, y, teal[0], teal[1], teal[2], 0.9); }
                    }
                }
                let pulse = 0.55 + 0.45 * (t * 3.4).sin() as f32;
                draw_disc(bits, bcx, bcy, 2.2, teal, pulse.abs().clamp(0.15, 1.0));
            }
            3 => { // done: a check drawn in one stroke
                for y in 0..CS_H {
                    for x in 0..CS_W {
                        let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                        if seg(px, py, (29.0, 36.0), (34.0, 41.0)) < 2.0 || seg(px, py, (34.0, 41.0), (42.0, 29.0)) < 2.0 {
                            blend_px(bits, x, y, teal[0], teal[1], teal[2], 1.0);
                        }
                    }
                }
            }
            4 => { // error: a brief muted coral X
                for y in 0..CS_H {
                    for x in 0..CS_W {
                        let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                        if seg(px, py, (31.0, 31.0), (41.0, 41.0)) < 1.9 || seg(px, py, (41.0, 31.0), (31.0, 41.0)) < 1.9 {
                            blend_px(bits, x, y, ring_col[0], ring_col[1], ring_col[2], 1.0);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn cursor_thread() {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cursor_thread_inner));
        if r.is_err() {
            // The draw loop died: never leave the follower window up or the real cursor hidden.
            CURSOR_STATE.store(0, Ordering::SeqCst);
            CURSOR_THREAD.store(false, Ordering::SeqCst);
            if let Some(h) = CURSOR_HWND.lock().unwrap().take() {
                let hwnd = h as HWND;
                unsafe {
                    ShowWindow(hwnd, SW_HIDE);
                    let arrow = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
                    if !arrow.is_null() { SetCursor(arrow); }
                    DestroyWindow(hwnd);
                }
            }
        }
    }

    fn cursor_thread_inner() {
        unsafe {
            let hmod = GetModuleHandleW(std::ptr::null());
            let cls_name: Vec<u16> = "JarvisStealthCursor\0".encode_utf16().collect();
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(def_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hmod,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: cls_name.as_ptr(),
            };
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, cls_name.as_ptr(), cls_name.as_ptr(), WS_POPUP, 0, 0, CS_W, CS_H, std::ptr::null_mut(), std::ptr::null_mut(), hmod, std::ptr::null());
            if hwnd.is_null() {
                CURSOR_THREAD.store(false, Ordering::SeqCst);
                return;
            }
            *CURSOR_HWND.lock().unwrap_or_else(|e| e.into_inner()) = Some(hwnd as usize);
            let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            // WDA_EXCLUDEFROMCAPTURE (Windows 10 2004+): hide the stealth cursor badge from screenshots & screen shares.
            #[link(name = "user32")]
            extern "system" {
                fn SetWindowDisplayAffinity(hwnd: isize, affinity: u32) -> i32;
            }
            let _ = SetWindowDisplayAffinity(hwnd as isize, 0x11);
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                CURSOR_HWND.lock().unwrap().take();
                DestroyWindow(hwnd);
                CURSOR_THREAD.store(false, Ordering::SeqCst);
                return;
            }
            let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: CS_W, biHeight: -CS_H, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0 },
                bmiColors: [RGBQUAD { rgbBlue: 0, rgbGreen: 0, rgbRed: 0, rgbReserved: 0 }],
            };
            let dib = CreateDIBSection(screen_dc, &bmi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            if dib.is_null() || bits.is_null() {
                if !dib.is_null() {
                    let _ = DeleteObject(dib as HGDIOBJ);
                }
                let _ = ReleaseDC(std::ptr::null_mut(), screen_dc);
                CURSOR_HWND.lock().unwrap().take();
                DestroyWindow(hwnd);
                CURSOR_THREAD.store(false, Ordering::SeqCst);
                return;
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                let _ = DeleteObject(dib as HGDIOBJ);
                let _ = ReleaseDC(std::ptr::null_mut(), screen_dc);
                CURSOR_HWND.lock().unwrap().take();
                DestroyWindow(hwnd);
                CURSOR_THREAD.store(false, Ordering::SeqCst);
                return;
            }
            let _old = SelectObject(mem_dc, dib as HGDIOBJ);
            let arrow = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
            let blend = BLENDFUNCTION { BlendOp: 0, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: 1 };
            let t0 = std::time::Instant::now();
            let mut shown = false;
            let mut msg = MSG::default();
            loop {
                while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    DispatchMessageW(&msg);
                }
                let code = CURSOR_STATE.load(Ordering::SeqCst);
                if code != 0 {
                    let stale = CURSOR_LAST.lock().unwrap_or_else(|e| e.into_inner()).map(|t| t.elapsed().as_secs() > 30).unwrap_or(false);
                    if stale {
                        // No heartbeat from the sidecar (it died or restarted): turn off instead of stranding.
                        crate::log("stealth cursor: watchdog off (no heartbeat)");
                        CURSOR_STATE.store(0, Ordering::SeqCst);
                        continue;
                    }
                }
                if code == 0 {
                    if shown {
                        ShowWindow(hwnd, SW_HIDE);
                        if !arrow.is_null() { SetCursor(arrow); }
                        shown = false;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(30));
                    continue;
                }
                let mut pt = POINT::default();
                GetCursorPos(&mut pt);
                let slice = std::slice::from_raw_parts_mut(bits as *mut u8, (CS_W * CS_H * 4) as usize);
                draw_frame(slice, code, t0.elapsed().as_secs_f64());
                let dst = POINT { x: pt.x - 6, y: pt.y - 4 };
                let size = SIZE { cx: CS_W, cy: CS_H };
                let src = POINT { x: 0, y: 0 };
                let _ = UpdateLayeredWindow(hwnd, screen_dc, &dst, &size, mem_dc, &src, 0, &blend, ULW_ALPHA);
                if !shown {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    shown = true;
                }
                SetCursor(std::ptr::null_mut());
                std::thread::sleep(std::time::Duration::from_millis(16));
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{arm, cursor_state, restore_cursor};

#[cfg(not(windows))]
pub fn arm(_tx: std::sync::mpsc::Sender<crate::Ev>) {}
#[cfg(not(windows))]
pub fn cursor_state(_state: Option<&str>) {}
#[cfg(not(windows))]
pub fn restore_cursor() {}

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

    #[test]
    fn cursor_states_are_distinct() {
        assert_eq!(state_code(Some("working")), 1);
        assert_eq!(state_code(Some("listening")), 2);
        assert_eq!(state_code(Some("done")), 3);
        assert_eq!(state_code(Some("error")), 4);
        assert_eq!(state_code(Some("bogus")), 0);
        assert_eq!(state_code(None), 0);
    }

    #[test]
    fn modifiers_and_editing_shortcuts_behave_safely() {
        let mut c = Capture::default();
        assert_eq!(c.apply_with_mods(0x0D, false, false, false, false), Act::Cancel, "blank Enter cancels");
        assert_eq!(c.apply_with_mods(0x43, false, false, true, false), Act::Ignore, "Ctrl+C passes through");
        assert_eq!(c.apply_with_mods(0x09, false, false, false, true), Act::Ignore, "Alt+Tab passes through");
        assert_eq!(c.apply_with_mods(0x44, false, false, false, true), Act::Ignore, "Win/Alt+D passes through");
        for vk in [0x48u32, 0x49, 0x20, 0x54, 0x48, 0x45, 0x52, 0x45] {
            assert_eq!(c.apply_with_mods(vk, false, false, false, false), Act::Swallow);
        }
        assert_eq!(c.text, "hi there");
        assert_eq!(c.apply_with_mods(0x08, false, false, true, false), Act::Swallow, "Ctrl+Backspace deletes last word");
        assert_eq!(c.text, "hi ");
        assert_eq!(c.apply_with_mods(0x57, false, false, true, false), Act::Swallow, "Ctrl+W deletes previous word");
        assert_eq!(c.text, "");
        assert_eq!(c.apply_with_mods(0x41, false, false, false, false), Act::Swallow);
        assert_eq!(c.apply_with_mods(0x55, false, false, true, false), Act::Swallow, "Ctrl+U clears line");
        assert_eq!(c.text, "");
    }
}
