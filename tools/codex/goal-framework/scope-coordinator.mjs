import { readSync, openSync, closeSync, fstatSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isCliEntrypoint } from './cli-entrypoint.mjs';
import { parserFailureCategory, parserPythonOptions, pinnedV3Parser, sha256 } from './authorization.mjs';
import { canonicalJson, digest, planAlignedTask, validatePath, validateRecord, validateScopeCensus } from './contracts.mjs';
import { advisorySubject, checkStoppedCheckpoint, ciRepairBody, covers, routeDecision, scopeOnlyBody, validCIBinding } from './decision-routing.mjs';
import { resourceAttest } from './resources.mjs';
import { fields, hash, inventory, key, ref, requireInput, sha } from './scheduler.mjs';
import { createScopeDiscovery, queryScope } from './scope-discovery.mjs';
import { buildSnapshot } from './snapshot-builder.mjs';

export { materializeAmendment } from './decision-routing.mjs';

const byteLimit = 512 * 1024;
const ordered = (values) => [...new Set(values)].sort();
const sameSet = (a, b) => canonicalJson(ordered(a)) === canonicalJson(ordered(b));
const routeId = ({ entry, alternative }) => `${entry}/${alternative}`;
const reviewable = (value) => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 512;
const hasRefs = (value) => inventory(value, ref, 16) && value.length > 0 && ordered(value.map(({ id }) => id)).length === value.length;
const cases = ['primary', 'optional', 'empty', 'zero', 'no_election', 'fallback', 'cache', 'incomplete',
  'cold', 'warm', 'sparse', 'terminal', 'callback', 'source_withdrawal', 'indistinguishable_worlds', 'hot_path_growth'];
const authorityStages = ['producer', 'configured_set_run_clocks', 'freshness_cost', 'evaluator_writer', 'journal_claim_rollback',
  'archive_replay', 'compiler_reference_application_worker_release'];
const ownership = ['task_write', 'test_migration', 'framework_dependency', 'read_only', 'unknown'];
const isWrite = (row) => ['task_write', 'test_migration'].includes(row.ownership);
const validPath = (path, options) => Boolean(validatePath(path, options));
const digestBounded = (value) => sha256(canonicalJson(value, byteLimit));

function aligned(material, current, risk, ports) {
  const { goal, approval, task } = material;
  requireInput(goal.repository === current.repository && goal.goal_issue === current.goal.issue &&
    goal.control_revision === current.goal.revision && task.goal_control_digest === current.goal.control && task.risk === risk,
  'SCOPE_GOAL_MISMATCH');
  const alignment = planAlignedTask(goal, approval, task, ports.approvalAuthority);
  requireInput(alignment.disposition === 'aligned' && alignment.sizing !== 'reuse', 'SCOPE_ALIGNMENT_REQUIRED');
  return alignment;
}

