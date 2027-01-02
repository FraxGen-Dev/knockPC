//! What differs between operating systems. See docs/platform.md.
use std::{io, path::{Path, PathBuf}, process::{Child, Command, Stdio}};

fn quiet(c: &mut Command) -> &mut Command {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(c, 0x0800_0000); // no window
    c
}
/// What a system tool printed, or nothing when it failed.
pub fn ask(tool: &str, args: &[&str]) -> String { quiet(&mut Command::new(tool)).args(args).stdin(Stdio::null()).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default() }

/// One process for each viewer: what it used goes back to the system when the viewer leaves.
pub fn helper(watching: bool) -> io::Result<Child> {
    #[cfg(feature = "testing")]
    if let Ok(line) = std::env::var("KNOCKPC_TEST_HELPER") { let mut p = line.split('|'); return Command::new(p.next().unwrap_or("")).args(p).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn(); }
    let _ = watching;
    quiet(Command::new(std::env::current_exe()?).arg("screen")).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()
}

/// A short errand on the clipboard, or nothing when it failed. See clip.rs.
pub fn clip(what: &str, given: &str) -> Option<Vec<u8>> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut c = part("KNOCKPC_TEST_CLIP", "clip").ok()?.arg(what).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    std::io::Write::write_all(&mut c.stdin.take()?, given.as_bytes()).ok()?;
    c.wait_with_output().ok().filter(|o| o.status.success()).map(|o| o.stdout)
}
pub fn sound() -> io::Result<Child> { part("KNOCKPC_TEST_SOUND", "sound")?.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() }
/// This program in another role; the tests put a stand-in there.
fn part(_test: &str, role: &str) -> io::Result<Command> {
    #[cfg(feature = "testing")]
    if let Ok(line) = std::env::var(_test) { let mut p = line.split('|'); let mut c = Command::new(p.next().unwrap_or("")); c.args(p); return Ok(c); }
    let mut c = Command::new(std::env::current_exe()?);
    quiet(&mut c).arg(role);
    Ok(c)
}
/// Where this person's downloads go.
pub fn downloads() -> Option<PathBuf> {
    #[cfg(feature = "testing")]
    if let Some(d) = std::env::var_os("KNOCKPC_TEST_FOLDER") { return Some(d.into()); }
    String::from_utf8(clip("folder", "")?).ok().map(PathBuf::from).filter(|p| p.is_absolute())
}

/// cloudflared as a child that cannot outlive us for long: it is told to stop, and its output pipe closes.
pub fn cloudflared() -> Option<PathBuf> {
    // Looked up in PATH here, because Windows would also accept one lying in the current folder.
    let name = if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    places().into_iter().chain(std::env::split_paths(&path).map(|p| p.join(name))).find(|p| p.is_absolute() && p.is_file())
}
pub fn spawn_tunnel(target: &str, dir: &Path) -> io::Result<Child> {
    let mut c = Command::new(cloudflared().ok_or(io::ErrorKind::NotFound)?);
    c.arg("tunnel");
    // Someone's own named-tunnel settings would stop a quick tunnel from starting.
    let home = PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default());
    if ["yml", "yaml"].iter().any(|e| home.join(format!(".cloudflared/config.{e}")).exists()) { let empty = dir.join("cloudflared.yml"); std::fs::write(&empty, "")?; c.arg("--config").arg(empty); }
    quiet(c.args(["--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", target])).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn()
}

