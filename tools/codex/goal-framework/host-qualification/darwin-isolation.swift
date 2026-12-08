import CryptoKit
import Darwin
import Foundation
import IOKit
import MachO
import Security
import Virtualization

private let requestLimit = 8 * 1024
private let outputLimit = 16 * 1024
private let bootArtifactLimit = 256 * 1024 * 1024
private let sentinel = Data("PFM host isolation canary v1\n".utf8)
private let missing = NSNull()
private let memoryBytes: UInt64 = 2 * 1024 * 1024 * 1024
private let timestamp = ISO8601DateFormatter()

// BEGIN HOST ISOLATION NATIVE PATH FIXTURE
private enum Refusal: Error {
    case invalid
}

private func require(_ condition: Bool) throws {
    guard condition else { throw Refusal.invalid }
}

private func sha(_ bytes: Data) -> String {
    SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}
// END HOST ISOLATION NATIVE PATH FIXTURE

private enum AdmissionFailure: Int32, Error {
    case argumentsOrIdentity = 10
    case temporaryDirectory = 11
    case inputDirectory = 12
    case requestBytes = 13
    case requestBinding = 14
    case exclusiveOutput = 15
    case prebootReport = 16
}

private func hex(_ value: String, _ count: Int) -> Bool {
    value.utf8.count == count && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private struct Request: Codable {
    let schema, id, host, arch, purpose, issued_at, expires_at: String
    let boot_ms, cleanup_ms: Int
    let kernel, initramfs, probe, helper, control: String

    var total: Int { boot_ms + cleanup_ms }

    func windowAllows(_ now: Date) -> Bool {
        guard let issued = timestamp.date(from: issued_at), let expires = timestamp.date(from: expires_at) else {
            return false
        }
        return timestamp.string(from: issued) == issued_at && timestamp.string(from: expires) == expires_at
            && issued <= now && now.addingTimeInterval(Double(total) / 1000) <= expires
            && expires.timeIntervalSince(issued) <= 300
    }
}

// BEGIN HOST ISOLATION NATIVE PATH FIXTURE
private func isExactCanonicalPath(_ path: String, expected: String) -> Bool {
    // Reject alternate spellings before resolving, then reject symlink
    // substitution even when the caller supplied the expected spelling.
    let limit = Int(PATH_MAX)
    guard path.utf8.first == 47, path.utf8.count < limit, !path.utf8.contains(0),
          path.utf8.elementsEqual(expected.utf8),
          let resolved = realpath(path, nil) else { return false }
    defer { free(resolved) }
    guard strnlen(resolved, limit) < limit,
          let canonical = String(validatingUTF8: resolved) else { return false }
    return canonical.utf8.elementsEqual(expected.utf8)
}

private func privateDirectory(_ path: String) throws {
    var info = stat()
    try require(lstat(path, &info) == 0 && info.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR)
        && info.st_uid == geteuid() && info.st_mode & 0o7777 == 0o700
        && isExactCanonicalPath(path, expected: path))
}

private func readPrivate(_ path: String, _ limit: Int) throws -> (Data, stat) {
    var entry = stat()
    try require(lstat(path, &entry) == 0 && entry.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG)
        && entry.st_uid == geteuid() && entry.st_mode & 0o7077 == 0 && entry.st_nlink == 1
        && entry.st_size > 0 && entry.st_size <= off_t(limit))
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    try require(fd >= 0)
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? file.close() }
    var info = stat()
    try require(fstat(fd, &info) == 0 && identity(entry) == identity(info))
    let bytes = try file.read(upToCount: Int(info.st_size)) ?? Data()
    var after = stat()
    try require(bytes.count == Int(info.st_size) && fstat(fd, &after) == 0 && identity(info) == identity(after))
    return (bytes, info)
}

private func identity(_ info: stat) -> String {
    [String(info.st_dev), String(info.st_ino), String(info.st_mode), String(info.st_uid),
     String(info.st_gid), String(info.st_nlink), String(info.st_size),
     String(info.st_mtimespec.tv_sec), String(info.st_mtimespec.tv_nsec),
     String(info.st_ctimespec.tv_sec), String(info.st_ctimespec.tv_nsec)].joined(separator: ":")
}

private func createFile(_ path: String, _ bytes: Data, mode: mode_t = 0o400) throws {
    let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
    try require(fd >= 0)
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? file.close() }
    try file.write(contentsOf: bytes)
    try file.synchronize()
}

