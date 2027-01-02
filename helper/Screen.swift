// Shows the current desktop and applies input on macOS 13+. Talks to node over stdin/stdout only; no network, no files.
// out: [u32 length][type 1: picture | type 2: JSON status]   in: one short command per line (docs/platform.md)
// Modes: (none) the helper | ask: request the two permissions | --selftest | fake: the protocol with a made-up screen
import AppKit
import ApplicationServices
import Carbon
import CoreMedia
import CoreVideo
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import ImageIO
import ScreenCaptureKit

let tile = 128
let longestSide = 2560 // Retina pictures are scaled down to this, to keep the traffic small
var fake = false // a made-up screen, and input is only reported
let desk = Desk()

// MARK: - conversions (no system calls, checked by --selftest)

// PC set 1 scancode -> macOS virtual key code. A PC keyboard plugged into a Mac behaves the same way:
// Ctrl is Control, Alt is Option, Win is Command.
let keyMap: [Int: CGKeyCode] = [
    0x01: 53,
    0x02: 18, 0x03: 19, 0x04: 20, 0x05: 21, 0x06: 23, 0x07: 22, 0x08: 26, 0x09: 28, 0x0a: 25, 0x0b: 29,
    0x0c: 27, 0x0d: 24, 0x0e: 51, 0x0f: 48,
    0x10: 12, 0x11: 13, 0x12: 14, 0x13: 15, 0x14: 17, 0x15: 16, 0x16: 32, 0x17: 34, 0x18: 31, 0x19: 35,
    0x1a: 33, 0x1b: 30, 0x1c: 36, 0x1d: 59,
    0x1e: 0, 0x1f: 1, 0x20: 2, 0x21: 3, 0x22: 5, 0x23: 4, 0x24: 38, 0x25: 40, 0x26: 37,
    0x27: 41, 0x28: 39, 0x29: 50, 0x2a: 56, 0x2b: 42,
    0x2c: 6, 0x2d: 7, 0x2e: 8, 0x2f: 9, 0x30: 11, 0x31: 45, 0x32: 46,
    0x33: 43, 0x34: 47, 0x35: 44, 0x36: 60, 0x37: 67, 0x38: 58, 0x39: 49, 0x3a: 57,
    0x3b: 122, 0x3c: 120, 0x3d: 99, 0x3e: 118, 0x3f: 96, 0x40: 97, 0x41: 98, 0x42: 100, 0x43: 101, 0x44: 109,
    0x45: 71, // Num Lock sits where the Mac has Clear
    0x47: 89, 0x48: 91, 0x49: 92, 0x4a: 78, 0x4b: 86, 0x4c: 87, 0x4d: 88, 0x4e: 69,
    0x4f: 83, 0x50: 84, 0x51: 85, 0x52: 82, 0x53: 65,
    0x56: 10, 0x57: 103, 0x58: 111,
    0x73: 94, 0x7d: 93, 0x70: 104, 0x7b: 102, // Japanese Ro, Yen, Kana and Nonconvert (Eisu)
    0xe01c: 76, 0xe01d: 62, 0xe035: 75, 0xe038: 61,
    0xe047: 115, 0xe048: 126, 0xe049: 116, 0xe04b: 123, 0xe04d: 124, 0xe04f: 119, 0xe050: 125, 0xe051: 121,
    0xe052: 114, 0xe053: 117, 0xe05b: 55, 0xe05c: 54, 0xe05d: 110,
]

let arrowKeys: Set<CGKeyCode> = [123, 124, 125, 126]
let functionKeys: Set<CGKeyCode> = [96, 97, 98, 99, 100, 101, 103, 109, 111, 114, 115, 116, 117, 118, 119, 120, 121, 122]

func modifierFlag(_ key: CGKeyCode) -> CGEventFlags? {
    switch key {
    case 56, 60: return .maskShift
    case 59, 62: return .maskControl
    case 58, 61: return .maskAlternate
    case 55, 54: return .maskCommand
    default: return nil
    }
}

/// True when the input source is a Korean, Japanese or Chinese method that is not in its Latin mode.
func methodIsOn(language: String, id: String) -> Bool {
    let cjk = language.hasPrefix("ko") || language.hasPrefix("ja") || language.hasPrefix("zh")
    return cjk && !id.contains("Roman") && !id.contains("Alphanumeric")
}

/// What the layout makes of the keys at the US positions Q Y [ ; Z.
func layoutName(_ made: String) -> String {
    let up = made.uppercased()
    return up == "QY[;Z" ? "us" : up == "QY@;Z" ? "jis" : "other"
}

