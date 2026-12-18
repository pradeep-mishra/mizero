use std::ffi::c_void;
use std::io;
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicI32, Ordering};

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
compile_error!("mizero supports macOS and Linux only");

#[repr(C)]
struct Tm {
    seconds: i32,
    minutes: i32,
    hours: i32,
    day_of_month: i32,
    month: i32,
    year_since_1900: i32,
    weekday: i32,
    day_of_year: i32,
    daylight_saving: i32,
    offset_from_utc: i64,
    zone_name: *const u8,
    padding: [u64; 8],
}

#[cfg(target_os = "macos")]
const UTS_FIELD: usize = 256;
#[cfg(target_os = "linux")]
const UTS_FIELD: usize = 65;

#[repr(C)]
struct Utsname {
    sysname: [u8; UTS_FIELD],
    nodename: [u8; UTS_FIELD],
    release: [u8; UTS_FIELD],
    version: [u8; UTS_FIELD],
    machine: [u8; UTS_FIELD],
    #[cfg(target_os = "linux")]
    domainname: [u8; UTS_FIELD],
}

#[cfg(target_os = "macos")]
type TerminalFlags = u64;
#[cfg(target_os = "linux")]
type TerminalFlags = u32;

#[cfg(target_os = "macos")]
const CONTROL_CHARACTERS: usize = 20;
#[cfg(target_os = "linux")]
const CONTROL_CHARACTERS: usize = 32;

#[repr(C)]
#[derive(Clone, Copy)]
struct TerminalSettings {
    input_flags: TerminalFlags,
    output_flags: TerminalFlags,
    control_flags: TerminalFlags,
    local_flags: TerminalFlags,
    #[cfg(target_os = "linux")]
    line_discipline: u8,
    control_characters: [u8; CONTROL_CHARACTERS],
    input_speed: TerminalFlags,
    output_speed: TerminalFlags,
}

#[cfg(target_os = "macos")]
mod terminal_constants {
    use super::TerminalFlags;
    pub const BRKINT: TerminalFlags = 0x2;
    pub const INPCK: TerminalFlags = 0x10;
    pub const ISTRIP: TerminalFlags = 0x20;
    pub const ICRNL: TerminalFlags = 0x100;
    pub const IXON: TerminalFlags = 0x200;
    pub const ONLCR: TerminalFlags = 0x2;
    pub const CS8: TerminalFlags = 0x300;
    pub const ECHO: TerminalFlags = 0x8;
    pub const ISIG: TerminalFlags = 0x80;
    pub const ICANON: TerminalFlags = 0x100;
    pub const IEXTEN: TerminalFlags = 0x400;
    pub const VMIN: usize = 16;
    pub const VTIME: usize = 17;
    pub const TIOCGWINSZ: u64 = 0x40087468;
}

#[cfg(target_os = "linux")]
mod terminal_constants {
    use super::TerminalFlags;
    pub const BRKINT: TerminalFlags = 0o2;
    pub const INPCK: TerminalFlags = 0o20;
    pub const ISTRIP: TerminalFlags = 0o40;
    pub const ICRNL: TerminalFlags = 0o400;
    pub const IXON: TerminalFlags = 0o2000;
    pub const ONLCR: TerminalFlags = 0o4;
    pub const CS8: TerminalFlags = 0o60;
    pub const ECHO: TerminalFlags = 0o10;
    pub const ISIG: TerminalFlags = 0o1;
    pub const ICANON: TerminalFlags = 0o2;
    pub const IEXTEN: TerminalFlags = 0o100000;
    pub const VMIN: usize = 6;
    pub const VTIME: usize = 5;
    pub const TIOCGWINSZ: u64 = 0x5413;
}

use terminal_constants::*;

const STDIN: i32 = 0;
const STDOUT: i32 = 1;
const TCSADRAIN: i32 = 1;

#[repr(C)]
struct WindowSize {
    rows: u16,
    columns: u16,
    width_pixels: u16,
    height_pixels: u16,
}

#[repr(C)]
struct PollRequest {
    descriptor: i32,
    events: i16,
    returned: i16,
}

#[cfg(target_os = "macos")]
type PollCount = u32;
#[cfg(target_os = "linux")]
type PollCount = u64;

#[repr(C)]
struct SignalSet {
    bits: [u64; 16],
}

