import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { RecurringExpenseStream } from "../../../verticalSlice2.js";

export const medicareBankV2 = "medicare-bank/v2";
export const medicareBankCodecV2 = "d2-medicare-bank/v2";
let readInventory: ((participant: HouseholdKernelParticipant) => readonly string[] | undefined) | undefined;
let readExpenses: ((participant: HouseholdKernelParticipant) => readonly RecurringExpenseStream[] | undefined) | undefined;

export const medicareRouteMonth = (householdId: string, memberId: string, date: string): string =>
  JSON.stringify([householdId, memberId, date.slice(0, 7)]);

/** Only the BANK factory records a complete inventory. The SSA consumer uses
 * it solely to refuse overlaps and never loads BANK codecs or original ports. */
export function registerMedicareBankInventoryReader(reader: NonNullable<typeof readInventory>, expenses: NonNullable<typeof readExpenses>): void {
  if (readInventory) throw new Error("MEDICARE_CHANGED_BINDING");
  readInventory = reader;
  readExpenses = expenses;
}

export function medicareBankInventory(participant: HouseholdKernelParticipant): readonly string[] | undefined {
  return readInventory?.(participant);
}

/** Exact authored VS2 streams, only for refusing competing representations. */
export function medicareBankExpenseInventory(participant: HouseholdKernelParticipant): readonly RecurringExpenseStream[] | undefined {
  return readExpenses?.(participant);
}