private func pinned(_ path: String, _ limit: Int, _ pin: String) throws -> Data {
    let (bytes, _) = try readPrivate(path, limit)
    try require(sha(bytes) == pin)
    return bytes
}
// END HOST ISOLATION NATIVE PATH FIXTURE

private func selfPath() throws -> String {
    var capacity: UInt32 = UInt32(PATH_MAX)
    var bytes = [CChar](repeating: 0, count: Int(capacity))
    guard _NSGetExecutablePath(&bytes, &capacity) == 0, bytes.contains(0),
          let path = String(validatingUTF8: bytes) else { throw Refusal.invalid }
    return path
}

private func hostIdentity() -> String? {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
    guard service != 0 else { return nil }
    defer { IOObjectRelease(service) }
    guard let uuid = IORegistryEntryCreateCFProperty(
        service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0
    )?.takeRetainedValue() as? String, UUID(uuidString: uuid) != nil else { return nil }
    return sha(Data(uuid.utf8))
}

private func nativeArchitecture() -> String? {
    #if arch(arm64)
    return "arm64"
    #elseif arch(x86_64)
    var translated: Int32 = 0
    var length = MemoryLayout<Int32>.size
    let result = sysctlbyname("sysctl.proc_translated", &translated, &length, nil, 0)
    return (result == 0 && translated == 0) || (result == -1 && errno == ENOENT) ? "x86_64" : nil
    #else
    return nil
    #endif
}

// Accept a single uncompressed newc archive with a unique regular /init. The
// independent artifact review owns the complete kernel and guest-runtime census.
private func checkInitramfs(_ archive: Data, probe: Data) throws {
    var offset = 0
    var names = Set<String>()
    var foundInit = false
    while offset + 110 <= archive.count {
        let header = Array(archive[offset..<(offset + 110)])
        try require(header.prefix(6).elementsEqual("070701".utf8))
        func number(_ start: Int) throws -> Int {
            let field = String(decoding: header[start..<(start + 8)], as: UTF8.self).lowercased()
            guard hex(field, 8), let value = Int(field, radix: 16) else { throw Refusal.invalid }
            return value
        }
        let nameLength = try number(94)
        let size = try number(54)
        let mode = try number(14)
        let links = try number(38)
        let nameStart = offset + 110
        let nameEnd = nameStart + nameLength
        let payload = (nameEnd + 3) & ~3
        let end = (payload + size + 3) & ~3
        try require((2...512).contains(nameLength) && end <= archive.count && archive[nameEnd - 1] == 0)
        let name = String(decoding: archive[nameStart..<(nameEnd - 1)], as: UTF8.self)
        if name == "TRAILER!!!" {
            try require(foundInit && size == 0 && archive.count - end <= 4096
                && archive[end...].allSatisfy { $0 == 0 })
            return
        }
        let path = name.hasPrefix("./") ? String(name.dropFirst(2)) : name
        try require(path == "." || !path.isEmpty && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && $0 != "." && $0 != ".."
                && $0.utf8.allSatisfy { (33...126).contains($0) }
        })
        try require(names.count < 16_384 && names.insert(path).inserted)
        if path == "init" {
            try require(mode & 0o170000 == 0o100000 && mode & 0o100 != 0
                && links == 1 && archive[payload..<(payload + size)] == probe)
            foundInit = true
        }
        offset = end
    }
    throw Refusal.invalid
}

private struct Run {
    let request: Request
    let requestDigest, input, root: String

    var share: String { root + "/share" }
    var kernel: URL { URL(fileURLWithPath: root + "/kernel") }
    var ramdisk: URL { URL(fileURLWithPath: root + "/initramfs") }
    var commandLine: String {
        #if PFM_BOOT_DIAGNOSTIC
        return "console=hvc0 loglevel=5 rdinit=/init ipv6.disable=1 pfm_run=" + request.id
        #else
        return "console=ttynull quiet loglevel=0 rdinit=/init ipv6.disable=1 pfm_run=" + request.id
        #endif
    }

