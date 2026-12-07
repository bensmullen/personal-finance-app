// Append this fixture to the marked production sections as documented in
// docs/development/goal-framework/execution.md. The combined file is main.swift.

private func expectRefusal(_ operation: () throws -> Void) throws {
    do {
        try operation()
    } catch Refusal.invalid {
        return
    }
    throw Refusal.invalid
}

private func exercisePaths(in root: String) throws {
    let nonce = "0123456789abcdef0123456789abcdef"
    let input = root + "/pfm-host-input-" + nonce
    let run = root + "/pfm-host-run-" + nonce
    let share = run + "/share"
    let binary = input + "/darwin-isolation"
    let record = Data("synthetic native path fixture\n".utf8)
    let pin = sha(record)

    try require(mkdir(input, 0o700) == 0 && mkdir(run, 0o700) == 0 && mkdir(share, 0o700) == 0)
    try createFile(binary, record, mode: 0o700)
    try privateDirectory(input)
    try privateDirectory(share)
    try require(isExactCanonicalPath(binary, expected: binary))
    try require(pinned(binary, record.count, pin) == record)
    try require(!isExactCanonicalPath(binary, expected: share + "/darwin-isolation"))
    let missing = input + "/missing"
    try require(!isExactCanonicalPath(missing, expected: missing))
    let embeddedNul = binary + "\0suffix"
    try require(!isExactCanonicalPath(embeddedNul, expected: embeddedNul))
    let oversized = root + "/" + String(repeating: "a", count: Int(PATH_MAX))
    try require(!isExactCanonicalPath(oversized, expected: oversized))
    try require(!isExactCanonicalPath("darwin-isolation", expected: "darwin-isolation"))

    let parentLink = root + "/parent-link"
    try require(symlink(input, parentLink) == 0)
    let viaParent = parentLink + "/darwin-isolation"
    try require(!isExactCanonicalPath(viaParent, expected: viaParent))
    try require(!isExactCanonicalPath(viaParent, expected: binary))
    let finalLink = input + "/final-link"
    try require(symlink(binary, finalLink) == 0)
    try require(!isExactCanonicalPath(finalLink, expected: finalLink))
    try expectRefusal { try privateDirectory(parentLink) }
    try expectRefusal { _ = try pinned(finalLink, record.count, pin) }

    // The existing root-owned sticky directory is not a private directory.
    try expectRefusal { try privateDirectory("/private/tmp") }
    try expectRefusal { try privateDirectory(binary) }
    try expectRefusal { _ = try pinned(share, record.count, pin) }
    try expectRefusal { _ = try pinned(binary, record.count, sha(Data("wrong pin".utf8))) }
    try expectRefusal { _ = try pinned(binary, record.count - 1, pin) }
    try require(chmod(share, 0o755) == 0)
    try expectRefusal { try privateDirectory(share) }
    try require(chmod(share, 0o700) == 0)
    try require(chmod(binary, 0o744) == 0)
    try expectRefusal { _ = try pinned(binary, record.count, pin) }
    try require(chmod(binary, 0o700) == 0)
    try require(link(binary, input + "/hardlink") == 0)
    try expectRefusal { _ = try pinned(binary, record.count, pin) }
}

private func runFixture() throws {
    try require(getuid() == geteuid() && geteuid() != 0)
    try require(isExactCanonicalPath("/private/tmp", expected: "/private/tmp"))
    try require(!isExactCanonicalPath("/tmp", expected: "/private/tmp"))
    try require(!isExactCanonicalPath("/tmp", expected: "/tmp"))
    umask(0o077)
    var template = Array("/private/tmp/pfm-native-path-fixture.XXXXXXXX".utf8CString)
    guard let root = template.withUnsafeMutableBufferPointer({ buffer in
        mkdtemp(buffer.baseAddress!).map { String(cString: $0) }
    }) else { throw Refusal.invalid }
    // Only this invocation's fresh synthetic directory is eligible for removal.
    do {
        try exercisePaths(in: root)
    } catch {
        try FileManager.default.removeItem(atPath: root)
        throw error
    }
    try FileManager.default.removeItem(atPath: root)
}

do {
    try runFixture()
    print("native path fixture passed")
} catch {
    print("native path fixture failed")
    exit(1)
}
