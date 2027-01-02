// seatd-window: a program's windows as lines, and lines as what a person does in them.
//
// `seatd-pipe --window` starts its program as on pipes and holds this recorder beside it, as `--tty` holds a terminal.
// Every picture, every answer and every request is one line of JSON, so the pipe carries them as it carries any
// program's lines and an adapter decides what they mean. The recorder keeps no history and makes no decisions: it
// knows the program's pid, the display its pictures are of, and the elements of the last tree it was asked for. A
// program that starts another to draw its windows, as a script does, is shown by that one's.
//
// macOS lets a process record the screen or act in another program only once a person allowed it. A launch never asks
// for that by itself: `--check` says what is missing before the program starts, and `--allow` has the system ask.

import AppKit
import ApplicationServices
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox

let usage = "usage: seatd-window --of PID [--fps N] [--accessibility] | --check [--accessibility] | --allow [--accessibility]"
let usageExit: Int32 = 2
/// sysexits.h's EX_NOPERM.
let notAllowedExit: Int32 = 77
let defaultRate = 5
let mostRate = 60
/// How often a program that shows nothing yet is looked for.
let lookEvery: TimeInterval = 0.25
/// A tree past this many elements is cut, and says so.
let mostElements = 5000
/// A tree nested deeper than this is cut too. Every level is two of JSON's, whose readers stop at 512.
let mostDeep = 200
/// A program that answers no question of the system's within this many seconds is not waited for.
let answerWithin: Float = 2
/// How long a click holds the button, in microseconds, as a quick finger does.
let holdFor: useconds_t = 25_000
/// How long the pointer rests where it clicks before it presses, in microseconds.
let moveFor: useconds_t = 8_000
/// The system takes this many UTF-16 units of typed text in one event.
let textPiece = 20
let pictureQuality = 0.7

func say(_ text: String) {
  FileHandle.standardError.write(Data("seatd-window: \(text)\n".utf8))
}

// MARK: - Lines out

/// Lines leave from here alone, in the order they were given and whole. So does all that changes what is recorded.
let lines = DispatchQueue(label: "seatd-window.lines")

/// Called on `lines`. A reader that is gone ends the recorder.
func writeLine(_ line: Data?) {
  line?.withUnsafeBytes { bytes in
    var sent = 0
    while sent < bytes.count {
      let count = write(STDOUT_FILENO, bytes.baseAddress! + sent, bytes.count - sent)
      if count > 0 {
        sent += count
      } else if errno != EINTR {
        exit(0)
      }
    }
  }
}

func lineOf(_ fields: [String: Any]) -> Data? {
  guard var line = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else {
    say("a line could not be written down")
    return nil
  }
  line.append(0x0A)
  return line
}

func now() -> Int {
  Int(Date().timeIntervalSince1970 * 1000)
}

// MARK: - Pictures

/// Calls `act` on `lines` once the process has ended, or now if it has. It is watched for as long as the answer is kept.
func watch(_ pid: pid_t, _ act: @escaping () -> Void) -> DispatchSourceProcess {
  let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: lines)
  var isOver = false
  let end = {
    if !isOver {
      isOver = true
      act()
    }
  }
  source.setEventHandler(handler: end)
  source.resume()
  if kill(pid, 0) != 0 && errno == ESRCH { lines.async(execute: end) }
  return source
}

/// What is shown: the process that draws the windows, none while there is none, and where the display the pictures are of begins in the
/// system's coordinates. A point in a picture is counted from there.
final class Place {
  private let lock = NSLock()
  private var origin = CGPoint.zero
  private var shown: pid_t?

  var pid: pid_t? {
    lock.withLock { shown }
  }

  func leave() {
    lock.withLock { shown = nil }
  }

  func move(to point: CGPoint, of pid: pid_t) {
    lock.withLock {
      origin = point
      shown = pid
    }
  }

  func screenPoint(_ point: CGPoint) -> CGPoint {
    lock.withLock { CGPoint(x: point.x + origin.x, y: point.y + origin.y) }
  }
}

/// Whether `candidate` is the program, or was started by it or by what it started.
func belongs(_ candidate: pid_t, to program: pid_t) -> Bool {
  var pid = candidate
  while pid > 1 {
    if pid == program { return true }
    var facts = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &facts, size) == size else { return false }
    pid = pid_t(facts.pbi_ppid)
  }
  return false
}