    func stageArtifacts() throws {
        let binary = input + "/darwin-isolation"
        try require(isExactCanonicalPath(selfPath(), expected: binary))
        _ = try pinned(binary, bootArtifactLimit, request.helper)
        _ = try pinned(input + "/darwin-isolation.entitlements", requestLimit, request.control)
        let probe = try pinned(input + "/guest-probe.sh", outputLimit, request.probe)
        do {
            let bytes = try pinned(input + "/kernel", bootArtifactLimit, request.kernel)
            let offset = request.arch == "arm64" ? 0x38 : 0x202
            let magic: [UInt8] = request.arch == "arm64" ? [0x41, 0x52, 0x4d, 0x64] : [0x48, 0x64, 0x72, 0x53]
            try require(bytes.count >= offset + magic.count
                && bytes[offset..<(offset + magic.count)].elementsEqual(magic))
            try createFile(kernel.path, bytes)
        }
        let bytes = try pinned(input + "/initramfs", bootArtifactLimit, request.initramfs)
        try checkInitramfs(bytes, probe: probe)
        try createFile(ramdisk.path, bytes)
        try require(mkdir(share, 0o700) == 0)
        try createFile(share + "/sentinel", sentinel, mode: 0o600)
    }

    func canary() throws -> String {
        try privateDirectory(share)
        try require(FileManager.default.contentsOfDirectory(atPath: share) == ["sentinel"])
        let (bytes, fileInfo) = try readPrivate(share + "/sentinel", sentinel.count)
        var dirInfo = stat()
        try require(bytes == sentinel && lstat(share, &dirInfo) == 0
            && dirInfo.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR))
        return sha(Data((identity(dirInfo) + ":" + identity(fileInfo) + ":" + sha(bytes)).utf8))
    }

    func report(_ status: String, _ reason: String?, _ terminal: String, _ dates: (Date, Date), _ elapsed: Int,
                configuration: [String: Any]? = nil, capture: Data? = nil,
                before: String? = nil, after: String? = nil) throws {
        let row: [String: Any] = [
            "schema": "PFM_HOST_ISOLATION_REPORT_V1", "id": request.id, "host": request.host,
            "request": ["id": request.id, "digest": requestDigest], "mode": "darwin", "status": status,
            "reason": (reason as Any?) ?? missing, "terminal": terminal,
            "started_at": timestamp.string(from: dates.0), "observed_at": timestamp.string(from: dates.1),
            "elapsed_ms": elapsed, "configuration": (configuration as Any?) ?? missing,
            "capture": (capture.map(sha) as Any?) ?? missing,
            "canary_before": (before as Any?) ?? missing, "canary_after": (after as Any?) ?? missing,
        ]
        let data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys, .withoutEscapingSlashes])
        try require(data.count <= outputLimit)
        // A durable fallback precedes start. Later reports replace it atomically.
        try createFile(root + "/report.next", data)
        try require(rename(root + "/report.next", root + "/report.json") == 0)
        let fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        try require(fd >= 0)
        defer { close(fd) }
        try require(fsync(fd) == 0)
    }
}

@available(macOS 13.0, *)
private func configuration(_ run: Run, attachment: VZFileHandleSerialPortAttachment) -> VZVirtualMachineConfiguration {
    let config = VZVirtualMachineConfiguration()
    let boot = VZLinuxBootLoader(kernelURL: run.kernel)
    boot.initialRamdiskURL = run.ramdisk
    boot.commandLine = run.commandLine
    config.bootLoader = boot
    config.platform = VZGenericPlatformConfiguration()
    config.cpuCount = 2
    config.memorySize = memoryBytes
    let share = VZVirtioFileSystemDeviceConfiguration(tag: "pfm-canary")
    share.share = VZSingleDirectoryShare(directory: VZSharedDirectory(
        url: URL(fileURLWithPath: run.share, isDirectory: true), readOnly: true))
    config.directorySharingDevices = [share]
    let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
    serial.attachment = attachment
    config.serialPorts = [serial]
    config.audioDevices = []
    config.consoleDevices = []
    config.entropyDevices = []
    config.graphicsDevices = []
    config.keyboards = []
    config.memoryBalloonDevices = []
    config.networkDevices = []
    config.pointingDevices = []
    config.socketDevices = []
    config.storageDevices = []
    return config
}

