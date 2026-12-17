// Prints the console session's lock state and on-screen windows as JSON, for
// the KAI-091 QA harness (run.mjs). A locked screen blanks screencapture and
// throttles webviews, so every run records it.
//   swift screen-state.swift [--pid <pid>]   windows filtered to that owner PID
import CoreGraphics
import Foundation

var pidFilter: Int? = nil
let args = CommandLine.arguments
if let i = args.firstIndex(of: "--pid"), i + 1 < args.count { pidFilter = Int(args[i + 1]) }

var out: [String: Any] = [:]
if let session = CGSessionCopyCurrentDictionary() as? [String: Any] {
  out["locked"] = (session["CGSSessionScreenIsLocked"] as? Bool) ?? false
  out["onConsole"] = (session["kCGSSessionOnConsoleKey"] as? Bool) ?? NSNull()
} else {
  out["locked"] = NSNull()
  out["error"] = "no CGSession dictionary (no GUI session)"
}
var windows: [[String: Any]] = []
if let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] {
  for w in list {
    let pid = w[kCGWindowOwnerPID as String] as? Int ?? -1
    if let f = pidFilter, f != pid { continue }
    let layer = w[kCGWindowLayer as String] as? Int ?? -1
    if pidFilter == nil && layer != 0 { continue }
    let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    windows.append([
      "id": w[kCGWindowNumber as String] as? Int ?? -1,
      "pid": pid,
      "owner": w[kCGWindowOwnerName as String] as? String ?? "",
      "name": w[kCGWindowName as String] as? String ?? "",
      "layer": layer,
      "onscreen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
      "width": b["Width"] as? Double ?? 0,
      "height": b["Height"] as? Double ?? 0,
    ])
  }
}
out["windows"] = pidFilter == nil ? Array(windows.prefix(0)) : windows
out["windowCount"] = windows.count
let data = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
print(String(data: data, encoding: .utf8)!)
