// mapd — keeps one Bluetooth MAP (Message Access Profile) session open to one
// iPhone and exposes it as line-delimited JSON on stdin/stdout. map-bridge.mjs
// spawns one per line. Protocol: see exports/map-bridge-spec.md ("mapd protocol").
//
//   mapd --addr E8-A7-30-12-CF-D3 [--channel 2] [--poll-ms 3000]
//
// stdout events: status / inbound / sent / send_failed / pong (one JSON per line)
// stdin commands: {"cmd":"send","req","to","text"} / {"cmd":"ping","req"}
// stderr: human-readable log.
//
// Everything Bluetooth runs on the main thread in one sequential loop, so a send
// can never interleave with an inbox poll inside one OBEX session. stdin is read
// on a background thread and only enqueues.
//
// Build: swiftc -O mapd.swift -o mapd   (macOS 12+, links IOBluetooth)

import Foundation
import IOBluetooth

// MARK: - args / io

func argValue(_ name: String) -> String? {
  let a = CommandLine.arguments
  guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
  return a[i + 1]
}
let address: String = argValue("--addr") ?? ""
if address.isEmpty {
  FileHandle.standardError.write("usage: mapd --addr XX-XX-XX-XX-XX-XX [--channel 2] [--poll-ms 3000]\n".data(using: .utf8)!)
  exit(2)
}
let channelID = BluetoothRFCOMMChannelID(UInt8(argValue("--channel") ?? "2") ?? 2)
let pollInterval = Double(argValue("--poll-ms") ?? "3000").map { $0 / 1000 } ?? 3
let hfpChannelID = BluetoothRFCOMMChannelID(UInt8(argValue("--hfp-channel") ?? "8") ?? 8)


let outLock = NSLock()
func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
  outLock.lock(); defer { outLock.unlock() }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}
func log(_ s: String) {
  FileHandle.standardError.write("[mapd \(address)] \(s)\n".data(using: .utf8)!)
}

// MARK: - command queue (stdin thread → main loop)

struct SendCmd { let req: String; let to: String; let text: String }
let queueLock = NSLock()
var pendingSends: [SendCmd] = []
var pendingMarkReads: [(req: String, handle: String)] = []
var connectedFlag = false  // read by the stdin thread for pings
var stdinClosed = false

Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = obj["cmd"] as? String else { log("bad command line ignored"); continue }
    let req = obj["req"] as? String ?? ""
    switch cmd {
    case "send":
      let to = obj["to"] as? String ?? "", text = obj["text"] as? String ?? ""
      if to.isEmpty || text.isEmpty { emit(["ev": "send_failed", "req": req, "error": "to and text required"]); continue }
      queueLock.lock(); pendingSends.append(SendCmd(req: req, to: to, text: text)); queueLock.unlock()
    case "markread":
      let handle = obj["handle"] as? String ?? ""
      if handle.isEmpty { emit(["ev": "markread_failed", "req": req, "error": "handle required"]); continue }
      queueLock.lock(); pendingMarkReads.append((req: req, handle: handle)); queueLock.unlock()
    case "ping":
      queueLock.lock(); let c = connectedFlag; queueLock.unlock()
      emit(["ev": "pong", "req": req, "connected": c])
    default:
      log("unknown cmd \(cmd)")
    }
  }
  queueLock.lock(); stdinClosed = true; queueLock.unlock()
}

// MARK: - OBEX helpers

func u16(_ v: Int) -> [UInt8] { [UInt8(v >> 8 & 0xff), UInt8(v & 0xff)] }
func hdrUnicode(_ id: UInt8, _ s: String) -> [UInt8] {
  var b = [UInt8](); for u in s.utf16 { b += u16(Int(u)) }; if !s.isEmpty { b += [0, 0] }
  return [id] + u16(3 + b.count) + b
}
func hdrBytes(_ id: UInt8, _ b: [UInt8]) -> [UInt8] { [id] + u16(3 + b.count) + b }
func hdrAscii(_ id: UInt8, _ s: String) -> [UInt8] { hdrBytes(id, Array(s.utf8) + [0]) }
func headers(_ b: [UInt8]) -> [(UInt8, [UInt8])] {
  var out = [(UInt8, [UInt8])](); var i = 0
  while i < b.count {
    let id = b[i]
    switch id & 0xC0 {
    case 0xC0: out.append((id, Array(b[(i + 1)..<min(i + 5, b.count)]))); i += 5
    case 0x80: if i + 1 < b.count { out.append((id, [b[i + 1]])) }; i += 2
    default:
      guard i + 2 < b.count else { return out }
      let l = Int(b[i + 1]) << 8 | Int(b[i + 2])
      if l < 3 { return out }
      out.append((id, Array(b[(i + 3)..<min(i + l, b.count)]))); i += l
    }
  }
  return out
}
func hex(_ c: UInt8) -> String { String(format: "0x%02X", c) }