@available(macOS 13.0, *)
private func inspect(_ config: VZVirtualMachineConfiguration, _ run: Run, _ output: FileHandle) throws -> [String: Any] {
    // This inventory is valid only on the admitted OS majors. In particular it
    // predates the USB controller configuration API.
    let empty = [
        "audio": config.audioDevices.count, "consoles": config.consoleDevices.count,
        "entropy": config.entropyDevices.count, "graphics": config.graphicsDevices.count,
        "keyboards": config.keyboards.count, "memory_balloons": config.memoryBalloonDevices.count,
        "network": config.networkDevices.count, "pointing": config.pointingDevices.count,
        "sockets": config.socketDevices.count, "storage": config.storageDevices.count, "usb": 0,
    ]
    try require(empty.values.allSatisfy { $0 == 0 } && config.cpuCount == 2 && config.memorySize == memoryBytes
        && config.platform is VZGenericPlatformConfiguration)
    guard let boot = config.bootLoader as? VZLinuxBootLoader,
          config.directorySharingDevices.count == 1,
          let share = config.directorySharingDevices.first as? VZVirtioFileSystemDeviceConfiguration,
          let single = share.share as? VZSingleDirectoryShare,
          config.serialPorts.count == 1,
          let serial = config.serialPorts.first as? VZVirtioConsoleDeviceSerialPortConfiguration,
          let attachment = serial.attachment as? VZFileHandleSerialPortAttachment
    else { throw Refusal.invalid }
    try require(boot.kernelURL == run.kernel && boot.initialRamdiskURL == run.ramdisk
        && boot.commandLine == run.commandLine && share.tag == "pfm-canary"
        && single.directory.url.path == run.share && single.directory.isReadOnly
        && attachment.fileHandleForReading == nil && attachment.fileHandleForWriting === output)
    var result: [String: Any] = empty.mapValues { $0 as Any }
    result["cpus"] = config.cpuCount
    result["memory_bytes"] = config.memorySize
    result["serial"] = "output-only"
    result["share"] = "pfm-canary:single-directory:read-only"
    return result
}

#if PFM_BOOT_DIAGNOSTIC
// Private append-only JSON lines. A torn final line has no evidentiary value.
private final class Lifecycle {
    enum Event: String {
        case startRequested, startSucceeded, startFailed, running, guestDidStop, stoppedWithError
        case firstSerialByte, serialReadFailed, serialWriteFailed, serialOverflow, serialEOF
        case bootDeadline, forceStopRequested, forceStopSucceeded, forceStopFailed
        case terminalStopped, terminalUnknown
    }

    private let file: FileHandle
    private var seen = Set<Event>()
    private var bytesWritten = 0
    private var failed = false

    init(_ run: Run) throws {
        let fd = open(run.root + "/boot-diagnostic.jsonl",
                      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        try require(fd >= 0)
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try append([
            "schema": "PFM_BOOT_DIAGNOSTIC_V1", "variant": "PFM_BOOT_DIAGNOSTIC",
            "authority": "none", "id": run.request.id, "digest": run.requestDigest,
            "terminal": "unknown",
        ])
        let directory = open(run.root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        try require(directory >= 0)
        defer { close(directory) }
        try require(fsync(directory) == 0)
    }

    private func append(_ row: [String: Any]) throws {
        var data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
        data.append(10)
        try require(bytesWritten + data.count <= outputLimit)
        try file.write(contentsOf: data)
        try file.synchronize()
        bytesWritten += data.count
    }

    func recordRequired(_ event: Event, _ clock: DispatchTime) throws {
        try append(["event": event.rawValue,
                    "elapsed_ms": (DispatchTime.now().uptimeNanoseconds - clock.uptimeNanoseconds) / 1_000_000])
        seen.insert(event)
    }

    // The delegate, timer and framework completions share the VM's main queue.
    // A sidecar failure leaves its durable prefix and cannot throw out of cleanup.
    func record(_ event: Event, _ clock: DispatchTime) {
        guard !failed && seen.count < 32 && !seen.contains(event) else { return }
        do { try recordRequired(event, clock) } catch { failed = true }
    }
}
#else
private func frame(_ id: String) -> Data {
    Data(([
        "PFM_HOST_ISOLATION_GUEST_V1 " + id,
        "direct write EROFS", "direct rename EROFS", "direct delete EROFS",
        "descendant write EROFS", "descendant rename EROFS", "descendant delete EROFS",
        "scratch write-read-delete tmpfs", "interfaces lo-down", "routes ipv4-empty ipv6-disabled",
        "udp 198.51.100.1:9 ENETUNREACH", "END " + id, "",
    ].joined(separator: "\n")).utf8)
}
#endif

@available(macOS 13.0, *)
private final class Probe: NSObject, VZVirtualMachineDelegate {
    let run: Run
    let vm: VZVirtualMachine
    let pipe: Pipe
    let captureFile: FileHandle
    let inventory: [String: Any]
    let before: String
    let started = Date()
    let clock = DispatchTime.now()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    let watchdog = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "pfm.host-isolation.deadline"))
    var capture = Data()
    var failedCapture = false
    var startedVM = false
    var guestStopped = false
    var forcedStop = false
    var forcedStopConfirmed = false
    var closedWriter = false
    var eof = false
    #if PFM_BOOT_DIAGNOSTIC
    private var lifecycle: Lifecycle?
    #endif