/// Scroll amounts: 120 is one notch on the PC, about 100 pixels here. The remainder is carried over.
func pixels(_ amount: Int, _ rest: inout Int) -> Int32 {
    rest += amount * 100
    let px = rest / 120
    rest -= px * 120
    return Int32(clamping: px)
}

/// Splits text into pieces of at most 20 UTF-16 units (the limit of one key event) without cutting a character.
func textPieces(_ text: String) -> [[UniChar]] {
    var out: [[UniChar]] = []
    var piece: [UniChar] = []
    for scalar in text.unicodeScalars {
        let units = Array(String(scalar).utf16)
        if scalar == "\n" || scalar == "\t" {
            if !piece.isEmpty { out.append(piece); piece = [] }
            out.append(units)
            continue
        }
        if scalar == "\r" { continue }
        if piece.count + units.count > 20 { out.append(piece); piece = [] }
        piece += units
    }
    if !piece.isEmpty { out.append(piece) }
    return out
}

func captureSize(points: CGSize, scale: Double) -> (Int, Int) {
    var w = Double(points.width) * scale, h = Double(points.height) * scale
    let long = max(w, h)
    if long > Double(longestSide) { w *= Double(longestSide) / long; h *= Double(longestSide) / long }
    return (max(1, Int(w.rounded())), max(1, Int(h.rounded())))
}

/// The monitors for the page: each one's place in points, then the size of its picture. All in one picture is not for the Mac.
func placesText(_ all: [(CGRect, (Int, Int))], shown: Int) -> String {
    let each = all.map { "[\(Int($0.0.minX)),\(Int($0.0.minY)),\(Int($0.0.width)),\(Int($0.0.height)),\($0.1.0),\($0.1.1)]" }
    return ",\"areas\":[\(each.joined(separator: ","))],\"shown\":\(shown),\"all\":false"
}

/// A pixel of the shown picture -> a point on the desktop.
func desktopPoint(_ x: Int, _ y: Int, area: CGRect, width: Int, height: Int) -> CGPoint {
    let px = Double(max(0, min(width - 1, x))), py = Double(max(0, min(height - 1, y)))
    return CGPoint(x: Double(area.minX) + px * Double(area.width) / Double(max(1, width)),
                   y: Double(area.minY) + py * Double(area.height) / Double(max(1, height)))
}

// MARK: - packing

struct Piece: Equatable { var x, y, w, h: Int }

/// Compares BGRA rows with the last sent picture (`before`, tightly packed) and updates it.
func changedPieces(_ now: UnsafePointer<UInt8>, _ stride: Int, _ before: inout [UInt8], _ w: Int, _ h: Int, _ everything: Bool) -> [Piece] {
    var list: [Piece] = []
    var changed = 0
    before.withUnsafeMutableBufferPointer { buffer in
        let old = buffer.baseAddress!
        var y = 0
        while y < h {
            let th = min(tile, h - y)
            var from = -1
            var x = 0
            while x < w + tile {
                var differs = false
                if x < w {
                    let tw = min(tile, w - x)
                    var row = y
                    while row < y + th && !differs {
                        differs = everything || memcmp(now + row * stride + x * 4, old + (row * w + x) * 4, tw * 4) != 0
                        row += 1
                    }
                }
                if differs {
                    if from < 0 { from = x }
                    changed += tile * tile
                } else if from >= 0 {
                    list.append(Piece(x: from, y: y, w: min(x, w) - from, h: th))
                    from = -1
                }
                x += tile
            }
            y += tile
        }
        if !list.isEmpty {
            for row in 0..<h { memcpy(old + row * w * 4, now + row * stride, w * 4) }
        }
    }
    if Double(changed) > Double(w * h) * 0.6 { list = [Piece(x: 0, y: 0, w: w, h: h)] }
    return list
}

