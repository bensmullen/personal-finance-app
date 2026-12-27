import type { JsonObject, PersonalDraft, PersonalObjectType } from "./personalMvp.js";
import { objects, utcDate, UUID } from "./compiler/shared.js";
import { mortgageFinalPaymentDate, mortgagePaymentCount, type LiabilityExecutionProfile } from "./compiler/liabilities.js";
import { birthdayAtAge } from "./forecastReadiness.js";
import { forecastSchedules, overlapsBudget, scheduleProblems } from "./compiler/forecastSchedules.js";
import { decimal } from "../values/index.js";

// PlanningRequest is intent only. The source-set selector fingerprints the
// entire model, but no request amount can enter a journal. FixedLoanPlan
// shares the question UI and has a separate standalone-only projection.
export const goals = {
  draw: ["Planning", "Model a retirement withdrawal", "Use available retirement cash only. No sale, custodian authorization or RMD credit. Taxable income and any penalties remain unknown."],
  premium: ["Cash", "Budget a health premium", "Estimate your own after-tax bank cost only. Exclude payroll, Medicare and amounts already in spending. This does not establish coverage or a tax deduction."],
  social: ["Planning", "Start Social Security", "Ask Social Security for a dated award and payment history for each worker. A quote alone cannot establish eligibility, deductions or tax."],
  pension: ["Planning", "Review a pension election", "Ask the sponsor for the elected schedule, prior payments, survivor terms and after-tax basis. Keep a separate monthly assumption out of the same payment period."],
  withdrawal: ["Planning", "Take money out of retirement", "Ask the custodian for a liquid distribution and tax remittance, with a matching household bank authorization. No sale or required minimum distribution (RMD) credit is assumed."],
  workplace: ["Investing", "Check another workplace plan", "Get employer and custodian confirmation of the plan type, allowed tax bucket, compensation, payroll and annual limits. A signed paycheck cannot also be counted as salary."],
  ira: ["Investing", "Check an IRA transfer or tax basis", "Get custodian and bank records, compensation, prior use and Form 8606 with all Traditional, SEP and SIMPLE year-end balances, including closed accounts."],
  treasury: ["Investing", "Review a Treasury bond", "Get the Treasury issue terms and custody lot. TIPS need a dated inflation index. Series EE needs its rate history and prior interest election. A change in basis may produce tax without cash."],
  education: ["Investing", "Use 529 savings", "Get trustee confirmation of the beneficiary, lot history and basis. Tuition needs an eligible expense. A Roth transfer shares the beneficiary’s IRA limit. State and additional taxes need separate rules."],
  debt: ["Debt", "Plan a loan or card payment", "Obtain a lender schedule, card statement or home equity line agreement with reset and draw terms, plus separate bank permission. Required payments come before extra principal."],
  loan: ["Debt", "Model fixed auto or student payments", "Use a current, fully amortizing loan with fixed monthly payments. The separate debt report uses opening cash only. Household payments still need lender and bank records."],
  coverage: ["Cash", "Pay for health coverage", "Match the policy to insurer and employer coverage, eligible members and a signed payroll or bank payment. Avoid recording the premium again in spending."],
  medicare: ["Cash", "Plan for Medicare", "Get the monthly Medicare and Social Security notices for all parts. Income-related adjustments (IRMAA) need published rates and the applicable tax return or appeal decision."],
  fsa: ["Cash", "Use a health flexible spending account", "Get the plan election, eligibility and payroll record. Reimbursement needs a paid receipt and bank evidence. Only the plan can establish carryover, grace or forfeiture. Unused benefits are not cash."],
} as const;
export type Goal = keyof typeof goals;
export type Area = typeof goals[Goal][0];
export type Answers = Readonly<Record<string, string>>;
type Option = { value: string; label: string };
export type Question = {
  key: string; label: string; format: "money" | "choice" | "text" | "date" | "integer";
  options?: Option[]; owner?: PersonalObjectType; optional?: boolean; advanced?: boolean; help?: string;
};
export const isSchedule = (goal: Goal): goal is "draw" | "premium" => goal === "draw" || goal === "premium";
export const requestFamily = (goal: Goal) => isSchedule(goal) ? "plan." + goal + "_schedule" : goal === "loan" ? "debt.fixed_loan_schedule" : "plan." + goal + "_request";
const personName = (row: JsonObject) => [row.first_name, row.last_name].filter(Boolean).join(" ") || "Household member";
const accountNames: Record<string, string> = { traditional_401k: "Traditional 401(k)", roth_401k: "Roth 401(k)", traditional_ira: "Traditional IRA",
  roth_ira: "Roth IRA", "403b": "403(b)", "457b": "457(b)", sep_ira: "SEP IRA", simple_ira: "SIMPLE IRA", other: "Other plan" };
