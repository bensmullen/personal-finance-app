import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const recipe = new URL("../tools/codex/goal-framework/host-qualification/guest-build/", import.meta.url);
const workflow = readFileSync(new URL("../.github/workflows/gf06-synthetic-guest.yml", import.meta.url), "utf8");
const configWorkflow = readFileSync(new URL("../.github/workflows/gf06-busybox-config-only.yml", import.meta.url), "utf8");
const build = readFileSync(new URL("build.sh", recipe), "utf8");
const config = readFileSync(new URL("guest.defconfig", recipe), "utf8");
const checkout = "uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683";
const upload = "uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02";
const supervisorCommand = "/usr/bin/python3 -I tools/codex/goal-framework/host-qualification/guest-build/config-supervisor.py";

function dispatchGuards(yaml: string, job = "candidate"): boolean {
  const event = yaml.match(/^on:\n([\s\S]+?)^\S/m)?.[1];
  const permissions = yaml.match(/^permissions:\n([\s\S]+?)^\S/m)?.[1];
  const enumeration = Array.from(yaml.matchAll(/^ {2}(\w+):\n {4}if:/gm), (match) => match[1]);
  return !!event && !!permissions
    && event.match(/^ {2}\w+:/gm)?.join() === "  workflow_dispatch:"
    && permissions.trim() === "contents: read"
    && enumeration.join() === job
    && yaml.includes("github.event_name == 'workflow_dispatch' && github.run_attempt == 1")
    && yaml.includes("github.ref_protected && github.ref == 'refs/heads/main'")
    && yaml.includes("github.event.repository.default_branch == 'main' && github.sha == inputs.reviewed_commit")
    && yaml.includes("[[ \"$REVIEWED_COMMIT\" =~ ^[0-9a-f]{40}$")
    && yaml.includes("$(git rev-parse HEAD)\" == \"$REVIEWED_COMMIT\"")
    && yaml.includes("runs-on: ubuntu-24.04")
    && /^    timeout-minutes: (?:[1-8]?\d|90)$/m.test(yaml)
    && yaml.includes("group: gf06-synthetic-guest")
    && !/matrix:|actions\/cache|self-hosted|secrets\.|id-token:|continue-on-error:/.test(yaml);
}

const configFiles = [
  "config-witness.json", "baseline.config", "overlay.config", "resolved.config", "post-fixup.config",
  "resolved-applet_tables.h", "resolved-NUM_APPLETS.h", "post-fixup-applet_tables.h", "post-fixup-NUM_APPLETS.h",
];

function configDispatchGuards(yaml: string): boolean {
  const lines = yaml.split("\n").map((line) => line.trim());
  const sections = yaml.split(`      - ${upload}\n`);
  const [, successSection, failureSection] = sections;
  if (sections.length !== 3 || successSection === undefined || failureSection === undefined) return false;
  const pathBlock = successSection.match(/^ {10}path: \|\n([\s\S]*?)(?=^ {10}\S)/m)?.[1];
  if (pathBlock === undefined || pathBlock.trim() === "") return false;
  const success = successSection.split("\n").map((line) => line.trim());
  const failure = failureSection.split("\n").map((line) => line.trim());
  const pathPrefix = "${{ runner.temp }}/gf06-config-only/";
  const invocation = [
    "          env -i PATH=/usr/bin:/bin LANG=C.UTF-8 \\",
    `            ${supervisorCommand} \\`,
    '            --config-only "$destination" "$GITHUB_SHA" "$(git rev-parse \'HEAD^{tree}\')" \\',
    '            "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" "$ImageOS" "$ImageVersion" || status=$?',
  ].join("\n");
  return dispatchGuards(yaml, "config_only")
    && yaml.includes("concurrency:\n  group: gf06-synthetic-guest\n  cancel-in-progress: false\n")
    && yaml.match(/uses: [^\n]+/g)?.join("\n") === [checkout, upload, upload].join("\n")
    && [
      "github.event_name == 'workflow_dispatch' && github.run_attempt == 1 &&",
      "github.ref_protected && github.ref == 'refs/heads/main' &&",
      "github.event.repository.default_branch == 'main' && github.sha == inputs.reviewed_commit",
      '[[ "$REVIEWED_COMMIT" =~ ^[0-9a-f]{40}$ && "$REVIEWED_COMMIT" == "$GITHUB_SHA" ]]',
      '[[ "$GITHUB_WORKFLOW_SHA" == "$GITHUB_SHA" && "$RUNNER_ARCH" == X64 ]]',
      '[[ "$(git rev-parse HEAD)" == "$REVIEWED_COMMIT" && "$REVIEWED_COMMIT" == "$GITHUB_SHA" ]]',
      '[[ -z "$(git status --porcelain=v1 --untracked-files=all)" ]]',
      '[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$(uname -m)" == x86_64 && "$ImageOS" == ubuntu24 ]]',
      "ref: ${{ github.sha }}", "persist-credentials: false", "timeout-minutes: 10",
      'if (( status == 124 || status == 137 )); then reason=timeout; fi',
      'exit "$status"',
    ].every((line) => lines.includes(line))
    && yaml.includes(invocation)
    && !/retry|workflow_run:|workflow_call:|sudo\b|apt-get\b|GH_TOKEN|GITHUB_TOKEN/i.test(yaml)
    && success.includes("if: ${{ success() && steps.witness.outcome == 'success' }}")
    && success.includes("name: gf06-config-only-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}")
    && success.includes("if-no-files-found: error") && success.includes("retention-days: 3")
    && success.filter((line) => line.startsWith("path:")).length === 1
    && pathBlock === configFiles.map((file) => `            ${pathPrefix}${file}\n`).join("")
    && failure.includes("if: ${{ failure() && steps.witness.outcome == 'failure' }}")
    && failure.includes("name: gf06-config-incomplete-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}")
    && failure.includes("if-no-files-found: ignore") && failure.includes("retention-days: 3")
    && failure.filter((line) => line.startsWith("path:") || line.startsWith("${{ runner.temp }}")).join("\n")
      === "path: ${{ runner.temp }}/gf06-config-incomplete.txt";
}