let MAS_UUID: [UInt8] = [0xbb, 0x58, 0x2b, 0x40, 0x42, 0x0c, 0x11, 0xdb, 0xb0, 0xde, 0x08, 0x00, 0x20, 0x0c, 0x9a, 0x66]
let OUR_MAX_PACKET = 0x2000

enum MapError: Error { case io(String), refused(String) }

final class Session: NSObject, IOBluetoothRFCOMMChannelDelegate {
  var channel: IOBluetoothRFCOMMChannel?
  var buf = [UInt8]()
  var closed = false
  var connID: [UInt8] = []
  var peerMax = 0x400
  var mtu = 600

  func rfcommChannelData(_ c: IOBluetoothRFCOMMChannel!, data p: UnsafeMutableRawPointer!, length n: Int) {
    buf += Array(UnsafeRawBufferPointer(start: p, count: n))
  }
  func rfcommChannelClosed(_ c: IOBluetoothRFCOMMChannel!) { closed = true }

  func open() throws {
    guard let dev = IOBluetoothDevice(addressString: address) else { throw MapError.io("bad address") }
    var ch: IOBluetoothRFCOMMChannel? = nil
    let r = dev.openRFCOMMChannelSync(&ch, withChannelID: channelID, delegate: self)
    guard r == kIOReturnSuccess, let c = ch else { throw MapError.io(String(format: "rfcomm open failed 0x%x", r)) }
    channel = c; closed = false; mtu = max(Int(c.getMTU()), 64)
    let resp = try op(0x80, [0x10, 0x00] + u16(OUR_MAX_PACKET) + hdrBytes(0x46, MAS_UUID), withConn: false)
    if resp.code == 0xC3 { throw MapError.refused("forbidden: turn on Show Notifications for this Mac on the iPhone") }
    guard resp.code == 0xA0, resp.rest.count >= 4 else { throw MapError.refused("connect refused \(hex(resp.code))") }
    peerMax = Int(resp.rest[2]) << 8 | Int(resp.rest[3])
    connID = []
    for (id, v) in headers(Array(resp.rest[4...])) where id == 0xCB { connID = v }
    for name in ["", "telecom", "msg"] {
      let r = try op(0x85, name.isEmpty ? hdrBytes(0x01, []) : hdrUnicode(0x01, name), pre: [0x02, 0x00])
      guard r.code == 0xA0 else { throw MapError.io("setpath \(name) \(hex(r.code))") }
    }
  }

  func close() {
    if let c = channel, !closed {
      _ = try? op(0x81, [], timeout: 3)
      c.close()
    }
    channel = nil; closed = true
  }

  /// One OBEX request/response. Body excludes opcode+length; ConnectionID is prepended.
  func op(_ opcode: UInt8, _ body: [UInt8], pre: [UInt8] = [], withConn: Bool = true, timeout: TimeInterval = 20) throws -> (code: UInt8, rest: [UInt8]) {
    guard let c = channel, !closed else { throw MapError.io("channel closed") }
    // `pre` = fixed fields that precede headers (SETPATH flags/constants).
    let full = pre + (withConn && !connID.isEmpty ? [0xCB] + connID : []) + body
    var pkt = [opcode] + u16(3 + full.count) + full
    buf.removeAll()
    while !pkt.isEmpty {
      var chunk = Array(pkt.prefix(mtu)); pkt.removeFirst(chunk.count)
      let w = c.writeSync(&chunk, length: UInt16(chunk.count))
      if w != kIOReturnSuccess { throw MapError.io(String(format: "write failed 0x%x", w)) }
    }
    let end = Date().addingTimeInterval(timeout)
    while Date() < end && !closed {
      if buf.count >= 3, buf.count >= (Int(buf[1]) << 8 | Int(buf[2])) { break }
      RunLoop.current.run(until: Date().addingTimeInterval(0.02))
    }
    guard buf.count >= 3 else { throw MapError.io(closed ? "channel closed" : "response timeout") }
    let len = Int(buf[1]) << 8 | Int(buf[2])
    guard buf.count >= len, len >= 3 else { throw MapError.io("short response") }
    let p = Array(buf.prefix(len))
    return (p[0], Array(p[3...]))
  }