const plans: Record<string, string> = { "403b": "403(b)", "457b": "governmental 457(b)", other: "federal TSP", sep_ira: "SEP IRA", simple_ira: "SIMPLE IRA" };
const retirement = ["traditional_ira", "sep_ira", "simple_ira", "traditional_401k", "403b", "457b"];
const record = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
export type Request = { id: string; goal: Goal; answers: Answers };
export function planningRequests(model: PersonalDraft): Request[] {
  return readEntries(model, false);
}
export function fixedLoanPlans(model: PersonalDraft): Request[] {
  return readEntries(model, true);
}
function readEntries(model: PersonalDraft, modeled: boolean): Request[] {
  return objects(model, modeled ? "FixedLoanPlan" : "PlanningRequest").flatMap(row => {
    if (row.version !== 1 || typeof row.id !== "string" || !UUID.test(row.id) || typeof row.goal !== "string" ||
        (row.goal === "loan") !== modeled || row.goal === "draw" || row.goal === "premium" ||
        !Object.hasOwn(goals, row.goal) || !record(row.answers) || Object.values(row.answers).some(value => typeof value !== "string")) return [];
    return [{ id: row.id, goal: row.goal as Goal, answers: row.answers as Answers }];
  });
}

export function requestQuestions(model: PersonalDraft, goal: Goal, a: Answers): Question[] {
  const questions: Question[] = [];
  const household = objects(model, "Household")[0];
  const people = objects(model, "Person").filter(p => p.household_id === household?.household_id &&
    Array.isArray(household?.members) && household.members.includes(p.person_id!));
  const person = (id: unknown) => people.find(p => p.person_id === id);
  const accounts = objects(model, "Account").filter(row => row.currency === "USD" &&
    (person(row.owner_id) || row.owner_id === household?.household_id));
  const account = accounts.find(row => row.account_id === a.account);
  const liability = objects(model, "Liability").find(row => row.liability_id === a.loan);
  const owner = goal === "debt" || goal === "loan" ? liability?.owner_id : ["ira", "workplace", "withdrawal", "education", "draw"].includes(goal) ? account?.owner_id : a.person;
  function field(key: string, label: string, format: Question["format"], advanced = false, help?: string) {
    questions.push({ key, label, format, advanced, optional: advanced, ...(help ? { help } : {}) });
  }
  function choice(key: string, label: string, options: Record<string, string>, advanced = false) {
    questions.push({ key, label, format: "choice", options: Object.entries(options).map(([value, label]) => ({ value, label })), advanced, optional: advanced });
  }
  function link(key: string, label: string, type: PersonalObjectType, rows: readonly JsonObject[], optional = false) {
    questions.push({ key, label, format: "choice", owner: type, optional, options: rows.map(row => {
      const value = String(row[type.toLowerCase() + "_id"]);
      const name = type === "Person" ? personName(row) : String(row.name || row.source || row.category || row.symbol || (type === "Investment" ? accounts.find(item => item.account_id === row.account_id)?.name : undefined) || type);
      const holder = person(row.owner_id);
      const caption = type === "Account" ? [accountNames[String(row.account_type)] ?? row.account_type, holder ? personName(holder) : "Household", row.institution].filter(Boolean).join(" · ")
        : type === "Liability" ? [row.liability_type, row.current_balance, "USD"].join(" · ")
        : type === "Investment" ? [row.instrument_subtype === "series_ee" ? "Series EE" : row.instrument_subtype === "tips" ? "TIPS" : row.instrument_subtype,
          row.acquisition_date, row.cost_basis == null ? undefined : "basis " + row.cost_basis + " USD", row.market_value == null ? undefined : "opening " + row.market_value + " USD"].filter(Boolean).join(" · ")
        : type === "Expense" ? [row.amount, row.frequency].join(" · ") : "";
      return { value, label: caption ? name + " · " + caption.replaceAll("_", " ") : name };
    }) });
  }
  const member = () => link("person", "Who is this for?", "Person", people);
  const date = (label = "When do you expect it?") => field("date", label, "date");
  const amount = (label: string, optional = false) => field("amount", label, "money", optional);
  function bank(householdOnly = false, optional = false) {
    link("bank", "Checking or savings account", "Account", accounts.filter(row =>
      ["checking", "savings"].includes(String(row.account_type)) &&
      (goal === "ira" || goal === "education" ? !!owner && row.owner_id === owner :
        row.owner_id === household?.household_id || goal === "loan" && owner === household?.household_id ||
        !householdOnly && row.owner_id === owner)), optional);
  }
  function salary() {
    link("salary", "Which paycheck?", "Income", objects(model, "Income").filter(row => row.income_type === "salary" && row.owner_id === owner));
  }
  function owned(label: string, types: string[], deferred = false) {
    link("account", label, "Account", accounts.filter(row => person(row.owner_id) && types.includes(String(row.account_type)) &&
      (!deferred || row.tax_treatment === "tax_deferred")));
  }
  switch (goal) {
    case "social":
    case "pension":
      member();
      if (goal === "social") {
        choice("kind", "Whose work record?", { own: "My own", spousal: "My spouse’s", survivor: "A deceased family member’s" });
        if (a.kind === "spousal" || a.kind === "survivor")
          link("worker", "Worker, if in this household", "Person", people.filter(p => p.person_id !== a.person), true);
        date("Planned claim date");
        field("start", "First payment date, if different", "date", true);
      } else {
        field("sponsor", "Pension provider", "text");
        date("First payment date");
        choice("form", "Payment option", { single: "For my lifetime", joint: "Joint and survivor", unknown: "I don’t know yet" });
        if (a.form === "joint") link("survivor", "Survivor", "Person", people.filter(p => p.person_id !== a.person));
      }
      questions.push({ key: "amount", label: "Quoted monthly amount before deductions", format: "money", optional: true, help: "Leave blank if unknown." });
      if (a.amount) {
        field("quoted", "Quote date", "date");
        choice("dollars", "How is the quote expressed?", { current: "Today’s dollars", future: "Dollars at the first payment date" }, true);
        field("withholding", "Monthly tax withheld", "money", true);
        if (goal === "social") field("deduction", "Medicare deduction on this quote", "money", true);
      }
      break;
    case "draw":
    case "premium":
      if (goal === "draw") owned("Retirement cash account", ["traditional_ira", "traditional_401k", "403b", "457b"], true);
      else member();
      amount(goal === "draw" ? "Amount before tax" : "Your premium per payment");
      if (goal === "draw") field("withholding", "Estimated federal withholding", "money", false, "Enter 0 if you plan no withholding.");
      bank();
      date("First payment date");
      choice("repeat", "How often?", { once: "Once", monthly: "Monthly" });
      if (a.repeat === "monthly") field("end", "Stop before", "date", false, "No payment on or after this date.");
      break;
    case "withdrawal":
      owned("Retirement account", retirement, true);
      date(); amount("Amount before tax"); bank(true);
      field("withholding", "Tax to withhold", "money", true);
      break;
    case "workplace":
      owned("Employer plan account", Object.keys(plans));
      if (account && ["457b", "other"].includes(String(account.account_type))) choice("family", "Confirm your plan from the employer statement", { [String(account.account_type)]: plans[String(account.account_type)]! });
      choice("payer", "Who contributes?", account?.account_type === "sep_ira" ? { employer: "Employer" } : { employee: "I do", employer: "Employer" });
      if (a.payer === "employee") salary();
      date("Contribution date"); amount("Contribution for this payment");
      if (!a.salary) field("sponsor", "Employer on the plan statement", "text", true);
      if (a.payer === "employee" && account) {
        link("position", "Payroll investment, if known", "Investment", objects(model, "Investment").filter(row => row.account_id === account.account_id), true);
      }
      break;
    case "ira":
      choice("kind", "What do you need to check?", { basis: "After-tax IRA basis", contribution: "Nondeductible contribution", conversion: "Convert to Roth", rollover: "Direct IRA rollover" });
      if (a.kind === "basis") {
        member(); date("Year-end statement date"); amount("Remaining after-tax basis on Form 8606");
      } else if (a.kind) {
        owned(a.kind === "contribution" ? "Receiving IRA" : "From", a.kind === "contribution" ? ["traditional_ira"] : retirement.slice(0, 3), true);
        if (a.kind === "contribution") bank();
        else link("destination", "To", "Account", accounts.filter(row => row.owner_id === owner && row.account_id !== a.account &&
          row.tax_treatment === (a.kind === "conversion" ? "tax_free" : "tax_deferred") && row.account_type === (a.kind === "conversion" ? "roth_ira" : "traditional_ira")));
        date(); amount("Amount to move");
      }
      break;
    case "loan":
      link("loan", "Which fixed loan?", "Liability", objects(model, "Liability").filter(row =>
        ["auto", "student"].includes(String(row.liability_type)) && row.rate_type === "fixed" &&
        row.payment_frequency === "monthly" && (person(row.owner_id) || row.owner_id === household?.household_id)));
      if (liability) {
        date("First contractual payment");
        if (!liability.maturity_date) field("count", "Original number of payments", "integer");
        bank();
        field("priority", "Payment order", "integer", false, "Lower numbers pay first if loans compete for the same cash.");
        field("amount", "One extra principal payment", "money", true);
        if (a.amount) questions.push({ key: "extraDate", label: "Pay extra on this scheduled date", format: "date", advanced: true });
      }
      break;
    case "debt":
      link("loan", "Which loan or card?", "Liability", objects(model, "Liability").filter(row =>
        ["auto", "student", "credit_card", "heloc"].includes(String(row.liability_type)) && (person(row.owner_id) || row.owner_id === household?.household_id)));
      if (liability) {
        const card = liability.liability_type === "credit_card";
        choice("kind", "What would you like to do?", { required: card ? "Pay statement minimum" : "Make required payment",
          extra: card ? "Pay more than the minimum" : "Add extra principal", payoff: "Request payoff",
          ...(liability.liability_type === "heloc" ? { draw: "Draw from the credit line" } : {}) });
        date("Payment or draw date"); bank();
        if (a.kind === "extra" || a.kind === "draw") amount(a.kind === "extra" ? "Extra amount" : "Amount to draw");
        field("priority", "Payment order on this date", "integer", true, "Lower numbers go first within the same payment class.");
      }
      break;
    case "treasury": {
      const bonds = objects(model, "Investment").filter(row => row.investment_type === "bond" && ["tips", "series_ee"].includes(String(row.instrument_subtype)));
      link("holding", "Which Treasury lot?", "Investment", bonds);
      const bond = bonds.find(row => row.investment_id === a.holding);
      if (bond) {
        choice("kind", "What would you like to check?", bond.instrument_subtype === "tips"
          ? { coupon: "Interest payment", maturity: "Maturity", index: "Inflation adjustment" }
          : { accrual: "Accrued interest", redemption: "Redemption" });
        date("Review date");
        if (["coupon", "redemption", "maturity"].includes(a.kind ?? "") && !bond.settlement_account_id) bank(true);
        if (bond.instrument_subtype === "series_ee") field("recognized", "Interest previously reported for tax", "money", true);
      }
      break;
    }
    case "education":
      owned("Education savings plan", ["529"]);
      link("beneficiary", "Who benefits from this plan?", "Person", people);
      choice("kind", "What is the money for?", { qualified: "Reimburse an education expense", institution: "Pay the school directly", nonqualified: "Other withdrawal", roth: "Trustee transfer to Roth IRA", transfer: "Another 529 plan" });
      if (a.kind === "qualified" || a.kind === "institution") link("expense", a.kind === "institution" ? "Which tuition bill?" : "Which recorded cost?", "Expense", objects(model, "Expense").filter(row => row.owner_id === household?.household_id || row.owner_id === a.beneficiary));
      if (a.kind === "roth") link("destination", "Beneficiary’s Roth IRA", "Account", accounts.filter(row => row.account_type === "roth_ira" && row.owner_id === a.beneficiary && row.tax_treatment === "tax_free"));
      if (a.kind === "nonqualified" || a.kind === "qualified") bank(true);
      date(); amount("Requested amount");
      break;
    case "coverage":
      link("person", "Who pays for this coverage?", "Person", people);
      choice("route", "Where does the premium come from?", { payroll: "Paycheck before taxes", bank: "Bank account after taxes" });
      if (a.route === "payroll") salary();
      if (a.route === "bank") bank();
      date("Coverage starts"); field("end", "First day without coverage", "date");
      amount("Your share each month");
      if (people.length > 1 || a.insured) link("insured", "Covered person, if different from the payer", "Person", people.filter(row => row.person_id !== a.person), true);
      field("provider", "Insurance provider", "text", true);
      field("employer", "Employer share each month", "money", true);
      break;
    case "medicare":
      member(); date("Month of coverage");
      choice("kind", "Are you enrolled?", { none: "No election", enrolled: "Enrolled", unknown: "I don’t know yet" });
      if (a.kind === "enrolled") {
        choice("part", "Which premium?", { A: "Part A · hospital", B: "Part B · medical", D: "Part D · prescriptions", B_extra: "Part B income adjustment", D_extra: "Part D income adjustment" });
        questions.push({ key: "amount", label: "Monthly premium", format: "money", optional: true, help: "Enter 0 for a confirmed zero premium. Leave blank if unknown." });
        if (a.amount && !/^0(?:\.0+)?$/.test(a.amount)) {
          choice("route", "How is it paid?", { benefit: "Deducted from Social Security", bank: "Bank payment", unknown: "I don’t know yet" });
          if (a.route === "bank") bank();
        }
      }
      break;
    case "fsa":
      member();
      choice("kind", "What would you like to do?", { none: "Decline coverage", elect: "Set an annual election", claim: "Request reimbursement" });
      date(a.kind === "claim" ? "Date paid" : "First day of the plan year");
      if (a.kind === "elect") {
        salary(); amount("Annual employee election");
        field("employer", "Annual employer contribution", "money", true);
      }
      if (a.kind === "claim") {
        link("expense", "Paid expense", "Expense", objects(model, "Expense").filter(row => row.owner_id === a.person || row.owner_id === household?.household_id));
        amount("Reimbursement requested"); bank();
      }
  }
  return questions;
}

