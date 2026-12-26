import { pensionInventoryDigest, pensionPublisherFrontierVersion, type PensionFrontierProvider, type PensionFrontierQuery,
  type PensionFrontierRole, type PensionOriginalInventory, type PensionPublisherFrontier } from "../../../../src/simulation/d2/retirement/benefits/pensionOriginalBinding/index.js";
import { money } from "../../../../src/values/index.js";
import type { Book } from "../../retirement/benefits/pensionOriginalBinding/fixtures.js";

type Metrics = { seeds: number; frontierReads: number; installments: number; returnedBytes: number; immutableBytesRead: number };
const empty = (): Metrics => ({ seeds: 0, frontierReads: 0, installments: 0, returnedBytes: 0, immutableBytesRead: 0 });

/** Synthetic publisher index over the existing complete independent originals. */
export function indexedPensionFixture(books: readonly { readonly book: Book; readonly runId: string; readonly scenarioId: string }[], measure: boolean) {
  const controls = { revoked: false, revised: false, changeSecondBank: false, wrongSecondOwner: false, omitSecondHistory: false };
  const counts = { bank: empty(), history: empty() };
  const meter = (role: PensionFrontierRole, kind: "seeds" | "frontierReads" | "installments", reply: unknown, original: unknown) => {
    counts[role][kind]++;
    if (measure) {
      counts[role].returnedBytes += Buffer.byteLength(JSON.stringify(reply));
      counts[role].immutableBytesRead += Buffer.byteLength(JSON.stringify(original));
    }
  };
  function index<R extends PensionFrontierRole>(role: R) {
    const source = new Map(books.map(({ book, runId, scenarioId }) => [book.plan.identity.entitlementId, {
      book, runId, scenarioId, bank: new Map(book.bank.payload.confirmations.map(row => [row.effectiveAt, row])),
      history: new Map(book.history.payload.installments.map(row => [row.effectiveAt, row])),
    }]));
    const inventories = new Map<string, { inventory: PensionOriginalInventory; frontier: PensionPublisherFrontier<R> }>();
    const lookup = (query: PensionFrontierQuery<R>) => {
      const row = source.get(query.entitlementId);
      if (!row || query.householdId !== row.book.plan.identity.householdId || query.role !== role ||
          query.run.runId !== row.runId || query.run.scenarioId !== row.scenarioId ||
          query.run.asOf !== `${row.book.plan.eventPeriod.endExclusive}T00:00:00.000Z` || query.run.asOf !== query.run.dataCutoff ||
          query.run.horizon.start !== row.book.plan.eventPeriod.start || query.run.horizon.endExclusive !== row.book.plan.eventPeriod.endExclusive) return undefined;
      const key = row.runId;
      let indexed = inventories.get(key);
      if (!indexed) {
        const publisherId = row.book[role].publisherId;
        const inventory: PensionOriginalInventory = { query, publisherId, checkedAt: query.knownAt, completeThrough: query.dataCutoff,
          authentication: "authenticated_publisher", completeness: "complete_since_commencement", originals: [row.book[role]], revisions: [] };
        indexed = { inventory, frontier: { version: pensionPublisherFrontierVersion, query, publisherId, identity: row.book.plan.identity,
          checkedAt: query.knownAt, completeThrough: query.dataCutoff, authentication: "authenticated_publisher",
          completeness: "complete_since_commencement", commencement: row.book.plan.payload.award.commencement,
          epoch: "test-publisher-original-revision", inventoryDigest: pensionInventoryDigest(inventory) } };
        inventories.set(key, indexed);
      }
      return { row, ...indexed };
    };
    return { lookup, publisherId: `publisher:${role}` };
  }
  const bank = index("bank"), history = index("history");
  const port = <R extends PensionFrontierRole>(role: R, indexed: ReturnType<typeof index<R>>): Omit<PensionFrontierProvider<R>, "readInstallment"> => ({
    role, publisherId: indexed.publisherId,
    readOriginals(query) {
      const seed = indexed.lookup(query as PensionFrontierQuery<R>)?.inventory;
      if (seed) meter(role, "seeds", seed, seed.originals);
      return seed;
    },
    readFrontier(query) {
      if (controls.revoked && role === "history") return undefined;
      const clean = indexed.lookup(query)?.frontier;
      if (!clean) return undefined;
      const frontier = controls.revised ? { ...clean, epoch: "test-publisher-superseding-revision" } : clean;
      meter(role, "frontierReads", frontier, frontier);
      return frontier;
    },
  });
  const bankPort: PensionFrontierProvider<"bank"> = { ...port("bank", bank), readInstallment(query) {
    const entry = bank.lookup(query);
    if (!entry) return undefined;
    const original = entry.row.bank.get(query.effectiveAt) ?? null;
    let record = original;
    if (original && query.effectiveAt === "2026-02-15") {
      if (controls.changeSecondBank) record = { ...original, net: original.net.plus(money("0.01")) };
      if (controls.wrongSecondOwner) record = { ...original, recipientPersonId: entry.row.book.plan.identity.participantPersonId };
    }
    const reply = { query, frontier: entry.frontier, record };
    meter("bank", "installments", reply, record);
    return reply;
  } };
  const historyPort: PensionFrontierProvider<"history"> = { ...port("history", history), readInstallment(query) {
    const entry = history.lookup(query);
    if (!entry || controls.revoked || controls.omitSecondHistory && query.effectiveAt === "2026-02-15") return undefined;
    const record = entry.row.history.get(query.effectiveAt) ?? null;
    const reply = { query, frontier: entry.frontier, record };
    meter("history", "installments", reply, record);
    return reply;
  } };
  return { ports: { bank: bankPort, history: historyPort }, controls,
    snapshot: () => structuredClone(counts), reset: () => { counts.bank = empty(); counts.history = empty(); } };
}