func jpeg(_ frame: [UInt8], _ width: Int, _ piece: Piece) -> Data? {
    var bytes = Data(capacity: piece.w * piece.h * 4)
    frame.withUnsafeBufferPointer { all in
        for row in piece.y..<(piece.y + piece.h) {
            bytes.append(all.baseAddress! + (row * width + piece.x) * 4, count: piece.w * 4)
        }
    }
    let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let provider = CGDataProvider(data: bytes as CFData),
          let image = CGImage(width: piece.w, height: piece.h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: piece.w * 4,
                              space: space, bitmapInfo: info, provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    else { return nil }
    let out = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(out as CFMutableData, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.68] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? out as Data : nil
}

extension Data {
    mutating func le16(_ v: Int) { let u = UInt16(truncatingIfNeeded: v); append(UInt8(u & 0xff)); append(UInt8(u >> 8)) }
    mutating func le32(_ v: Int) { le16(v & 0xffff); le16((v >> 16) & 0xffff) }
}

func message(_ type: UInt8, _ body: Data) -> Data {
    var out = Data()
    out.le32(body.count + 1)
    out.append(type)
    out.append(body)
    return out
}

func pictureBody(_ frame: [UInt8], _ w: Int, _ h: Int, _ pieces: [Piece], cursor: (Int, Int)) -> Data {
    var encoded: [(Piece, Data)] = []
    for p in pieces { if let data = jpeg(frame, w, p) { encoded.append((p, data)) } }
    var body = Data()
    body.le16(w); body.le16(h)
    body.le16(max(-1, min(32767, cursor.0))); body.le16(max(-1, min(32767, cursor.1)))
    body.le16(encoded.count)
    for (p, data) in encoded {
        body.le16(p.x); body.le16(p.y); body.le16(p.w); body.le16(p.h)
        body.le32(data.count)
        body.append(data)
    }
    return body
}

// MARK: - output (only the frames queue writes)

func writeOut(_ data: Data) {
    let ok = data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        var at = 0
        while at < raw.count {
            let n = write(1, raw.baseAddress! + at, raw.count - at)
            if n > 0 { at += n } else if n < 0 && errno == EINTR { continue } else { return false }
        }
        return true
    }
    if !ok { DispatchQueue.main.async { quit(0) } } // the other side has gone
}

// MARK: - frames

final class Frames: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "knockpc.frames")
    // Everything below is touched on `queue` only.
    var current: SCStream?
    var latest: CVPixelBuffer?
    var made: (bytes: [UInt8], w: Int, h: Int)? // the made-up screen of `fake`
    var pending = false
    private var everything = true
    private var credits = 0
    private var before: [UInt8] = []
    private var size = (0, 0)
    private var sentCursor = (Int.min, Int.min)
    var area = CGRect.zero
    var picture = (1, 1)
    var usable = false
    private var timer: DispatchSourceTimer?

    func start() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now(), repeating: .milliseconds(60)) // for the pointer moving over a still screen
        t.setEventHandler { [weak self] in self?.send() }
        t.resume()
        timer = t
    }

    func credit() { if credits < 3 { credits += 1 }; send() }

    func reset() {
        latest = nil
        pending = made != nil
        everything = true
    }

    private func cursor() -> (Int, Int) {
        if made != nil { return (10, 10) }
        guard area.width > 0, area.height > 0, let at = CGEvent(source: nil)?.location else { return (-1, -1) }
        return (Int((Double(at.x - area.minX) * Double(picture.0) / Double(area.width)).rounded()),
                Int((Double(at.y - area.minY) * Double(picture.1) / Double(area.height)).rounded()))
    }

    func send() {
        if !usable || credits <= 0 { return }
        let at = cursor()
        let moved = at != sentCursor
        if !pending && !moved { return }
        var pieces: [Piece] = []
        if pending {
            pending = false
            if let m = made {
                pieces = compare(m.w, m.h) { m.bytes.withUnsafeBufferPointer { raw in changedPieces(raw.baseAddress!, m.w * 4, &before, m.w, m.h, everything) } }
            } else if let buffer = latest {
                CVPixelBufferLockBaseAddress(buffer, .readOnly)
                if let base = CVPixelBufferGetBaseAddress(buffer) {
                    let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer), stride = CVPixelBufferGetBytesPerRow(buffer)
                    let bytes = UnsafePointer(base.assumingMemoryBound(to: UInt8.self))
                    pieces = compare(w, h) { changedPieces(bytes, stride, &before, w, h, everything) }
                }
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            }
        }
        if size.0 == 0 || (pieces.isEmpty && !moved) { return }
        sentCursor = at
        credits -= 1
        writeOut(message(1, pictureBody(before, size.0, size.1, pieces, cursor: at)))
    }

    private func compare(_ w: Int, _ h: Int, _ run: () -> [Piece]) -> [Piece] {
        if size != (w, h) {
            size = (w, h)
            before = [UInt8](repeating: 0, count: w * h * 4)
            everything = true
        }
        let pieces = run()
        everything = false
        return pieces
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard stream === current, type == .screen, sampleBuffer.isValid,
              let list = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = list.first,
              let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let buffer = sampleBuffer.imageBuffer
        else { return } // an idle screen delivers no picture and costs nothing
        // Which pixels changed is worked out by comparing; the dirty rectangles only say whether any did.
        if latest != nil, let dirty = info[.dirtyRects] as? [Any], dirty.isEmpty { return }
        latest = buffer
        pending = true
        send()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        FileHandle.standardError.write(Data("capture stopped: \(error.localizedDescription)\n".utf8))
        let byUser = (error as NSError).code == -3817 // SCStreamError.userStopped
        DispatchQueue.main.async { desk.stopped(stream, byUser: byUser) }
    }
}