/** Re-evaluate dependent choices against live facts. Never carry a hidden
 * answer across an election change, or repair an invalid saved link silently. */
export function applicableAnswers(model: PersonalDraft, goal: Goal, input: Answers, suggest = false): Answers {
  const result: Record<string, string> = {};
  for (const field of requestQuestions(model, goal, input)) {
    const answer = input[field.key];
    if (answer?.trim()) result[field.key] = answer;
    else if (suggest && field.owner && !field.optional && field.options?.length === 1)
      result[field.key] = field.options[0]!.value;
  }
  return result;
}

export function requestContext(model: PersonalDraft, { goal, answers }: Request) {
  const account = objects(model, "Account").find(row => row.account_id === answers.account);
  const person = objects(model, "Person").find(row => row.person_id === (answers.person ?? account?.owner_id));
  const dob = String(person?.date_of_birth ?? "");
  const date = answers.date ?? "";
  const years = Number(date.slice(0, 4)) - Number(dob.slice(0, 4));
  const birthday = birthdayAtAge(dob, years);
  const age = birthday && utcDate(date) && date >= dob ? years - Number(date < birthday) : undefined;
  const grossKnown = ["social", "pension", "withdrawal", "draw"].includes(goal) && answers.amount && answers.withholding &&
    (goal !== "social" || answers.deduction);
  const net = grossKnown && [answers.amount, answers.withholding, answers.deduction ?? "0"].every(value =>
    /^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(value!))
    ? decimal(answers.amount!).minus(decimal(answers.withholding!)).minus(decimal(answers.deduction ?? "0")) : undefined;
  return {
    loanCount: goal === "loan" ? loanCount(model, answers) : undefined,
    age, person: person && personName(person),
    year: utcDate(date) ? date.slice(0, 4) : undefined,
    workplace: goal === "workplace" ? account?.tax_treatment === "tax_deferred" ? "Pre-tax" :
      account?.tax_treatment === "tax_free" ? "Roth" : account?.tax_treatment === "mixed" ? "After-tax, outside Roth" : "Unknown" : undefined,
    treatment: account?.tax_treatment === "tax_deferred" ? "Tax deferred" : account?.tax_treatment === "tax_free" ? "Tax free" : undefined,
    afterDeductions: net && net.compare(decimal("0")) >= 0 ? net.toString() : undefined,
  };
}