function assessInventory({ locations, routes, census, requiredCases }, taskKind) {
  requireInput(inventory(locations, (row) => fields(row, ['path', 'ownership', 'owner', 'resource', 'presence', 'authorization',
    'reason', 'tests', 'shared']) && validPath(row.path, { write: false }) && ownership.includes(row.ownership) &&
    (row.owner === null || ref(row.owner)) && (row.resource === null || key(row.resource)) &&
    ['existing', 'new'].includes(row.presence) && (row.authorization === null || ref(row.authorization)) &&
    reviewable(row.reason) && inventory(row.tests, ref, 16) && typeof row.shared === 'boolean', 256) && locations.length > 0,
  'SCOPE_LOCATION_INVENTORY');
  requireInput(ordered(locations.map(({ path }) => path.toLowerCase())).length === locations.length, 'SCOPE_PATH_CONFLICT');
  const byPath = new Map(locations.map((row) => [row.path, row]));
  requireInput(inventory(requiredCases, (value) => cases.includes(value), cases.length) && requiredCases.length > 0 &&
    ordered(requiredCases).length === requiredCases.length &&
    inventory(routes, (route) => fields(route, ['entry', 'alternative', 'cases', 'authority', 'evidence']) && key(route.entry) &&
      key(route.alternative) && inventory(route.cases, (value) => cases.includes(value), cases.length) && route.cases.length > 0 &&
      fields(route.authority, authorityStages) && Object.values(route.authority).every((value) => value === null || fields(value,
        ['owner', 'resource', 'evidence']) && ref(value.owner) && key(value.resource) && ref(value.evidence)) && hasRefs(route.evidence), 128) &&
    routes.length > 0 && ordered(routes.map(routeId)).length === routes.length, 'SCOPE_ROUTE_INVENTORY');
  const open = new Set(census.unresolved.length ? ['CENSUS_UNRESOLVED'] : []);
  if (!requiredCases.every((item) => routes.some((route) => route.cases.includes(item)))) open.add('REQUIRED_ALTERNATIVE_MISSING');
  if (routes.some(({ authority }) => Object.values(authority).some((entry) => entry === null))) open.add('REQUIRED_SOURCE_OR_OWNER_MISSING');
  if (!sameSet(routes.map(routeId), census.rows.map(routeId))) open.add('REACHABLE_ROUTE_MISSING');
  for (const row of census.rows) {
    if (byPath.get(row.path)?.ownership !== row.ownership || Object.values(row.boundaries).some((stage) => stage.disposition === 'unknown')) {
      open.add('PATH_OR_BOUNDARY_UNRESOLVED');
    }
  }
  const writes = locations.filter(isWrite);
  for (const row of locations) {
    if (!row.owner || !row.resource || row.ownership === 'unknown') open.add('PATH_OWNER_UNRESOLVED');
    if (!isWrite(row)) continue;
    validatePath(row.path, { taskKind, pattern: true });
    if (!hasRefs(row.tests)) open.add('WRITE_TESTS_MISSING');
    if (row.presence === 'new' && !row.authorization) open.add('NEW_PATH_NOT_REVIEWED');
  }
  requireInput(writes.length <= 128, 'SCOPE_WRITE_LIMIT');
  if (!sameSet(writes.map(({ path }) => path), census.required_write_paths) ||
    !sameSet(locations.filter((row) => row.ownership === 'read_only').map(({ path }) => path), census.read_only_exclusions)) {
    open.add('LOCATION_CENSUS_MISMATCH');
  }
  return { writes, byPath, open };
}

function plannedPatterns(writes, byPath, subtrees, graph, taskKind) {
  requireInput(inventory(subtrees, (row) => fields(row, ['pattern', 'owner', 'resource', 'members', 'evidence']) &&
    row.pattern?.endsWith('/**') && validPath(row.pattern, { taskKind, pattern: true }) && ref(row.owner) && key(row.resource) &&
    ref(row.evidence) && inventory(row.members, (path) => validPath(path, { taskKind }), 128) && row.members.length > 0 &&
    ordered(row.members).length === row.members.length, 16), 'SCOPE_SUBTREE_SHAPE');
  const patterns = new Set(writes.map(({ path }) => path));
  for (const subtree of subtrees) {
    const { pattern, owner, resource, members } = subtree;
    const locations = [...byPath.values()].filter(({ path }) => covers(pattern, path));
    requireInput(graph && sameSet(members, locations.map(({ path }) => path)) &&
      graph.descendants(pattern.slice(0, -3)).every((path) => members.includes(path) && graph.path(path).regular) &&
      locations.every((row) => patterns.has(row.path) && isWrite(row) && !row.shared && row.resource === resource &&
        canonicalJson(row.owner) === canonicalJson(owner)), 'SCOPE_SUBTREE_NOT_SINGLE_OWNER');
    for (const path of members) patterns.delete(path);
    patterns.add(pattern);
  }
  return [...patterns].sort();
}