// MARK: - input (main thread only)


func posted(_ what: String) { FileHandle.standardError.write(Data("\(what)\n".utf8)) } // `fake` only

final class Input {
    private lazy var source = CGEventSource(stateID: .hidSystemState)
    private var heldKeys: [Int: CGKeyCode] = [:]
    private var heldButtons: Set<Int> = []
    private var at = CGPoint.zero
    private var clicks = 1
    private var lastClick = (button: -1, time: 0.0, at: CGPoint.zero)
    private var rest = [0, 0]
    private var pasting = ""

    private func flags() -> CGEventFlags {
        var f: CGEventFlags = []
        for key in heldKeys.values { if let m = modifierFlag(key) { f.insert(m) } }
        return f
    }

    private func postKey(_ key: CGKeyCode, _ down: Bool, _ with: CGEventFlags, repeating: Bool = false) {
        if fake { posted("key \(key) \(down ? "down" : "up") \(with.rawValue)"); return }
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { return }
        var f = event.flags
        f.remove([.maskShift, .maskControl, .maskAlternate, .maskCommand])
        f.formUnion(with)
        if arrowKeys.contains(key) { f.formUnion([.maskSecondaryFn, .maskNumericPad]) }
        if functionKeys.contains(key) { f.insert(.maskSecondaryFn) }
        event.flags = f
        if repeating { event.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
        event.post(tap: .cghidEventTap)
    }

    func key(_ code: Int, _ down: Bool) {
        guard let key = keyMap[code] else { return }
        let was = heldKeys[code] != nil
        if down {
            if was && modifierFlag(key) != nil { return }
            heldKeys[code] = key
            postKey(key, true, flags(), repeating: was)
        } else if was {
            heldKeys[code] = nil
            postKey(key, false, flags())
        }
    }

    /// A key pressed and released with exactly these modifiers, whatever else is held.
    private func tap(_ key: CGKeyCode, with modifiers: [CGKeyCode] = []) {
        var f: CGEventFlags = []
        for m in modifiers { if let flag = modifierFlag(m) { f.insert(flag) }; postKey(m, true, f) }
        postKey(key, true, f)
        postKey(key, false, f)
        for m in modifiers.reversed() { if let flag = modifierFlag(m) { f.remove(flag) }; postKey(m, false, f) }
    }

    private func postMouse(_ type: CGEventType, _ button: CGMouseButton) {
        if fake { posted("mouse \(type.rawValue) \(Int(at.x)) \(Int(at.y))"); return }
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: button) else { return }
        if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
        event.flags = flags()
        event.post(tap: .cghidEventTap)
    }

    func move(to point: CGPoint) {
        at = point
        if heldButtons.contains(0) { postMouse(.leftMouseDragged, .left) }
        else if heldButtons.contains(2) { postMouse(.rightMouseDragged, .right) }
        else { postMouse(.mouseMoved, .left) }
    }

    func button(_ b: Int, _ down: Bool) {
        if b != 0 && b != 2 { return }
        if down { heldButtons.insert(b) } else if heldButtons.remove(b) == nil { return }
        if !fake, let now = CGEvent(source: nil)?.location { at = now } // the PC's own mouse may have moved it
        if down {
            let time = ProcessInfo.processInfo.systemUptime
            let interval = fake ? 0.5 : NSEvent.doubleClickInterval
            let again = lastClick.button == b && time - lastClick.time < interval && hypot(at.x - lastClick.at.x, at.y - lastClick.at.y) < 5
            clicks = again ? clicks + 1 : 1
            lastClick = (b, time, at)
        }
        if b == 0 { postMouse(down ? .leftMouseDown : .leftMouseUp, .left) }
        else { postMouse(down ? .rightMouseDown : .rightMouseUp, .right) }
    }

