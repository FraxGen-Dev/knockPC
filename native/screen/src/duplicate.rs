//! DXGI Desktop Duplication: Windows says when the screen changed and where, and only those parts are copied
//! off the graphics card. Whenever it cannot be had, `open` returns None or `next` returns false, and the
//! caller copies the screen the old way.
use crate::cells::Rect;
use crate::ffi::{system_proc, Handle, RECT};
use std::ffi::c_void;
use std::ptr::{null, null_mut};

#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);
const IDXGI_FACTORY1: Guid = Guid(0x770a_ae78, 0xf26f, 0x4dba, [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87]);
const IDXGI_OUTPUT1: Guid = Guid(0x00cd_dea8, 0x939b, 0x4b83, [0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc]);
const ID3D11_TEXTURE2D: Guid = Guid(0x6f15_aaf2, 0xd208, 0x4e89, [0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c]);
const WAIT_TIMEOUT: i32 = 0x887A_0027_u32 as i32;

#[repr(C)]
struct OutputDesc {
    name: [u16; 32],
    place: RECT,
    attached: i32,
    rotation: u32,
    monitor: Handle,
}
#[repr(C)]
#[derive(Default)]
struct DuplicationDesc {
    w: u32,
    h: u32,
    hz: u32,
    per: u32,
    format: u32,
    order: u32,
    scaling: u32,
    rotation: u32,
    in_memory: i32,
}
#[repr(C)]
#[derive(Default)]
struct FrameInfo {
    presented: i64,
    pointer_at: i64,
    frames: u32,
    coalesced: i32,
    masked: i32,
    pointer_x: i32,
    pointer_y: i32,
    pointer_seen: i32,
    metadata: u32,
    shape: u32,
}
#[repr(C)]
struct TextureDesc {
    w: u32,
    h: u32,
    mips: u32,
    array: u32,
    format: u32,
    samples: u32,
    quality: u32,
    usage: u32,
    bind: u32,
    cpu: u32,
    misc: u32,
}
#[repr(C)]
struct Box3 {
    l: u32,
    t: u32,
    front: u32,
    r: u32,
    b: u32,
    back: u32,
}
#[repr(C)]
struct Mapped {
    data: *const u8,
    pitch: u32,
    depth: u32,
}

/// A COM object we own one reference to.
struct Com(Handle);

impl Com {
    /// The method at `slot` of the object's table. Safety: F must be that method's signature.
    unsafe fn method<F: Copy>(&self, slot: usize) -> F {
        let table = *(self.0 as *const *const *const c_void);
        std::mem::transmute_copy(&*table.add(slot))
    }
    /// Takes over what a call wrote into an out pointer.
    fn made(result: i32, object: Handle) -> Option<Com> {
        // `then`, not `then_some`: a Com made for a failed call would release nothing.
        (result >= 0 && !object.is_null()).then(|| Com(object))
    }
    fn query(&self, id: &Guid) -> Option<Com> {
        let mut out = null_mut();
        // Safety: slot 0 is QueryInterface.
        let r = unsafe { self.method::<unsafe extern "system" fn(Handle, *const Guid, *mut Handle) -> i32>(0)(self.0, id, &mut out) };
        Com::made(r, out)
    }
    /// EnumAdapters1, EnumOutputs, and GetDuplicate-like calls taking an index.
    fn at(&self, slot: usize, index: u32) -> Option<Com> {
        let mut out = null_mut();
        // Safety: callers pass a slot of that shape.
        let r = unsafe { self.method::<unsafe extern "system" fn(Handle, u32, *mut Handle) -> i32>(slot)(self.0, index, &mut out) };
        Com::made(r, out)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        // Safety: slot 2 is Release, and this is our own reference.
        unsafe { self.method::<unsafe extern "system" fn(Handle) -> u32>(2)(self.0) };
    }
}

type Acquire = unsafe extern "system" fn(Handle, u32, *mut FrameInfo, *mut Handle) -> i32;
type Rects = unsafe extern "system" fn(Handle, u32, *mut i32, *mut u32) -> i32;

pub struct Duplicate {
    // Dropped in this order.
    staging: Com,
    duplication: Com,
    context: Com,
    _device: Com,
    metadata: Vec<i32>,
    w: i32,
    h: i32,
    held: bool,
    /// The staging picture holds the whole screen.
    pub whole: bool,
}