final class Pictures: NSObject, SCStreamOutput, SCStreamDelegate {
  private let pid: pid_t
  private let rate: Int
  private let place: Place
  private var stream: SCStream?
  private var drawing: DispatchSourceProcess?
  private let frames = DispatchQueue(label: "seatd-window.frames")
  private let lock = NSLock()
  private var newest: (buffer: CVPixelBuffer, at: Int)?

  init(of pid: pid_t, rate: Int, place: Place) {
    self.pid = pid
    self.rate = rate
    self.place = place
  }

  /// The program may draw its first window long after it started, or never. Its own end ends the looking.
  func begin() {
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
      if let error {
        say("the screen cannot be recorded: \(error.localizedDescription)")
        exit(notAllowedExit)
      }
      guard let content, let program = self.program(in: content),
        let display = self.display(of: program, in: content)
      else {
        lines.asyncAfter(deadline: .now() + lookEvery) { self.begin() }
        return
      }
      lines.async { self.record(program, on: display) }
    }
  }

  /// The process that drew the windows ended and the program did not, as when a script starts its application again.
  private func beginAgain() {
    place.leave()
    stream?.stopCapture { _ in }
    stream = nil
    drawing = nil
    begin()
  }

  /// The process that draws the program's windows: the program itself, or the first it started that has one.
  private func program(in content: SCShareableContent) -> SCRunningApplication? {
    let drawing = content.windows.filter { $0.frame.width > 1 }.compactMap(\.owningApplication)
    return drawing.first { $0.processID == pid } ?? drawing.first { belongs($0.processID, to: pid) }
  }

  /// The display that shows the most of it.
  private func display(of program: SCRunningApplication, in content: SCShareableContent) -> SCDisplay? {
    let windows = content.windows.filter {
      $0.owningApplication?.processID == program.processID && $0.frame.width > 1
    }
    guard !windows.isEmpty else { return nil }
    func shown(on display: SCDisplay) -> CGFloat {
      windows.reduce(0) { sum, window in
        let part = window.frame.intersection(display.frame)
        return part.isNull ? sum : sum + part.width * part.height
      }
    }
    return content.displays.max { shown(on: $0) < shown(on: $1) }
  }

  private func record(_ program: SCRunningApplication, on display: SCDisplay) {
    place.move(to: display.frame.origin, of: program.processID)
    if program.processID != pid { drawing = watch(program.processID) { self.beginAgain() } }
    let filter = SCContentFilter(display: display, including: [program], exceptingWindows: [])
    let asked = SCStreamConfiguration()
    // One pixel for each point, so a place in a picture is the place to click.
    asked.width = display.width
    asked.height = display.height
    asked.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(rate))
    asked.showsCursor = false
    // Two pictures are held here at most, one being written and the newest, so the system always has room for another.
    asked.queueDepth = 5
    let stream = SCStream(filter: filter, configuration: asked, delegate: self)
    self.stream = stream
    do {
      try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: frames)
    } catch {
      say("the screen cannot be recorded: \(error.localizedDescription)")
      exit(notAllowedExit)
    }
    stream.startCapture { error in
      if let error {
        say("the recording did not start: \(error.localizedDescription)")
        exit(notAllowedExit)
      }
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    let at = now()
    let notes = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
    guard type == .screen, sample.isValid, let buffer = sample.imageBuffer,
      let status = (notes as? [[SCStreamFrameInfo: Any]])?.first?[.status] as? Int,
      // Only a picture that differs from the one before it is complete.
      SCFrameStatus(rawValue: status) == .complete
    else { return }
    let isWaitedFor = lock.withLock {
      defer { newest = (buffer, at) }
      return newest != nil
    }
    if !isWaitedFor { lines.async { self.writeNewest() } }
  }

  /// A reader that fell behind gets the newest picture, and none of those before it.
  private func writeNewest() {
    let taken = lock.withLock {
      defer { newest = nil }
      return newest
    }
    guard let (buffer, at) = taken, let jpeg = jpegOf(buffer) else { return }
    writeLine(
      lineOf([
        "type": "picture", "at": at, "width": CVPixelBufferGetWidth(buffer),
        "height": CVPixelBufferGetHeight(buffer), "jpeg": jpeg.base64EncodedString(),
      ]))
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    lines.async {
      guard stream === self.stream else { return }
      say("the recording stopped: \(error.localizedDescription)")
      exit(1)
    }
  }

  private func jpegOf(_ buffer: CVPixelBuffer) -> Data? {
    var image: CGImage?
    VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &image)
    let data = NSMutableData()
    guard let image,
      let file = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      file, image, [kCGImageDestinationLossyCompressionQuality: pictureQuality] as CFDictionary)
    return CGImageDestinationFinalize(file) ? data as Data : nil
  }
}