#[cfg(windows)]
mod here {
    use super::*;
    use windows_sys::Win32::{Foundation::{FILETIME, SYSTEMTIME}, System::{Power::*, Services::*, Time::*}};
    pub const NAME: &str = "windows";
    pub const REMOTE_DESKTOP: bool = true;
    pub const SHARES: bool = true; // copies, files and sound
    /// Windows then warns before running it, as with anything downloaded.
    pub fn from_outside(path: &Path) { let mut p = path.as_os_str().to_owned(); p.push(":Zone.Identifier"); let _ = std::fs::write(p, "[ZoneTransfer]\r\nZoneId=3\r\n"); }
    pub fn open_folder(path: &Path) { let _ = Command::new(format!("{}\\explorer.exe", std::env::var("SystemRoot").unwrap_or("C:\\Windows".into()))).arg(path).spawn(); }
    /// Free bytes where this folder is.
    pub fn room(path: &Path) -> Option<u64> {
        let wide: Vec<u16> = std::os::windows::ffi::OsStrExt::encode_wide(path.as_os_str()).chain([0]).collect();
        let mut n = 0;
        // Safety: a path that ends with zero, and one number to fill.
        (unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut n, std::ptr::null_mut(), std::ptr::null_mut()) } != 0).then_some(n)
    }
    fn tool(name: &str) -> String { format!("{}\\System32\\{name}", std::env::var("SystemRoot").unwrap_or("C:\\Windows".into())) }
    pub fn user() -> String { std::env::var("USERNAME").unwrap_or_default() }
    pub fn places() -> Vec<PathBuf> { ["C:/Program Files (x86)/cloudflared/cloudflared.exe", "C:/Program Files/cloudflared/cloudflared.exe"].iter().map(PathBuf::from).chain(std::env::var("LOCALAPPDATA").map(|l| PathBuf::from(l).join("Microsoft/WinGet/Links/cloudflared.exe"))).collect() }
    /// Through another program: the browser's own launching code would stay in our memory.
    pub fn browse(url: &str) { let _ = quiet(Command::new(tool("rundll32.exe")).args(["url.dll,FileProtocolHandler", url])).spawn(); }
    /// Holds for the thread that says it, so only the clock thread calls this. Only while plugged in: on battery the PC keeps its own habits.
    pub fn awake(want: bool) {
        let mut p = SYSTEM_POWER_STATUS::default();
        unsafe { let on = want && GetSystemPowerStatus(&mut p) != 0 && p.ACLineStatus == 1; SetThreadExecutionState(if on { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS }); }
    }
    pub fn remote_desktop_runs() -> bool {
        let name: Vec<u16> = "TermService\0".encode_utf16().collect();
        unsafe {
            let m = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
            if m.is_null() { return false; }
            let s = OpenServiceW(m, name.as_ptr(), SERVICE_QUERY_STATUS);
            let mut st = SERVICE_STATUS::default();
            let ok = !s.is_null() && QueryServiceStatus(s, &mut st) != 0 && st.dwCurrentState == SERVICE_RUNNING;
            if !s.is_null() { CloseServiceHandle(s); }
            CloseServiceHandle(m);
            ok
        }
    }
    /// Windows locks this with a key that stays with this Windows account on this PC: a copy taken elsewhere cannot be opened.
    fn vault(data: &[u8], open: bool) -> Option<Vec<u8>> {
        use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
        let given = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let (none, quiet) = (std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN);
        // Safety: both blobs live through the call, and what Windows hands back is copied before it is freed.
        unsafe {
            let ok = if open { CryptUnprotectData(&given, std::ptr::null_mut(), none as *const _, none as *const _, none as *const _, quiet, &mut out) } else { CryptProtectData(&given, std::ptr::null(), none as *const _, none as *const _, none as *const _, quiet, &mut out) };
            if ok == 0 || out.pbData.is_null() { return None; }
            let text = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            Some(text)
        }
    }
    pub fn seal(data: &[u8]) -> Option<Vec<u8>> { vault(data, false) }
    pub fn unseal(data: &[u8]) -> Option<Vec<u8>> { vault(data, true) }
    #[cfg(test)]
    #[test]
    fn sealed() {
        let a = seal(b"secret words").unwrap();
        assert!(!a.windows(6).any(|w| w == b"secret") && unseal(&a).as_deref() == Some(b"secret words"));
        let mut b = a.clone(); let n = b.len(); b[n - 1] ^= 1;
        assert!(unseal(&b).is_none() && unseal(b"").is_none());
    }
    /// Whether a window on this PC carries this word in its title: then the page showing the PC is open on the PC itself.
    pub fn titled(word: &str) -> bool {
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowExW, GetWindowTextW, IsWindowVisible};
        let (mut w, mut text, none) = (std::ptr::null_mut(), [0u16; 256], std::ptr::null_mut());
        for _ in 0..20_000 { // windows come and go while we look
            w = unsafe { FindWindowExW(none, w, std::ptr::null(), std::ptr::null()) };
            if w.is_null() { return false; }
            if unsafe { IsWindowVisible(w) } == 0 { continue; }
            let n = unsafe { GetWindowTextW(w, text.as_mut_ptr(), 256) };
            if n > 0 && String::from_utf16_lossy(&text[..n as usize]).contains(word) { return true; }
        }
        false
    }
    pub fn local_time(date: &str, time: &str) -> Option<i64> {
        let n = |s: &str| s.split(['-', ':']).map(|x| x.parse::<u16>().ok()).collect::<Option<Vec<_>>>().filter(|v| v.len() == 3);
        let (d, t) = (n(date)?, n(time)?);
        let here = SYSTEMTIME { wYear: d[0], wMonth: d[1], wDay: d[2], wHour: t[0], wMinute: t[1], wSecond: t[2], ..Default::default() };
        let (mut utc, mut f) = (SYSTEMTIME::default(), FILETIME::default());
        let ok = unsafe { TzSpecificLocalTimeToSystemTime(std::ptr::null(), &here, &mut utc) != 0 && SystemTimeToFileTime(&utc, &mut f) != 0 };
        ok.then(|| (((f.dwHighDateTime as i64) << 32 | f.dwLowDateTime as i64) - 116_444_736_000_000_000) / 10_000)
    }
    const SYSTEM: [&str; 9] = ["SY", "BA", "LA", "CO", "OW", "S-1-5-18", "S-1-5-32-544", "S-1-3-0", "S-1-3-4"];
    /// Accounts let in by a Windows permission text, other than the owner and the system itself.
    pub fn strangers(sddl: &str, me: &str) -> Vec<String> {
        let list = sddl.find("D:").map_or("", |i| &sddl[i..]);
        list.split('(').skip(1).filter_map(|r| { let p: Vec<&str> = r.split(')').next()?.split(';').collect(); (p.len() > 5 && p[0] == "A" && p[5] != me && !SYSTEM.contains(&p[5])).then(|| p[5].to_string()) }).collect()
    }
    /// The folder holds the sign-in secrets and the program itself, so nobody else on this PC may open or change it. "fine", "closed" or "open".
    pub fn close_folder(dir: &Path, scratch: &Path) -> &'static str {
        let (icacls, path) = (tool("icacls.exe"), dir.to_string_lossy().trim_end_matches(['\\', '/']).to_string());
        let said = ask(&tool("whoami.exe"), &["/user", "/fo", "csv", "/nh"]);
        let Some(me) = said.find("S-1-").map(|i| said[i..].chars().take_while(|c| c.is_ascii_digit() || "S-".contains(*c)).collect::<String>()) else { return "open" };
        let others = || -> Option<Vec<String>> {
            ask(&icacls, &[&path, "/save", &scratch.to_string_lossy()]);
            let b = std::fs::read(scratch).ok()?;
            let _ = std::fs::remove_file(scratch);
            let text = String::from_utf16_lossy(&b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>());
            text.contains("D:").then(|| strangers(&text, &me))
        };
        match others() { None => return "open", Some(f) if f.is_empty() => return "fine", _ => {} }
        ask(&icacls, &[&path, "/inheritance:r", "/grant:r", &format!("*{me}:(OI)(CI)F"), "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"]);
        for sid in others().unwrap_or_default() {
            let full = match sid.as_str() { "BU" => "S-1-5-32-545", "AU" => "S-1-5-11", "WD" => "S-1-1-0", "IU" => "S-1-5-4", "BG" => "S-1-5-32-546", s => s }.to_string();
            ask(&icacls, &[&path, "/remove:g", &format!("*{full}")]);
        }
        if others().is_some_and(|o| o.is_empty()) { "closed" } else { "open" }
    }
    #[cfg(test)]
    #[test]
    fn who_else() {
        assert_eq!(strangers("x D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1)(A;;0x1200a9;;;BU)(D;;FA;;;WD)", "S-1-5-21-1"), ["BU"]);
        assert_eq!(local_time("2026-12-31", "x"), None);
        assert!(local_time("2026-12-31", "10:00:00").unwrap() > 1_798_000_000_000);
    }
}
#[cfg(unix)]
mod here {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    pub const NAME: &str = if cfg!(target_os = "macos") { "mac" } else { "linux" };
    pub const REMOTE_DESKTOP: bool = false;
    pub const SHARES: bool = false;
    pub fn from_outside(_: &Path) {}
    pub fn open_folder(_: &Path) {}
    pub fn room(_: &Path) -> Option<u64> { None }
    pub fn user() -> String { std::env::var("USER").unwrap_or_default() }
    pub fn places() -> Vec<PathBuf> { ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"].iter().map(PathBuf::from).collect() }
    pub fn browse(url: &str) { println!("KnockPC owner page: {url}"); }
    pub fn awake(_want: bool) {}
    pub fn remote_desktop_runs() -> bool { false }
    pub fn titled(_: &str) -> bool { false }
    pub fn seal(data: &[u8]) -> Option<Vec<u8>> { Some(data.to_vec()) }
    pub fn unseal(data: &[u8]) -> Option<Vec<u8>> { Some(data.to_vec()) }
    pub fn local_time(_: &str, _: &str) -> Option<i64> { None }
    pub fn close_folder(dir: &Path, _: &Path) -> &'static str {
        let Ok(m) = std::fs::metadata(dir) else { return "open" };
        if m.mode() & 0o077 == 0 { return "fine"; }
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        if std::fs::metadata(dir).is_ok_and(|m| m.mode() & 0o077 == 0) { "closed" } else { "open" } // some file systems ignore it
    }
}
pub use here::*;