    func wheel(vertical: Bool, _ amount: Int) {
        let i = vertical ? 0 : 1
        let px = pixels(max(-9999, min(9999, amount)), &rest[i])
        if px == 0 { return }
        if fake { posted("wheel \(vertical ? 1 : 0) \(px)"); return }
        // Positive means up for both systems; sideways the Mac counts the other way.
        guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                  wheel1: vertical ? px : 0, wheel2: vertical ? 0 : -px, wheel3: 0) else { return }
        event.flags = flags()
        event.post(tap: .cghidEventTap)
    }

    func text(_ text: String) {
        for piece in textPieces(text) {
            if piece == [10] { tap(36); continue }
            if piece == [9] { tap(48); continue }
            if fake { posted("text \(String(utf16CodeUnits: piece, count: piece.count))"); continue }
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                event.flags = []
                piece.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) }
                event.post(tap: .cghidEventTap)
            }
            usleep(3000) // some programs drop events that arrive all at once
        }
    }

    func collect(_ more: String) { if pasting.utf16.count < 400_000 { pasting += more } }

    func paste() {
        let text = pasting.replacingOccurrences(of: "\r\n", with: "\n")
        pasting = ""
        if text.isEmpty { return }
        if fake { posted("clipboard \(text)") }
        else {
            NSPasteboard.general.clearContents()
            if !NSPasteboard.general.setString(text, forType: .string) { return }
        }
        tap(9, with: [55]) // Command+V
    }

    /// Windows virtual keys, turned into what a Mac user would press.
    func special(_ vk: Int) {
        switch vk {
        case 21: // Hangul / Kana: switch between the input method and Latin
            let now = currentMethod()
            if now.language.hasPrefix("ja") { tap(now.on ? 102 : 104) } // Eisu / Kana keys
            else { tap(49, with: [59]) } // Control+Space, "select the previous input source"
        case 25: tap(36, with: [58]) // Hanja: Option+Return
        case 28: tap(104) // Convert: Kana
        case 29: tap(102) // Nonconvert: Eisu
        case 44: tap(20, with: [55, 56]) // Print Screen: Command+Shift+3
        default: break // Pause has no counterpart
        }
    }

    func releaseAll() {
        for b in Array(heldButtons) { button(b, false) }
        // Ordinary keys first, so they are not seen without their modifiers.
        let codes = heldKeys.keys.sorted()
        for code in codes where modifierFlag(heldKeys[code] ?? 0) == nil { key(code, false) }
        for code in codes { key(code, false) }
    }
}

// MARK: - what the system says (main thread only; Text Input Sources insist on it)

func property(_ source: TISInputSource, _ key: CFString) -> AnyObject? {
    guard let raw = TISGetInputSourceProperty(source, key) else { return nil }
    return Unmanaged<AnyObject>.fromOpaque(raw).takeUnretainedValue()
}

func currentMethod() -> (language: String, on: Bool) {
    if fake { return ("en", false) }
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return ("", false) }
    let language = (property(source, kTISPropertyInputSourceLanguages) as? [String])?.first ?? ""
    let id = property(source, kTISPropertyInputSourceID) as? String ?? ""
    return (language, methodIsOn(language: language, id: id))
}

func currentKeys() -> String {
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
          let data = property(source, kTISPropertyUnicodeKeyLayoutData) as? Data else { return "us" }
    var made = ""
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard let layout = raw.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
        for key: UInt16 in [12, 16, 33, 41, 6] {
            var dead: UInt32 = 0
            var length = 0
            var chars = [UniChar](repeating: 0, count: 4)
            let status = UCKeyTranslate(layout, key, UInt16(kUCKeyActionDisplay), 0, UInt32(LMGetKbdType()), 1 /* no dead keys */, &dead, 4, &length, &chars)
            if status == noErr && length > 0 { made += String(utf16CodeUnits: chars, count: length) }
        }
    }
    return layoutName(made)
}

func power() -> (plugged: Bool, battery: Int) {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef] else { return (true, -1) }
    for one in list {
        guard let d = IOPSGetPowerSourceDescription(info, one)?.takeUnretainedValue() as? [String: Any],
              d["Type"] as? String == "InternalBattery" else { continue }
        let now = d["Current Capacity"] as? Int ?? -1, full = d["Max Capacity"] as? Int ?? 100
        return (d["Power Source State"] as? String == "AC Power", now < 0 || full <= 0 ? -1 : min(100, now * 100 / full))
    }
    return (true, -1)
}

/// nil: no desktop session at all.
func locked() -> Bool? {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
    // "CGSSessionScreenIsLocked" is not documented, but is what programs have long used.
    return (session["CGSSessionScreenIsLocked"] as? Bool ?? false) || !(session["kCGSSessionOnConsoleKey"] as? Bool ?? true)
}

func displays() -> [CGDirectDisplayID] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    if CGGetActiveDisplayList(16, &ids, &count) != .success { return [] }
    return ids.prefix(Int(count)).sorted {
        let a = CGDisplayBounds($0), b = CGDisplayBounds($1), main = CGMainDisplayID()
        if ($0 == main) != ($1 == main) { return $0 == main }
        return a.minX != b.minX ? a.minX < b.minX : a.minY < b.minY
    }
}

// MARK: - the desk: state, stream, commands (main thread)

final class Desk {
    let frames = Frames()
    let input = Input()
    private var chosen: CGDirectDisplayID?
    private var places = "" // every monitor, and which one the next pictures show
    private var said = ""
    private var stream: SCStream?
    private var starting = false
    private var shown = ""
    private var nextTry = 0.0
    private var refused = false // the owner ended sharing from the menu bar
    private var usable = false
    private var area = CGRect.zero
    private var picture = (1, 1)