// MARK: - The accessibility tree

/// What the program tells a screen reader. An element is named by its number in the last tree that was asked for.
final class Tree {
  private var number = 0
  private var elements: [AXUIElement] = []
  /// Whether the last tree is not whole: too large, too deep, or of a program that stopped answering.
  private var isCut = false
  private var isSilent = false

  func read(of pid: pid_t) -> [String: Any] {
    let program = AXUIElementCreateApplication(pid)
    // Programs made with Electron tell nothing until they are asked to.
    AXUIElementSetAttributeValue(program, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    number += 1
    elements = []
    isCut = false
    isSilent = false
    let windows = (attribute(program, kAXWindowsAttribute) as? [AXUIElement] ?? []).compactMap { node($0, at: 1) }
    return ["type": "tree", "at": now(), "tree": number, "windows": windows, "isCut": isCut || isSilent]
  }

  func element(_ index: Int, of tree: Int) -> AXUIElement? {
    tree == number && elements.indices.contains(index) ? elements[index] : nil
  }

  /// The scroll bar that moves what is at a point, and the value that moves it by so many points. The system throws away
  /// a turn of the wheel that is sent to one program, so its page is moved by its bar.
  func bar(_ name: String, of pid: pid_t, at point: CGPoint, by distance: Double) -> (bar: AXUIElement, value: Double)? {
    isSilent = false
    var found: AXUIElement?
    let program = AXUIElementCreateApplication(pid)
    guard AXUIElementCopyElementAtPosition(program, Float(point.x), Float(point.y), &found) == .success else { return nil }
    for _ in 0..<mostDeep {
      guard let element = found else { return nil }
      if let bar = one(element, name), let value = attribute(bar, kAXValueAttribute) as? Double,
        let hidden = hidden(in: element, by: bar, isDown: name == kAXVerticalScrollBarAttribute), hidden > 0
      {
        return (bar, max(0, min(1, value + distance / hidden)))
      }
      found = one(element, kAXParentAttribute)
    }
    return nil
  }

  /// How many points of a scrolled page are out of sight: by the page's own size, or else by how much of its track the
  /// bar's knob leaves free.
  private func hidden(in area: AXUIElement, by bar: AXUIElement, isDown: Bool) -> Double? {
    let side = isDown ? 3 : 2
    guard let shown = frame(of: area)?[side] else { return nil }
    let pages = (attribute(area, kAXContentsAttribute) as? [AXUIElement] ?? []).compactMap { frame(of: $0)?[side] }
    if let page = pages.max(), page > shown { return page - shown }
    let parts = attribute(bar, kAXChildrenAttribute) as? [AXUIElement] ?? []
    let knob = parts.first { attribute($0, kAXRoleAttribute) as? String == kAXValueIndicatorRole }
    guard let track = frame(of: bar)?[side], let size = knob.flatMap({ frame(of: $0) })?[side], size > 0 else { return nil }
    return shown * (track / size - 1)
  }

  private func one(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attribute(element, name), CFGetTypeID(value as CFTypeRef) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
  }

  private func attribute(_ element: AXUIElement, _ name: String) -> Any? {
    // Each question to a program that hangs waits as long as the first did.
    guard !isSilent else { return nil }
    var value: CFTypeRef?
    let answer = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    isSilent = answer == .cannotComplete
    return answer == .success ? value : nil
  }

  private func node(_ element: AXUIElement, at depth: Int) -> [String: Any]? {
    guard !isSilent, elements.count < mostElements, depth <= mostDeep else {
      isCut = true
      return nil
    }
    var fields: [String: Any] = ["element": elements.count]
    elements.append(element)
    for (key, name) in [
      ("role", kAXRoleAttribute), ("title", kAXTitleAttribute), ("description", kAXDescriptionAttribute),
    ] {
      if let text = attribute(element, name) as? String, !text.isEmpty { fields[key] = text }
    }
    switch attribute(element, kAXValueAttribute) {
    case let text as String: fields["value"] = text
    case let number as NSNumber where number.doubleValue.isFinite: fields["value"] = number
    default: break
    }
    if let isEnabled = attribute(element, kAXEnabledAttribute) as? Bool { fields["isEnabled"] = isEnabled }
    if let frame = frame(of: element) { fields["frame"] = frame }
    var actions: CFArray?
    if !isSilent, AXUIElementCopyActionNames(element, &actions) == .success, let names = actions as? [String], !names.isEmpty {
      fields["actions"] = names
    }
    let children = (attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).compactMap {
      node($0, at: depth + 1)
    }
    if !children.isEmpty { fields["children"] = children }
    return fields
  }

  private func frame(of element: AXUIElement) -> [Double]? {
    var point = CGPoint.zero
    var size = CGSize.zero
    guard let position = attribute(element, kAXPositionAttribute), let extent = attribute(element, kAXSizeAttribute),
      CFGetTypeID(position as CFTypeRef) == AXValueGetTypeID(), CFGetTypeID(extent as CFTypeRef) == AXValueGetTypeID(),
      AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(extent as! AXValue, .cgSize, &size)
    else { return nil }
    let from = place.screenPoint(.zero)
    let frame = [point.x - from.x, point.y - from.y, size.width, size.height].map(Double.init)
    // JSON has no other numbers.
    return frame.allSatisfy(\.isFinite) ? frame : nil
  }
}

// MARK: - Requests

/// Why a request was not done. One whose program has not answered may have been: that is `unknown`, and never refused.
struct Refusal: Error {
  let reason: String
  var type = "refused"
}

let keyCodes: [String: CGKeyCode] = [
  "return": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53, "forward_delete": 117, "home": 115, "end": 119,
  "page_up": 116, "page_down": 121, "left": 123, "right": 124, "down": 125, "up": 126,
  "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34, "j": 38, "k": 40, "l": 37, "m": 46,
  "n": 45, "o": 31, "p": 35, "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
  "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
]
let modifierFlags: [String: CGEventFlags] = [
  "command": .maskCommand, "shift": .maskShift, "option": .maskAlternate, "control": .maskControl,
]

/// Does in the program what a line asks. Events go to the program itself, so the person's own pointer stays put.
final class Requests {
  private let tree: Tree?

