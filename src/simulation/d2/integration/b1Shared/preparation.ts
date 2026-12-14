let readAttempt: ((input: object) => unknown) | undefined;

/** The scheduler owns the admission map. Standalone callers have no entry. */
export function registerConsumerDebtPreparationReader(read: (input: object) => unknown): void {
  if (readAttempt !== undefined) throw new Error("B1_DEBT_PREPARATION_READER_DUPLICATE");
  readAttempt = read;
}

export const isScheduledConsumerDebtPreparation = (input: object): boolean => readAttempt?.(input) !== undefined;