    func tick() {
        if fake { return }
        let ids = displays()
        let lock = locked()
        var why = ""
        if lock == nil || ids.isEmpty { why = "no-screen" }
        else if lock == true { why = "locked" }
        else if !CGPreflightScreenCaptureAccess() || !AXIsProcessTrusted() { why = "permission" }
        else if refused { why = "no-screen" }
        if why.isEmpty {
            let index = current(ids), id = ids[index]
            chosen = id
            let bounds = CGDisplayBounds(id)
            let size = sizeOf(id)
            let now = "\(id) \(bounds) \(size)"
            if now != shown && !starting {
                stop()
                shown = now
                area = bounds
                picture = size
                nextTry = 0
                showing = id
            }
            places = placesText(ids.map { (CGDisplayBounds($0), sizeOf($0)) }, shown: ids.firstIndex(of: showing) ?? index)
            if stream == nil && !starting && ProcessInfo.processInfo.systemUptime >= nextTry { start(id, size) }
        } else {
            if usable { input.releaseAll() }
            stop()
            shown = ""
        }
        usable = why.isEmpty
        report(why, screens: ids.count)
    }

    private var showing: CGDirectDisplayID = 0

    private func sizeOf(_ id: CGDirectDisplayID) -> (Int, Int) {
        let scale = CGDisplayCopyDisplayMode(id).map { Double($0.pixelWidth) / Double(max(1, $0.width)) } ?? 1
        return captureSize(points: CGDisplayBounds(id).size, scale: scale)
    }

    /// The monitor picked; at the start, or when it was unplugged, the one with the pointer: that is where someone was working.
    private func current(_ ids: [CGDirectDisplayID]) -> Int {
        if let c = chosen, let i = ids.firstIndex(of: c) { return i }
        guard let at = CGEvent(source: nil)?.location else { return 0 }
        return ids.firstIndex { CGDisplayBounds($0).contains(at) } ?? 0
    }

    /// "s": the next monitor, "s 2": the third.
    private func pick(_ wanted: Int?) {
        let ids = displays()
        if ids.isEmpty { return }
        let i = wanted ?? (current(ids) + 1) % ids.count
        if !ids.indices.contains(i) { return }
        chosen = ids[i]
        tick()
    }

    private func report(_ why: String, screens: Int) {
        let p = power()
        let status = "{\"kind\":\"screen\",\"keys\":\"\(currentKeys())\",\"usable\":\(why.isEmpty),\(why.isEmpty ? "" : "\"why\":\"\(why)\",")\"plugged\":\(p.plugged),\"battery\":\(p.battery),\"hangul\":\(currentMethod().on),\"screens\":\(screens)\(places)}"
        let ok = why.isEmpty, a = area, size = picture
        frames.queue.async {
            self.frames.usable = ok
            self.frames.area = a
            self.frames.picture = size
        }
        say(status)
    }

    func say(_ status: String) {
        if status == said { return }
        said = status
        frames.queue.async { writeOut(message(2, Data(status.utf8))) }
    }

    private func start(_ id: CGDirectDisplayID, _ size: (Int, Int)) {
        starting = true
        let wanted = shown
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
            DispatchQueue.main.async {
                guard wanted == self.shown, let display = content?.displays.first(where: { $0.displayID == id }) else {
                    return self.failed(error?.localizedDescription ?? "the display is gone")
                }
                let config = SCStreamConfiguration()
                config.width = size.0
                config.height = size.1
                config.pixelFormat = kCVPixelFormatType_32BGRA
                config.colorSpaceName = CGColorSpace.sRGB
                config.showsCursor = false // the page draws its own pointer
                config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
                config.queueDepth = 5
                let made = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: self.frames)
                do { try made.addStreamOutput(self.frames, type: .screen, sampleHandlerQueue: self.frames.queue) }
                catch { return self.failed(error.localizedDescription) }
                self.stream = made
                self.frames.queue.async { self.frames.reset(); self.frames.current = made }
                made.startCapture { error in
                    DispatchQueue.main.async {
                        self.starting = false
                        if let error = error { self.stopped(made, byUser: false); self.failed(error.localizedDescription) }
                    }
                }
            }
        }
    }

    private func failed(_ why: String) {
        FileHandle.standardError.write(Data("capture: \(why)\n".utf8))
        starting = false
        nextTry = ProcessInfo.processInfo.systemUptime + 2
    }

    private func stop() {
        guard let old = stream else { return }
        stream = nil
        old.stopCapture { _ in }
        frames.queue.async { self.frames.current = nil; self.frames.reset() }
    }

    func stopped(_ which: SCStream, byUser: Bool) {
        if which !== stream { return }
        stream = nil
        if byUser { refused = true }
        nextTry = ProcessInfo.processInfo.systemUptime + 1
        frames.queue.async { self.frames.current = nil; self.frames.reset() }
    }

    func run(_ line: String) {
        let c = line.split(separator: " ").map(String.init)
        guard let name = c.first else { return }
        let a = c.count > 1 ? Int(c[1]) : nil
        let b = c.count > 2 ? Int(c[2]) : nil
        let text = c.count > 1 ? Data(base64Encoded: c[1]).flatMap { String(data: $0, encoding: .utf8) } : nil
        if name == "n" { frames.queue.async { self.frames.credit() }; return }
        // Nothing is typed into a locked or unreadable desktop; letting go is always allowed.
        if !fake && !usable && !["s", "u", "ku"].contains(name) { return }
        switch name {
        case "s": if !fake { pick(c.count > 1 ? a ?? -1 : nil) }
        case "a": if let x = a, let y = b { input.move(to: fake ? CGPoint(x: x, y: y) : desktopPoint(x, y, area: area, width: picture.0, height: picture.1)) }
        case "d": if let a = a { input.button(a, true) }
        case "u": if let a = a { input.button(a, false) }
        case "w": if let a = a, let b = b { input.wheel(vertical: a == 1, b) }
        case "kd": if let a = a { input.key(a, true) }
        case "ku": if let a = a { input.key(a, false) }
        case "v": if let a = a { input.special(a) }
        case "t": if let text = text { input.text(text) }
        case "c": if let text = text { input.collect(text) }
        case "p": input.paste()
        default: break
        }
        if fake { frames.queue.async { self.frames.touch() } }
    }
}

