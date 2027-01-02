//! What was copied on this PC, and putting something there. `knockpc clip <what>` does one thing and exits, so a big
//! picture never stays in anyone's memory. Libraries are loaded when needed: this is the same program as the gate.
//! get     -> one letter and the content: t text, i PNG, f lines of "size<tab>path" (size - for a folder), n nothing
//! files   <- paths, one on each line; they can then be pasted in any folder
//! image   <- one path to a picture
//! folder  -> where this person's downloads go
use crate::ffi::*;
use std::io::{Read, Write};
use std::ptr::{null, null_mut};

const TEXT: u32 = 13;
const BITMAP: u32 = 2;
const DIB: u32 = 8;
const FILES: u32 = 15;
const TEXT_MOST: usize = 4 << 20;
const IMAGE_MOST: usize = 64 << 20;

fn format(name: &str) -> u32 {
    // Safety: a name that ends with zero.
    unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) }
}
fn has(format: u32) -> bool {
    // Safety: no pointers.
    unsafe { IsClipboardFormatAvailable(format) != 0 }
}
/// Marks what came through KnockPC itself, which is no news to whoever sent it.
fn ours() -> u32 {
    format("KnockPC")
}

pub fn sequence() -> u32 {
    // Safety: no arguments.
    unsafe { GetClipboardSequenceNumber() }
}
/// What kind of thing was just copied, without opening it. Nothing when a password manager asks not to be watched.
pub fn kind() -> &'static str {
    if has(ours()) || ["ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore"].iter().any(|n| has(format(n))) {
        return "";
    }
    kind_of()
}
fn kind_of() -> &'static str {
    if has(FILES) {
        "files"
    } else if has(TEXT) {
        "text"
    } else if has(BITMAP) || has(DIB) || has(format("PNG")) {
        "image"
    } else {
        ""
    }
}