  func get(_ hs: [UInt8]) throws -> (UInt8, [UInt8]) {
    var body = [UInt8](); var r = try op(0x83, hs)
    while true {
      for (id, v) in headers(r.rest) where id == 0x48 || id == 0x49 { body += v }
      if r.code != 0x90 { return (r.code, body) }
      r = try op(0x83, [])
    }
  }

  /// PushMessage into outbox; returns the phone's message handle.
  func push(to: String, text: String) throws -> String {
    let clean = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\n", with: "\r\n")
    let msg = "BEGIN:MSG\r\n\(clean)\r\nEND:MSG\r\n"
    let vcard = "BEGIN:VCARD\r\nVERSION:2.1\r\nN:\r\nTEL:\(to)\r\nEND:VCARD\r\n"
    let bmsg = "BEGIN:BMSG\r\nVERSION:1.0\r\nSTATUS:READ\r\nTYPE:SMS_GSM\r\nFOLDER:TELECOM/MSG/OUTBOX\r\n\(vcard)BEGIN:BENV\r\n\(vcard)BEGIN:BBODY\r\nCHARSET:UTF-8\r\nLENGTH:\(msg.utf8.count)\r\n\(msg)END:BBODY\r\nEND:BENV\r\nEND:BMSG\r\n"
    var payload = Array(bmsg.utf8)
    let first = hdrUnicode(0x01, "outbox") + hdrAscii(0x42, "x-bt/message") + hdrBytes(0x4C, [0x14, 0x01, 0x01])
    // Room for body per packet: peer max minus opcode/len (3), connID (5), body header (3), first-packet headers.
    let limit = max(min(peerMax, OUR_MAX_PACKET), 255)
    var isFirst = true
    while true {
      let extra = isFirst ? first.count : 0
      let room = limit - 3 - 5 - 3 - extra
      guard room > 16 else { throw MapError.io("peer packet size too small") }
      let chunk = Array(payload.prefix(room)); payload.removeFirst(chunk.count)
      let last = payload.isEmpty
      let r = try op(last ? 0x82 : 0x02, (isFirst ? first : []) + hdrBytes(last ? 0x49 : 0x48, chunk))
      isFirst = false
      if last {
        guard r.code == 0xA0 else { throw MapError.io("push refused \(hex(r.code))") }
        for (id, v) in headers(r.rest) where id == 0x01 {
          return String(decoding: stride(from: 1, to: v.count, by: 2).map { v[$0] }.filter { $0 != 0 }, as: UTF8.self)
        }
        return ""
      }
      guard r.code == 0x90 else { throw MapError.io("push chunk refused \(hex(r.code))") }
    }
  }

  func inboxListing(max n: Int = 50) throws -> [[String: String]] {
    let (code, body) = try get(hdrUnicode(0x01, "inbox") + hdrAscii(0x42, "x-bt/MAP-msg-listing") + hdrBytes(0x4C, [0x01, 0x02] + u16(n)))
    guard code == 0xA0 else { throw MapError.io("listing \(hex(code))") }
    let p = ListingParser(); let x = XMLParser(data: Data(body)); x.delegate = p; _ = x.parse()
    return p.msgs
  }

  func message(_ handle: String) throws -> String? {
    let (code, body) = try get(hdrUnicode(0x01, handle) + hdrAscii(0x42, "x-bt/message") + hdrBytes(0x4C, [0x0A, 0x01, 0x00, 0x14, 0x01, 0x01]))
    guard code == 0xA0 else { return nil }
    let s = String(decoding: body, as: UTF8.self)
    guard let a = s.range(of: "BEGIN:MSG\r\n"), let b = s.range(of: "\r\nEND:MSG", options: .backwards), a.upperBound <= b.lowerBound else { return nil }
    return String(s[a.upperBound..<b.lowerBound]).replacingOccurrences(of: "\r\n", with: "\n")
  }

  /// SetMessageStatus(readStatus=yes) for one message handle (MAP 5.7):
  /// tells the phone the message was read, which is what makes the sender's
  /// phone show a read receipt (when read receipts are on for the line).
  /// Verified on a real iPhone (12 Pro, iOS 26) 2026-12-17: response 0xA0
  /// and the conversation's unread dot cleared. Returns the response code.
  func setRead(_ handle: String) throws -> UInt8 {
    // Application Parameters: StatusIndicator(0x17)=readStatus(0x00),
    // StatusValue(0x18)=yes(0x01); EndOfBody filler byte '0' (0x30).
    let apparams: [UInt8] = [0x17, 0x01, 0x00, 0x18, 0x01, 0x01]
    let body = hdrUnicode(0x01, handle) + hdrAscii(0x42, "x-bt/messageStatus") + hdrBytes(0x4C, apparams) + hdrBytes(0x49, [0x30])
    let r = try op(0x82, body)
    return r.code
  }
}