extension Frames {
    /// `fake` only: something small changes on the made-up screen.
    func touch() {
        guard var m = made else { return }
        m.bytes[0] &+= 1
        made = m
        pending = true
        send()
    }
}

func quit(_ code: Int32) {
    desk.input.releaseAll()
    usleep(30_000) // let the events leave before the process does
    exit(code)
}

// MARK: - permissions and responsibility

/// macOS charges privacy permissions to the "responsible" process, which for a child of node would be
/// Terminal or whatever started node. Replacing ourselves with a disclaimed copy (same process id, same
/// pipes) makes KnockPC.app the one the owner approves. The call is private; without it nothing else changes.
func becomeResponsible() {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    if getenv("KNOCKPC_OWN") != nil { return }
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim"),
          let path = Bundle.main.executablePath else { return }
    let disclaim = unsafeBitCast(symbol, to: Disclaim.self)
    var attributes: posix_spawnattr_t?
    if posix_spawnattr_init(&attributes) != 0 { return }
    defer { posix_spawnattr_destroy(&attributes) }
    if posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETEXEC)) != 0 || disclaim(&attributes, 1) != 0 { return }
    var argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) }
    argv.append(nil)
    var env: [UnsafeMutablePointer<CChar>?] = ProcessInfo.processInfo.environment.map { strdup("\($0.key)=\($0.value)") }
    env.append(strdup("KNOCKPC_OWN=1"))
    env.append(nil)
    var pid: pid_t = 0
    _ = posix_spawn(&pid, path, nil, &attributes, argv, env) // returns only if it failed
}

func ask() {
    _ = NSApplication.shared
    if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    if !AXIsProcessTrusted() { _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) }
    print("{\"screen\":\(CGPreflightScreenCaptureAccess()),\"accessibility\":\(AXIsProcessTrusted())}")
}

// MARK: - self test

