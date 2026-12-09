import { vi } from "vitest";
import type { Determination, Recipient } from "../../../../../src/simulation/d2/retirement/benefits/coordination/index.js";
import type { SsaOriginalHistory, SsaOriginalProvider, SsaOriginalPublication,
  SsaOriginalQuery } from "../../../../../src/simulation/d2/retirement/benefits/ssaOriginalBinding/index.js";

export * from "./publicationFixtures.js";

/** Independent fixture book, never built from the consumer pin or its flags.
 * Simulates the port contract only; supplies no real SSA authentication. */
export function provider(book: readonly SsaOriginalPublication[], change: (h: SsaOriginalHistory, call: number) => SsaOriginalHistory | undefined = h => h) {
  let calls = 0;
  const publisherId = book[0]?.publisherId ?? "synthetic:publisher";
  const readOriginals = vi.fn((query: SsaOriginalQuery) => {
    const history: SsaOriginalHistory = { query, publisherId, authority: "verified_original_inventory", completeness: "complete",
      completeThrough: query.dataCutoff, checkedAt: query.knownAt,
      originals: book.filter(o => o.publisherId === publisherId && o.householdId === query.householdId &&
        o.recipient.recipientPersonId === query.recipientPersonId), revisions: [] };
    return change(history, ++calls);
  });
  return { publisherId, readOriginals } satisfies SsaOriginalProvider;
}
export const recipientChange = (o: SsaOriginalPublication, change: Partial<Recipient>): SsaOriginalPublication =>
  ({ ...o, recipient: { ...o.recipient, ...change } });
export const legalChange = (o: SsaOriginalPublication, change: Partial<Determination>): SsaOriginalPublication =>
  recipientChange(o, { determinations: [{ ...o.recipient.determinations[0]!, ...change }] });
