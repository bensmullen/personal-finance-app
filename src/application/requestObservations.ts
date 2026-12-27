import type { inspectMonthlyMoney } from "./monthlyMoney.js";
import type { Request } from "./planningRequests.js";
import { decimal } from "../values/index.js";

type Detail = ReturnType<typeof inspectMonthlyMoney>;

/** Context for comparison, never a fulfillment join. The caller supplies only
 * released evidence for the same model and requested calendar month. */
export function requestObservations({ goal, answers: a }: Request, d: Detail) {
  const rows: { label: string; amount: string; differs?: boolean }[] = [];
  function add(label: string, amount: string, comparable = true) {
    rows.push({ label, amount, ...(comparable && a.amount && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(a.amount)
      ? { differs: decimal(a.amount).compare(decimal(amount)) !== 0 } : {}) });
  }
  switch (goal) {
    case "social":
    case "pension":
      for (const row of d.benefits ?? []) if (row.personId === a.person && row.family === (goal === "social" ? "ssa" : "pension"))
        add("Gross benefit", row.gross);
      break;
    case "withdrawal":
      for (const row of d.retirementDistributions ?? []) if (row.sourceAccountId === a.account && row.destinationAccountId === a.bank)
        add("Gross withdrawal", row.gross);
      break;
    case "ira":
      if (a.kind === "basis") {
        for (const row of d.closeouts ?? []) if (row.personId === a.person && String(row.year) === a.date?.slice(0, 4))
          add("Remaining basis", row.remaining);
      } else if (a.kind === "contribution") {
        for (const row of d.iraContributions ?? []) if (row.accountId === a.account) add("Contribution", row.amount);
      } else {
        for (const row of (a.kind === "conversion" ? d.iraConversions : d.iraRollovers) ?? [])
          if (row.sourceAccountId === a.account && row.destinationAccountId === a.destination) add("Gross transfer", row.gross);
      }
      break;
    case "workplace":
      for (const row of d.workplaceDeposits ?? []) if (row.accountId === a.account && row.payer === a.payer)
        add("Plan deposit", row.amount);
      break;
    case "debt":
      for (const row of d.consumerLoans ?? []) if (row.liabilityId === a.loan && row.fundingAccountIds.includes(a.bank!)) {
        if (a.kind === "extra") add("Extra principal", row.extra);
        else if (row.paid !== undefined) add("Scheduled payment", row.paid, false);
      }
      break;
    case "treasury":
      for (const row of d.bonds ?? []) if (row.holding === a.holding)
        add(row.kind.replaceAll("_", " ") + " · cash", row.cash, false);
      break;
    case "education":
      for (const row of d.educationMovements ?? []) if (row.sourceAccountId === a.account && row.beneficiary === a.beneficiary &&
          row.kind === ({ qualified: "qualified_distribution", nonqualified: "nonqualified_distribution",
            institution: "institution_settlement", roth: "roth_trustee_transfer" } as Record<string, string>)[a.kind!] &&
          (!a.destination || row.destinationAccountId === a.destination) && (!a.bank || row.destinationAccountId === a.bank))
        add("Gross movement", row.gross);
      break;
    case "medicare":
      for (const row of d.premiumParts ?? []) if (row.personId === a.person &&
          (!a.part || row.part === "part_" + a.part.toLowerCase())) {
        const route = { zero: "elected zero", ssa: "benefit deduction", bank_paid: "bank payment", bank_unfunded: "bank unfunded" }[row.kind];
        add("Premium · " + route, row.amount);
      }
      break;
    case "fsa":
      for (const row of d.entitlements ?? []) if (row.personId === a.person)
        add("Restricted balance", row.remaining, false);
      break;
  }
  return rows;
}