export function planScope(input, ports, index = null, { retain = [] } = {}) {
  try {
    canonicalJson(input, byteLimit);
    const { issue, current, baseline, candidate, alignment: material, census: raw, queries, locations, routes, subtrees,
      requiredCases, reviewed, manual } = input;
    const v3 = advisorySubject(issue, current, ports);
    const census = validateRecord(raw, 'SCOPE_CENSUS_V1');
    const alignment = aligned(material, current, census.risk, ports);
    requireInput(fields(baseline, ['commit', 'tree', 'evidence']) && sha(baseline.commit) && sha(baseline.tree) && ref(baseline.evidence) &&
      (candidate === null || fields(candidate, ['commit', 'tree', 'evidence']) && sha(candidate.commit) && sha(candidate.tree) &&
        ref(candidate.evidence)) && (candidate ?? baseline).commit === current.head && census.baseline_sha === baseline.commit &&
      census.repository === current.repository && census.task_issue === current.issue && census.goal_issue === current.goal.issue &&
      census.goal_revision === current.goal.revision && census.goal_control_digest === current.goal.control, 'SCOPE_BASELINE_OR_GOAL_STALE');
    requireInput(inventory(queries, (query) => query && Array.isArray(query.roots), 8), 'SCOPE_QUERY_INVENTORY');
    const { writes, byPath, open } = assessInventory({ locations, routes, census, requiredCases }, v3.taskKind);
    const pin = candidate ?? baseline;
    const graph = index?.graph ?? null;
    requireInput(!graph || index.commit === pin.commit && graph.tree === pin.tree, 'DISCOVERY_STALE_GRAPH');
    const reports = graph ? queries.map((query) => queryScope(index, { ...query, commit: pin.commit, tree: pin.tree })) : [];
    const readers = ordered(reports.flatMap(({ paths }) => paths));
    const gaps = ordered(reports.flatMap((report) => report.gaps));
    if (graph && queries.length === 0 && !manual) open.add('DISCOVERY_ROOTS_MISSING');
    if (!graph && !ref(manual)) open.add('MANUAL_CENSUS_REQUIRED');
    if (readers.some((path) => !byPath.has(path))) open.add('DISCOVERED_READER_UNDISPOSED');
    const ownersByResource = Map.groupBy(writes.filter(({ resource }) => resource !== null), ({ resource }) => resource);
    for (const rows of ownersByResource.values()) {
      if (ordered(rows.map(({ owner }) => canonicalJson(owner))).length !== 1) open.add('LOGICAL_WRITE_OWNER_CONFLICT');
    }
    if (graph) for (const row of locations) {
      const found = graph.path(row.path);
      const aliases = graph.descendants(row.path);
      if (row.presence === 'existing' ? !found?.regular : found || aliases.length > 0 || graph.aliases(row.path)) {
        open.add(row.presence === 'existing' ? 'EXPECTED_EXISTING_PATH_MISSING' : 'NEW_PATH_COLLISION');
      }
    }
    const patterns = plannedPatterns(writes, byPath, subtrees, graph, v3.taskKind);
    for (const path of retain) {
      requireInput(path.endsWith('/**') ? patterns.includes(path) : writes.some((row) => row.path === path), 'SCOPE_PREVIOUS_PATH_UNRESOLVED');
    }
    const paths = ordered([...retain, ...patterns.filter((path) => !retain.some((old) => covers(old, path)))]);
    requireInput(paths.length <= 128, 'SCOPE_PATH_LIMIT');
    const proposal = { status: 'DRAFT', authority: 'NOT_AUTHORIZATION', current, alignment: alignment.sizing,
      baseline, candidate, discovery: { index: graph?.identity ?? null, status: graph ? gaps.length ? 'PARTIAL' : graph.status : 'UNAVAILABLE',
        manual: manual ?? null, gaps, report: reports.length ? digestBounded(reports) : null },
      paths, writes: writes.map(({ path, ownership, owner, resource, presence, reason, tests }) =>
        ({ path, ownership, owner, resource, presence, reason, tests })).sort((a, b) => a.path < b.path ? -1 : 1),
      resources: ordered(locations.filter(isWrite).map(({ resource }) => resource).filter(Boolean)),
      readOnly: census.read_only_exclusions, outsideGrant: paths.filter((path) => !v3.allowedPaths.some((old) => covers(old, path))),
      routes: routes.map(({ entry, alternative, cases, authority, evidence }) => ({ entry, alternative, cases, authority, evidence })),
      unresolved: [...open].sort(), census: { id: census.id, digest: digest(census) } };
    if (open.size || !ref(reviewed) || census.review === null) return proposal;
    requireInput(paths.length > 0, 'SCOPE_NO_WRITE_OUTCOME');
    const { implementer } = input;
    validateScopeCensus(census, { v3: { ...v3, allowedPaths: paths }, requirements: routes.map(({ entry, alternative }) =>
      ({ entry, alternative })), implementer, verify: ports.verify });
    // Independently reviewed graph gaps and semantic census. A partial graph
    // remains partial. The attestation covers the routes beyond that graph,
    // exact new files, protected/excluded paths and logical resource ordering.
    resourceAttest(ports.verify, 'advisory_scope_materials', { current, baseline, candidate, alignment,
      census: proposal.census, discovery: proposal.discovery, paths, materials: digestBounded({ locations, routes, subtrees, requiredCases }),
      reviewed });
    return { ...proposal, status: 'REVIEWED_ADVISORY', reviewed };
  } catch (error) {
    return held(error, 'SCOPE_AUTHORITY_OR_INPUT_REFUSED');
  }
}