const POLLIN: i16 = 1;
const SIGTTOU: i32 = 22;
const SIG_BLOCK: i32 = if cfg!(target_os = "macos") { 1 } else { 0 };
const SIG_SETMASK: i32 = if cfg!(target_os = "macos") { 3 } else { 2 };

static SAVED_TERMINAL: OnceLock<TerminalSettings> = OnceLock::new();

unsafe extern "C" {
    fn tcgetattr(descriptor: i32, settings: *mut TerminalSettings) -> i32;
    fn tcsetattr(descriptor: i32, when: i32, settings: *const TerminalSettings) -> i32;
    fn ioctl(descriptor: i32, request: u64, ...) -> i32;
    fn poll(requests: *mut PollRequest, count: PollCount, timeout: i32) -> i32;
    fn pthread_sigmask(how: i32, set: *const SignalSet, old: *mut SignalSet) -> i32;
    fn uname(out: *mut Utsname) -> i32;
    fn killpg(process_group: i32, signal: i32) -> i32;
    fn setsid() -> i32;
    fn signal(number: i32, handler: usize) -> usize;
    fn pipe(descriptors: *mut i32) -> i32;
    fn fcntl(descriptor: i32, command: i32, ...) -> i32;
    fn write(descriptor: i32, buffer: *const c_void, count: usize) -> isize;
    fn read(descriptor: i32, buffer: *mut c_void, count: usize) -> isize;
    #[cfg(target_os = "macos")]
    #[link_name = "__error"]
    fn errno_location() -> *mut i32;
    #[cfg(target_os = "linux")]
    #[link_name = "__errno_location"]
    fn errno_location() -> *mut i32;
    fn localtime_r(seconds: *const i64, out: *mut Tm) -> *mut Tm;
}

pub const SIGHUP: i32 = 1;
pub const SIGINT: i32 = 2;
pub const SIGWINCH: i32 = 28;
pub const SIGTERM: i32 = 15;
pub const SIGPIPE: i32 = 13;
const SIG_DFL: usize = 0;
const SIGKILL: i32 = 9;
const SIGSTOP: i32 = if cfg!(target_os = "macos") { 17 } else { 19 };
const LAST_SIGNAL: i32 = 31;
const F_SETFD: i32 = 2;
const FD_CLOEXEC: i32 = 1;

static SIGNAL_PIPE_WRITER: AtomicI32 = AtomicI32::new(-1);

extern "C" fn record_signal(number: i32) {
    let byte = number as u8;
    unsafe {
        let saved = *errno_location();
        write(
            SIGNAL_PIPE_WRITER.load(Ordering::SeqCst),
            (&raw const byte).cast(),
            1,
        );
        *errno_location() = saved;
    }
}

pub fn watch_signals(signals: &[i32], on_signal: impl Fn(i32) + Send + 'static) {
    let mut descriptors = [0i32; 2];
    if unsafe { pipe(descriptors.as_mut_ptr()) } == -1 {
        return;
    }
    for descriptor in descriptors {
        unsafe {
            fcntl(descriptor, F_SETFD, FD_CLOEXEC);
        }
    }
    SIGNAL_PIPE_WRITER.store(descriptors[1], Ordering::SeqCst);
    std::thread::spawn(move || {
        let mut byte = 0u8;
        while unsafe { read(descriptors[0], (&raw mut byte).cast(), 1) } == 1 {
            on_signal(byte as i32);
        }
    });
    for number in signals {
        unsafe {
            signal(*number, record_signal as extern "C" fn(i32) as usize);
        }
    }
}

pub fn enable_raw_mode() -> io::Result<()> {
    let mut saved: TerminalSettings = unsafe { std::mem::zeroed() };
    if unsafe { tcgetattr(STDIN, &mut saved) } == -1 {
        return Err(io::Error::last_os_error());
    }
    let mut raw = saved;
    raw.input_flags &= !(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
    raw.output_flags |= ONLCR;
    raw.control_flags |= CS8;
    raw.local_flags &= !(ECHO | ICANON | IEXTEN | ISIG);
    raw.control_characters[VMIN] = 1;
    raw.control_characters[VTIME] = 0;
    if unsafe { tcsetattr(STDIN, TCSADRAIN, &raw) } == -1 {
        return Err(io::Error::last_os_error());
    }
    SAVED_TERMINAL.get_or_init(|| saved);
    Ok(())
}

pub fn restore_terminal() {
    if let Some(saved) = SAVED_TERMINAL.get() {
        let mut blocked = SignalSet { bits: [0; 16] };
        let mut old = SignalSet { bits: [0; 16] };
        blocked.bits[0] = 1 << (SIGTTOU - 1);
        unsafe {
            pthread_sigmask(SIG_BLOCK, &blocked, &mut old);
            tcsetattr(STDIN, TCSADRAIN, saved);
            pthread_sigmask(SIG_SETMASK, &old, std::ptr::null_mut());
        }
    }
}

pub fn read_input(buffer: &mut [u8]) -> io::Result<usize> {
    let mut request = PollRequest {
        descriptor: STDIN,
        events: POLLIN,
        returned: 0,
    };
    unsafe {
        poll(&mut request, 1, -1);
    }
    let count = unsafe { read(STDIN, buffer.as_mut_ptr().cast(), buffer.len()) };
    if count < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(count as usize)
    }
}