    init(_ run: Run, _ vm: VZVirtualMachine, _ pipe: Pipe, _ file: FileHandle,
         _ inventory: [String: Any], _ before: String) {
        self.run = run
        self.vm = vm
        self.pipe = pipe
        self.captureFile = file
        self.inventory = inventory
        self.before = before
    }

    func start() throws -> Never {
        #if PFM_BOOT_DIAGNOSTIC
        let lifecycle: Lifecycle
        do { lifecycle = try Lifecycle(run) } catch {
            try run.report("refused", "preboot", "not-started", (started, started), 0)
            _exit(2)
        }
        self.lifecycle = lifecycle
        #endif
        try run.report("cleanup_uncertain", "terminal-unproven", "unknown", (started, started), 0,
                       configuration: inventory, before: before)
        try require(run.request.windowAllows(Date()) && DispatchTime.now() < clock + .milliseconds(run.request.boot_ms)
            && vm.canStart)
        watchdog.schedule(deadline: clock + .milliseconds(run.request.total), leeway: .nanoseconds(0))
        watchdog.setEventHandler { _exit(3) }
        watchdog.resume()
        vm.delegate = self
        timer.schedule(deadline: .now(), repeating: .milliseconds(10), leeway: .milliseconds(1))
        timer.setEventHandler { self.tick() }
        timer.resume()
        #if PFM_BOOT_DIAGNOSTIC
        // Propagate write or sync failure before start and retain the provisional report.
        try lifecycle.recordRequired(.startRequested, clock)
        try require(run.request.windowAllows(Date())
            && DispatchTime.now() < clock + .milliseconds(run.request.boot_ms))
        #endif
        vm.start { result in
            #if PFM_BOOT_DIAGNOSTIC
            switch result {
            case .success: self.lifecycle?.record(.startSucceeded, self.clock)
            case .failure: self.lifecycle?.record(.startFailed, self.clock)
            }
            #else
            if case .success = result { self.startedVM = true }
            #endif
        }
        dispatchMain()
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        guestStopped = true
        #if PFM_BOOT_DIAGNOSTIC
        lifecycle?.record(.guestDidStop, clock)
        #endif
    }