  init(tree: Tree?) {
    self.tree = tree
  }

  /// `done` says that the system took what was asked. What the program made of it is in a later picture.
  func answer(_ line: String) -> [String: Any] {
    guard let asked = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else {
      return ["type": "refused", "reason": "the line is not a JSON object"]
    }
    var answer: [String: Any]
    do {
      answer = try perform(asked)
    } catch {
      let refusal = error as? Refusal ?? Refusal(reason: error.localizedDescription)
      answer = ["type": refusal.type, "reason": refusal.reason]
    }
    if let id = asked["id"] { answer["id"] = id }
    return answer
  }

  /// The process that draws the windows. Nothing is sent to one that has none, or that ended.
  private func program() throws -> pid_t {
    guard let pid = place.pid else { throw Refusal(reason: "the program shows no window") }
    return pid
  }

  private func perform(_ asked: [String: Any]) throws -> [String: Any] {
    guard let tree else { throw Refusal(reason: "the launch was not given --accessibility") }
    switch asked["type"] as? String {
    case "tree": return tree.read(of: try program())
    case "click": try click(asked)
    case "scroll": try scroll(asked, in: tree)
    case "key": try key(asked)
    case "text": try text(asked)
    case "press":
      let action = asked["action"] as? String ?? kAXPressAction
      try act(on: element(asked, in: tree)) { AXUIElementPerformAction($0, action as CFString) }
    case "set":
      guard let value = asked["value"] as? String else { throw Refusal(reason: "set needs a value that is text") }
      try act(on: element(asked, in: tree)) {
        AXUIElementSetAttributeValue($0, kAXValueAttribute as CFString, value as CFString)
      }
    default:
      throw Refusal(reason: "type is none of tree, click, scroll, key, text, press and set")
    }
    return ["type": "done"]
  }

