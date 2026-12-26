import { civilDate, type CivilDate } from "../../../../../time/index.js";
import { captureSourceData, immutableConfiguration, matchesCapturedSourceData } from "../../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../../run.js";
import { pensionInventoryDigest } from "./index.js";
import { pensionPublisherFrontierVersion, type PensionFrontierProvider, type PensionFrontierQuery,
  type PensionFrontierRole, type PensionIdentity, type PensionInstallmentQuery, type PensionOriginalInventory,
  type PensionOriginalPayloads, type PensionPublisherFrontier } from "./types.js";

const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
type Require = (ok: unknown) => asserts ok;

export function readPensionFrontier<R extends PensionFrontierRole>(provider: PensionFrontierProvider<R>,
  query: PensionFrontierQuery<R>, requireOriginal: Require): PensionPublisherFrontier<R> {
  const observed = provider.readFrontier(immutableConfiguration(query));
  requireOriginal(observed !== undefined);
  const frontier = captureSourceData(observed);
  civilDate(frontier.commencement);
  requireOriginal(frontier.version === pensionPublisherFrontierVersion && frontier.authentication === "authenticated_publisher" &&
    frontier.completeness === "complete_since_commencement" && frontier.publisherId === provider.publisherId &&
    same(frontier.query, query) && frontier.identity.householdId === query.householdId &&
    frontier.identity.entitlementId === query.entitlementId && frontier.checkedAt === query.knownAt &&
    frontier.completeThrough === query.dataCutoff &&
    typeof frontier.epoch === "string" && frontier.epoch.trim().length > 0 && frontier.epoch.length <= 256 &&
    /^sha256:[a-f0-9]{64}$/.test(frontier.inventoryDigest));
  return frontier;
}

export function verifyPensionFrontierSeed(frontier: PensionPublisherFrontier, inventory: PensionOriginalInventory,
  identity: PensionIdentity, commencement: CivilDate, requireOriginal: Require): void {
  requireOriginal(inventory.originals.length <= 64 && inventory.revisions.length <= 1200 &&
    same(frontier.identity, identity) && frontier.commencement === commencement &&
    frontier.inventoryDigest === pensionInventoryDigest(inventory));
}

type BankRow = PensionOriginalPayloads["bank"]["confirmations"][number];
type HistoryRow = PensionOriginalPayloads["history"]["installments"][number];
export interface PensionFrontierBook {
  readonly planPublisherId: string;
  readonly bank: PensionPublisherFrontier<"bank">;
  readonly history: PensionPublisherFrontier<"history">;
  readonly bankByDate: ReadonlyMap<CivilDate, BankRow>;
  readonly historyByDate: ReadonlyMap<CivilDate, HistoryRow>;
}

export function verifyPensionInstallment<R extends PensionFrontierRole>(provider: PensionFrontierProvider<R>,
  frontier: PensionPublisherFrontier<R>, occurrence: Pick<PensionInstallmentQuery<R>, "effectiveAt" | "recipientPersonId" | "claimId">,
  expected: (R extends "bank" ? BankRow : HistoryRow) | null, requireOriginal: Require): void {
  const query = immutableConfiguration({ ...frontier.query, ...occurrence });
  const observed = provider.readInstallment(query);
  requireOriginal(observed !== undefined);
  const current = captureSourceData(observed);
  requireOriginal(same(current.query, query) && matchesCapturedSourceData(frontier, current.frontier) &&
    matchesCapturedSourceData(expected, current.record));
}