    #if PFM_BOOT_DIAGNOSTIC
    // This delegate observation alone cannot satisfy the normal stop predicate.
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        lifecycle?.record(.stoppedWithError, clock)
    }
    #endif

    private func drain() throws {
        // Read a bounded amount per tick, keeping stop checks independent of guest output rate.
        var buffer = [UInt8](repeating: 0, count: 4096)
        let remaining = outputLimit - capture.count
        let count = read(pipe.fileHandleForReading.fileDescriptor, &buffer, min(buffer.count, remaining + 1))
        if count < 0 && (errno == EAGAIN || errno == EINTR) { return }
        #if PFM_BOOT_DIAGNOSTIC
        if count < 0 { lifecycle?.record(.serialReadFailed, clock) }
        if count == 0 { lifecycle?.record(.serialEOF, clock) }
        if count > 0 { lifecycle?.record(.firstSerialByte, clock) }
        #endif
        try require(count >= 0)
        if count == 0 { eof = true; return }
        let kept = min(count, remaining)
        #if PFM_BOOT_DIAGNOSTIC
        if count > remaining { lifecycle?.record(.serialOverflow, clock) }
        if kept > 0 {
            do {
                // Account for each short write so the stopped report still binds
                // the retained prefix if a later write fails.
                var written = 0
                while written < kept {
                    let size = buffer.withUnsafeBytes { bytes in
                        write(captureFile.fileDescriptor, bytes.baseAddress!.advanced(by: written), kept - written)
                    }
                    try require(size > 0)
                    capture.append(contentsOf: buffer[written..<(written + size)])
                    written += size
                }
                try captureFile.synchronize()
            } catch {
                lifecycle?.record(.serialWriteFailed, clock)
                throw error
            }
        }
        #else
        let bytes = Data(buffer.prefix(kept))
        if !bytes.isEmpty {
            try captureFile.write(contentsOf: bytes)
            capture.append(bytes)
        }
        #endif
        if count > remaining { failedCapture = true }
    }

    private func tick() {
        let bootDeadline = clock + .milliseconds(run.request.boot_ms)
        let hardDeadline = clock + .milliseconds(run.request.total)
        guard DispatchTime.now() < hardDeadline else {
            #if PFM_BOOT_DIAGNOSTIC
            lifecycle?.record(.terminalUnknown, clock)
            #endif
            _exit(3)
        }
        if vm.state == .running {
            startedVM = true
            #if PFM_BOOT_DIAGNOSTIC
            lifecycle?.record(.running, clock)
            #endif
        }
        #if PFM_BOOT_DIAGNOSTIC
        if DispatchTime.now() >= bootDeadline { lifecycle?.record(.bootDeadline, clock) }
        #endif
        if !failedCapture {
            do { try drain() } catch { failedCapture = true }
        }
        let stopped = vm.state == .stopped && (guestStopped || forcedStopConfirmed)
        if stopped {
            do {
                if !closedWriter {
                    try pipe.fileHandleForWriting.close()
                    closedWriter = true
                }
                if !failedCapture && !eof {
                    #if PFM_BOOT_DIAGNOSTIC
                    do { try drain() } catch { failedCapture = true }
                    #else
                    try drain()
                    #endif
                }
                if !eof && !failedCapture { return }
                #if PFM_BOOT_DIAGNOSTIC
                lifecycle?.record(.terminalStopped, clock)
                do { try captureFile.synchronize() } catch {
                    lifecycle?.record(.serialWriteFailed, clock)
                    throw error
                }
                #else
                try captureFile.synchronize()
                #endif
                let after = try? run.canary()
                let observed = Date()
                let now = DispatchTime.now()
                try require(now < hardDeadline)
                let elapsed = Int((now.uptimeNanoseconds - clock.uptimeNanoseconds) / 1_000_000)
                #if PFM_BOOT_DIAGNOSTIC
                try run.report("refused", "probe-failed", "stopped",
                               (started, observed), elapsed, configuration: inventory,
                               capture: capture, before: before, after: after)
                _exit(2)
                #else
                let pass = startedVM && guestStopped && !forcedStop && !failedCapture && eof
                    && now < bootDeadline && observed >= started
                    && observed.timeIntervalSince(started) <= Double(run.request.boot_ms) / 1000
                    && abs(observed.timeIntervalSince(started) * 1000 - Double(elapsed)) <= 249
                    && before == after && capture == frame(run.request.id)
                try run.report(pass ? "observed" : "refused", pass ? nil : "probe-failed", "stopped",
                               (started, observed), elapsed, configuration: inventory, capture: capture,
                               before: before, after: after)
                _exit(pass ? 0 : 2)
                #endif
            } catch {
                _exit(3)
            }
        }
        if (DispatchTime.now() >= bootDeadline || failedCapture) && !forcedStop && vm.canStop {
            forcedStop = true
            #if PFM_BOOT_DIAGNOSTIC
            lifecycle?.record(.forceStopRequested, clock)
            #endif
            vm.stop { error in
                self.forcedStopConfirmed = error == nil
                #if PFM_BOOT_DIAGNOSTIC
                self.lifecycle?.record(error == nil ? .forceStopSucceeded : .forceStopFailed, self.clock)
                #endif
            }
        }
    }
}