function held(error, fallback) {
  const code = error?.message;
  const parserDiagnostic = parserFailureCategory(error, null);
  return { status: 'HELD', authority: 'NOT_AUTHORIZATION',
    reason: parserDiagnostic || /^[A-Z][A-Z_0-9]+$/.test(code) ? code : fallback,
    ...(parserDiagnostic && { parserDiagnostic }) };
}

export function proposeAmendment(input, ports, index = null) {
  try {
    canonicalJson(input, byteLimit);
    const { plan, decision, previous, checkpoint, history, amendmentReview, gateDispositions } = input;
    const { issue, current } = plan;
    const v3 = advisorySubject(issue, current, ports);
    if (input.ciRepair !== undefined) return proposeCIAmendment(input, ports, index, v3);
    const routed = routeDecision({ ...decision, issue, current }, ports);
    requireInput(routed.status === 'REVIEWER_RESOLVE' && routed.reason !== 'MISSING_EVIDENCE', 'CORRECTION_REVIEW_REQUIRED');
    const stopped = checkStoppedCheckpoint(checkpoint, current, ports);
    requireInput(canonicalJson(stopped.checkpoint) === canonicalJson(routed.checkpoint), 'CORRECTION_BLOCKER_CHECKPOINT_MISMATCH');
    requireInput(checkpoint.receipt.owner === plan.implementer, 'CORRECTION_CHECKPOINT_STALE_OR_FOREIGN');
    requireInput(fields(history, ['root', 'lineage', 'count', 'evidence']) && history.root === routed.root &&
      history.lineage === stopped.lineage_id && Number.isSafeInteger(history.count) && history.count >= 0 && ref(history.evidence),
    'CORRECTION_HISTORY_REQUIRED');
    resourceAttest(ports.verify, 'advisory_same_root_history', { current, history });
    if (history.count >= 2) return { status: 'REASSESS_SAME_ROOT', authority: 'NOT_AUTHORIZATION', root: routed.root };
    const old = validateScopeCensus(previous.census, { v3, requirements: previous.routes, implementer: plan.implementer, verify: ports.verify });
    requireInput(old.repository === current.repository && old.task_issue === current.issue && old.goal_issue === current.goal.issue &&
      old.goal_revision === current.goal.revision && old.goal_control_digest === current.goal.control && old.baseline_sha === plan.baseline.commit &&
      old.rows.every((row) => plan.routes.some((route) => routeId(row) === routeId(route))), 'CORRECTION_PREVIOUS_CENSUS_STALE');
    requireInput(stopped.settled_decisions.every((item) => plan.alignment.task.decisions.some((decision) =>
      canonicalJson(item) === canonicalJson(decision))) && stopped.unresolved_criteria.length > 0, 'CORRECTION_UNRESOLVED_OR_DECISIONS_LOST');
    const scope = planScope(plan, ports, index, { retain: v3.allowedPaths });
    requireInput(scope.status === 'REVIEWED_ADVISORY' && routed.paths.every((path) => scope.paths.some((pattern) => covers(pattern, path))),
      'CORRECTION_SIBLING_SCOPE_UNRESOLVED');
    requireInput(inventory(gateDispositions, (item) => fields(item, ['gate', 'status', 'evidence']) && ref(item.gate) &&
      ['retain', 'stale', 'contradictory'].includes(item.status) && ref(item.evidence), 64) &&
      sameSet(gateDispositions.map(({ gate }) => digest(gate)), stopped.open_gates.map(digest)) &&
      ordered(gateDispositions.map(({ gate }) => gate.id)).length === gateDispositions.length, 'CORRECTION_GATE_INVENTORY');
    resourceAttest(ports.verify, 'advisory_gate_dispositions', { current, checkpoint: stopped.checkpoint, gateDispositions });
    if (gateDispositions.some(({ status }) => status !== 'retain')) return { status: 'REVIEWER_RESOLVE', authority: 'NOT_AUTHORIZATION',
      reason: 'REVIEW_STALE_OR_CONTRADICTORY_GATES', gates: gateDispositions.filter(({ status }) => status !== 'retain') };
    if (routed.reason === 'CONTRADICTION' || sameSet(scope.paths, v3.allowedPaths)) {
      return { status: 'REVIEWER_RESOLVE', authority: 'NOT_AUTHORIZATION', root: routed.root,
        reason: 'REVIEW_BINDING_CONTRACT', finding: routed.reason, review: routed.review };
    }
    const paths = [...v3.allowedPaths, ...scope.paths.filter((path) => !v3.allowedPaths.includes(path))];
    const body = scopeOnlyBody(issue.body, paths);
    const parsed = ports.parseSaved({ ...issue, body });
    requireInput(parsed.issueBodyDigest === sha256(body) && parsed.parser_revision === v3.parser_revision &&
      parsed.parser_digest === v3.parser_digest && parsed.branch === v3.branch && parsed.taskKind === v3.taskKind &&
      parsed.dependencyPolicy === v3.dependencyPolicy && canonicalJson(parsed.allowedPaths) === canonicalJson(paths), 'CORRECTION_PARSER');
    requireInput(ref(amendmentReview), 'CORRECTION_INDEPENDENT_REVIEW_REQUIRED');
    const binding = { current, root: routed.root, checkpoint: stopped.checkpoint, previous: digest(old), census: scope.census,
      paths, expected: current.body, desired: parsed.issueBodyDigest, gateDispositions, history: history.evidence, count: history.count,
      acceptance: stopped.unresolved_criteria, settled: stopped.settled_decisions, reviewed: amendmentReview };
    resourceAttest(ports.verify, 'closed_turn_level_one_review', binding);
    return { status: 'AMENDMENT_PROPOSED', authority: 'NOT_AUTHORIZATION', id: 'gf07-' + digest(binding), ...binding,
      next: 'Reviewer serializes the original issue edit, re-fetches saved bytes and reruns the actual parser. Operator prepares a fresh hook grant from the current stopped worktree.' };
  } catch (error) {
    return held(error, 'CORRECTION_AUTHORITY_OR_INPUT_REFUSED');
  }
}