/// Replaces what is on the clipboard by these formats.
pub fn put(list: &[(u32, &[u8])]) -> bool {
    // Safety: each block is sized for its content; the clipboard owns it once set.
    unsafe {
        // A clipboard opened with no window refuses data, so a window that only receives messages owns it.
        let class = wide("STATIC");
        let owner = CreateWindowExW(0, class.as_ptr(), null(), 0, 0, 0, 0, 0, -3, null_mut(), null_mut(), null_mut());
        if owner.is_null() {
            return false;
        }
        let mut done = false;
        for attempt in 0..6 {
            if OpenClipboard(owner) != 0 {
                EmptyClipboard();
                done = true;
                for (format, body) in list.iter().copied().chain([(ours(), &b"1"[..])]) {
                    let block = GlobalAlloc(2, body.len().max(1)); // movable
                    let to = if block.is_null() { null_mut() } else { GlobalLock(block) };
                    let mut set = false;
                    if !to.is_null() {
                        std::ptr::copy_nonoverlapping(body.as_ptr(), to, body.len());
                        GlobalUnlock(block);
                        set = !SetClipboardData(format, block).is_null();
                    }
                    if !set && !block.is_null() {
                        GlobalFree(block);
                    }
                    done &= set;
                }
                CloseClipboard();
                break;
            }
            if attempt < 5 {
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
        }
        DestroyWindow(owner);
        done
    }
}
fn bytes(text: &[u16]) -> Vec<u8> {
    text.iter().chain(&[0]).flat_map(|c| c.to_le_bytes()).collect()
}
pub fn put_text(text: &[u16]) -> bool {
    put(&[(TEXT, &bytes(text))])
}
/// The list Explorer makes when files are copied.
fn drop_list(paths: &[String]) -> Vec<u8> {
    let mut b = vec![20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0];
    for p in paths {
        b.extend(bytes(&p.encode_utf16().collect::<Vec<_>>()));
    }
    b.extend([0, 0]);
    b
}
fn read_drop_list(b: &[u8]) -> Vec<String> {
    if b.len() < 20 || b[16] == 0 {
        return vec![]; // the form of Windows 95
    }
    let from = u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize;
    let text: Vec<u16> = b.get(from..).unwrap_or(&[]).chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    text.split(|c| *c == 0).take_while(|p| !p.is_empty()).map(String::from_utf16_lossy).collect()
}

/// A copy of one format. The clipboard must be open.
unsafe fn take(format: u32, most: usize) -> Option<Vec<u8>> {
    let block = GetClipboardData(format);
    if block.is_null() {
        return None;
    }
    let from = GlobalLock(block);
    if from.is_null() {
        return None;
    }
    let n = GlobalSize(block);
    let all = (n <= most).then(|| std::slice::from_raw_parts(from, n).to_vec());
    GlobalUnlock(block);
    all
}
pub fn get() -> (u8, Vec<u8>) {
    // Safety: what is taken is copied before the clipboard is closed.
    unsafe {
        for attempt in 0..10 {
            if OpenClipboard(null_mut()) != 0 {
                break;
            }
            if attempt == 9 {
                return (b'n', vec![]);
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let got = match kind_of() {
            "files" => take(FILES, TEXT_MOST).map(|b| (b'f', list(&read_drop_list(&b)).into_bytes())),
            "text" => take(TEXT, TEXT_MOST * 2).map(|b| {
                let text: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|c| *c != 0).collect();
                (b't', String::from_utf16_lossy(&text).into_bytes())
            }),
            "image" => take(format("PNG"), IMAGE_MOST).or_else(|| png(GetClipboardData(BITMAP))).map(|b| (b'i', b)),
            _ => None,
        };
        CloseClipboard();
        got.unwrap_or((b'n', vec![]))
    }
}
fn list(paths: &[String]) -> String {
    let size = |p: &String| std::fs::metadata(p).ok().filter(|m| m.is_file()).map_or("-".into(), |m| m.len().to_string());
    paths.iter().map(|p| format!("{}\t{p}\n", size(p))).collect()
}

/// A function of a library that is only loaded now.
macro_rules! from {
    ($lib:expr, $name:literal, fn($($a:ty),*) -> $r:ty) => {{
        let f = GetProcAddress($lib, concat!($name, "\0").as_ptr());
        if f.is_null() { return None; }
        std::mem::transmute::<Handle, unsafe extern "system" fn($($a),*) -> $r>(f)
    }};
}
pub(crate) use from;
pub(crate) fn library(name: &str) -> Option<Handle> {
    // Safety: a name that ends with zero; only looked for among the system's own.
    let lib = unsafe { LoadLibraryExW(wide(name).as_ptr(), null_mut(), 0x800) };
    (!lib.is_null()).then_some(lib)
}
/// Windows' own picture library, started.
unsafe fn pictures() -> Option<Handle> {
    let lib = library("gdiplus.dll")?;
    let start = from!(lib, "GdiplusStartup", fn(*mut usize, *const [usize; 3], *mut usize) -> i32);
    let mut token = 0;
    (start(&mut token, &[1, 0, 0], null_mut()) == 0).then_some(lib)
}
unsafe fn png(bitmap: Handle) -> Option<Vec<u8>> {
    if bitmap.is_null() {
        return None;
    }
    let (g, ole) = (pictures()?, library("ole32.dll")?);
    let (mut image, mut stream, mut block) = (null_mut(), null_mut(), null_mut());
    if from!(g, "GdipCreateBitmapFromHBITMAP", fn(Handle, Handle, *mut Handle) -> i32)(bitmap, null_mut(), &mut image) != 0 {
        return None;
    }
    if from!(ole, "CreateStreamOnHGlobal", fn(Handle, i32, *mut Handle) -> i32)(null_mut(), 1, &mut stream) != 0 {
        return None;
    }
    // {557CF406-1A04-11D3-9A73-0000F81EF32E}
    let kind = GUID(0x557cf406, 0x1a04, 0x11d3, [0x9a, 0x73, 0, 0, 0xf8, 0x1e, 0xf3, 0x2e]);
    if from!(g, "GdipSaveImageToStream", fn(Handle, Handle, *const GUID, Handle) -> i32)(image, stream, &kind, null_mut()) != 0 {
        return None;
    }
    if from!(ole, "GetHGlobalFromStream", fn(Handle, *mut Handle) -> i32)(stream, &mut block) != 0 {
        return None;
    }
    let from = GlobalLock(block);
    (!from.is_null()).then(|| std::slice::from_raw_parts(from, GlobalSize(block)).to_vec()).filter(|b| b.len() <= IMAGE_MOST).map(whole_png)
}
/// The memory of a stream is larger than what was written; a PNG says itself where it ends.
fn whole_png(mut b: Vec<u8>) -> Vec<u8> {
    let mut at = 8;
    while let Some(h) = b.get(at..at + 8) {
        let (n, end) = (u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as usize, &h[4..] == b"IEND");
        at += 12 + n;
        if end {
            b.truncate(at);
            break;
        }
    }
    b
}
/// The picture as every program takes it, 24 bits and no compression, and the PNG itself for those that know it.
pub fn put_image(path: &str) -> Option<()> {
    // Safety: the sizes asked for are those of the buffers.
    unsafe {
        let g = pictures()?;
        let (mut image, mut bitmap) = (null_mut(), null_mut());
        if from!(g, "GdipCreateBitmapFromFile", fn(*const u16, *mut Handle) -> i32)(wide(path).as_ptr(), &mut image) != 0 {
            return None;
        }
        let (mut w, mut h) = (0u32, 0u32);
        from!(g, "GdipGetImageWidth", fn(Handle, *mut u32) -> i32)(image, &mut w);
        from!(g, "GdipGetImageHeight", fn(Handle, *mut u32) -> i32)(image, &mut h);
        let row = (w as usize * 3).div_ceil(4) * 4;
        if w == 0 || h == 0 || w > 30_000 || h > 30_000 || row * h as usize > 256 << 20 {
            return None;
        }
        if from!(g, "GdipCreateHBITMAPFromBitmap", fn(Handle, *mut Handle, u32) -> i32)(image, &mut bitmap, 0xffff_ffff) != 0 {
            return None;
        }
        from!(g, "GdipDisposeImage", fn(Handle) -> i32)(image); // lets go of the file
        let mut dib = vec![0u8; 40 + row * h as usize];
        for (at, v) in [(0, 40), (4, w), (8, h), (12, 1 | 24 << 16), (20, (row * h as usize) as u32)] {
            dib[at..at + 4].copy_from_slice(&v.to_le_bytes());
        }
        let (head, rest) = dib.split_at_mut(40);
        let mut info = [0u8; 40 + 1024]; // room for colours it does not use
        info[..40].copy_from_slice(head);
        let dc = GetDC(null_mut());
        let lines = GetDIBits(dc, bitmap, 0, h, rest.as_mut_ptr(), info.as_mut_ptr(), 0);
        ReleaseDC(null_mut(), dc);
        if lines != h as i32 {
            return None;
        }
        let file = std::fs::read(path).ok()?;
        let (png, mut all) = (format("PNG"), vec![(DIB, &dib[..])]);
        if file.starts_with(b"\x89PNG") {
            all.push((png, &file));
        }
        put(&all).then_some(())
    }
}
fn folder() -> Option<String> {
    // {374DE290-123F-4565-9164-39C4925E467B}
    let id = GUID(0x374de290, 0x123f, 0x4565, [0x91, 0x64, 0x39, 0xc4, 0x92, 0x5e, 0x46, 0x7b]);
    // Safety: on success the path ends with zero. It goes with this process.
    unsafe {
        let mut path: *mut u16 = null_mut();
        if from!(library("shell32.dll")?, "SHGetKnownFolderPath", fn(*const GUID, u32, Handle, *mut *mut u16) -> i32)(&id, 0, null_mut(), &mut path) != 0 {
            return None;
        }
        let n = (0..).take_while(|&i| *path.add(i) != 0).count();
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(path, n)))
    }
}

