// btctl — a tiny IOBluetooth CLI for the phone hub.
//
//   btctl list            paired devices as JSON
//   btctl connect <addr>  open the ACL link, wait up to 20 s
//   btctl pair <addr>     pair with a device, wait up to 60 s
//   btctl unpair <addr>   forget a paired device (a reset iPhone keeps an
//                         address the Mac still holds stale keys for, and
//                         every link then fails until the pairing is removed)
//
// Addresses may use ':' or '-' separators, in any case. Every command prints
// one JSON object (or array) on stdout: list → an array of
// {address,name,connected,paired}; connect/pair → {ok:true} or
// {ok:false,error:"…"}. Exit 0 on success, 1 on failure, 2 on bad usage.
//
// The hub's lib/bluetooth.mjs calls this; the MacBook-era
// `system_profiler -json SPBluetoothDataType` is only a fallback.
//
// Build: swiftc -O btctl.swift -o btctl   (macOS 12+, links IOBluetooth)

import Foundation
import IOBluetooth

// MARK: - output helpers

func emit(_ value: Any, exitCode: Int32) -> Never {
  if let data = try? JSONSerialization.data(withJSONObject: value),
     let text = String(data: data, encoding: .utf8) {
    print(text)
  }
  exit(exitCode)
}

func fail(_ message: String) -> Never {
  emit(["ok": false, "error": message], exitCode: 1)
}

/// "e8:a7:30:12:cf:d3" / "E8A73012CFD3"-style input → "E8-A7-30-12-CF-D3".
/// IOBluetoothDevice(addressString:) only accepts the dashed form.
func normalizeAddress(_ raw: String) -> String? {
  let dashed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    .uppercased()
    .replacingOccurrences(of: ":", with: "-")
  let parts = dashed.components(separatedBy: "-")
  guard parts.count == 6 else { return nil }
  for part in parts where part.count != 2 || !part.allSatisfy({ $0.isHexDigit }) {
    return nil
  }
  return dashed
}

func addressString(_ device: IOBluetoothDevice) -> String {
  (device.addressString ?? "").uppercased().replacingOccurrences(of: ":", with: "-")
}

func runLoop(for seconds: TimeInterval) {
  RunLoop.current.run(until: Date().addingTimeInterval(seconds))
}

// MARK: - list

func listDevices() -> Never {
  let devices = (IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice]) ?? []
  // pairedDevices() can list one device twice (one per profile); the hub
  // matches by address, so collapse duplicates and keep the connected/name one.
  var byAddress: [String: [String: Any]] = [:]
  for device in devices {
    let address = addressString(device)
    guard !address.isEmpty else { continue }
    let name = device.name ?? device.nameOrAddress ?? ""
    let connected = device.isConnected()
    if let existing = byAddress[address] {
      byAddress[address] = [
        "address": address,
        "name": (existing["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? name,
        "connected": (existing["connected"] as? Bool ?? false) || connected,
        "paired": (existing["paired"] as? Bool ?? false) || device.isPaired(),
      ]
    } else {
      byAddress[address] = [
        "address": address,
        "name": name,
        "connected": connected,
        "paired": device.isPaired(),
      ]
    }
  }
  // Stable order keeps status files/dashboards from flapping.
  let rows = byAddress.values.sorted {
    ($0["address"] as? String ?? "") < ($1["address"] as? String ?? "")
  }
  emit(rows, exitCode: 0)
}

// MARK: - connect

func connect(_ address: String) -> Never {
  guard let device = IOBluetoothDevice(addressString: address) else {
    fail("no such device")
  }

  // openConnection() is asynchronous: it returns as soon as the request is
  // queued and completes on the run loop, so wait for isConnected().
  let status = device.openConnection()
  if status != kIOReturnSuccess {
    fail(String(format: "openConnection failed (0x%x)", status))
  }

  let deadline = Date().addingTimeInterval(20)
  while Date() < deadline {
    if device.isConnected() { emit(["ok": true], exitCode: 0) }
    runLoop(for: 0.1)
  }
  fail("connection timed out after 20 s")
}

// MARK: - pair

final class PairDelegate: NSObject, IOBluetoothDevicePairDelegate {
  var finished = false
  var error: String? = nil

  func devicePairingFinished(_ sender: Any!, error: IOReturn) {
    if error == kIOReturnSuccess {
      self.error = nil
    } else {
      self.error = String(format: "pairing failed (0x%x)", error)
    }
    finished = true
  }

  func devicePairingStarted(_ sender: Any!) {}

  // Secure Simple Pairing: the iPhone shows the same number and asks to
  // confirm on its screen; the Mac side accepts here (no popup needed).
  func devicePairingUserConfirmationRequest(_ sender: Any!, numericValue: BluetoothNumericValue) {
    FileHandle.standardError.write("confirming pairing code \(numericValue)\n".data(using: .utf8)!)
    (sender as? IOBluetoothDevicePair)?.replyUserConfirmation(true)
  }

  func devicePairingPINCodeRequest(_ sender: Any!) {
    FileHandle.standardError.write("device asked for a PIN code (not supported)\n".data(using: .utf8)!)
  }
}

func pair(_ address: String) -> Never {
  guard let device = IOBluetoothDevice(addressString: address) else {
    fail("no such device")
  }

  guard let pairing = IOBluetoothDevicePair(device: device) else {
    fail("could not create a pairing session")
  }
  let delegate = PairDelegate()
  pairing.delegate = delegate

  let status = pairing.start()
  if status != kIOReturnSuccess {
    fail(String(format: "pairing could not start (0x%x)", status))
  }

  // macOS shows its own pairing dialog for a device that needs one.
  let deadline = Date().addingTimeInterval(60)
  while !delegate.finished && Date() < deadline {
    runLoop(for: 0.1)
  }
  pairing.stop()

  if delegate.finished, let error = delegate.error {
    fail(error)
  }
  if !delegate.finished {
    fail("pairing timed out after 60 s")
  }
  emit(["ok": true], exitCode: 0)
}

// MARK: - unpair

func unpair(_ address: String) -> Never {
  guard let device = IOBluetoothDevice(addressString: address) else {
    fail("unknown device")
  }
  if device.isConnected() { device.closeConnection() }
  // `remove` is IOBluetoothDevice's private "forget this device" (what the
  // Bluetooth pane's Remove does); there is no public API for it.
  let selector = NSSelectorFromString("remove")
  guard device.responds(to: selector) else { fail("this macOS has no IOBluetoothDevice.remove") }
  device.perform(selector)
  Thread.sleep(forTimeInterval: 1)
  if device.isPaired() { fail("still paired after remove") }
  emit(["ok": true], exitCode: 0)
}

// MARK: - main

let args = CommandLine.arguments
let command = args.count > 1 ? args[1].lowercased() : ""

switch command {
case "list":
  listDevices()

case "connect", "pair", "unpair":
  guard args.count > 2 else { fail("usage: btctl \(command) <address>") }
  guard let address = normalizeAddress(args[2]) else {
    fail("not a Bluetooth address")
  }
  if command == "connect" {
    connect(address)
  } else if command == "unpair" {
    unpair(address)
  } else {
    pair(address)
  }

default:
  FileHandle.standardError.write(
    "usage: btctl list | btctl connect <addr> | btctl pair <addr> | btctl unpair <addr>\n".data(using: .utf8)!
  )
  exit(2)
}