function proposeCIAmendment(input, ports, index, v3) {
  const { plan, checkpoint, history, amendmentReview, gateDispositions, ciRepair } = input;
  const { issue, current } = plan;
  requireInput(fields(ciRepair, ['ci', 'criteria', 'additions']) && validCIBinding(ciRepair.ci) &&
    ciRepair.ci.base === plan.baseline?.commit &&
    inventory(ciRepair.additions, (path) => validPath(path, { pattern: true, taskKind: v3.taskKind }), 128) &&
    ordered(ciRepair.additions).length === ciRepair.additions.length &&
    ciRepair.additions.every((path) => !v3.allowedPaths.includes(path)) &&
    plan.candidate?.commit === current.head && ref(amendmentReview), 'CI_REPAIR_REVIEW_REQUIRED');
  const stopped = checkStoppedCheckpoint(checkpoint, current, ports);
  requireInput(checkpoint.receipt.owner === plan.implementer && stopped.open_gates.length === 0 &&
    Array.isArray(gateDispositions) && gateDispositions.length === 0 && stopped.unresolved_criteria.length > 0 &&
    stopped.settled_decisions.every((item) => plan.alignment.task.decisions.some((decision) =>
      canonicalJson(item) === canonicalJson(decision))), 'CI_REPAIR_MANUAL_REVIEW_REQUIRED');
  requireInput(fields(history, ['root', 'lineage', 'count', 'evidence']) && key(history.root) &&
    history.lineage === stopped.lineage_id && Number.isSafeInteger(history.count) && history.count >= 0 && ref(history.evidence),
  'CORRECTION_HISTORY_REQUIRED');
  resourceAttest(ports.verify, 'advisory_same_root_history', { current, history });
  if (history.count >= 2) return { status: 'REASSESS_SAME_ROOT', authority: 'NOT_AUTHORIZATION', root: history.root };
  const paths = [...v3.allowedPaths, ...ciRepair.additions];
  const scope = planScope(plan, ports, index, { retain: v3.allowedPaths });
  requireInput(scope.status === 'REVIEWED_ADVISORY' && sameSet(scope.paths, paths), 'CORRECTION_SIBLING_SCOPE_UNRESOLVED');
  const body = ciRepairBody(issue.body, paths, ciRepair.criteria);
  const parsed = ports.parseSaved({ ...issue, body });
  requireInput(parsed.parser_revision === v3.parser_revision && parsed.parser_digest === v3.parser_digest &&
    parsed.issueBodyDigest === sha256(body) && parsed.branch === v3.branch &&
    parsed.taskKind === v3.taskKind && parsed.dependencyPolicy === v3.dependencyPolicy &&
    canonicalJson(parsed.allowedPaths) === canonicalJson(paths), 'CORRECTION_PARSER');
  const binding = { current, root: history.root, checkpoint: stopped.checkpoint, census: scope.census, paths, expected: current.body,
    desired: parsed.issueBodyDigest, gateDispositions, history: history.evidence, count: history.count,
    acceptance: stopped.unresolved_criteria, settled: stopped.settled_decisions, reviewed: amendmentReview,
    ci: ciRepair.ci, criteria: ciRepair.criteria };
  resourceAttest(ports.verify, 'closed_turn_ci_repair_review', binding);
  return { status: 'AMENDMENT_PROPOSED', authority: 'NOT_AUTHORIZATION', id: 'gf07-' + digest(binding), ...binding,
    next: 'Reviewer saves the amendment on the original issue, re-fetches exact bytes and reruns the pinned parser.' };
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    requireInput(size <= byteLimit, 'COORDINATOR_INPUT_LIMIT');
    chunks.push(chunk);
  }
  return readJson(Buffer.concat(chunks));
}