pub fn run(what: &str) -> bool {
    // Another program that does not hand out what it copied must not hold us.
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(8));
        std::process::exit(2);
    });
    let given = || {
        let mut text = String::new();
        let _ = std::io::stdin().take(TEXT_MOST as u64).read_to_string(&mut text);
        text.lines().map(String::from).filter(|l| !l.is_empty()).collect::<Vec<_>>()
    };
    let say = |parts: &[&[u8]]| {
        let mut out = std::io::stdout().lock();
        parts.iter().all(|p| out.write_all(p).is_ok()) && out.flush().is_ok()
    };
    match what {
        "get" => {
            let (kind, body) = get();
            say(&[&[kind], &body])
        }
        "files" => put(&[(FILES, &drop_list(&given())), (format("Preferred DropEffect"), &[1, 0, 0, 0])]),
        "image" => given().first().is_some_and(|p| put_image(p).is_some()),
        "folder" => folder().is_some_and(|f| say(&[f.as_bytes()])),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A clipboard of our own: each window station has one, so the person's is never touched.
    fn apart() {
        // Safety: the station and desktop stay open until the process ends.
        unsafe {
            let station = CreateWindowStationW(null(), 0, 0x37f, null());
            assert!(!station.is_null() && SetProcessWindowStation(station) != 0);
            let desktop = CreateDesktopW(wide("d").as_ptr(), null(), null(), 0, 0x1ff, null());
            assert!(!desktop.is_null() && SetThreadDesktop(desktop) != 0);
            OpenClipboard(null_mut()); // the station may be there from a moment ago
            EmptyClipboard();
            CloseClipboard();
        }
    }

    #[test]
    fn there_and_back() {
        apart();
        assert_eq!((kind(), get().0), ("", b'n'));
        let before = sequence();
        assert!(put_text(&"한글 😀\r\ntext".encode_utf16().collect::<Vec<_>>()));
        assert!(sequence() != before);
        assert_eq!(get(), (b't', "한글 😀\r\ntext".as_bytes().to_vec()));
        assert_eq!((kind(), kind_of()), ("", "text"), "ours is no news");

        let dir = std::env::temp_dir().join(format!("knock 클립 {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (file, gone) = (dir.join("보고서 1.txt"), dir.join("none"));
        std::fs::write(&file, "12345").unwrap();
        let paths = [&file, &dir, &gone].map(|p| p.to_string_lossy().into_owned());
        assert!(put(&[(FILES, &drop_list(&paths))]));
        assert_eq!(get(), (b'f', format!("5\t{}\n-\t{}\n-\t{}\n", paths[0], paths[1], paths[2]).into_bytes()));

        // A picture as other programs leave it, three by two, comes out as a PNG; that goes back in.
        let mut dib = [&40u32.to_le_bytes()[..], &3u32.to_le_bytes(), &2u32.to_le_bytes(), &(1u32 | 24 << 16).to_le_bytes(), &[0; 24]].concat();
        dib.extend([0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0].repeat(2));
        assert!(put(&[(DIB, &dib)]));
        let (kind, png) = get();
        assert_eq!((kind, &png[1..4], &png[16..24], &png[png.len() - 8..png.len() - 4]), (b'i', &b"PNG"[..], &[0, 0, 0, 3, 0, 0, 0, 2][..], &b"IEND"[..]));
        let pic = dir.join("그림.png");
        std::fs::write(&pic, &png).unwrap();
        put_image(&pic.to_string_lossy()).unwrap();
        assert!(has(DIB) && has(BITMAP));
        assert_eq!(get(), (b'i', png));
        // Safety: read at once.
        let back = unsafe {
            OpenClipboard(null_mut());
            let b = take(DIB, 1 << 20).unwrap();
            CloseClipboard();
            b
        };
        assert_eq!(back[40..64], dib[40..64]);
        assert!(put_image(&file.to_string_lossy()).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn downloads() {
        assert!(std::path::Path::new(&folder().unwrap()).is_absolute());
    }
}
