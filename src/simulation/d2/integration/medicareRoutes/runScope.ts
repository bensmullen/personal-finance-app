import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { assertRunContext, canonicalSerialize, type RunContext } from "../../../run.js";
import { irmaaOriginalDigest } from "../../health/medicare/originalBinding/index.js";
import type { MedicareRouteMonthDescriptor } from "./monthDescriptor.js";

export const medicareRouteRunScopeVersion = "medicare-route-run-scope/v1";
export const medicareRouteRunScopeFreshnessVersion = "medicare-route-run-scope-freshness/v1";
type Version = typeof medicareRouteRunScopeVersion;
type Observation = Pick<RunContext, "asOf" | "dataCutoff">;

export interface MedicareRouteRunScopeQuery extends Observation {
  readonly runId: string;
}

export interface MedicareRouteRunSelection extends MedicareRouteRunScopeQuery {
  readonly scenarioId: string;
  readonly householdId: string;
  readonly simulationStart: Instant;
  readonly simulationEnd: Instant;
  readonly baseCurrency: "USD";
  readonly months: readonly { readonly monthKey: string; readonly descriptorDigest: string }[];
}

export interface MedicareRouteRunScopeOriginal {
  readonly version: Version;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly issuer: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly status: "active" | "withdrawn";
  readonly selection: MedicareRouteRunSelection;
}

export interface MedicareRouteRunScopeInventory {
  readonly version: Version;
  readonly publisherId: string;
  readonly query: MedicareRouteRunScopeQuery;
  readonly completeness: "complete";
  readonly checkedAt: Instant;
  readonly completeThrough: Instant;
  readonly activeRevisionId: string | null;
  readonly originals: readonly MedicareRouteRunScopeOriginal[];
}

export interface MedicareRouteRunScopeReference {
  readonly version: Version;
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly selectedDigest: string;
  readonly historyDigest: string;
  readonly query: MedicareRouteRunScopeQuery;
}

export interface MedicareRouteRunScopeFreshness {
  readonly version: typeof medicareRouteRunScopeFreshnessVersion;
  readonly publisherId: string;
  readonly query: MedicareRouteRunScopeQuery;
  readonly completeness: "complete";
  readonly checkedAt: Instant;
  readonly completeThrough: Instant;
  readonly status: "active" | "withdrawn" | "absent";
  readonly sourceId: string | null;
  readonly revisionId: string | null;
  readonly selectedDigest: string;
  readonly inventoryDigest: string;
}

type ScopeReader = (query: MedicareRouteRunScopeQuery) => MedicareRouteRunScopeInventory | undefined;
type Publisher = { readonly publisherId: string; readonly read: ScopeReader;
  readonly readFreshness: (query: MedicareRouteRunScopeQuery) => MedicareRouteRunScopeFreshness | undefined };
type ScopePublisher = () => Publisher | undefined;

function requireScope(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "MEDICARE_ROUTE_RUN_SCOPE_NOT_ADMITTED",
    message, entityType: "medicare_route" });
}

function dataField(value: object, key: PropertyKey): boolean {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable === true && Object.hasOwn(field, "value") && field.value !== undefined;
}

function fields(value: object, keys: readonly string[]): void {
  requireScope(value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => dataField(value, key)),
  "Expected exact Medicare run scope data fields");
}

function entries<T>(values: readonly T[]): readonly T[] {
  requireScope(Array.isArray(values) && Object.getPrototypeOf(values) === Array.prototype &&
    Reflect.ownKeys(values).length === values.length + 1, "Expected a dense Medicare run scope inventory");
  for (let i = 0; i < values.length; i++)
    requireScope(dataField(values, i), "Expected a Medicare run scope data entry");
  return values;
}

const identity = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const digest = (value: unknown) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const same = (left: unknown, right: unknown) => canonicalSerialize(left) === canonicalSerialize(right);
const monthAt = (day: string) => instant(`${day}T00:00:00.000Z`);

function validateQuery(query: MedicareRouteRunScopeQuery): void {
  fields(query, ["runId", "asOf", "dataCutoff"]);
  requireScope(domainId("run", query.runId) === query.runId && instant(query.asOf) === query.asOf &&
    instant(query.dataCutoff) === query.dataCutoff && query.dataCutoff <= query.asOf, "Invalid Medicare run scope query");
}