final class ListingParser: NSObject, XMLParserDelegate {
  var msgs: [[String: String]] = []
  func parser(_ p: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String] = [:]) {
    if name == "msg" { msgs.append(attributes) }
  }
}

// MARK: - phone snapshot over Hands-Free (battery / signal / carrier / own number)

/// Opens the iPhone's Hands-Free Audio Gateway channel just long enough to read
/// its indicators (AT+CIND), carrier (AT+COPS) and subscriber number (AT+CNUM),
/// then closes it. It completes the service-level connection (AT+CMER) like a
/// car kit would — iOS drops the whole Bluetooth link if that's left half-done —
/// but never opens an audio link, and hangs up the channel within seconds.
final class HfpReader: NSObject, IOBluetoothRFCOMMChannelDelegate {
  var text = ""; var closed = false
  func rfcommChannelData(_ c: IOBluetoothRFCOMMChannel!, data p: UnsafeMutableRawPointer!, length n: Int) {
    text += String(decoding: UnsafeRawBufferPointer(start: p, count: n), as: UTF8.self)
  }
  func rfcommChannelClosed(_ c: IOBluetoothRFCOMMChannel!) { closed = true }

  func snapshot() -> [String: Any]? {
    guard let dev = IOBluetoothDevice(addressString: address) else { return nil }
    var ch: IOBluetoothRFCOMMChannel? = nil
    guard dev.openRFCOMMChannelSync(&ch, withChannelID: hfpChannelID, delegate: self) == kIOReturnSuccess, let c = ch else { return nil }
    defer { c.close() }
    func at(_ cmd: String) -> String {
      text = ""
      var b = Array((cmd + "\r").utf8); _ = c.writeSync(&b, length: UInt16(b.count))
      let end = Date().addingTimeInterval(3)
      while Date() < end && !closed && !(text.contains("OK\r") || text.contains("ERROR")) { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
      return text
    }
    _ = at("AT+BRSF=0")
    var out: [String: Any] = ["ev": "phone"]
    // +CIND: ("service",(0-1)),("call",(0-1)),...  then  +CIND: 1,0,0,5,2,0,0
    let names = at("AT+CIND=?").components(separatedBy: "(\"").dropFirst().map { String($0.prefix { $0 != "\"" }) }
    if let line = at("AT+CIND?").components(separatedBy: "\r\n").first(where: { $0.hasPrefix("+CIND:") }) {
      let values = line.dropFirst(6).split(separator: ",").map { Int($0.trimmingCharacters(in: .whitespaces)) }
      for (i, name) in names.enumerated() where i < values.count {
        if let v = values[i] {
          switch name {
          case "battchg": out["battery"] = v
          case "signal": out["signal"] = v
          case "service": out["service"] = v
          case "roam": out["roam"] = v
          case "call": out["call"] = v
          default: break
          }
        }
      }
    }
    _ = at("AT+CMER=3,0,0,1")
    _ = at("AT+COPS=3,0")
    if let line = at("AT+COPS?").components(separatedBy: "\r\n").first(where: { $0.hasPrefix("+COPS:") }),
       let a = line.firstIndex(of: "\""), let b = line.lastIndex(of: "\""), a < b {
      out["carrier"] = String(line[line.index(after: a)..<b])
    }
    if let line = at("AT+CNUM").components(separatedBy: "\r\n").first(where: { $0.hasPrefix("+CNUM:") }) {
      let f = line.dropFirst(6).split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\" ")) }
      if f.count >= 3, !f[1].isEmpty { out["number"] = (f[2] == "145" && !f[1].hasPrefix("+") ? "+" : "") + f[1] }
    }
    return out.count > 1 ? out : nil
  }
}

// `mapd --snapshot --addr X`: one Hands-Free read, print it, exit. Run as its
// own short process by map-bridge (2026-12-11: doing this inside the long-lived
// MAP process, without completing the SLC, made iOS drop the whole link).
if CommandLine.arguments.contains("--snapshot") {
  if let snap = HfpReader().snapshot() { emit(snap); exit(0) }
  log("phone snapshot unavailable"); exit(1)
}

// MARK: - main loop

let session = Session()
var connected = false
var backoff: TimeInterval = 3
var nextConnectAt = Date()
var nextPollAt = Date()
var seenHandles = Set<String>()
var seenOrder: [String] = []