func selftest() -> Int32 {
    var failed = 0
    func check(_ ok: Bool, _ what: String) { if !ok { failed += 1; print("FAIL \(what)") } }

    // Every key the phone keyboard has (except Scroll Lock, which the Mac lacks) has a Mac key.
    var wanted = Array(1...68) + [69, 87, 88] + Array(71...83)
    wanted += [0xe01c, 0xe01d, 0xe035, 0xe038, 0xe047, 0xe048, 0xe049, 0xe04b, 0xe04d, 0xe04f, 0xe050, 0xe051, 0xe052, 0xe053, 0xe05b, 0xe05c, 0xe05d]
    for code in wanted { check(keyMap[code] != nil, "no key for \(code)") }
    check(Set(keyMap.values).count == keyMap.count, "two scancodes share a Mac key")
    check(keyMap[0x1d] == 59 && keyMap[0x38] == 58 && keyMap[0xe05b] == 55, "Ctrl Alt Win")

    check(methodIsOn(language: "ko", id: "com.apple.inputmethod.Korean.2SetKorean"), "Korean")
    check(!methodIsOn(language: "ja", id: "com.apple.inputmethod.Roman"), "Japanese Romaji")
    check(methodIsOn(language: "zh-Hans", id: "com.apple.inputmethod.SCIM.ITABC"), "Pinyin")
    check(!methodIsOn(language: "ru", id: "com.apple.keylayout.Russian"), "Russian is a layout")
    check(layoutName("qy[;z") == "us" && layoutName("qy@;z") == "jis" && layoutName("qz[mw") == "other", "layouts")

    var rest = 0
    let scrolled = (0..<8).reduce(0) { total, _ in total + Int(pixels(15, &rest)) }
    check(scrolled == 100, "eight eighths of a notch are a notch, got \(scrolled)")
    let long = String(repeating: "a", count: 19) + "\u{1F600}b\nc"
    check(textPieces(long).map { $0.count } == [19, 3, 1, 1], "text pieces")
    check(captureSize(points: CGSize(width: 1512, height: 982), scale: 2) == (2560, 1663), "capture size")
    check(desktopPoint(2559, 0, area: CGRect(x: -1280, y: 0, width: 1280, height: 800), width: 2560, height: 1600).x == -0.5, "pointer")

    check(placesText([(CGRect(x: 0, y: 0, width: 1512, height: 982), (2560, 1663)), (CGRect(x: -1920, y: -98, width: 1920, height: 1080), (1920, 1080))], shown: 1)
        == ",\"areas\":[[0,0,1512,982,2560,1663],[-1920,-98,1920,1080,1920,1080]],\"shown\":1,\"all\":false", "places")

    let w = 300, h = 200
    var now = [UInt8](repeating: 7, count: w * h * 4)
    var before = [UInt8](repeating: 0, count: w * h * 4)
    func diff(_ everything: Bool) -> [Piece] { now.withUnsafeBufferPointer { changedPieces($0.baseAddress!, w * 4, &before, w, h, everything) } }
    check(diff(true) == [Piece(x: 0, y: 0, w: w, h: h)], "first picture is whole")
    check(diff(false).isEmpty, "still screen")
    now[(150 * w + 290) * 4] = 9
    check(diff(false) == [Piece(x: 256, y: 128, w: 44, h: 72)], "one changed tile")
    let body = pictureBody(before, w, h, [Piece(x: 256, y: 128, w: 44, h: 72)], cursor: (-5, 3))
    check(body.count > 30 && Array(body.prefix(10)) == [44, 1, 200, 0, 0xff, 0xff, 3, 0, 1, 0], "picture header")
    check(body.count > 24 && Array(body[22..<24]) == [0xff, 0xd8], "JPEG")
    check(Array(message(2, Data([65]))) == [2, 0, 0, 0, 2, 65], "framing")

    print(failed == 0 ? "selftest passed" : "selftest: \(failed) failed")
    return failed == 0 ? 0 : 1
}

// MARK: - start

let mode = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
signal(SIGPIPE, SIG_IGN)
if mode == "--selftest" { exit(selftest()) }
fake = mode == "fake"
if !fake { becomeResponsible() }
if mode == "ask" { ask(); exit(0) }

var signals: [DispatchSourceSignal] = []
for number in [SIGTERM, SIGINT, SIGHUP] {
    signal(number, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: number, queue: .main)
    s.setEventHandler { quit(0) }
    s.resume()
    signals.append(s)
}

if fake {
    desk.frames.made = (bytes: [UInt8](repeating: 128, count: 320 * 200 * 4), w: 320, h: 200)
    desk.frames.usable = true
    desk.frames.pending = true
    desk.say("{\"kind\":\"screen\",\"keys\":\"us\",\"usable\":true,\"plugged\":true,\"battery\":-1,\"hangul\":false,\"screens\":1}")
} else {
    _ = NSApplication.shared // connects to the window server; ScreenCaptureKit aborts without it
    // Keep the display awake while someone watches, and wake it now. Both end with the process.
    var assertion: IOPMAssertionID = 0
    var activity: IOPMAssertionID = 0
    IOPMAssertionCreateWithName("PreventUserIdleDisplaySleep" as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), "KnockPC viewer" as CFString, &assertion)
    IOPMAssertionDeclareUserActivity("KnockPC viewer" as CFString, kIOPMUserActiveLocal, &activity)
}
desk.frames.start()

let reader = Thread {
    while let line = readLine(strippingNewline: true) { DispatchQueue.main.async { desk.run(line) } }
    DispatchQueue.main.async { quit(0) } // stdin closed: let go of everything
}
reader.start()

let clock = Timer(timeInterval: 0.25, repeats: true) { _ in desk.tick() }
RunLoop.main.add(clock, forMode: .common)
desk.tick()
RunLoop.main.run()