export function validateMedicareRouteRunScopeReference(reference: MedicareRouteRunScopeReference): void {
  fields(reference, ["version", "publisherId", "sourceId", "revisionId", "selectedDigest", "historyDigest", "query"]);
  validateQuery(reference.query);
  requireScope(reference.version === medicareRouteRunScopeVersion &&
    [reference.publisherId, reference.sourceId, reference.revisionId].every(identity) &&
    digest(reference.selectedDigest) && digest(reference.historyDigest), "Invalid Medicare run scope reference");
}

function validateSelection(selection: MedicareRouteRunSelection, query: MedicareRouteRunScopeQuery): void {
  fields(selection, ["runId", "scenarioId", "householdId", "asOf", "dataCutoff", "simulationStart",
    "simulationEnd", "baseCurrency", "months"]);
  requireScope(selection.runId === query.runId && domainId("scenario", selection.scenarioId) === selection.scenarioId &&
    domainId("household", selection.householdId) === selection.householdId &&
    instant(selection.simulationStart) === selection.simulationStart && instant(selection.simulationEnd) === selection.simulationEnd &&
    selection.simulationStart < selection.simulationEnd && selection.baseCurrency === "USD" &&
    instant(selection.dataCutoff) === selection.dataCutoff && instant(selection.asOf) === selection.asOf &&
    selection.dataCutoff <= selection.asOf && selection.asOf <= query.asOf && selection.dataCutoff <= query.dataCutoff,
  "Invalid Medicare run scope identity or horizon");
  let previous = "";
  requireScope(entries(selection.months).length > 0, "Expected a nonempty independently selected Medicare month set");
  for (const row of selection.months) {
    fields(row, ["monthKey", "descriptorDigest"]);
    requireScope(typeof row.monthKey === "string" && row.monthKey > previous && digest(row.descriptorDigest),
      "Invalid, duplicate or unordered Medicare month commitment");
    const key: unknown = JSON.parse(row.monthKey);
    requireScope(Array.isArray(key) && key.length === 3 && key[0] === "medicare-month" &&
      key[1] === selection.householdId && typeof key[2] === "string" && key[2].endsWith("-01") &&
      civilDate(key[2]) === key[2] && JSON.stringify(key) === row.monthKey, "Invalid canonical Medicare month identity");
    const year = Number(key[2].slice(0, 4)), month = Number(key[2].slice(5, 7));
    const next = month === 12 ? `${String(year + 1).padStart(4, "0")}-01-01`
      : `${key[2].slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
    requireScope(monthAt(key[2]) < selection.simulationEnd && monthAt(next) > selection.simulationStart,
      "Selected Medicare month lies outside its original horizon");
    previous = row.monthKey;
  }
}

/** Canonical projection for publication-time prefix commitments. Originals
 * are ordered by strictly increasing knownAt. Clocks belong to the reply. */
export function medicareRouteRunScopeContent(publisherId: string, originals: readonly MedicareRouteRunScopeOriginal[]) {
  const selected = originals.at(-1);
  return Object.freeze({ status: selected?.status ?? "absent" as const,
    sourceId: selected?.sourceId ?? null, revisionId: selected?.revisionId ?? null,
    selectedDigest: irmaaOriginalDigest({ domain: medicareRouteRunScopeVersion, selected: selected ?? null }),
    inventoryDigest: irmaaOriginalDigest({ domain: `${medicareRouteRunScopeFreshnessVersion}/inventory`, publisherId, originals }),
  });
}

function verifyFreshness(publisher: Publisher, query: MedicareRouteRunScopeQuery,
  content: ReturnType<typeof medicareRouteRunScopeContent>): void {
  const observed = publisher.readFreshness(Object.freeze(query));
  requireScope(observed, "A complete Medicare run scope freshness observation is required");
  fields(observed, ["version", "publisherId", "query", "completeness", "checkedAt", "completeThrough", "status",
    "sourceId", "revisionId", "selectedDigest", "inventoryDigest"]);
  validateQuery(observed.query);
  requireScope(Object.isFrozen(observed) && Object.isFrozen(observed.query) &&
    same(observed, { version: medicareRouteRunScopeFreshnessVersion, publisherId: publisher.publisherId,
    query, completeness: "complete", checkedAt: query.asOf, completeThrough: query.dataCutoff, ...content }),
  "Medicare run scope freshness differs from the admitted inventory or observation clocks");
}

function readScope(publisher: Publisher, query: MedicareRouteRunScopeQuery, historicalQuery: MedicareRouteRunScopeQuery) {
  validateQuery(query);
  const inventory = publisher.read(Object.freeze(query));
  requireScope(inventory, "A complete Medicare run scope inventory is required");
  fields(inventory, ["version", "publisherId", "query", "completeness", "checkedAt", "completeThrough", "activeRevisionId", "originals"]);
  validateQuery(inventory.query);
  requireScope(inventory.version === medicareRouteRunScopeVersion && inventory.publisherId === publisher.publisherId &&
    same(inventory.query, query) && inventory.completeness === "complete" &&
    inventory.checkedAt === query.asOf && inventory.completeThrough === query.dataCutoff,
  "Incomplete, foreign or stale Medicare run scope inventory");
  for (const original of entries(inventory.originals)) {
    fields(original, ["version", "sourceId", "revisionId", "issuer", "publishedAt", "knownAt", "status", "selection"]);
    requireScope(original.version === medicareRouteRunScopeVersion &&
      [original.sourceId, original.revisionId, original.issuer].every(identity) &&
      instant(original.publishedAt) === original.publishedAt && instant(original.knownAt) === original.knownAt &&
      original.publishedAt <= original.knownAt && original.knownAt <= query.dataCutoff &&
      (original.status === "active" || original.status === "withdrawn"), "Invalid or future Medicare run scope revision");
    validateSelection(original.selection, query);
  }
  const originals = immutableConfiguration([...inventory.originals].sort((a, b) => a.knownAt.localeCompare(b.knownAt)));
  const selected = originals.at(-1);
  if (selected === undefined) {
    requireScope(inventory.activeRevisionId === null, "Invalid absent Medicare run scope inventory");
    return { content: medicareRouteRunScopeContent(publisher.publisherId, originals) };
  }
  requireScope(selected.status === "active" && selected.revisionId === inventory.activeRevisionId &&
    new Set(originals.map(original => original.revisionId)).size === originals.length &&
    originals.every((original, i) => original.issuer === selected.issuer && original.sourceId === selected.sourceId &&
      (i === 0 || originals[i - 1]!.knownAt < original.knownAt && originals[i - 1]!.publishedAt < original.publishedAt)),
  "Competing, ambiguous or withdrawn Medicare run scope history");
  const { sourceId, revisionId } = selected;
  const { publisherId } = publisher;
  const content = medicareRouteRunScopeContent(publisherId, originals);
  const reference: MedicareRouteRunScopeReference = immutableConfiguration({ version: medicareRouteRunScopeVersion,
    publisherId, sourceId, revisionId, query: historicalQuery,
    selectedDigest: content.selectedDigest,
    historyDigest: irmaaOriginalDigest({ domain: "medicare-route-run-scope-history/v1", publisherId, historicalQuery, originals }),
  });
  return { reference, selection: selected.selection, content };
}

/** Read by the actual original run. A wire reference never selects a publisher or query. */
export function readMedicareRouteRunScope(publisher: ScopePublisher, context: RunContext, observation: Observation = context) {
  assertRunContext(context);
  const query = { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff };
  return readOriginalScope(publisher, query, observation, context);
}

function readOriginalScope(getPublisher: ScopePublisher, query: MedicareRouteRunScopeQuery,
  observation: Observation, context?: RunContext) {
  validateQuery(query);
  const current = { runId: query.runId, asOf: observation.asOf, dataCutoff: observation.dataCutoff };
  validateQuery(current);
  requireScope(current.asOf >= query.asOf && current.dataCutoff >= query.dataCutoff, "Medicare scope observation predates the original run");
  const publisher = getPublisher();
  const historical = publisher === undefined ? undefined : readScope(publisher, query, query);
  if (historical?.selection) {
    const { selection } = historical;
    requireScope(selection.asOf === query.asOf && selection.dataCutoff === query.dataCutoff &&
      (context === undefined || selection.scenarioId === context.scenarioId && selection.simulationStart === context.simulationStart &&
        selection.simulationEnd === context.simulationEnd && selection.baseCurrency === context.baseCurrency.code),
    "Published Medicare scope differs from the exact original run");
  }
  const checkPublisher = () => {
    const owner = getPublisher();
    requireScope(owner === publisher, "Designated Medicare scope publisher changed at observation");
    return owner;
  };
  const distinct = !same(query, current);
  const assertFull = (owner: Publisher, at: MedicareRouteRunScopeQuery) => {
    const observed = readScope(owner, at, query);
    requireScope(same(observed.content, historical?.content), "Published Medicare run scope changed at observation");
    verifyFreshness(owner, at, observed.content);
  };
  if (publisher && historical) {
    verifyFreshness(publisher, query, historical.content);
    if (distinct) assertFull(publisher, current);
  }
  const freshness = () => {
    const owner = checkPublisher();
    if (!owner || !historical) return;
    verifyFreshness(owner, query, historical.content);
    if (distinct) verifyFreshness(owner, current, historical.content);
  };
  return Object.freeze({ reference: historical?.reference, selection: historical?.selection, verifyFreshness: freshness, verify: (at = observation) => {
    const owner = checkPublisher();
    if (!owner) return;
    const observed = { runId: query.runId, asOf: at.asOf, dataCutoff: at.dataCutoff };
    validateQuery(observed);
    requireScope(observed.asOf >= query.asOf && observed.dataCutoff >= query.dataCutoff,
      "Medicare scope observation predates the original run");
    assertFull(owner, query);
    if (!same(query, observed)) assertFull(owner, observed);
  } });
}

export function qualifyMedicareRouteRunScope(publisher: ScopePublisher, context: RunContext, configuration?: {
  readonly scope: MedicareRouteRunScopeReference;
  readonly descriptors: readonly MedicareRouteMonthDescriptor[];
}, householdId?: string) {
  if (!configuration && publisher() === undefined) {
    const verify = () => requireScope(publisher() === undefined, "Designated Medicare scope publisher changed after admission");
    return Object.freeze({ verify, verifyFreshness: verify });
  }
  const scope = readMedicareRouteRunScope(publisher, context);
  if (!configuration) {
    requireScope(!scope.reference, "The published run requires mixed Medicare mode");
    return scope;
  }
  validateMedicareRouteRunScopeReference(configuration.scope);
  requireScope(scope.reference && scope.selection && same(scope.reference, configuration.scope),
    "Mixed Medicare requires the independently published run scope reference");
  requireScope(householdId === undefined || scope.selection.householdId === householdId,
    "Published Medicare scope differs from the household");
  const { months } = scope.selection;
  requireScope(configuration.descriptors.length === months.length && configuration.descriptors.every((descriptor, i) => {
    const { query } = descriptor.reference;
    return descriptor.monthKey === months[i]!.monthKey && descriptor.digest === months[i]!.descriptorDigest &&
      descriptor.runId === context.runId && descriptor.scenarioId === context.scenarioId &&
      query.householdId === scope.selection!.householdId && query.asOf === context.asOf && query.dataCutoff === context.dataCutoff;
  }), "Configured Medicare months differ from the complete published selection");
  return scope;
}

export function observeInheritedMedicareRouteScope(publisher: ScopePublisher,
  descriptor: MedicareRouteMonthDescriptor, observation: Observation) {
  const { runId, scenarioId, monthKey, digest, reference: { query } } = descriptor;
  const scope = readOriginalScope(publisher, { runId, asOf: query.asOf, dataCutoff: query.dataCutoff }, observation);
  requireScope(scope.reference && scope.selection?.householdId === query.householdId && scope.selection?.scenarioId === scenarioId &&
    scope.selection.months.some(month => month.monthKey === monthKey && month.descriptorDigest === digest),
  "Inherited Medicare month lacks its own original run publication");
  return { reference: scope.reference, selection: scope.selection, verify: scope.verify, verifyFreshness: scope.verifyFreshness };
}
