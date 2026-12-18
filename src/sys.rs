use std::io;
use std::os::unix::process::CommandExt;
use std::process::Command;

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

unsafe extern "C" {
    fn uname(out: *mut Utsname) -> i32;
    fn killpg(process_group: i32, signal: i32) -> i32;
    fn setsid() -> i32;
    fn localtime_r(seconds: *const i64, out: *mut Tm) -> *mut Tm;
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