function loanCount(model: PersonalDraft, a: Answers) {
  const loan = objects(model, "Liability").find(row => row.liability_id === a.loan);
  return loan?.maturity_date ? mortgagePaymentCount(a.date ?? "", String(loan.maturity_date)) : a.count;
}

export function requestProblems(model: PersonalDraft, { id, goal, answers }: Request, editingPolicy = false) {
  const a = applicableAnswers(model, goal, answers);
  const errors: Record<string, string> = {};
  for (const question of requestQuestions(model, goal, a)) {
    const key = question.key, value = a[key];
    if (!value?.trim()) {
      if (!question.optional) errors[key] = "Complete this answer to review the request.";
      continue;
    }
    if (question.options && !question.options.some(option => option.value === value))
      errors[key] = "This selection no longer matches. Review the owner and choose again.";
    if (question.format === "money" && !/^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(value))
      errors[key] = "Enter a nonnegative dollar amount with up to two decimal places.";
    if (question.format === "integer" && !/^\d{1,9}$/.test(value)) errors[key] = "Enter a whole number from 0 to 999999999.";
    if (question.format === "date" && !utcDate(value)) errors[key] = "Enter a valid calendar date.";
    if (value.length > 120) errors[key] = "Use 120 characters or fewer.";
    // The loan anchor may precede today's funding account. The liability
    // compiler checks that account against the actual report window.
    if (question.owner === "Account" && a.date && goal !== "loan") {
      const row = objects(model, "Account").find(r => r.account_id === value);
      if (row && (String(row.opening_date) > a.date || row.closing_date && String(row.closing_date) <= a.date))
        errors[key] = "Choose an account open on the requested date.";
    }
  }
  if (isSchedule(goal)) Object.assign(errors, scheduleProblems(model, { id, goal, answers: a }));
  if (goal === "coverage" && a.date && a.end && overlapsBudget(model, (a.insured || a.person)!, a.date, a.end))
    errors.date = "Remove or shorten the overlapping health premium budget before recording coverage.";
  if (goal === "coverage" && a.date && a.end && objects(model, "Insurance").some(policy =>
      (!editingPolicy || policy.insurance_id !== id) && policy.insurance_type === "health" && policy.insured_person_id === (a.insured || a.person) &&
      a.date! < String(policy.end_date) && a.end! > String(policy.start_date)))
    errors.date = "Review the existing health policy before requesting overlapping coverage.";
  if (goal === "workplace" && a.account && !errors.account && !["tax_deferred", "tax_free", "mixed"].includes(String(
    objects(model, "Account").find(row => row.account_id === a.account)?.tax_treatment)))
    errors.account = "Choose the plan’s deferred, Roth or after-tax account from the employer statement.";
  if (a.start && a.date && a.start < a.date) errors.start = "First payment must be on or after the planned claim.";
  if (a.salary && a.date && !errors.salary) {
    const salary = objects(model, "Income").find(row => row.income_id === a.salary);
    const until = goal === "coverage" ? a.end : goal === "fsa" ? undefined : a.date;
    if (salary && (salary.end_date && String(salary.end_date) <= a.date ||
        until && (goal === "coverage" ? String(salary.start_date) >= until : String(salary.start_date) > until)))
      errors.salary = "Choose a paycheck active during this period or review its dates.";
  }
  if (a.holding && a.date && !errors.holding) {
    const lot = objects(model, "Investment").find(row => row.investment_id === a.holding);
    if (lot?.acquisition_date && String(lot.acquisition_date) > a.date) errors.date = "Choose a date on or after you bought the bond.";
  }
  if (goal === "coverage" && a.end && a.date && a.end <= a.date) errors.end = "Coverage must end after it starts.";
  if (goal === "loan" && a.loan && !errors.loan) {
    const loan = objects(model, "Liability").find(row => row.liability_id === a.loan)!;
    const count = loanCount(model, a);
    if (a.date && a.date < String(loan.origination_date)) errors.date = "The first payment cannot precede the loan start.";
    else if (a.date && loan.maturity_date && !count) errors.date = "The payment day must lead to the recorded final payment. Check both dates.";
    else if (a.date && !loan.maturity_date && !mortgageFinalPaymentDate(a.date, count ?? "")) errors.count = "Enter the original term from 1 to 1,200 monthly payments.";
    if (a.amount && !errors.amount) {
      const occurrence = mortgagePaymentCount(a.date ?? "", a.extraDate ?? "");
      if (decimal(a.amount).compare(decimal("0")) <= 0) errors.amount = "Enter a positive amount or leave the extra payment blank.";
      if (!occurrence || !count || Number(occurrence) > Number(count)) errors.extraDate = "Choose a scheduled payment date within the loan term.";
    }
    if (fixedLoanPlans(model).some(other => other.id !== id && other.answers.loan === a.loan))
      errors.loan = "Edit the existing schedule for this loan.";
  }
  if (goal === "ira" && a.kind === "basis" && !a.date?.endsWith("-12-31")) errors.date = "Use December 31 for this tax year.";
  if (a.date && goal === "medicare" && !a.date.endsWith("-01")) errors.date = "Choose the first day of the coverage month.";
  if (a.amount && /^\d+(?:\.\d+)?$/.test(a.amount) && ["social", "pension", "withdrawal", "draw"].includes(goal) && !errors.amount && !errors.withholding && !errors.deduction &&
      decimal(a.withholding?.trim() || "0").plus(decimal(a.deduction?.trim() || "0")).compare(decimal(a.amount)) > 0)
    errors[a.deduction ? "deduction" : "withholding"] = "Known deductions cannot exceed the gross amount. Check the quote.";
  for (const other of planningRequests(model)) {
    if (other.id === id) continue;
    const b = other.answers;
    if (a.expense && a.expense === b.expense && a.date?.slice(0, 7) === b.date?.slice(0, 7)) errors.expense = "Already linked for this month. Review the existing request first.";
    if (other.goal !== goal) continue;
    const same = (keys: string[]) => keys.every(key => a[key] === b[key]);
    if (goal === "coverage" && (a.insured || a.person) === (b.insured || b.person) && a.date! < b.end! && b.date! < a.end!)
      errors.date = "Coverage overlaps another policy request. Review its dates first.";
    if (goal === "medicare" ? same(["person", "date"]) && (!a.part || !b.part || a.part === b.part)
      : goal === "fsa" && a.kind !== "claim" && b.kind !== "claim" ? same(["person", "date"])
      : same(["person", "date", "kind", "loan", "holding", "account", "payer", "expense", "sponsor"]))
      errors.date = "A request already covers this date. Edit it instead of counting it twice.";
  }
  return errors;
}