function usesPinnedSources(defconfig: string): boolean {
  return [
    "BR2_x86_x86_64=y",
    "BR2_TOOLCHAIN_EXTERNAL_BOOTLIN_X86_64_GLIBC_STABLE=y",
    "BR2_DOWNLOAD_FORCE_CHECK_HASHES=y",
    "BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y",
    'BR2_LINUX_KERNEL_CUSTOM_VERSION_VALUE="6.12.117"',
    'BR2_KERNEL_MIRROR="https://www.kernel.org/pub"',
    'BR2_BACKUP_SITE=""',
  ].every((line) => defconfig.split("\n").includes(line))
    && !defconfig.includes("BR2_TOOLCHAIN_BUILDROOT=y")
    && !defconfig.includes("BR2_PACKAGE_ELFUTILS=y");
}

describe("GF-06 synthetic guest recipe", () => {
  it("limits the manual workflow to one bound protected-main attempt", () => {
    expect(dispatchGuards(workflow)).toBe(true);
    expect(workflow.match(/uses: [^\n]+/g)).toEqual([
      checkout, upload,
    ]);
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("retention-days: 3");
    for (const changed of [
      workflow.replace("  workflow_dispatch:", "  push:\n  workflow_dispatch:"),
      workflow.replace("  workflow_dispatch:", "  pull_request:\n  workflow_dispatch:"),
      workflow.replace("github.run_attempt == 1", "github.run_attempt >= 1"),
      workflow.replace("github.ref_protected", "true"),
      workflow.replace("github.sha == inputs.reviewed_commit", "true"),
      workflow.replace("contents: read", "contents: write"),
      workflow.replace("timeout-minutes: 90", "timeout-minutes: 91"),
      workflow.replace("ubuntu-24.04", "self-hosted"),
    ]) expect(dispatchGuards(changed)).toBe(false);
  });

  it("guards the configuration-only workflow and both evidence outcomes", () => {
    expect(configDispatchGuards(configWorkflow)).toBe(true);
    const mutations = [
      ["  workflow_dispatch:", "  push:\n  workflow_dispatch:"],
      ["  workflow_dispatch:", "  pull_request:\n  workflow_dispatch:"],
      ["  workflow_dispatch:", "  schedule:\n  workflow_dispatch:"],
      ["github.ref_protected", "true"],
      ["refs/heads/main", "refs/heads/topic"],
      ["default_branch == 'main'", "default_branch != 'main'"],
      ["github.sha == inputs.reviewed_commit", "true"],
      ["^[0-9a-f]{40}$", "^[0-9a-f]+$"],
      ["$GITHUB_WORKFLOW_SHA", "$REVIEWED_COMMIT"],
      ["git rev-parse HEAD", "git rev-parse main"],
      ["git status --porcelain=v1 --untracked-files=all", "true"],
      ["github.run_attempt == 1", "github.run_attempt >= 1"],
      ['$GITHUB_RUN_ATTEMPT" == 1', '$GITHUB_RUN_ATTEMPT" >= 1'],
      ["ubuntu-24.04", "self-hosted"],
      ['"$RUNNER_ARCH" == X64', '"$RUNNER_ARCH" == ARM64'],
      ['"$(uname -m)" == x86_64', '"$(uname -m)" == aarch64'],
      ["timeout-minutes: 10", "timeout-minutes: 11"],
      [supervisorCommand, "/bin/bash tools/codex/goal-framework/host-qualification/guest-build/build.sh"],
      [supervisorCommand, `timeout 450s ${supervisorCommand}`],
      ["/usr/bin/python3 -I", "/usr/bin/python3"],
      ['"$ImageVersion" || status=$?', '"$ImageVersion" --deadline=481 || status=$?'],
      ["contents: read", "contents: write"],
      ["persist-credentials: false", "persist-credentials: true"],
      ["env -i PATH=", "env PATH="],
      [checkout, "uses: actions/checkout@v4"],
      [upload, "uses: actions/upload-artifact@v4"],
      ["cancel-in-progress: false", "cancel-in-progress: true"],
      ["group: gf06-synthetic-guest", "group: some-other-group"],
      ['exit "$status"', 'retry && exit "$status"'],
      ['exit "$status"', "exit 0"],
      ["status == 124 || status == 137", "false"],
      ["success() && steps.witness.outcome == 'success'", "always()"],
      ["failure() && steps.witness.outcome == 'failure'", "always()"],
      ["/gf06-config-only/resolved-NUM_APPLETS.h", "/gf06-config-only/*"],
      ["/gf06-config-only/resolved-NUM_APPLETS.h", "/gf06-config-only/resolved-NUM_APPLETS.h\n            /tmp/*"],
      ["/gf06-config-incomplete.txt\n          if-no-files-found", "/gf06-config-only/config-witness.json\n          if-no-files-found"],
      ["if-no-files-found: error", "if-no-files-found: ignore"],
      ["retention-days: 3", "retention-days: 7"],
    ] as const;
    for (const [before, after] of mutations) {
      expect(configWorkflow, before).toContain(before);
      expect(configDispatchGuards(configWorkflow.replace(before, after)), before).toBe(false);
    }
    const uploadPaths = /^ {10}path: \|\n(?: {12}[^\n]+\n)+/m;
    expect(configWorkflow).toMatch(uploadPaths);
    for (const replacement of ["", "          path: |\n", "          path: |\n             /tmp/*\n"]) {
      expect(configDispatchGuards(configWorkflow.replace(uploadPaths, replacement))).toBe(false);
    }
    expect(configDispatchGuards(configWorkflow.replace(
      "            ${{ runner.temp }}/gf06-config-only/post-fixup-NUM_APPLETS.h\n",
      "            ${{ runner.temp }}/gf06-config-only/post-fixup-NUM_APPLETS.h\n             /tmp/*\n",
    ))).toBe(false);
  });

  it("pins the release bytes, target toolchain, kernel and authenticated download path", () => {
    const publicKey = readFileSync(new URL("fixtures/buildroot-release-key.asc", recipe));
    const signed = readFileSync(new URL("fixtures/buildroot-2025.02.20.tar.xz.sign", recipe));
    expect(publicKey).toHaveLength(4093);
    expect(signed).toHaveLength(1255);
    expect(createHash("sha256").update(publicKey).digest("hex"))
      .toBe("40108422ae134eee1c10005050149247e76443549dff450274caa920c6e55976");
    expect(createHash("sha256").update(signed).digest("hex"))
      .toBe("21499ab457225f390bda4c0eaaab9e1634a8e55a163f2be9c94633ef2bccbc89");
    expect(usesPinnedSources(config)).toBe(true);
    for (const changed of [
      config.replace("BR2_DOWNLOAD_FORCE_CHECK_HASHES=y", "# BR2_DOWNLOAD_FORCE_CHECK_HASHES is not set"),
      config.replace("BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y", "# BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF is not set"),
      config + "BR2_PACKAGE_ELFUTILS=y\n",
      config.replace("6.12.117", "6.12"),
      config.replace("BOOTLIN_X86_64_GLIBC_STABLE", "BOOTLIN_X86_64_GLIBC_BLEEDING_EDGE"),
      config.replace("https://www.kernel.org", "http://www.kernel.org"),
      config.replace('BR2_BACKUP_SITE=""', 'BR2_BACKUP_SITE="https://mirror.invalid"'),
    ]) expect(usesPinnedSources(changed)).toBe(false);
    expect(build.indexOf('"$recipe/source.py" release')).toBeGreaterThan(0);
    expect(build.indexOf('"$recipe/source.py" release')).toBeLessThan(build.indexOf("tar -xJf"));
    expect(build).not.toMatch(/\b(qemu\S*|chroot|sudo|docker|apt-get)\b/);
  });

  it("checks the effective and persisted Buildroot download binding before source admission", () => {
    expect(build).toContain('build=("${configured_make[@]}" "BR2_WGET=$work/wget")');
    expect(build).toContain('printf \'BR2_WGET="%s"\\n\' "$work/wget" >> guest.defconfig');
    const admission = build.indexOf('"${build[@]}" source');
    for (const gate of [
      "check effective download binding",
      "check persisted download binding",
      "check Buildroot host prerequisites",
      "check package download plan",
    ]) {
      expect(build.indexOf(gate)).toBeGreaterThan(0);
      expect(build.indexOf(gate)).toBeLessThan(admission);
    }
    const prepare = build.indexOf('"${build[@]}" busybox-patch');
    const resolve = build.indexOf('"$recipe/busybox-config.py" resolve');
    const configure = build.indexOf('"${build[@]}" busybox-configure');
    const postFixup = build.indexOf('"$recipe/busybox-config.py" post-fixup');
    expect(prepare).toBeGreaterThan(admission);
    expect(resolve).toBeGreaterThan(prepare);
    expect(configure).toBeGreaterThan(resolve);
    expect(postFixup).toBeGreaterThan(configure);
    expect(build.indexOf("build pinned guest")).toBeGreaterThan(postFixup);
    expect(build).not.toContain("KCONFIG_ALLCONFIG");
  });

  it.skipIf(process.platform !== "linux").each([
    ["GPG, readelf and host linking", []],
    ["guest runtime ELF and import closure", ["RuntimeTests"]],
  ] as const)("exercises %s with bounded offline fixtures", (_coverage, selection) => {
    const script = fileURLToPath(new URL("./fixtures/goalFramework/guestBuild/offline.py", import.meta.url));
    const result = spawnSync("python3", ["-B", script, fileURLToPath(recipe), ...selection], {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 64 * 1024,
    });
    expect(result.error?.message, result.stderr).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
  }, 25_000);

  it.skipIf(process.platform !== "linux").each([
    "config-only-good", "config-only-explicit-empty",
    "full-good", "final-audit",
    "host-flag", "host-edge", "host-autoreconf-edge", "host-provider", "host-provider-config-only",
    "host-package", "host-type", "host-cycle",
    "host-archive", "host-hash", "host-hash-substitution", "host-uri", "target-elfutils",
    "host-header-missing", "host-header-escaped", "host-pkgconf-missing", "host-pkgconf-escaped",
    "host-pkgconf-failure", "host-pc-escaped", "host-pc-wrong-root", "host-flags-wrong-root",
    "host-lib-missing", "host-lib-escaped", "host-lib-staging", "host-link-failed",
    "kernel-config-refused", "host-inventory", "toolchain-isa-refused", "publish-good", "publish-missing-license",
    "wrong-dir", "dependencies", "download-dependencies", "extract-dependencies", "patch-dependencies",
    "missing-dependency-record", "duplicate-dependency-record", "malformed-dependency-record",
    "unexpected-dependency-record",
    "infrastructure", "source-bytes", "no-admission", "patch-bytes",
    "stale-stamp", "missing-stamp", "build-stamp", "target-output", "extra-applet",
    "transition", "failed-fixup", "prompt-fixup",
    "substituted-evidence", "extra-evidence", "missing-evidence", "symlink-evidence", "wrong-count",
    "timeout", "host-timeout", "host-outer-timeout", "host-startup-cancel", "host-kill-escalation",
    "invalid-mode", "extra-argument",
    "supervisor-startup-cancel", "supervisor-leader-success", "supervisor-leader-refusal",
    "supervisor-leader-cancel", "supervisor-cooperative-leftover", "supervisor-published-cancel",
    "supervisor-promoted-cancel", "supervisor-incomplete-success", "supervisor-output-collision",
    "supervisor-drain-live", "supervisor-drain-exited", "supervisor-drain-empty",
    "supervisor-drain-cancel", "supervisor-drain-deadline",
  ])("exercises the guest recipe or production supervisor with synthetic inputs (%s)", (scenario) => {
    const script = fileURLToPath(new URL("./fixtures/goalFramework/guestBuild/orchestration.py", import.meta.url));
    const result = spawnSync("python3", ["-SB", script, fileURLToPath(recipe), scenario], {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 64 * 1024,
    });
    expect(result.error?.message, result.stderr).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
  }, 25_000);
});