func setConnected(_ c: Bool, _ error: String? = nil) {
  guard c != connected || error != nil else { return }
  connected = c
  queueLock.lock(); connectedFlag = c; queueLock.unlock()
  var ev: [String: Any] = ["ev": "status", "connected": c]
  if let e = error { ev["error"] = e }
  emit(ev)
  log(c ? "connected" : "disconnected\(error.map { ": \($0)" } ?? "")")
}

func dropConnection(_ why: String) {
  session.close()
  setConnected(false, why)
  nextConnectAt = Date().addingTimeInterval(2 + Double.random(in: 0...3))
}

func remember(_ h: String) {
  if seenHandles.insert(h).inserted { seenOrder.append(h) }
  if seenOrder.count > 5000 { seenHandles.remove(seenOrder.removeFirst()) }
}

var firstPollAfterConnect = true

func poll() {
  let initial = firstPollAfterConnect
  do {
    let list = try session.inboxListing()
    for m in list {
      guard let h = m["handle"], !seenHandles.contains(h) else { continue }
      remember(h)
      let body = (try? session.message(h)) ?? nil
      emit([
        "ev": "inbound", "handle": h,
        "from": m["sender_addressing"] ?? "", "name": m["sender_name"] ?? "",
        "recipient": m["recipient_addressing"] ?? "", "datetime": m["datetime"] ?? "",
        "body": body ?? m["subject"] ?? "", "type": m["type"] ?? "",
        // true = already on the phone when this session connected (history), not a live arrival.
        "initial": initial,
      ])
    }
    firstPollAfterConnect = false
  } catch {
    dropConnection("poll: \(error)")
  }
}

emit(["ev": "status", "connected": false])
while true {
  queueLock.lock(); let done = stdinClosed; queueLock.unlock()
  if done { log("stdin closed, exiting"); session.close(); exit(0) }

  if !connected {
    // Fail queued sends fast instead of letting them wait on a dead link.
    queueLock.lock(); let stale = pendingSends; pendingSends.removeAll()
    let staleMarks = pendingMarkReads; pendingMarkReads.removeAll(); queueLock.unlock()
    for s in stale { emit(["ev": "send_failed", "req": s.req, "error": "phone not connected"]) }
    for m in staleMarks { emit(["ev": "markread_failed", "req": m.req, "error": "phone not connected"]) }

    if Date() >= nextConnectAt {
      do {
        try session.open()
        backoff = 3
        setConnected(true)
        firstPollAfterConnect = true
        nextPollAt = Date()
      } catch MapError.refused(let why) {
        session.close()
        setConnected(false, why)
        nextConnectAt = Date().addingTimeInterval(60)
      } catch {
        session.close()
        if backoff >= 12 { setConnected(false, "\(error)") } else { log("connect failed: \(error)") }
        // Jitter avoids two mapd processes paging at the same instant.
        nextConnectAt = Date().addingTimeInterval(backoff + Double.random(in: 0...3))
        backoff = min(backoff * 2, 60)
      }
    }
  } else {
    if session.closed { dropConnection("channel closed by phone"); continue }

    // Mark-reads go first: the bridge queues one right before a reply job,
    // so the read receipt lands just before our text does.
    queueLock.lock(); let markJob = pendingMarkReads.isEmpty ? nil : pendingMarkReads.removeFirst(); queueLock.unlock()
    if let m = markJob {
      do {
        let code = try session.setRead(m.handle)
        emit(["ev": "markread", "req": m.req, "handle": m.handle, "code": String(format: "0x%02X", code)])
      } catch MapError.io(let why) {
        emit(["ev": "markread_failed", "req": m.req, "error": why])
        dropConnection("markread: \(why)")
      } catch {
        emit(["ev": "markread_failed", "req": m.req, "error": "\(error)"])
      }
      continue
    }

    queueLock.lock(); let job = pendingSends.isEmpty ? nil : pendingSends.removeFirst(); queueLock.unlock()
    if let s = job {
      do {
        let handle = try session.push(to: s.to, text: s.text)
        emit(["ev": "sent", "req": s.req, "handle": handle])
      } catch MapError.io(let why) {
        emit(["ev": "send_failed", "req": s.req, "error": why])
        dropConnection("send: \(why)")
      } catch {
        emit(["ev": "send_failed", "req": s.req, "error": "\(error)"])
      }
      continue
    }

    if Date() >= nextPollAt {
      poll()
      nextPollAt = Date().addingTimeInterval(pollInterval)
    }
  }
  RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