export function changeRequest(model: PersonalDraft, request: Request, remove = false): PersonalDraft {
  const { id, goal } = request;
  const collection = isSchedule(goal) ? "ForecastSchedule" : goal === "loan" ? "FixedLoanPlan" : "PlanningRequest";
  const prior = (isSchedule(goal) ? forecastSchedules(model) : readEntries(model, goal === "loan")).find(row => row.id === id);
  const rows = model.objects[collection] ?? [];
  const remaining = rows.filter(row => !record(row) || row.id !== id);
  if (!UUID.test(id) || !Object.hasOwn(goals, goal) || rows.length - remaining.length !== Number(!!prior) ||
      prior && prior.goal !== goal || remove && !prior) throw new Error("Review the saved request before changing it.");
  if (remove) return { ...model, objects: { ...model.objects, [collection]: remaining } };
  const answers = applicableAnswers(model, goal, request.answers);
  const issue = Object.values(requestProblems(model, { id, goal, answers }))[0];
  if (issue) throw new Error(issue);
  return { ...model, objects: { ...model.objects, [collection]: [...remaining, { version: 1, id, goal, answers }] } };
}

/** Only the isolated liabilities worker accepts modeled consumer schedules.
 * The Current Plan compiler obtains its profiles from selected originals. */
export function standaloneLoanProfiles(model: PersonalDraft): LiabilityExecutionProfile[] {
  const plans = fixedLoanPlans(model);
  if (plans.length !== (model.objects.FixedLoanPlan ?? []).length || new Set(plans.map(plan => plan.id)).size !== plans.length)
    throw new Error("Review the imported loan schedules before running the debt report.");
  return plans.map(plan => {
    const issue = Object.values(requestProblems(model, plan))[0];
    if (issue) throw new Error("Review the fixed loan schedule. " + issue);
    const a = applicableAnswers(model, "loan", plan.answers);
    return { liabilityId: a.loan!, kind: "vs4_fixed_monthly_fully_amortizing", paymentAnchor: a.date!,
      totalPayments: Number(loanCount(model, a)), fundingAccountId: a.bank!, settlementPriority: Number(a.priority),
      openingContractStatus: "current",
      ...(a.amount ? { extraPrincipalPayments: [{ id: plan.id, scheduledAt: a.extraDate!, amount: a.amount }] } : {}) };
  });
}