impl Duplicate {
    pub fn open(area: RECT) -> Result<Duplicate, &'static str> {
        type Factory = unsafe extern "system" fn(*const Guid, *mut Handle) -> i32;
        // Safety: the signature is CreateDXGIFactory1's.
        let create: Factory = unsafe { std::mem::transmute(system_proc("dxgi.dll", b"CreateDXGIFactory1\0").ok_or("no dxgi")?) };
        let mut raw = null_mut();
        let r = unsafe { create(&IDXGI_FACTORY1, &mut raw) };
        let factory = Com::made(r, raw).ok_or("no factory")?;
        // A Remote Desktop session is not refused by name: some have outputs to duplicate.
        for adapter in (0..).map_while(|i| factory.at(12, i)) {
            for output in (0..).map_while(|j| adapter.at(7, j)) {
                // Safety: plain data, filled by GetDesc (slot 7).
                let mut d: OutputDesc = unsafe { std::mem::zeroed() };
                if unsafe { output.method::<unsafe extern "system" fn(Handle, *mut OutputDesc) -> i32>(7)(output.0, &mut d) } < 0 {
                    return Err("no output description");
                }
                if d.attached == 0 || d.place != area {
                    continue;
                }
                if d.rotation > 1 {
                    return Err("turned screen"); // it arrives unturned: leave it to BitBlt
                }
                return Self::start(&adapter, &output, area.r - area.l, area.b - area.t);
            }
        }
        Err("no such output")
    }

    fn start(adapter: &Com, output: &Com, w: i32, h: i32) -> Result<Duplicate, &'static str> {
        type Device = unsafe extern "system" fn(Handle, u32, Handle, u32, *const u32, u32, u32, *mut Handle, *mut u32, *mut Handle) -> i32;
        // Safety: signatures as documented for each call below.
        unsafe {
            let create: Device = std::mem::transmute(system_proc("d3d11.dll", b"D3D11CreateDevice\0").ok_or("no d3d11")?);
            let (mut device, mut context, mut level) = (null_mut(), null_mut(), 0);
            // The device must be on the adapter that owns the screen. Single threaded, and no driver worker threads.
            let r = create(adapter.0, 0, null_mut(), 0x1 | 0x8, null(), 0, 7, &mut device, &mut level, &mut context);
            let device = Com::made(r, device).ok_or("no device")?;
            let context = Com::made(r, context).ok_or("no context")?;
            let output1 = output.query(&IDXGI_OUTPUT1).ok_or("no IDXGIOutput1")?;
            let mut raw = null_mut();
            let r = output1.method::<unsafe extern "system" fn(Handle, Handle, *mut Handle) -> i32>(22)(output1.0, device.0, &mut raw);
            let duplication = Com::made(r, raw).ok_or_else(|| {
                if std::env::var_os("KNOCK_SCREEN_DEBUG").is_some() {
                    eprintln!("DuplicateOutput: {r:#010x}");
                }
                "DuplicateOutput refused"
            })?;
            let mut mode = DuplicationDesc::default();
            duplication.method::<unsafe extern "system" fn(Handle, *mut DuplicationDesc)>(7)(duplication.0, &mut mode);
            if mode.w as i32 != w || mode.h as i32 != h || mode.rotation > 1 {
                return Err("the screen is not what it says");
            }
            // BGRA, staging, readable by the processor.
            let t = TextureDesc { w: mode.w, h: mode.h, mips: 1, array: 1, format: 87, samples: 1, quality: 0, usage: 3, bind: 0, cpu: 0x20000, misc: 0 };
            let mut raw = null_mut();
            let r = device.method::<unsafe extern "system" fn(Handle, *const TextureDesc, *const c_void, *mut Handle) -> i32>(5)(device.0, &t, null(), &mut raw);
            let staging = Com::made(r, raw).ok_or("no staging texture")?;
            Ok(Duplicate { staging, duplication, context, _device: device, metadata: Vec::new(), w, h, held: false, whole: false })
        }
    }

    fn release_frame(&mut self) -> bool {
        self.held = false;
        // Safety: slot 14 is ReleaseFrame.
        unsafe { self.duplication.method::<unsafe extern "system" fn(Handle) -> i32>(14)(self.duplication.0) >= 0 }
    }

    /// Waits up to `ms` for news. False: the duplication is gone and must be opened again.
    /// `changed` gets the places copied into the staging picture; none when only the pointer moved.
    pub fn next(&mut self, ms: u32, changed: &mut Vec<Rect>) -> bool {
        changed.clear();
        // Released only now: while a frame is held Windows just gathers up what changes.
        if self.held && !self.release_frame() {
            return false;
        }
        let mut info = FrameInfo::default();
        let mut resource = null_mut();
        // Safety: slot 8 is AcquireNextFrame.
        let result = unsafe { self.duplication.method::<Acquire>(8)(self.duplication.0, ms, &mut info, &mut resource) };
        if result == WAIT_TIMEOUT {
            return true; // nothing happened
        }
        if result < 0 {
            return false;
        }
        self.held = true;
        let resource = Com::made(result, resource);
        if info.presented == 0 {
            return true;
        }
        let Some(texture) = resource.as_ref().and_then(|r| r.query(&ID3D11_TEXTURE2D)) else { return false };
        if !self.whole {
            // Safety: slot 47 is CopyResource; both are textures of the screen's size.
            unsafe { self.context.method::<unsafe extern "system" fn(Handle, Handle, Handle)>(47)(self.context.0, self.staging.0, texture.0) };
            changed.push(Rect { x: 0, y: 0, w: self.w as usize, h: self.h as usize });
            self.whole = true;
            return true;
        }
        if info.metadata > 0 {
            let ints = info.metadata.div_ceil(4) as usize;
            if ints > self.metadata.len() {
                self.metadata.resize(ints * 2, 0);
            }
            // A moved area already shows its final picture here, so its new place is simply another changed one.
            // Slot 10 gives moves (source point, then rectangle), slot 9 changed rectangles.
            for (slot, each, skip) in [(10, 6, 2), (9, 4, 0)] {
                let mut used = 0u32;
                let room = (self.metadata.len() * 4) as u32;
                // Safety: the buffer holds `room` bytes.
                let r = unsafe { self.duplication.method::<Rects>(slot)(self.duplication.0, room, self.metadata.as_mut_ptr(), &mut used) };
                if r < 0 {
                    return false;
                }
                for at in 0..(used as usize / 4).min(self.metadata.len()) / each {
                    let v = &self.metadata[at * each + skip..];
                    let (l, t, r, b) = (v[0].max(0), v[1].max(0), v[2].min(self.w), v[3].min(self.h));
                    if r <= l || b <= t {
                        continue;
                    }
                    let part = Box3 { l: l as u32, t: t as u32, front: 0, r: r as u32, b: b as u32, back: 1 };
                    // Safety: slot 46 is CopySubresourceRegion; the box lies inside both textures.
                    unsafe {
                        type Copy = unsafe extern "system" fn(Handle, Handle, u32, u32, u32, u32, Handle, u32, *const Box3);
                        self.context.method::<Copy>(46)(self.context.0, self.staging.0, 0, part.l, part.t, 0, texture.0, 0, &part);
                    }
                    changed.push(Rect { x: l as usize, y: t as usize, w: (r - l) as usize, h: (b - t) as usize });
                }
            }
        }
        true
    }

    /// The staging picture in memory: where it starts and the bytes in a row. Call `unmap` when done.
    pub fn map(&mut self) -> Option<(*const u8, usize)> {
        let mut m = Mapped { data: null(), pitch: 0, depth: 0 };
        type Map = unsafe extern "system" fn(Handle, Handle, u32, u32, u32, *mut Mapped) -> i32;
        // Safety: slot 14 is Map, for reading.
        let r = unsafe { self.context.method::<Map>(14)(self.context.0, self.staging.0, 0, 1, 0, &mut m) };
        (r >= 0 && !m.data.is_null()).then_some((m.data, m.pitch as usize))
    }

    pub fn unmap(&mut self) {
        // Safety: slot 15 is Unmap.
        unsafe { self.context.method::<unsafe extern "system" fn(Handle, Handle, u32)>(15)(self.context.0, self.staging.0, 0) };
    }
}

impl Drop for Duplicate {
    fn drop(&mut self) {
        if self.held {
            self.release_frame();
        }
    }
}