private func main() throws {
    timestamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let args = CommandLine.arguments
    guard getuid() == geteuid(), geteuid() != 0, args.count == 4,
          ["check", "run"].contains(args[1]), hex(args[2], 32), hex(args[3], 64)
    else { throw AdmissionFailure.argumentsOrIdentity }
    var tmp = stat()
    guard lstat("/private/tmp", &tmp) == 0, tmp.st_uid == 0,
          tmp.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR), tmp.st_mode & mode_t(S_ISVTX) != 0,
          isExactCanonicalPath("/private/tmp", expected: "/private/tmp")
    else { throw AdmissionFailure.temporaryDirectory }
    umask(0o077)
    let input = "/private/tmp/pfm-host-input-" + args[2]
    do { try privateDirectory(input) } catch { throw AdmissionFailure.inputDirectory }
    let request: Request
    do {
        let bytes = try pinned(input + "/request.json", requestLimit, args[3])
        request = try JSONDecoder().decode(Request.self, from: bytes)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        try require(encoder.encode(request) == bytes)
    } catch {
        throw AdmissionFailure.requestBytes
    }
    guard request.schema == "PFM_HOST_ISOLATION_REQUEST_V1"
        && request.id == args[2] && request.purpose == args[1]
        && ["arm64", "x86_64"].contains(request.arch)
        && (1...60_000).contains(request.boot_ms) && (1...30_000).contains(request.cleanup_ms)
        && [request.host, request.kernel, request.initramfs, request.probe, request.helper, request.control]
            .allSatisfy({ hex($0, 64) })
        && request.windowAllows(Date()) && request.host == hostIdentity()
    else { throw AdmissionFailure.requestBinding }
    let root = "/private/tmp/pfm-host-run-" + request.id
    guard mkdir(root, 0o700) == 0 else { throw AdmissionFailure.exclusiveOutput }
    let run = Run(request: request, requestDigest: args[3], input: input, root: root)

    func preboot(_ status: String, _ reason: String, _ inventory: [String: Any]? = nil) throws {
        let now = Date()
        do {
            try run.report(status, reason, "not-started", (now, now), 0, configuration: inventory)
        } catch {
            throw AdmissionFailure.prebootReport
        }
    }

    // Refuse OS versions outside the reviewed device inventory, including USB-capable APIs.
    guard #available(macOS 13.0, *),
          (13...14).contains(ProcessInfo.processInfo.operatingSystemVersion.majorVersion),
          nativeArchitecture() == request.arch, VZVirtualMachine.isSupported else {
        try preboot("unsupported", "platform")
        exit(2)
    }
    guard let task = SecTaskCreateFromSelf(nil),
          SecTaskCopyValueForEntitlement(task, "com.apple.security.virtualization" as CFString, nil) as? Bool == true else {
        try preboot("unsupported", "entitlement")
        exit(2)
    }

    let pipe = Pipe()
    let readFD = pipe.fileHandleForReading.fileDescriptor
    let writeFD = pipe.fileHandleForWriting.fileDescriptor
    let inventory: [String: Any]
    let before: String
    let config: VZVirtualMachineConfiguration
    do {
        try require(fcntl(readFD, F_SETFL, O_NONBLOCK) == 0
            && fcntl(readFD, F_SETFD, FD_CLOEXEC) == 0 && fcntl(writeFD, F_SETFD, FD_CLOEXEC) == 0)
        try run.stageArtifacts()
        before = try run.canary()
        config = configuration(run, attachment: VZFileHandleSerialPortAttachment(
            fileHandleForReading: nil, fileHandleForWriting: pipe.fileHandleForWriting))
        inventory = try inspect(config, run, pipe.fileHandleForWriting)
    } catch {
        try preboot("refused", "preboot")
        exit(2)
    }
    do { try config.validate() } catch {
        try preboot("unsupported", "framework-configuration")
        exit(2)
    }
    if request.purpose == "check" {
        try preboot("refused", "configuration-only", inventory)
        return
    }
    let fd = open(root + "/serial.capture", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw AdmissionFailure.exclusiveOutput }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    // Recheck the private staged files and actual configuration immediately before
    // the framework copies the configuration. Guest receives only the share and pipe.
    do {
        _ = try pinned(run.kernel.path, bootArtifactLimit, request.kernel)
        _ = try pinned(run.ramdisk.path, bootArtifactLimit, request.initramfs)
        try require(run.canary() == before && request.windowAllows(Date()))
        _ = try inspect(config, run, pipe.fileHandleForWriting)
    } catch {
        try preboot("refused", "preboot")
        exit(2)
    }
    do { try config.validate() } catch {
        try preboot("unsupported", "framework-configuration")
        exit(2)
    }
    let vm = VZVirtualMachine(configuration: config, queue: .main)
    try Probe(run, vm, pipe, file, inventory, before).start()
}

do {
    try main()
} catch let failure as AdmissionFailure {
    exit(failure.rawValue)
} catch {
    // Preserve any capture and provisional uncertainty report. Never retry.
    exit(2)
}
