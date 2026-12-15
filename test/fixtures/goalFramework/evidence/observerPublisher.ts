import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";

export function zip(entries: { name: string; data?: string; type?: number; deflate?: boolean }[]) {
  const local = [], central = [];
  let offset = 0, directorySize = 0;
  for (const { name, data = "{}", type = 0x8000, deflate = false } of entries) {
    const filename = Buffer.from(name), bytes = Buffer.from(data);
    const payload = deflate ? deflateRawSync(bytes) : bytes;
    const checksum = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, payload);
    const item = Buffer.alloc(46);
    item.writeUInt32LE(0x02014b50);
    item.writeUInt32LE(checksum, 16);
    item.writeUInt16LE(deflate ? 8 : 0, 10);
    item.writeUInt32LE(payload.length, 20);
    item.writeUInt32LE(bytes.length, 24);
    item.writeUInt16LE(filename.length, 28);
    item.writeUInt16LE(type, 40);
    item.writeUInt32LE(offset, 42);
    offset += header.length + filename.length + payload.length;
    directorySize += item.length + filename.length;
    central.push(item, filename);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const shape: { checkout_step: string[] } = JSON.parse(readFileSync(new URL("./ordinary-pr.json", import.meta.url), "utf8"));
export const repository = "bensmullen/personal-finance-app";
export const api = "https://api.github.com/repos/" + repository;
export const repo = { id: 99, full_name: repository };
export const base = "1".repeat(40), head = "2".repeat(40), alternate = "3".repeat(40);
export const branch = "codex/fixture-evidence";
export const now = Date.parse("2026-01-02T00:00:00Z");
const parserPath = ".codex/hooks/pfm-policy.py";
const policy = readFileSync(new URL("../../../../" + parserPath, import.meta.url));
export const savedBody = [
  "PFM_TASK_V3", "TASK_KIND: framework", "TARGET_BRANCH: " + branch, "DEPENDENCY_POLICY: locked",
  "ALLOWED_PATHS:", "- tools/ci/goal-framework-evidence.mjs", "OBJECTIVE:", "Synthetic fixture",
  "ACCEPTANCE:", "Exact evidence fixture",
].join("\n");
export const approval = { issue: 366, pr: 51, publisher: 88, preparation: base,
  issueDigest: sha256(savedBody), parserDigest: sha256(policy) };
export const reply = (field: string, records: unknown[]) => Response.json({ total_count: records.length, [field]: records });

type Fetcher = (address: string, init: RequestInit) => Promise<Response>;
type Publication = {
  observation: unknown;
  companionBytes?: string;
};
type PublicationOptions = {
  manual?: boolean;
  artifactId?: number;
  at?: number;
  fault?: "missing" | "expired" | "duplicate" | "wrong-digest" | "wrong-size" | "wrong-archive-run" |
    "wrong-archive-head" | "bad-crc" | "extra-file" | "zip-budget" | "too-big" | "stream-too-big" |
    "wrong-workflow" | "wrong-publisher-repo" | "publisher-rerun" | "publisher-in-progress" | "publisher-changed" |
    "wrong-publisher-ref" | "wrong-publisher-revision" |
    "wrong-checkout" | "wrong-issue" | "closed-issue" | "wrong-parser" | "wrong-parser-ref" | "api-budget";
  issueBody?: string;
  subject?: { issue: number; base: string; publisher: number; title: string };
};

export function publisherFixture(publication: Publication, source: Fetcher, options: PublicationOptions = {}) {
  const { fault, manual = false, artifactId = 600, issueBody = savedBody } = options;
  const base = options.subject?.base ?? approval.preparation;
  const publisher = options.subject?.publisher ?? approval.publisher;
  const issue = options.subject?.issue ?? approval.issue;
  const paths: string[] = [];
  const clock = { elapsed: 0 };
  const files = [{ name: "observation.json", data: JSON.stringify(publication.observation) + "\n" }];
  if (publication.companionBytes !== undefined) files.push({ name: "review-evidence.json", data: publication.companionBytes });
  if (fault === "extra-file") files.push({ name: "runner.log", data: "CANDIDATE_STDOUT_FIXTURE" });
  if (fault === "zip-budget") files[0]!.data = " ".repeat(2 * 1024 ** 2 + 1);
  const archive = zip(files.map((file) => ({ ...file, deflate: fault === "zip-budget" })));
  if (fault === "bad-crc") {
    const byte = archive.indexOf(Buffer.from("observation.json")) + "observation.json".length;
    archive[byte] = archive[byte]! ^ 1;
  }
  const publisherHead = fault === "wrong-publisher-revision" ? alternate : base;
  const identity = { id: publisher, workflow_id: fault === "wrong-workflow" ? 42 : 80, head_sha: publisherHead,
    path: ".github/workflows/goal-framework-events.yml", head_branch: fault === "wrong-publisher-ref" ? branch : "main",
    repository: repo, head_repository: fault === "wrong-publisher-repo" ? { ...repo, id: 7 } : repo,
    event: manual ? "workflow_dispatch" : "workflow_run", check_suite_id: 188,
    status: fault === "publisher-in-progress" ? "in_progress" : "completed",
    conclusion: fault === "publisher-in-progress" ? null : "success", run_attempt: fault === "publisher-rerun" ? 2 : 1 };
  const artifact = { id: artifactId, name: "ordinary-ci-observation",
    size_in_bytes: fault === "too-big" ? 1024 ** 2 + 1 : archive.length + Number(fault === "wrong-size"),
    digest: "sha256:" + (fault === "wrong-digest" ? "0".repeat(64) : sha256(archive)),
    expired: fault === "expired", created_at: options.subject ? new Date((options.at ?? now) - 1000).toISOString() : "2026-01-01T00:00:00Z",
    expires_at: options.subject ? new Date((options.at ?? now) + 60_000).toISOString() : "2026-01-08T00:00:00Z",
    workflow_run: { id: fault === "wrong-archive-run" ? publisher + 1 : publisher, repository_id: repo.id,
      head_repository_id: repo.id, head_sha: fault === "wrong-archive-head" ? alternate : publisherHead } };
  const logs = shape.checkout_step.map((line) => line.replace("{checkout}", fault === "wrong-checkout" ? alternate : base)
    .replace("refs/remotes/pull/51/merge", base)).join("\n") + "\n";
  const blobHost = "https://productionresultssa1.blob.core.windows.net";
  const redirect = (path: string) => new Response(null, { status: 302, headers: { location: blobHost + path } });
  let reads = 0;
  const fetcher = async (address: string, init: RequestInit) => {
    const url = new URL(address);
    const path = url.pathname.replace("/repos/" + repository, "");
    paths.push(path);
    if (url.origin === blobHost) {
      if (Object.keys(init.headers ?? {}).length) throw new Error("Fixture refused forwarding read credentials");
      if (path === "/publisher-log") return new Response(logs);
      if (path === "/observer-zip") return new Response(fault === "stream-too-big" ?
        new Uint8Array(1024 ** 2 + 1) : Uint8Array.from(archive));
    }
    if (url.origin !== "https://api.github.com" || init.redirect !== "manual") throw new Error("Fixture refused URL");
    if (path === "/actions/workflows/goal-framework-events.yml") return Response.json({
      id: 80, name: "Ordinary CI review observation", path: identity.path,
    });
    if (options.subject && path === "/actions/workflows/80/runs") return reply("workflow_runs",
      [{ ...identity, display_title: options.subject.title }]);
    if (path === "/actions/runs/" + publisher) return Response.json({ ...identity,
      ...(++reads > 1 && fault === "publisher-changed" ? { run_attempt: 2 } : {}) });
    if (path === "/actions/runs/" + publisher + "/attempts/1/jobs") return reply("jobs", [{
      id: 880, name: "observe", run_id: publisher, run_attempt: 1, head_sha: publisherHead, status: "completed", conclusion: "success",
      steps: [{ name: "Run actions/checkout@v4", number: 2, status: "completed", conclusion: "success",
        started_at: "2026-01-01T00:00:02Z", completed_at: "2026-01-01T00:00:03Z" },
      { number: 4, name: "Observe current ordinary CI", status: "completed", conclusion: "success" },
      { number: 5, name: "Run actions/upload-artifact@v4", status: "completed", conclusion: "success" }],
    }]);
    if (path === "/actions/jobs/880/logs") return redirect("/publisher-log");
    if (path === "/actions/runs/" + publisher + "/artifacts") return reply("artifacts", fault === "missing" ? [] :
      fault === "duplicate" ? [artifact, { ...artifact, id: artifact.id + 1 }] : [artifact]);
    if (path === `/actions/artifacts/${artifact.id}/zip`) return redirect("/observer-zip");
    if (path === "/issues/" + issue) {
      if (fault === "api-budget") return new Response("{}", { headers: { "content-length": "9000000" } });
      return Response.json({ number: fault === "wrong-issue" ? 362 : issue, state: fault === "closed-issue" ? "closed" : "open",
        repository_url: api, body: issueBody });
    }
    if (path === "/contents/" + parserPath) {
      if (url.searchParams.get("ref") !== base || fault === "wrong-parser-ref") return new Response(null, { status: 404 });
      const content = fault === "wrong-parser" ? Buffer.from("CANDIDATE_STDOUT_FIXTURE") : policy;
      return Response.json({ type: "file", path: parserPath, size: content.length, encoding: "base64", content: content.toString("base64") });
    }
    return source(address, init);
  };
  return { fetcher, paths, token: "fixture-token", clock: () => clock.elapsed,
    advance: (ms: number) => { clock.elapsed += ms; }, now: () => options.at ?? now };
}