/** Build one canonical Insurance input only on explicit policy confirmation.
 * The health source compiler still requires an exact independent inventory. */
export function recordCoverage(model: PersonalDraft, request: Request): PersonalDraft {
  if (request.goal !== "coverage" || objects(model, "Insurance").some(row => row.insurance_id === request.id))
    throw new Error("Review the existing policy before adding coverage.");
  const checked = changeRequest(model, request);
  const a = planningRequests(checked).find(row => row.id === request.id)!.answers;
  if (objects(model, "Insurance").some(row => row.insurance_type === "health" && row.insured_person_id === (a.insured || a.person) &&
      a.date! < String(row.end_date) && String(row.start_date) < a.end!)) throw new Error("Review the overlapping health policy first.");
  const policy: JsonObject = { insurance_id: request.id, insurance_type: "health", policy_family: "health_insurance",
    owner_id: a.person!, insured_person_id: a.insured || a.person!, premium: a.amount!, premium_frequency: "monthly",
    start_date: a.date!, end_date: a.end!, ...(a.provider ? { provider: a.provider } : {}),
    ...(a.route === "bank" ? { premium_account_id: a.bank! } : {}) };
  const next = changeRequest(checked, request, true);
  const links = model.objects.CoverageLink ?? [];
  if (links.some(link => record(link) && link.policy === request.id)) throw new Error("Review the existing coverage link.");
  return { ...next, objects: { ...next.objects, Insurance: [...(model.objects.Insurance ?? []), policy],
    CoverageLink: [...links, { version: 1, policy: request.id,
      ...(a.salary ? { salary: a.salary } : {}), ...(a.employer ? { employer: a.employer } : {}) }] } };
}