pub fn window_size() -> (u16, u16) {
    let mut size = WindowSize {
        rows: 0,
        columns: 0,
        width_pixels: 0,
        height_pixels: 0,
    };
    if unsafe { ioctl(STDOUT, TIOCGWINSZ, &mut size) } == -1 {
        return (0, 0);
    }
    (size.columns, size.rows)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LocalTime {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
}

pub fn kill_process_group(process_group: u32, signal: i32) {
    unsafe {
        killpg(process_group as i32, signal);
    }
}

pub fn spawn_in_new_session(command: &mut Command) {
    unsafe {
        command.pre_exec(|| {
            for number in 1..=LAST_SIGNAL {
                if number != SIGKILL && number != SIGSTOP {
                    signal(number, SIG_DFL);
                }
            }
            if setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
}

pub fn local_time(unix_seconds: i64) -> LocalTime {
    let mut out = Tm {
        seconds: 0,
        minutes: 0,
        hours: 0,
        day_of_month: 0,
        month: 0,
        year_since_1900: 0,
        weekday: 0,
        day_of_year: 0,
        daylight_saving: 0,
        offset_from_utc: 0,
        zone_name: std::ptr::null(),
        padding: [0; 8],
    };
    unsafe {
        localtime_r(&unix_seconds, &mut out);
    }
    LocalTime {
        year: out.year_since_1900 + 1900,
        month: (out.month + 1) as u32,
        day: out.day_of_month as u32,
        hour: out.hours as u32,
        minute: out.minutes as u32,
        second: out.seconds as u32,
    }
}

pub fn os_release() -> String {
    let mut out = Utsname {
        sysname: [0; UTS_FIELD],
        nodename: [0; UTS_FIELD],
        release: [0; UTS_FIELD],
        version: [0; UTS_FIELD],
        machine: [0; UTS_FIELD],
        #[cfg(target_os = "linux")]
        domainname: [0; UTS_FIELD],
    };
    if unsafe { uname(&mut out) } != 0 {
        return String::new();
    }
    let length = out
        .release
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(UTS_FIELD);
    String::from_utf8_lossy(&out.release[..length]).into_owned()
}

#[cfg(target_os = "macos")]
pub fn signal_name(number: i32) -> Option<&'static str> {
    Some(match number {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 => "SIGBUS",
        11 => "SIGSEGV",
        12 => "SIGSYS",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        16 => "SIGURG",
        17 => "SIGSTOP",
        18 => "SIGTSTP",
        19 => "SIGCONT",
        20 => "SIGCHLD",
        21 => "SIGTTIN",
        22 => "SIGTTOU",
        23 => "SIGIO",
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        26 => "SIGVTALRM",
        27 => "SIGPROF",
        28 => "SIGWINCH",
        29 => "SIGINFO",
        30 => "SIGUSR1",
        31 => "SIGUSR2",
        _ => return None,
    })
}

#[cfg(target_os = "linux")]
pub fn signal_name(number: i32) -> Option<&'static str> {
    Some(match number {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 => "SIGBUS",
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 => "SIGUSR1",
        11 => "SIGSEGV",
        12 => "SIGUSR2",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        16 => "SIGSTKFLT",
        17 => "SIGCHLD",
        18 => "SIGCONT",
        19 => "SIGSTOP",
        20 => "SIGTSTP",
        21 => "SIGTTIN",
        22 => "SIGTTOU",
        23 => "SIGURG",
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        26 => "SIGVTALRM",
        27 => "SIGPROF",
        28 => "SIGWINCH",
        29 => "SIGIO",
        30 => "SIGPWR",
        31 => "SIGSYS",
        _ => return None,
    })
}
