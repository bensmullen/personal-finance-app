import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { instant, type Instant } from "../../../../time/index.js";
import { captureSourceData } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import { rejectConsumerDebtSource, type ConsumerDebtOriginalQuery } from "./references.js";

type SourceKind = "issuer" | "bank";

interface Revision {
  readonly revisionId: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly effectiveFrom: Instant;
  readonly effectiveUntil: Instant;
}

type Entry = Revision & ({ readonly status: "active"; readonly original: unknown } | { readonly status: "revoked" });

export interface ConsumerDebtOriginalInventory {
  readonly version: "b1-debt-original-inventory/v1";
  readonly query: ConsumerDebtOriginalQuery;
  readonly kind: SourceKind;
  readonly checkedAt: Instant;
  readonly completeThrough: Instant;
  readonly completeness: "complete";
  readonly revisions: readonly Entry[];
}

export interface ConsumerDebtPublisher {
  readonly kind: SourceKind;
  readonly publisherId: string;
  readonly read: (query: ConsumerDebtOriginalQuery) => ConsumerDebtOriginalInventory | undefined;
}

const publishers = new Map<string, ConsumerDebtPublisher>();
const token = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;

/** Installed by the process owning the source. Wire requests only carry query addresses. */
export function registerConsumerDebtPublisher(publisher: ConsumerDebtPublisher): void {
  if (!token(publisher.publisherId) || publishers.has(publisher.publisherId) ||
      (publisher.kind !== "issuer" && publisher.kind !== "bank"))
    rejectConsumerDebtSource("Expected a unique issuer or BANK publisher");
  publishers.set(publisher.publisherId, Object.freeze({
    kind: publisher.kind, publisherId: publisher.publisherId, read: publisher.read.bind(publisher),
  }));
}

export function readConsumerDebtOriginal<T>(kind: SourceKind, query: ConsumerDebtOriginalQuery,
  validate: (data: unknown) => data is T):
  | { readonly status: "unavailable" }
  | { readonly status: "qualified"; readonly original: T; readonly revision: Revision; readonly digest: string } {
  const reference = kind === "issuer" && query.issuerPurpose !== undefined
    ? query.binding.serviceIssuer ?? query.binding.issuer : query.binding[kind];
  const publisher = publishers.get(reference.publisherId);
  if (publisher === undefined) return { status: "unavailable" };
  if (publisher.kind !== kind) rejectConsumerDebtSource("Source address does not belong to the requested publisher family");
  const reply = publisher.read(captureSourceData(query));
  if (reply === undefined) return { status: "unavailable" };
  const inventory = captureSourceData(reply);
  if (inventory.version !== "b1-debt-original-inventory/v1" || inventory.kind !== kind || inventory.completeness !== "complete" ||
      inventory.checkedAt !== query.run.asOf || inventory.completeThrough !== query.run.dataCutoff ||
      canonicalSerialize(inventory.query) !== canonicalSerialize(query) || !Array.isArray(inventory.revisions))
    rejectConsumerDebtSource("Publisher inventory does not cover the exact run query");
  const revisions = new Set<string>();
  const publications = new Set<Instant>();
  let selected: Entry | undefined;
  for (const revision of inventory.revisions as readonly Entry[]) {
    if (!token(revision.revisionId) || revisions.has(revision.revisionId) || publications.has(revision.publishedAt) ||
        ![revision.publishedAt, revision.knownAt, revision.effectiveFrom, revision.effectiveUntil].every(value => instant(value) === value) ||
        revision.publishedAt > revision.knownAt || revision.effectiveFrom >= revision.effectiveUntil ||
        (revision.status !== "active" && revision.status !== "revoked"))
      rejectConsumerDebtSource("Invalid or ambiguous original revision history");
    revisions.add(revision.revisionId);
    publications.add(revision.publishedAt);
    if (query.eventAt < revision.effectiveFrom) continue;
    if (revision.publishedAt > query.run.asOf || revision.knownAt > query.run.dataCutoff)
      rejectConsumerDebtSource("Applicable original revision is outside the run observation");
    if (selected === undefined || selected.publishedAt < revision.publishedAt) selected = revision;
  }
  if (selected === undefined) return { status: "unavailable" };
  if (selected.status !== "active" || selected.effectiveUntil <= query.eventAt || selected.revisionId !== reference.revisionId ||
      !validate(selected.original)) rejectConsumerDebtSource("Selected original is withdrawn, expired, conflicting, or malformed");
  const { original, revisionId, publishedAt, knownAt, effectiveFrom, effectiveUntil } = selected;
  return Object.freeze({ status: "qualified", original, revision: Object.freeze({ revisionId, publishedAt, knownAt, effectiveFrom, effectiveUntil }),
    digest: `sha256:${sha256(canonicalSerialize([...inventory.revisions].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))))}` });
}