/** Restore only our simple monthly input. Never strip terms from an imported
 * policy or remove an institutional original. A broken owner can be repaired
 * in the resulting draft, before re-confirming the policy. */
export function coverageRequest(model: PersonalDraft, id: string): Request | undefined {
  const policies = objects(model, "Insurance").filter(row => row.insurance_id === id);
  const links = objects(model, "CoverageLink").filter(row => row.policy === id);
  const p = policies[0], link = links[0];
  if (!UUID.test(id) || !p || !link || policies.length !== 1 || links.length !== 1 || link.version !== 1 ||
    p.insurance_type !== "health" || p.policy_family !== "health_insurance" || p.premium_frequency !== "monthly" ||
    typeof p.insured_person_id !== "string" || !!p.premium_account_id === !!link.salary ||
    Object.keys(p).some(key => !["insurance_id", "insurance_type", "policy_family", "owner_id", "insured_person_id",
      "premium", "premium_frequency", "start_date", "end_date", "provider", "premium_account_id"].includes(key)) ||
    Object.keys(link).some(key => !["version", "policy", "salary", "employer"].includes(key))) return;
  const answers = { person: p.owner_id, ...(p.insured_person_id !== p.owner_id ? { insured: p.insured_person_id } : {}), amount: p.premium, date: p.start_date, end: p.end_date,
    ...(p.provider !== undefined ? { provider: p.provider } : {}),
    ...(link.employer !== undefined ? { employer: link.employer } : {}),
    ...(link.salary ? { route: "payroll", salary: link.salary } : { route: "bank", bank: p.premium_account_id }) };
  if (!Object.values(answers).every(value => typeof value === "string")) return;
  return { id, goal: "coverage", answers: answers as Answers };
}

