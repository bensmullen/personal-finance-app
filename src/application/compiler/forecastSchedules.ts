import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { decimal } from "../../values/index.js";
import { objects, utcDate, UUID } from "./shared.js";

/** Only explicit forecast elections. Never read amounts from PlanningRequest. */
export function forecastSchedules(model: PortableModelEnvelope) {
  return objects(model, "ForecastSchedule").flatMap(row => {
    if (row.version !== 1 || typeof row.id !== "string" || !UUID.test(row.id) ||
        row.goal !== "draw" && row.goal !== "premium" || !row.answers || typeof row.answers !== "object" ||
        Array.isArray(row.answers) || Object.values(row.answers).some(value => typeof value !== "string")) return [];
    return [{ id: row.id, goal: row.goal as "draw" | "premium", answers: row.answers as Readonly<Record<string, string>> }];
  });
}

type Schedule = ReturnType<typeof forecastSchedules>[number];
const validMoney = (value?: string) => !!value && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(value);
const overlaps = (a: Schedule["answers"], b: Schedule["answers"]) =>
  (a.repeat === "once" ? b.date! <= a.date! : b.date! < a.end!) &&
  (b.repeat === "once" ? a.date! <= b.date! : a.date! < b.end!);

export function overlapsBudget(model: PortableModelEnvelope, person: string, date: string, end: string) {
  return forecastSchedules(model).some(row => row.goal === "premium" && row.answers.person === person &&
    overlaps(row.answers, { repeat: "monthly", date, end }));
}

export function scheduleProblems(model: PortableModelEnvelope, { id, goal, answers: a }: Schedule) {
  const errors: Record<string, string> = {};
  const accounts = objects(model, "Account");
  const household = objects(model, "Household")[0];
  const source = accounts.find(item => item.account_id === a.account);
  const person = goal === "draw" ? source?.owner_id : a.person;
  const bank = accounts.find(item => item.account_id === a.bank);
  if (!person || !Array.isArray(household?.members) || !household.members.includes(person) ||
      !objects(model, "Person").some(row => row.person_id === person && row.household_id === household.household_id))
    errors[goal === "draw" ? "account" : "person"] = "Choose a member of this household.";
  if (!bank || bank.currency !== "USD" || !["checking", "savings"].includes(String(bank.account_type)) ||
      bank.owner_id !== person && bank.owner_id !== household?.household_id)
    errors.bank = "Choose this member’s or the household’s checking or savings account.";
  if (!validMoney(a.amount) || !decimal(a.amount!).isPositive()) errors.amount = "Enter a positive amount in dollars and cents.";
  if (!utcDate(a.date)) errors.date = "Enter the first payment date.";
  if (a.repeat !== "once" && a.repeat !== "monthly") errors.repeat = "Choose once or monthly.";
  if (a.repeat === "monthly") {
    if (!utcDate(a.end) || a.end! <= a.date!) errors.end = "Enter an end date after the first payment.";
    if (Number(a.date?.slice(-2)) > 28) errors.date = "Choose day 1 through 28 so every month has a payment date.";
  }
  for (const row of forecastSchedules(model)) {
    const b = row.answers;
    if (row.id !== id && row.goal === goal && (goal === "draw" ? a.account === b.account : a.person === b.person) &&
        overlaps(a, b))
      errors.date = "This overlaps another estimate. Edit the existing schedule first.";
  }
  if (goal === "draw") {
    if (!source || !["traditional_ira", "traditional_401k", "403b", "457b"].includes(String(source.account_type)) ||
        source.tax_treatment !== "tax_deferred" || source.currency !== "USD" ||
        source.withdrawal_rule_ids != null && (!Array.isArray(source.withdrawal_rule_ids) || source.withdrawal_rule_ids.length))
      errors.account = "Choose a tax-deferred account without special withdrawal rules.";
    else if (!errors.amount && (!validMoney(String(source.opening_balance)) || decimal(String(source.opening_balance)).compare(decimal(a.amount!)) < 0))
      errors.amount = "The account needs enough opening cash. Holdings are not sold automatically.";
    if (!validMoney(a.withholding) || !errors.amount && decimal(a.withholding!).compare(decimal(a.amount!)) >= 0)
      errors.withholding = "Enter federal withholding below the withdrawal amount, including zero if none.";
  } else if (objects(model, "Insurance").some(row => row.insurance_type === "health" &&
      row.insured_person_id === person && overlaps(a, { date: String(row.start_date), end: String(row.end_date ?? "9999-12-31") })))
    errors.date = "This period already has a health policy. Review it before budgeting this premium.";
  for (const [key, row] of [["bank", bank], ["account", goal === "draw" ? source : undefined]] as const)
    if (row && (String(row.opening_date) > a.date! || row.closing_date && (a.repeat === "once" ? String(row.closing_date) <= a.date! : String(row.closing_date) < a.end!)))
      errors[key] = "Choose an account open for the payment period.";
  return errors;
}

export class ScheduleFailure extends Error {
  constructor(readonly issues: readonly {message:string; schedule?: Schedule; field?:string}[]) {
    super(issues[0]!.message);
  }
}

export function checkedSchedules(model: PortableModelEnvelope) {
  const rows = forecastSchedules(model);
  if (model.objects.ForecastSchedule !== undefined && !Array.isArray(model.objects.ForecastSchedule) ||
      rows.length !== (model.objects.ForecastSchedule ?? []).length || new Set(rows.map(row => row.id)).size !== rows.length)
    throw new ScheduleFailure([{message:"Review imported forecast schedules for damaged or duplicate entries."}]);
  const issues = rows.flatMap(schedule => Object.entries(scheduleProblems(model,schedule))
    .map(([field,message]) => ({schedule,field,message})));
  if (issues.length) throw new ScheduleFailure(issues);
  return rows;
}
