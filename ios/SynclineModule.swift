import ExpoModulesCore
import UIKit

/// Bridges JavaScript and the native Rust sync engine (`rust/native`).
///
/// Allocates a handle per opened database and forwards calls as raw JSON. A dedicated reader thread awaits emitted
/// responses and forwards them to JavaScript via `message` events. When null is returned (database closed), the reader thread
/// frees the handle. Database files are stored under `Application Support/Syncline` (backed up with app data).
/// Closes all active databases when the module is destroyed on JS reload during development.
/// While any database has writes not yet confirmed, holds a background task so the app keeps running for a while after it leaves the
/// foreground, until they upload or the system takes the time back. It asks as soon as writes are pending, foreground included: the system
/// grants the request asynchronously, so asking only on leaving the foreground may come too late.
/// What this class must not know: Payload contents inside calls and responses.
/// @see https://docs.expo.dev/modules/module-api/
/// @see https://developer.apple.com/documentation/foundation/filemanager/searchpathdirectory/applicationsupportdirectory
/// @see https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time
public class SynclineModule: Module {
  /// Active database handles keyed by JavaScript handle ID; mutations and access are protected by lock.
  private var handles: [Int: OpaquePointer] = [:]
  private var next = 0
  private let lock = NSLock()
  /// Handles of databases with writes not yet confirmed; read and changed on the main thread, as is `task`.
  private var pending: Set<Int> = []
  private var task = UIBackgroundTaskIdentifier.invalid
  /// The system took back the background time; asking again waits until the app returns to the foreground.
  private var expired = false

  public func definition() -> ModuleDefinition {
    Name("Syncline")
    Events("message")

    Function("start") { (name: String) -> Int in
      guard let handle = syncline_start(try Self.path(name)) else {
        throw Exception(name: "SynclineStart", description: "cannot start the sync thread: the system refused it")
      }
      let id = lock.withLock {
        next += 1
        handles[next] = handle
        return next
      }
      let release = { [weak self] in
        self?.lock.withLock { _ = self?.handles.removeValue(forKey: id) }
        syncline_free(handle)
        DispatchQueue.main.async { self?.hold(id, false) }
      }
      do {
        try Self.spawn("syncline-reader") { [weak self] in
          while let text = syncline_next(handle) {
            let data = String(cString: text)
            syncline_string_free(text)
            self?.sendEvent("message", ["handle": id, "data": data])
          }
          release()
        }
      } catch {
        // A handle no one reads would hold the database file, and every later open of it, until the process ends.
        release()
        throw error
      }
      return id
    }

    Function("send") { (handle: Int, call: String) in
      lock.withLock {
        if let opened = handles[handle] { syncline_send(opened, call) }
      }
    }

    Function("hold") { (handle: Int, pending: Bool) in
      DispatchQueue.main.async { self.hold(handle, pending) }
    }

    OnAppEntersForeground {
      expired = false
      settle()
    }

    AsyncFunction("remove") { (name: String) in
      if let error = syncline_remove(try Self.path(name)) {
        let message = String(cString: error)
        syncline_string_free(error)
        throw Exception(name: "SynclineRemove", description: message)
      }
    }

    OnDestroy {
      lock.withLock {
        for handle in handles.values { syncline_shutdown(handle) }
      }
    }
  }

  /// Records whether a database has pending writes.
  /// A report can arrive after the database closed, as JavaScript hears earlier messages late: its reader thread removed the handle
  /// before queuing the release, so a late report finds it gone and is not recorded.
  private func hold(_ handle: Int, _ waiting: Bool) {
    if waiting, lock.withLock({ handles[handle] != nil }) { pending.insert(handle) } else { pending.remove(handle) }
    settle()
  }

  /// Holds a background task while any database has pending writes, and releases it once none has.
  private func settle() {
    if pending.isEmpty, task != .invalid {
      UIApplication.shared.endBackgroundTask(task)
      task = .invalid
    } else if !pending.isEmpty, task == .invalid, !expired {
      // Captures self strongly: after OnDestroy, the module must live until a reader's release ends the task.
      task = UIApplication.shared.beginBackgroundTask(withName: "Syncline upload") {
        UIApplication.shared.endBackgroundTask(self.task)
        self.task = .invalid
        self.expired = true
      }
    }
  }

  /// Runs `body` on a thread named `name`, or throws when the system refuses one (out of threads or memory): `Thread.start` then returns
  /// as if it had started, and its body never runs.
  private static func spawn(_ name: String, _ body: @escaping () -> Void) throws {
    let retained = Unmanaged.passRetained(Body(name: name, run: body))
    var id: pthread_t?
    let refused = pthread_create(&id, nil, { context in
      let body = Unmanaged<Body>.fromOpaque(context).takeRetainedValue()
      pthread_setname_np(body.name)
      body.run()
      return nil
    }, retained.toOpaque())
    guard refused == 0, let id else {
      retained.release()
      throw Exception(name: "SynclineStart", description: "cannot start a thread: \(String(cString: strerror(refused)))")
    }
    pthread_detach(id)
  }

  private static func path(_ name: String) throws -> String {
    let directory = try FileManager.default
      .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("Syncline", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory.appendingPathComponent("\(name).db").path
  }
}

/// What a thread runs, as an object C can carry to it.
private final class Body {
  let name: String
  let run: () -> Void

  init(name: String, run: @escaping () -> Void) {
    self.name = name
    self.run = run
  }
}