export function reopenCoverage(model: PersonalDraft, id: string): PersonalDraft {
  const request = coverageRequest(model, id);
  const rows = model.objects.PlanningRequest ?? [];
  if (!request || rows.some(row => record(row) && row.id === id)) throw new Error("Review the policy with its original owner.");
  return { ...model, objects: { ...model.objects,
    Insurance: model.objects.Insurance!.filter(row => !record(row) || row.insurance_id !== id),
    CoverageLink: model.objects.CoverageLink!.filter(row => !record(row) || row.policy !== id),
    PlanningRequest: [...rows, { version: 1, ...request }],
  } };
}

/** Validate the existing policy and its link again at commit. Neither the
 * intermediate request nor a failed correction ever reaches the live model. */
export function correctCoverage(model: PersonalDraft, request: Request, remove = false): PersonalDraft {
  const candidate = reopenCoverage(model, request.id);
  return remove ? changeRequest(candidate, request, true) : recordCoverage(candidate, request);
}

export function requestStatus(goal: Goal, answers: Answers) {
  return goal === "education" && answers.kind === "transfer" ? "unsupported" : "incomplete";
}

/** Single newly created Treasury position. These are recorded opening
 * balances, never an issuer price, acquisition transaction or tax election. */
export function completeTreasuryOpening(model: PersonalDraft, id: string, lotReference: string, statementValue: string): PersonalDraft {
  const holdings = objects(model, "Investment").filter(row => row.investment_id === id);
  const row = holdings[0];
  if (!row || holdings.length !== 1 || row.investment_type !== "bond" || !["tips", "series_ee"].includes(String(row.instrument_subtype)) ||
      row.price != null || row.market_value != null || row.return_model_id != null ||
      row.tax_lots != null && (!Array.isArray(row.tax_lots) || row.tax_lots.length))
    throw new Error("Use a new Treasury holding without an existing price, lot or return model.");
  const account = objects(model, "Account").find(item => item.account_id === row.account_id);
  if (account?.account_type !== "taxable_brokerage" || account.tax_treatment !== "taxable" || account.currency !== "USD" ||
      !objects(model, "Person").some(person => person.person_id === account.owner_id) ||
      row.owner_id != null && row.owner_id !== account.owner_id)
    throw new Error("Choose the bond owner’s taxable brokerage account in USD.");
  if (!/^1(?:\.0+)?$/.test(String(row.quantity)) || typeof row.acquisition_date !== "string" || !utcDate(row.acquisition_date))
    throw new Error("Record one position per Treasury lot and its purchase date.");
  if (![row.cost_basis, statementValue].every(value => typeof value === "string" && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(value)))
    throw new Error("Enter the statement basis and opening value in dollars and cents.");
  if (!lotReference.trim() || lotReference !== lotReference.trim() || lotReference.length > 120)
    throw new Error("Enter the lot reference from the custody statement.");
  const lot = { id: lotReference, quantity: "1", acquired: row.acquisition_date, basis: row.cost_basis! };
  return { ...model, objects: { ...model.objects, Investment: model.objects.Investment!.map(item => item !== row ? item :
    { ...row, tax_lots: [lot], price: statementValue, market_value: statementValue }) } };
}

/** A manual opening assumption never replaces an imported valuation or
 * supplies custody, basis, a purchase or a future return assumption. */
export function canPriceOpening(model: PersonalDraft, row: JsonObject) {
  const account = objects(model, "Account").find(item => item.account_id === row.account_id);
  if (!account || account.currency !== "USD" || row.asset_id != null ||
      row.currency != null && row.currency !== "USD" ||
      row.owner_id != null && row.owner_id !== account.owner_id ||
      row.opening_price_source !== "user_forecast" && (row.price != null || row.market_value != null)) return false;
  if (row.investment_type === "bond") return account.account_type === "taxable_brokerage" &&
    ["treasury_bill", "treasury_note", "treasury_bond", "cd"].includes(String(row.instrument_subtype));
  return ["equity", "fund"].includes(String(row.investment_type)) && row.instrument_subtype == null &&
    ["traditional_401k", "roth_401k", "traditional_ira", "roth_ira", "hsa", "hsa_investment",
      "403b", "457b", "taxable_brokerage"].includes(String(account.account_type));
}

export function withOpeningUnitPrice(model: PersonalDraft, id: string, price: string) {
  const matches = objects(model, "Investment").filter(item => item.investment_id === id);
  const row = matches[0];
  if (matches.length !== 1 || !row || !canPriceOpening(model, row))
    throw new Error("Review the holding, its opening value and the account owner.");
  if (!/^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(price) || !decimal(price).isPositive())
    throw new Error("Enter a positive opening unit price in dollars and cents.");
  if (typeof row.quantity !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(row.quantity))
    throw new Error("Enter the opening units, including zero for an empty holding.");
  const value = decimal(row.quantity).times(decimal(price)).toString();
  return { ...model, objects: { ...model.objects, Investment: model.objects.Investment!.map(item =>
    item === row ? { ...row, opening_price_source: "user_forecast", price, market_value: value } : item) } };
}