  private func element(_ asked: [String: Any], in tree: Tree) throws -> AXUIElement {
    guard let number = asked["tree"] as? Int, let index = asked["element"] as? Int else {
      throw Refusal(reason: "an element is named by its tree and its number there")
    }
    guard let element = tree.element(index, of: number) else {
      throw Refusal(reason: "the last tree has no such element; ask for the tree again")
    }
    return element
  }

  private func act(on element: AXUIElement, _ action: (AXUIElement) -> AXError) throws {
    let answer = action(element)
    // A program that did not answer, or that says only that something failed, may have done it all the same.
    if answer == .cannotComplete || answer == .failure {
      throw Refusal(
        reason: "the program did not say it was done (AXError \(answer.rawValue)); look at it before asking again",
        type: "unknown")
    }
    guard answer == .success else { throw Refusal(reason: "the program did not take it (AXError \(answer.rawValue))") }
  }

  private func point(_ asked: [String: Any]) throws -> CGPoint {
    guard let x = asked["x"] as? Double, let y = asked["y"] as? Double else {
      throw Refusal(reason: "x and y are the place in the picture")
    }
    return place.screenPoint(CGPoint(x: x, y: y))
  }

  private func post(_ event: CGEvent?) throws {
    guard let event else { throw Refusal(reason: "the system made no event of it") }
    event.postToPid(try program())
  }

  /// The program's front window at a point, and its place on the screen. A click that does not come from the pointer has
  /// to name it.
  private func window(at point: CGPoint) throws -> (number: Int, frame: CGRect)? {
    let pid = try program()
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[CFString: Any]] ?? []
    for window in windows where window[kCGWindowOwnerPID] as? pid_t == pid {
      if let bounds = window[kCGWindowBounds], let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary),
        frame.contains(point), let number = window[kCGWindowNumber] as? Int
      {
        return (number, frame)
      }
    }
    return nil
  }

  private func click(_ asked: [String: Any]) throws {
    let at = try point(asked)
    guard let window = try window(at: at) else { throw Refusal(reason: "the program has no window there") }
    let isRight = asked["button"] as? String == "right"
    let down: NSEvent.EventType = isRight ? .rightMouseDown : .leftMouseDown
    let up: NSEvent.EventType = isRight ? .rightMouseUp : .leftMouseUp
    try post(mouse(.mouseMoved, at: at, in: window, number: 0, count: 0))
    usleep(moveFor)
    for count in 1...max(1, min(3, asked["count"] as? Int ?? 1)) {
      // The press and the release of one click share a number, and the next click has another.
      let number = now() % Int(Int32.max)
      try post(mouse(down, at: at, in: window, number: number, count: count))
      usleep(holdFor)
      // Made after the hold: an event carries the time it was made, and a program may measure the press by it.
      try post(mouse(up, at: at, in: window, number: number, count: count))
    }
  }

  /// A pointer event of AppKit's, which alone carries the window's number: without it the program gives the event to no
  /// window. Its point is counted from the window's upper left corner, and upwards from the lower edge of the main display.
  private func mouse(
    _ kind: NSEvent.EventType, at: CGPoint, in window: (number: Int, frame: CGRect), number: Int, count: Int
  ) throws -> CGEvent? {
    let inWindow = CGPoint(
      x: at.x - window.frame.minX, y: CGDisplayBounds(CGMainDisplayID()).height - (at.y - window.frame.minY))
    let isPressed = kind == .leftMouseDown || kind == .rightMouseDown
    let event = NSEvent.mouseEvent(
      with: kind, location: inWindow, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: window.number, context: nil, eventNumber: number, clickCount: count, pressure: isPressed ? 1 : 0
    )?.cgEvent
    event?.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(try program()))
    event?.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.number))
    event?.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.number))
    return event
  }

  private func scroll(_ asked: [String: Any], in tree: Tree) throws {
    let at = try point(asked)
    let pid = try program()
    let bars = try [("down", kAXVerticalScrollBarAttribute), ("right", kAXHorizontalScrollBarAttribute)].compactMap {
      (way, name) -> (bar: AXUIElement, value: Double)? in
      guard let distance = asked[way] as? Double, distance != 0 else { return nil }
      guard let found = tree.bar(name, of: pid, at: at, by: distance) else {
        throw Refusal(reason: "nothing there has a scroll bar for \(way); press an element's own action or a key instead")
      }
      return found
    }
    for (bar, value) in bars {
      try act(on: bar) { AXUIElementSetAttributeValue($0, kAXValueAttribute as CFString, value as CFNumber) }
    }
  }

  private func key(_ asked: [String: Any]) throws {
    guard let name = asked["key"] as? String, let code = keyCodes[name] else {
      throw Refusal(reason: "key is none of \(keyCodes.keys.sorted().joined(separator: ", "))")
    }
    var flags: CGEventFlags = []
    for modifier in asked["modifiers"] as? [String] ?? [] {
      guard let flag = modifierFlags[modifier] else { throw Refusal(reason: "there is no modifier \(modifier)") }
      flags.insert(flag)
    }
    for isDown in [true, false] {
      let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: isDown)
      event?.flags = flags
      try post(event)
    }
  }

  private func text(_ asked: [String: Any]) throws {
    guard let text = asked["text"] as? String else { throw Refusal(reason: "text needs the text to type") }
    var piece: [UInt16] = []
    func send() throws {
      for isDown in [true, false] where !piece.isEmpty {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: isDown)
        event?.flags = []
        event?.keyboardSetUnicodeString(stringLength: piece.count, unicodeString: piece)
        try post(event)
      }
      piece = []
    }
    // A character is never cut in two.
    for character in text {
      let units = Array(String(character).utf16)
      if piece.count + units.count > textPiece { try send() }
      piece += units
    }
    try send()
  }
}