function readJson(bytes) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(json);
  canonicalJson(value, byteLimit);
  const stack = [];
  const colon = /\s*:/y;
  for (const token of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/gu)) {
    const text = token[0];
    colon.lastIndex = token.index + text.length;
    if (text === '{' || text === '[') stack.push(text === '{' ? new Set() : null);
    else if (text === '}' || text === ']') stack.pop();
    else if (text.startsWith('"') && colon.test(json)) {
      const name = JSON.parse(text);
      const keys = stack.at(-1);
      requireInput(keys && !keys.has(name), 'COORDINATOR_DUPLICATE_KEY');
      keys.add(name);
    }
  }
  return value;
}

function pinnedFile(path, expected, limit) {
  requireInput(isAbsolute(path) && hash(expected), 'COORDINATOR_REVIEW_PIN');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size <= limit, 'COORDINATOR_REVIEW_FILE');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const bytes = buffer.subarray(0, length);
    requireInput(length === stat.size && sha256(bytes) === expected, 'COORDINATOR_REVIEW_PIN');
    return bytes;
  } finally { closeSync(fd); }
}

async function cli([mode, evidencePath, evidenceDigest, parserPath, parserDigest, revision, ...rest]) {
  requireInput(['plan', 'amend', 'route', 'snapshot'].includes(mode), 'COORDINATOR_MODE');
  const directory = rest[0] === '--python-pin' ? null : rest.shift();
  const options = parserPythonOptions(rest);
  const evidence = readJson(pinnedFile(evidencePath, evidenceDigest, byteLimit));
  requireInput(fields(evidence, ['attestations', 'now', 'consumedNonces']) &&
    evidence.attestations && !Array.isArray(evidence.attestations) && typeof evidence.attestations === 'object' &&
    inventory(Object.entries(evidence.attestations), ([boundary, digests]) => key(boundary) && inventory(digests, hash, 128) &&
      ordered(digests).length === digests.length, 32) &&
    typeof evidence.now === 'string' && inventory(evidence.consumedNonces, key, 128), 'COORDINATOR_REVIEW_EVIDENCE');
  const verified = new Map(Object.entries(evidence.attestations).map(([boundary, digests]) => [boundary, new Set(digests)]));
  const verify = (boundary, value) => verified.get(boundary)?.has(digestBounded(value)) === true;
  const source = new TextDecoder('utf-8', { fatal: true }).decode(pinnedFile(parserPath, parserDigest, 256 * 1024));
  const ports = { verify, parseSaved: pinnedV3Parser({ source, revision, verify, ...options }),
    approvalAuthority: { now: evidence.now, verify, consumedNonces: new Set(evidence.consumedNonces) } };
  const input = await readInput();
  if (mode === 'route') return routeDecision(input, ports);
  if (mode === 'snapshot') return buildSnapshot(input, ports);
  const plan = mode === 'plan' ? input : input.plan;
  const pin = plan.candidate ?? plan.baseline;
  const index = directory ? await createScopeDiscovery()({ directory, commit: pin.commit, tree: pin.tree }, { verify }) : null;
  const result = mode === 'plan' ? planScope(input, ports, index) : proposeAmendment(input, ports, index);
  return index?.reason ? { ...result, discoveryReason: index.reason } : result;
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const result = await cli(process.argv.slice(2));
    process.stdout.write(canonicalJson(result, byteLimit) + '\n');
  } catch {
    process.stderr.write('GF_SCOPE_ADVISORY_HELD Inspect the reviewer evidence pins and bounded input.\n');
    process.exitCode = 1;
  }
}