// MARK: - What a person allowed

/// What is still to be allowed. These questions never make the system ask the person.
func missing(_ isActing: Bool) -> [String] {
  var names: [String] = []
  if !CGPreflightScreenCaptureAccess() { names.append("Screen & System Audio Recording") }
  if isActing && !AXIsProcessTrusted() { names.append("Accessibility") }
  return names
}

func explain(_ names: [String]) {
  say(
    "macOS does not let this program show windows yet: allow \(names.joined(separator: " and ")) in System Settings, "
      + "Privacy & Security, for the program that starts seatd-pipe, or have macOS ask with seatd-window --allow")
}

// MARK: - The command

var pid: pid_t?
var rate = defaultRate
var isActing = false
var mode: String?
var words = CommandLine.arguments.dropFirst().makeIterator()
while let word = words.next() {
  switch word {
  case "--check" where mode == nil, "--allow" where mode == nil: mode = word
  case "--of" where mode == nil:
    mode = word
    pid = words.next().flatMap { pid_t($0) }.flatMap { $0 > 1 ? $0 : nil }
  case "--fps": rate = words.next().flatMap { Int($0) } ?? 0
  case "--accessibility": isActing = true
  default: mode = "usage"
  }
}
guard let mode, mode != "usage", (1...mostRate).contains(rate), (mode == "--of") == (pid != nil) else {
  FileHandle.standardError.write(Data("\(usage)\n".utf8))
  exit(usageExit)
}
if mode == "--allow" {
  CGRequestScreenCaptureAccess()
  if isActing {
    AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
  }
}
let absent = missing(isActing)
if !absent.isEmpty {
  explain(absent)
  exit(notAllowedExit)
}
guard let pid else { exit(0) }

signal(SIGPIPE, SIG_IGN)
// A command has no connection to the window server until it asks for something there, and recording needs one.
_ = CGMainDisplayID()
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), answerWithin)
let place = Place()
let program = watch(pid) { exit(0) }
let pictures = Pictures(of: pid, rate: rate, place: place)
pictures.begin()
let requests = Requests(tree: isActing ? Tree() : nil)
// One request at a time, apart from the pictures, so that a program slow to answer holds up nothing but the next one.
// The end of the requests is not the end of the recording.
let asking = Thread {
  while let line = readLine() {
    let answer = lineOf(requests.answer(line))
    lines.sync { writeLine(answer) }
  }
}
// A tree is read as deep as it is nested.
asking.stackSize = 8 << 20
asking.start()
dispatchMain()
