"use client";
import { reviewPlanning } from "../src/application/planningReview.js";
import { RecordLink, RecordLinks, RecoveryNavigation } from "./authoring/ErrorLogs.js";
import { exactDiagnosticTargets } from "./authoring/diagnosticTargets.js";
import { EditorFailure, LocalFailure } from "./authoring/LocalFailure.js";

import { canPriceOpening, completeTreasuryOpening, withOpeningUnitPrice } from "../src/application/planningRequests.js";
import { useContext, useEffect, useRef, useState } from "react";
import { addPersonalObject, deletePersonalObject, patchPersonalObject, getPersonalPurchasePlans, getPayrollContributionPlans, type getPersonalEditorMetadata, type JsonObject, type PersonalDraft, type PersonalObjectType } from "../src/application/personalMvp.js";
import { attachPlanningRate } from "../src/application/forecastSetup.js";
import { objectEntries, objectId, objectLabel, entitySummary, referenceLabel, referenceTargets, formatExactMoney, formatRate, isCashFlowPaymentAccount, belongsToNetWorthSection, linkedReturnAssumption, linkedGrowthAssumption, assumptionOwners, type NetWorthSection } from "./entityPresentation.js";
import { PercentageInput } from "./forecast/PercentageInput.js";
import { GuidedFields } from "./authoring/GuidedFields.js";
import { FieldShell, RepairSummary, captureEditorReturn, focusRepair } from "./authoring/FieldShell.js";
import { fieldProblem, effectiveAnnualReturnProblem, type FinancialField } from "./authoring/fieldContract.js";
import { entityField } from "./authoring/fieldContract.js";
import { authoringFailure } from "./authoring/contributionChoices.js";
import { entityRelationshipProblems } from "./authoring/entityProblems.js";
import { investmentFieldApplies, investmentProductNotice } from "./authoring/investmentFields.js";
import { ScheduledActivity } from "./authoring/ScheduledActivity.js";
import { DomainMechanicsPanel } from "./forecast/DomainMechanicsPanel.js";
import { EligibilitySummary } from "./authoring/EligibilitySummary.js";
import { canRepairEntityField, type EditorField } from "./authoring/entityRepair.js";
export { canRepairEntityField } from "./authoring/entityRepair.js";

export interface EntityRepair { readonly objectType: PersonalObjectType; readonly objectId: string; readonly field: string; readonly token: string; readonly createWith?: JsonObject; }
const randomId = () => crypto.randomUUID();
const internalReference = (field: EditorField) => field.type === "object" || Boolean(field.ref && referenceTargets(field.ref).length === 0);
const FIELD_HELP: Record<string, string> = {
  amount: "Amount per occurrence, using the frequency selected here.",
  opening_balance: "Internal account cash at the opening position, excluding holdings valued separately. Changing this does not represent a new deposit or withdrawal.",
  acquisition_cost: "Recorded acquisition cost. Valuation depends on the supported model.",
  principal: "Original borrowed amount, distinct from the remaining balance.",
  current_balance: "Remaining debt at the model's opening position.",
  extra_payment: "Optional extra principal payment in addition to required debt service.",
  interest_rate: "Decimal rate: 0.0525 means 5.25%. Supported fixed monthly debt uses a nominal annual rate.",
  expected_return: "Direct Expected return is not supported by the deterministic forecast. Use the existing linked return assumption under Plan → Assumptions, or Plan → What If? → Change investment returns.",
  volatility: "Volatility belongs to future probabilistic forecasting and is not supported by the current deterministic forecast.",
  stochastic: "Stored scenario setting; this view runs deterministic forecasts only.",
  quantity: "Number of investment units; this is not a money amount.",
  end_date: "Exclusive end: this item applies before this date.",
  start_date: "Inclusive start: this item applies from this date.",
  tax_treatment: "Recorded classification; this does not imply supported tax calculations.",
  value: "Use the unit specified for this assumption.",
};
const TITLES: Record<PersonalObjectType, string> = {
  Household: "Households",
  Person: "People",
  Account: "Accounts",
  Income: "Income",
  Expense: "Spending",
  Asset: "Property & other assets",
  Liability: "Debt",
  Investment: "Investments",
  Assumption: "Assumptions",
  Scenario: "Plans & what-ifs",
};
const FIELD_LABELS: Record<string, string> = {
  price: "Price",
  market_value: "Market value",
  payment_frequency: "Payment frequency",
  source: "Source / name",
  owner_id: "Owner",
  income_type: "Income type",
  amount: "Amount",
  frequency: "Frequency",
  start_date: "Start",
  end_date: "End",
  category: "Description / category",
  essentiality: "Essential or discretionary",
  payment_account_id: "Funding account",
  name: "Name",
  account_type: "Account type",
  institution: "Institution",
  opening_balance: "Cash balance",
  currency: "Currency",
  liquidity_class: "Liquidity",
  tax_treatment: "Tax treatment",
  asset_type: "Asset type",
  acquisition_date: "Acquisition date",
  acquisition_cost: "Acquisition cost",
  valuation_method: "Valuation method",
  principal: "Original principal",
  current_balance: "Current balance",
  interest_rate: "Interest rate",
  rate_type: "Rate type",
  extra_payment: "Extra payment",
  origination_date: "Origination",
  maturity_date: "Maturity",
  collateral_id: "Collateral",
  investment_type: "Investment type",
  symbol: "Symbol",
  quantity: "Quantity",
  expected_return: "Expected return",
  first_name: "First name",
  last_name: "Last name",
  date_of_birth: "Date of birth",
  residence_jurisdiction: "Residence jurisdiction",
  household_type: "Household type",
  formation_date: "Formation date",
  primary_jurisdiction: "Primary jurisdiction",
  value: "Value",
  unit: "Unit",
  description: "Description",
  household_id: "Household",
  account_id: "Investment account",
  growth_model_id: "Growth model",
  amortization_model_id: "Debt repayment model",
  fee_rule_id: "Fee rule",
  contribution_model_id: "Contribution model",
  return_model_id: "Return model",
  rebalancing_rule_id: "Rebalancing rule",
  related_event_id: "Linked life event",
  distribution_parameters: "Distribution parameters",
  volatility: "Volatility",
};
const RETIREMENT_LIMITATION = "Account totals include linked holdings. Wrapper cash is shown separately. Manage contributions from the account below.";
export function EditorHub({
  types,
  draft,
  setDraft,
  metadata,
  setNotice,
  currency,
  section,
  selectedScenarioId,
  onContributions,
  repairTarget,
  mirror = false,
  contextOnly = false,
  onOpenOwner,
  onClose,
}: {
  types: readonly PersonalObjectType[];
  draft: PersonalDraft;
  setDraft: (draft: PersonalDraft) => void;
  metadata: ReturnType<typeof getPersonalEditorMetadata>;
  setNotice: (message: string) => void;
  currency: string;
  section?: NetWorthSection;
  selectedScenarioId?: string;
  onContributions?: (investmentId: string, kind: "personal" | "payroll") => void;
  repairTarget?: EntityRepair;
  mirror?: boolean;
  contextOnly?: boolean;
  onOpenOwner?: (type: PersonalObjectType, id: string) => void;
  onClose?: () => void;
}) {
  return (
    <>
      {section === "Investments & retirement" && <p role="note">Select an account to review its holdings. Total account value includes holdings; cash inside the account is shown separately.</p>}
      {types.filter(type => section !== "Investments & retirement" || type !== "Investment").map((type) => (
        <ObjectEditor
          key={type}
          type={type}
          draft={draft}
          setDraft={setDraft}
          metadata={metadata}
          setNotice={setNotice}
          currency={currency}
          section={section}
          selectedScenarioId={selectedScenarioId}
          onContributions={onContributions}
          repairTarget={repairTarget}
          mirror={mirror}
          contextOnly={contextOnly}
          onOpenOwner={onOpenOwner}
          onClose={onClose}
        />
      ))}
    </>
  );
}
function ProjectedReturn({ investment, draft, setDraft, selectedScenarioId }: {
  investment: JsonObject; draft: PersonalDraft; setDraft: (draft: PersonalDraft) => void; selectedScenarioId?: string;
}) {
  const assumption = linkedReturnAssumption(draft, investment, selectedScenarioId);
  const [rate, setRate] = useState(String(assumption?.value ?? ""));
  useEffect(() => { setRate(String(assumption?.value ?? "")); }, [assumption?.assumption_id, assumption?.value]);
  const problem = effectiveAnnualReturnProblem(rate);
  const valid = !problem;
  if (!assumption) return <p role="note">Projected annual return is unavailable: this investment has no supported linked deterministic return assumption in the current plan. Plan → Assumptions can edit existing assumptions; creating the executable relationship is not supported here. Import a model with a supported linked return model to establish it.</p>;
  return <section aria-label={`Projected return for ${objectLabel("Investment", investment)}`}>
    <PercentageInput label="Projected annual return" value={rate} onChange={setRate} error={problem} />
    <p>Effective annual return: {formatRate(rate)}. Baseline assumption: {objectLabel("Assumption", assumption)}. This changes the linked assumption, including any other holdings that share it.</p>
    <button type="button" disabled={!valid || rate === String(assumption.value)} onClick={() => setDraft(patchPersonalObject(draft, "Assumption", objectId("Assumption", assumption), { value: rate }))}>Apply projected return</button>
  </section>;
}
function ObjectEditor({
  type,
  draft,
  setDraft,
  metadata,
  setNotice,
  currency,
  section,
  selectedScenarioId,
  onContributions,
  repairTarget,
  accountId,
  mirror = false,
  contextOnly = false,
  onOpenOwner,
  onClose,
}: {
  type: PersonalObjectType;
  draft: PersonalDraft;
  setDraft: (draft: PersonalDraft) => void;
  metadata: ReturnType<typeof getPersonalEditorMetadata>;
  setNotice: (message: string) => void;
  currency: string;
  section?: NetWorthSection;
  selectedScenarioId?: string;
  onContributions?: (investmentId: string, kind: "personal" | "payroll") => void;
  repairTarget?: EntityRepair;
  accountId?: string;
  mirror?: boolean;
  contextOnly?: boolean;
  onOpenOwner?: (type: PersonalObjectType, id: string) => void;
  onClose?: () => void;
}) {
  const [editing, setEditing] = useState<JsonObject>();
  const [creating, setCreating] = useState(false);
  const [creationError, setCreationError] = useState("");
  const [technicalError, setTechnicalError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [expandedAccounts, setExpandedAccounts] = useState<Readonly<Record<string, boolean>>>({});
  const initialEditing = useRef<JsonObject | undefined>(undefined);
  const drawer = useRef<HTMLElement>(null);
  const editingId = editing ? objectId(type, editing) : undefined;
  useEffect(() => {
    if (repairTarget?.objectType !== type) return;
    if (repairTarget.createWith) { add(repairTarget.createWith); return; }
    const item = objectEntries(draft, type).find(value => objectId(type, value) === repairTarget.objectId && (!accountId || value.account_id === accountId));
    if (item) { initialEditing.current = item; setCreating(false); setEditing(item); }
  }, [repairTarget]);
  useEffect(() => {
    if (!editingId) return;
    const restoreFocus = captureEditorReturn();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      restoreFocus();
    };
  }, [editingId]);
  useEffect(() => {
    if (!editingId) return;
    // One focus owner: explicit repairs take precedence over ordinary entry.
    // Cancel stale callbacks when the drawer closes or its target changes.
    const frame = requestAnimationFrame(() => {
      const root = drawer.current;
      if (!root) return;
      const repairField = repairTarget?.objectType === type && repairTarget.objectId === editingId ? repairTarget.field : "";
      if (repairField) {
        const target = root.querySelector<HTMLElement>(`[data-repair="${CSS.escape(`entity:${editingId}:${repairField}`)}"]`);
        if (target && !target.matches(":disabled, [readonly]")) { focusRepair(target); return; }
        setCreationError("This recorded fact cannot be changed here. Import corrected records in Settings → Import / Export.");
      }
      const fields = Array.from(root.querySelectorAll<HTMLElement>('form input:not(:disabled):not([readonly]), form select:not(:disabled), form textarea:not(:disabled):not([readonly])'))
        .filter(control => control.getClientRects().length > 0);
      // Income opens on its recognizable source, independent of schema key order.
      const source = type === "Income" ? fields.find(control => control.dataset.repair === `entity:${editingId}:source`) : undefined;
      (source ?? fields[0] ?? root.querySelector<HTMLButtonElement>("button"))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingId, repairTarget, type]);
  const presets = type === "Assumption" && mirror ? reviewPlanning(draft)?.config?.starterIds : undefined;
  const values = objectEntries(draft, type).filter((item) => !presets?.includes(String(item.assumption_id)) && belongsToNetWorthSection(draft, type, item, section) && (!accountId || item.account_id === accountId));
  const descriptor = metadata[type];
  const fields = descriptor.fields as Record<string, EditorField>;
  const close = () => { setEditing(undefined); setCreating(false); setCreationError(""); setTechnicalError(""); setConfirmDiscard(false); onClose?.(); };
  const dismiss = () => {
    if (editing && JSON.stringify(editing) !== JSON.stringify(initialEditing.current)) setConfirmDiscard(true);
    else close();
  };
  const add = (suggestions?: JsonObject) => {
    const id = randomId();
    const initial: Record<string, string | boolean | number | readonly string[]> = { [descriptor.idField]: id };
    for (const [name, field] of Object.entries(fields)) {
      if (field.derived || name === descriptor.idField || internalReference(field) ||
        (type === "Investment" && ["expected_return", "volatility"].includes(name))) continue;
      const value = field.default;
      if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
        if (["money", "rate", "decimal"].includes(field.type) && !/^-?\d+(\.\d+)?$/.test(String(value))) continue;
        initial[name] = value;
      }
    }
    if (type === "Income") Object.assign(initial, { frequency: "monthly", gross_or_net: "gross", income_type: "salary" });
    if (type === "Investment" && accountId) initial.account_id = accountId;
    setCreating(true);
    setCreationError("");
    const proposed = { ...initial, ...suggestions };
    initialEditing.current = proposed;
    setEditing(proposed);
  };
  const treasury = type === "Investment" && editing?.investment_type === "bond" && ["tips", "series_ee"].includes(String(editing.instrument_subtype));
  const pricing = type === "Investment" && editing && canPriceOpening(draft, editing);
  const quote = String(editing?.openingUnitPrice ?? editing?.price ?? "");
  const applyQuote = (candidate: PersonalDraft, id: string) => pricing && (quote || editing?.opening_price_source === "user_forecast")
    ? withOpeningUnitPrice(candidate, id, quote) : candidate;
  const create = () => {
    if (!editing) return;
    const missing = Object.entries(fields).filter(([name, field]) => name !== descriptor.idField && !field.derived && field.required && (editing[name] === undefined || editing[name] === null || editing[name] === ""));
    if (missing.length) {
      setCreationError("Complete the required facts: " + missing.map(([name]) => entityField(name)?.label ?? name.replaceAll("_", " ")).join(", "));
      return;
    }
    try {
      const id = objectId(type, editing);
      const next = attachPlanningRate(addPersonalObject(draft, type, id, editing), type, id, () => crypto.randomUUID());
      setDraft(treasury ? completeTreasuryOpening(next, id, String(editing.statementLot ?? ""), String(editing.statementValue ?? "")) : applyQuote(next, id));
      close();
    }
    catch (failure) { setCreationError((treasury || pricing) && failure instanceof Error ? failure.message : authoringFailure(failure)); setTechnicalError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const saveField = (
    field: string,
    value: string | boolean | readonly string[] | null,
  ) => {
    if (!editing) return;
    if (type === "Investment" && ["expected_return", "volatility"].includes(field) && value !== null) return;
    if (!creating && fields[field]?.mutable === false && editing[field] !== undefined) return;
    setEditing({ ...editing, [field]: value });
  };
  const relationshipProblems: Readonly<Record<string, string>> = editing ? entityRelationshipProblems(type, editing, draft) : {};
  const editorProblems = editing ? Object.entries(fields).flatMap(([name, field]) => {
    if (type === "Investment" && !investmentFieldApplies(name, editing)) return [];
    const presentation = entityField(name, type, field, creating, editing[name], typeof editing.unit === "string" ? editing.unit : undefined);
    if (!presentation || field.derived || internalReference(field) || (!creating && !field.mutable && editing[name] !== undefined)) return [];
    const value = editing[name];
    const missingReference = field.ref && value != null && value !== "" && (Array.isArray(value) ? value : [value]).some(id => !referenceTargets(field.ref!).some(target => objectEntries(draft, target).some(item => objectId(target, item) === id)));
    const problem = relationshipProblems[name] ?? fieldProblem(presentation, value, field.required) ??
      (missingReference ? "Choose an available relationship." : field.enumValues && value != null && value !== "" && !field.enumValues.includes(String(value)) ? "Choose a supported option." : undefined);
    return problem ? [{ target: `entity:${editingId}:${name}`, message: `${presentation.label}: ${problem}` }] : [];
  }) : [];
  const save = () => {
    if (!editing || editorProblems.length) { focusRepair(drawer.current?.querySelector<HTMLElement>('[aria-invalid="true"]')); return; }
    if (creating) { create(); return; }
    const original = values.find(item => objectId(type, item) === editingId);
    const patch = Object.fromEntries(Object.entries(editing).filter(([name, value]) => name !== descriptor.idField && (fields[name]?.mutable || original?.[name] === undefined) && value !== original?.[name]));
    try { setDraft(applyQuote(patchPersonalObject(draft, type, editingId!, patch), editingId!)); close(); }
    catch (failure) { setCreationError(pricing && failure instanceof Error ? failure.message : authoringFailure(failure)); setTechnicalError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const incompatibleFields = type === "Investment" && editing ? Object.keys(fields).filter(name => !investmentFieldApplies(name, editing)) : [];
  const editableFields = Object.keys(fields).filter((name) =>
    name !== "filing_status" && name !== descriptor.idField && !fields[name]!.derived && !internalReference(fields[name]!) && !incompatibleFields.includes(name));
  const commonFields = editableFields.filter((name) => entityField(name, type)?.disclosure === "common" || type === "Investment" && name === "instrument_subtype" || treasury && ["acquisition_date", "cost_basis"].includes(name) || (creating && entityField(name, type) && fields[name]!.required && !fields[name]!.mutable));
  const secondaryFields = editableFields.filter((name) => entityField(name, type) && !commonFields.includes(name));
  const expertFields: string[] = [];
  const managedFields = Object.keys(fields).filter((name) => name === "filing_status" || internalReference(fields[name]!) || (!entityField(name, type) && name !== descriptor.idField));
  const act = useContext(RecoveryNavigation);
  const [blocked, setBlocked] = useState<{ item: JsonObject; result: ReturnType<typeof deletePersonalObject> }>();
  const remove = (item: JsonObject) => {
    const result = deletePersonalObject(draft, type, objectId(type, item));
    if (!result.deleted) {
      setBlocked({ item, result });
      return;
    }
    setDraft(result.draft);
    setEditing(undefined);
  };
  if (presets?.length && !values.length) return null;
  return (
    <section>
      {!contextOnly && <>
      <div className="page-head compact">
        <div>
          <h1>{section && type === "Account" ? section === "Cash & bank accounts" ? section : "Investment & retirement accounts" : section && type === "Investment" ? "Investment holdings" : TITLES[type]}</h1>
          <p>Review names, amounts, and relationships. Model details are available inside each item.</p>
          {type === "Asset" && <p>Use Investments & retirement for securities and positions in investment accounts. Property & other assets is for standalone real estate, vehicles, businesses, personal property, and other non-security resources. Do not duplicate cash or securities here.</p>}
        </div>
        {!mirror && <button className="primary" data-add-record={type} onClick={() => add()}>
          + Add {type}
        </button>}
      </div>
      {(type === "Investment" || type === "Account") && <p className="reference-state" role="note">{RETIREMENT_LIMITATION}</p>}
      {values.length === 0 ? (
        <p className="empty">No {TITLES[type].toLowerCase()} yet.</p>
      ) : (
        <div className="object-grid" style={section === "Investments & retirement" && type === "Account" ? { gridTemplateColumns: "minmax(0, 1fr)" } : undefined}>
          {values.map((item) => (
            <article className="object-card" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }} key={objectId(type, item)}>
              <button className="card-main" aria-label={type === "Account" ? `${section === "Investments & retirement" ? "Review" : "Edit"} account ${objectLabel(type, item)}` : type === "Investment" ? `Edit holding ${objectLabel(type, item)}` : undefined} aria-expanded={type === "Account" && section === "Investments & retirement" ? !!expandedAccounts[objectId(type, item)] : undefined} aria-controls={type === "Account" && section === "Investments & retirement" ? `holdings-${objectId(type, item)}` : undefined} style={{ width: "100%", minWidth: 0 }} onClick={() => {
                if (mirror) { onOpenOwner?.(type, objectId(type, item)); return; }
                if (type === "Account" && section === "Investments & retirement") { const id = objectId(type, item); setExpandedAccounts(previous => ({ ...previous, [id]: !previous[id] })); }
                else { initialEditing.current = item; setCreating(false); setEditing(item); }
              }}>
                <span className="object-icon">{TITLES[type][0]}</span>
                <span data-card-summary style={{ flex: "1 1 auto", minWidth: 0, textAlign: "left" }}>
                  <strong id={`${type}-${objectId(type, item)}-label`}>{objectLabel(type, item) || `New ${type}`}</strong>
                  <small>
                    {entitySummary(type, item, draft, currency)}
                  </small>
                </span>
              </button>
              {type === "Account" && section === "Investments & retirement" && <button type="button" className="secondary" onClick={() => { initialEditing.current = item; setCreating(false); setEditing(item); }}>Edit account {objectLabel(type, item)}</button>}
              {type === "Account" && section === "Investments & retirement" && <details id={`holdings-${objectId(type, item)}`} className="account-holdings" open={!!expandedAccounts[objectId(type, item)] || repairTarget?.objectType === "Investment" && objectEntries(draft, "Investment").some(holding => holding.account_id === item.account_id && holding.investment_id === repairTarget.objectId)} onToggle={event => {
                const id = objectId(type, item), open = event.currentTarget.open;
                setExpandedAccounts(previous => previous[id] === open ? previous : { ...previous, [id]: open });
              }}>
                <summary>Holdings in {objectLabel("Account", item)}</summary>
                <ObjectEditor type="Investment" draft={draft} setDraft={setDraft} metadata={metadata} setNotice={setNotice} currency={currency} section={section} accountId={objectId("Account", item)} selectedScenarioId={selectedScenarioId} onContributions={onContributions} repairTarget={repairTarget} />
              </details>}
              {type === "Investment" && !mirror && <details><summary>Edit projected return</summary><ProjectedReturn investment={item} draft={draft} setDraft={setDraft} selectedScenarioId={selectedScenarioId} /></details>}
              {type === "Investment" && !mirror && <details data-activity={objectId(type, item)}><summary>Activity & transfers for {objectLabel("Investment", item)}</summary><DomainMechanicsPanel key={objectId(type, item)} scope="investment" holdingId={objectId(type, item)} draft={draft} setDraft={setDraft} /></details>}
              {(type === "Income" || type === "Expense") && onOpenOwner && <>
                {linkedGrowthAssumption(draft, item) ? <button type="button" onClick={() => onOpenOwner("Assumption", String(linkedGrowthAssumption(draft, item)!.assumption_id))}>
                  {type === "Income" ? "Review pay growth" : "Review spending growth"} · {formatRate(linkedGrowthAssumption(draft, item)!.value)}
                </button> : <small>No linked {type === "Income" ? "pay growth" : "spending growth"} assumption. A missing executable relationship requires corrected-model import.</small>}
              </>}
              {type === "Assumption" && <small>{assumptionOwners(draft, objectId(type, item)).map(owner => `${owner.label} · ${owner.surface}`).join("; ") || "No supported financial source owns this assumption; inspect its model relationships."}</small>}
              {(type === "Investment" || type === "Account") && onContributions && <ContextualContributions item={item} type={type} draft={draft} open={onContributions} />}
              {(type === "Investment" || type === "Account" && section === "Investments & retirement") && <EligibilitySummary draft={draft} {...(type === "Account" ? { accountId: objectId(type, item) } : { investmentId: objectId(type, item) })} review={onContributions} />}
              {(type === "Investment" || type === "Account" && section === "Investments & retirement" || type === "Liability") && <ScheduledActivity draft={draft} {...(type === "Account" ? { accountId: objectId(type, item) } : type === "Investment" ? { investmentId: objectId(type, item) } : { liabilityId: objectId(type, item) })} onContributions={onContributions} />}
              {!mirror && <button className="danger-link" aria-describedby={`${type}-${objectId(type, item)}-label`} onClick={() => remove(item)}>
                Delete
              </button>}
              {act && blocked?.item === item && blocked.result.draft === draft && <LocalFailure site="delete-record" operation={"Delete " + objectLabel(type,item)}
                problem="Other records still refer to this item. Keep it until those links are reconciled."
                action="Keep record" repair={button => {
                  focusRepair(button.closest("article")?.querySelector<HTMLElement>(".card-main"));
                  setBlocked(undefined);
                }}>
                <details className="record-group"><summary>Review {blocked.result.referringRecords?.length} referring records</summary>
                  <div className="record-links">{[ { id: objectId(type,item), type }, ...(blocked.result.referringRecords ?? []) ].map((row,index) => {
                    const matches = row.id ? exactDiagnosticTargets(draft,row.id) : [];
                    const target = matches.length === 1 && matches[0]?.type === row.type ? matches[0] : undefined;
                    return target ? <RecordLink key={index} target={target} act={act} /> :
                      <button key={index} type="button" onClick={() => act({kind: "import"})}>{row.type} identity unresolved · Review import</button>;
                  })}</div>
                </details>
              </LocalFailure>}
            </article>
          ))}
        </div>
      )}
      </>}
      {editing && (
        <div
          className="drawer-backdrop"
          onMouseDown={(event) => {
            if (event.currentTarget === event.target) dismiss();
          }}
        >
          <aside ref={drawer} className="drawer" role="dialog" aria-modal="true" aria-label={`${creating ? "Create" : "Edit"} ${type}`}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); dismiss(); }
              if (event.key !== "Tab") return;
              const controls = Array.from(drawer.current?.querySelectorAll<HTMLElement>(
                'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]') ?? [])
                .filter((control) => control.getClientRects().length > 0);
              const first = controls[0], last = controls.at(-1);
              if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
              if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
            }}>
            <div className="panel-head">
              <div>
                <p className="eyebrow">{creating ? "Create" : "Edit"} {type}</p>
                <h2>{creating ? `New ${type.toLowerCase()}` : objectLabel(type, editing)}</h2>
              </div>
              <button
                className="icon-button"
                aria-label="Close editor"
                onClick={dismiss}
              >
                ×
              </button>
            </div>
            {confirmDiscard && <section role="alert" data-notification="discard-record" aria-label="Unsaved changes"><p>Discard unsaved changes?</p><button type="button" onClick={close}>Discard changes</button><button type="button" autoFocus onClick={() => setConfirmDiscard(false)}>Continue editing</button></section>}
            {creating && <p>Choose creation-time facts before adding this record. Once set, these facts cannot be overwritten.</p>}
            {type === "Assumption" && <p role="note">Shared source: {assumptionOwners(draft, editingId!).map(owner => `${owner.label} · ${owner.surface}`).join("; ") || "Recorded assumption"}. All linked views use this saved value.</p>}
            {(type === "Investment" || type === "Account") && <p role="note">{RETIREMENT_LIMITATION}</p>}
            {type === "Investment" && investmentProductNotice(editing) && <p role="note">{investmentProductNotice(editing)}</p>}
            {type === "Investment" && !creating && <ProjectedReturn investment={editing} draft={draft} setDraft={setDraft} selectedScenarioId={selectedScenarioId} />}
            <form onSubmit={(event) => { event.preventDefault(); save(); }}>
            <RepairSummary errors={editorProblems} />
            <div className="form-grid">
              {commonFields.map((fieldName) => (
                <FieldControl
                  key={fieldName}
                  fieldName={fieldName}
                  field={(descriptor.fields as Record<string, any>)[fieldName]}
                  value={editing[fieldName]}
                  draft={draft}
                  currency={editing.currency ?? currency}
                  entityType={type}
                  creating={creating}
                  recordedUnit={typeof editing.unit === "string" ? editing.unit : undefined}
                  instrumentType={editing.investment_type}
                  accountType={editing.account_type} assumptionCategory={editing.category}
                  repairKey={`entity:${editingId}:${fieldName}`} error={relationshipProblems[fieldName]}
                  onChange={(value) => saveField(fieldName, value)}
                />
              ))}
            </div>
            {pricing && <fieldset>
              <legend>Opening value for this forecast</legend>
              <p>Enter the price of one unit at forecast start. Even an empty destination needs a price before a transfer. Leave it blank if unknown.</p>
              <FieldShell fieldKey="price" required={editing.opening_price_source === "user_forecast"} presentation={{
                key: "price", label: "Opening unit price", format: "money", state: "optional", disclosure: "common",
                unit: "USD per unit", semanticFamily: "investment.holding", semanticBinding: "price", semanticScope: editingId!,
                source: "Your forecast assumption", dependencies: ["account_id", "quantity"],
                description: "Opening value equals the number of units times this price.", example: "100.00",
                why: "This values the holding without recording a purchase.", suggestion: "Use a known price for the opening date."
              }}>
                <input value={quote} inputMode="decimal" autoComplete="off" onChange={event => saveField("openingUnitPrice", event.target.value)} />
              </FieldShell>
              <small>Forecast assumption only. This does not establish cost basis or an issuer quote.</small>
            </fieldset>}
            {creating && treasury && <fieldset>
              <legend>Opening custody statement</legend>
              <p>Use one unit per lot. The statement’s opening value is separate from your cost basis. Without matching issuer records this holding can prevent a forecast.</p>
              {(["statementValue", "statementLot"] as const).map(key => {
                const price = key === "statementValue";
                const field: FinancialField = {
                  key, label: price ? "Opening statement value" : "Custodian lot reference", format: price ? "money" : "text",
                  state: "required", disclosure: "advanced", unit: price ? "USD" : "Lot reference",
                  semanticFamily: "investment.holding", semanticBinding: price ? "price" : "tax_lots.id", semanticScope: editingId!,
                  source: "Custody statement", dependencies: ["account_id", "quantity", "cost_basis", "acquisition_date"],
                  description: price ? "Value of this one lot at forecast start." : "The lot identifier on your statement. Never enter a password or account number.",
                  example: price ? "250.00" : "Lot-1", why: "Matches a single position to the custodian’s record.",
                  suggestion: "Leave the holding unrecorded if unknown.",
                };
                return <FieldShell key={key} fieldKey={key} presentation={field} required>
                  <input value={String(editing[key] ?? "")} inputMode={price ? "decimal" : "text"} autoComplete="off" maxLength={120} onChange={event => saveField(key, event.target.value)} />
                </FieldShell>;
              })}
            </fieldset>}
            {treasury && !creating && <p>Opening statement value · {formatExactMoney(editing.market_value, "USD")} · {Array.isArray(editing.tax_lots) && editing.tax_lots.length === 1 ? "One lot recorded" : "Review custody lots at source"}</p>}
            <details>
              <summary>Additional financial details</summary>
              <p className="muted">Dates, classifications, and relationships relevant to this item.</p>
              <div className="form-grid">
                {secondaryFields.length ? (
                  secondaryFields.map((fieldName) => (
                    <FieldControl
                      key={fieldName}
                      fieldName={fieldName}
                      field={
                        (descriptor.fields as Record<string, any>)[fieldName]
                      }
                      value={editing[fieldName]}
                      draft={draft}
                      currency={editing.currency ?? currency}
                      entityType={type}
                      creating={creating}
                      recordedUnit={typeof editing.unit === "string" ? editing.unit : undefined}
                      instrumentType={editing.investment_type}
                      accountType={editing.account_type} assumptionCategory={editing.category}
                      repairKey={`entity:${editingId}:${fieldName}`} error={relationshipProblems[fieldName]}
                      onChange={(value) => saveField(fieldName, value)}
                    />
                  ))
                ) : (
                  <p className="muted">No secondary fields for this item.</p>
                )}
              </div>
            </details>
            <details>
              <summary>Technical model details</summary>
              <p className="muted">Stored classifications and model settings. Supported execution depends on the forecast configuration.</p>
              {incompatibleFields.some(name => editing[name] != null) && <section aria-label="Stored incompatible instrument details"><p>These stored terms do not apply to this product. They are preserved read-only; import corrected instrument records if they are unintended.</p><dl>{incompatibleFields.filter(name => editing[name] != null).map(name => <div key={name}><dt>{entityField(name, type)?.label ?? name}</dt><dd>{JSON.stringify(editing[name])}</dd></div>)}</dl></section>}
              <div className="form-grid">
                {expertFields.map((fieldName) => <FieldControl key={fieldName}
                  fieldName={fieldName} field={fields[fieldName]} value={editing[fieldName]} draft={draft}
                  entityType={type} creating={creating}
                  currency={editing.currency ?? currency} onChange={(value) => saveField(fieldName, value)} />)}
              </div>
              {managedFields.length > 0 && <section aria-label="Managed model references">
                <h3>Managed model references</h3>
                <p>Calculation, rule, event links, and structured model data are preserved. This editor does not author them.</p>
                <dl className="advanced-list">
                  {managedFields.map((name) => <div key={name}>
                    <dt>{FIELD_LABELS[name] ?? name.replaceAll("_", " ")}</dt>
                    <dd role={type === "Investment" && ["expected_return", "volatility"].includes(name) ? "group" : undefined} aria-label={FIELD_LABELS[name] ?? name.replaceAll("_", " ")}>
                      {type === "Investment" && ["expected_return", "volatility"].includes(name) ? <>
                        <p>{editing[name] == null ? "Not set" : formatRate(editing[name])}</p><small>{FIELD_HELP[name]} Supported changes use Change investment returns or the linked Projected annual return.</small>
                        {editing[name] != null && <button type="button" data-repair={`entity:${editingId}:${name}`} onClick={() => saveField(name, null)}>Clear stored {FIELD_LABELS[name]}</button>}
                      </> : editing[name] ? (fields[name]?.ref === "Event" ? referenceLabel(draft, "Event", editing[name]) + " · read-only here" : "Configured · read-only here") : "Not configured · managed outside this editor"}
                    </dd>
                  </div>)}
                </dl>
              </section>}
              {expertFields.length === 0 && managedFields.length === 0 && <p>No expert settings for this item.</p>}
            </details>
            {<div className="row">
              <button type="submit" className="primary" disabled={editorProblems.length > 0}>{creating ? `Create ${type}` : "Save changes"}</button>
              <button type="button" className="secondary" onClick={dismiss}>Cancel</button>
            </div>}
            {creationError && <EditorFailure site="create-record" operation={"Save " + type} problem={creationError} action="Review entry" />}
            {/^[A-Z][A-Z0-9_]{2,99}$/.test(technicalError) && <details><summary>Technical save details</summary><pre>{technicalError}</pre></details>}
            </form>
            <details>
              <summary>Entity IDs</summary>
              <p className="muted">Record IDs for troubleshooting relationships. These do not change financial behavior.</p>
              <dl className="advanced-list">
                <dt>{type} ID</dt>
                <dd>{objectId(type, editing)}</dd>
                {Object.entries(descriptor.fields)
                  .filter(([name, field]) => field.ref || field.type === "object" || (editing[name] !== null && typeof editing[name] === "object"))
                  .map(([name, field]) => (
                    <span key={name}>
                      <dt>{name}</dt>
                      <dd>
                        {field.type === "object" ? JSON.stringify(editing[name] ?? null, null, 2) : typeof editing[name] === "object" ? JSON.stringify(editing[name] ?? null, null, 2) : String(editing[name] ?? "Not set")}{" "}
                        <small>→ {field.ref}</small>
                      </dd>
                    </span>
                  ))}
              </dl>
            </details>
          </aside>
        </div>
      )}
    </section>
  );
}
function ContextualContributions({ item, type, draft, open }: { item: JsonObject; type: "Investment" | "Account"; draft: PersonalDraft; open: (id: string, kind: "personal" | "payroll") => void }) {
  const act = useContext(RecoveryNavigation);
  const account = type === "Account" ? item : objectEntries(draft, "Account").find(account => account.account_id === item.account_id);
  const kind = ["traditional_401k", "roth_401k", "hsa", "hsa_investment"].includes(String(account?.account_type)) ? "payroll"
    : ["traditional_ira", "roth_ira", "taxable_brokerage"].includes(String(account?.account_type)) ? "personal" : undefined;
  if (!kind) return null;
  const holdings = type === "Investment" ? [item] : objectEntries(draft, "Investment").filter(holding => holding.account_id === item.account_id);
  try {
    const purchases = getPersonalPurchasePlans(draft);
    const payroll = getPayrollContributionPlans(draft);
    return <section aria-label={`Contributions for ${objectLabel(type, item)}`}>
      <small>{kind === "payroll" ? "Funded through payroll" : "Funded from checking or savings"}</small>
      {holdings.map(holding => {
        const id = objectId("Investment", holding);
        const saved = kind === "personal" ? purchases.filter(plan => plan.investmentId === id).map(plan => `${plan.amount} ${plan.schedule.kind === "utc_monthly" ? "monthly" : "one time"}`)
          : payroll.filter(plan => plan.allocation.positionId === id).map(plan => `${plan.allocation.policy.character.replaceAll("_", " ")} · ${plan.allocation.calculation.kind === "fixed" ? `${plan.allocation.calculation.amount.amount.toString()} per payroll` : `${formatRate(plan.allocation.calculation.rate)} ${plan.allocation.calculation.kind}`}`);
        return <div key={id}><p>{objectLabel("Investment", holding)} · {saved.length ? `Saved future contributions: ${saved.join("; ")}` : "No saved future contributions"}</p>
          <button type="button" onClick={() => open(id, kind)}>Manage contributions to {objectLabel("Investment", holding)}</button></div>;
      })}
      {!holdings.length && <p>Add a supported holding in this account before scheduling contributions.</p>}
    </section>;
  } catch (failure) {
    const owner = failure instanceof Error && "investmentId" in failure && typeof failure.investmentId === "string" ? failure.investmentId : undefined;
    const ids = failure instanceof Error && "relatedIds" in failure && Array.isArray(failure.relatedIds)
      ? failure.relatedIds.filter((id): id is string => typeof id === "string") : [];
    if (!holdings.some(holding => holding.investment_id === owner || ids.includes(String(holding.investment_id))))
      return <small>Contribution summary unavailable. <button type="button" onClick={() => act?.({kind:"contributions"})}>Review saved schedules</button></small>;
    return <LocalFailure site="read-contributions" operation="Read saved contributions" problem={authoringFailure(failure)}
      action="Review corrected model import" repair={() => act?.({kind: "import"})}>
      {act && <RecordLinks draft={draft} act={act} evidence={{relatedIds:owner ? [owner,...ids] : ids}} />}
    </LocalFailure>;
  }
}

function FieldControl(props: Parameters<typeof RawFieldControl>[0] & { repairKey?: string; error?: string | undefined; accountType?: unknown; assumptionCategory?: unknown }) {
  const metadata = entityField(props.fieldName, props.entityType, props.field, props.creating, props.value, props.recordedUnit, props.accountType, props.assumptionCategory);
  const presentation = metadata ? { ...metadata, semanticScope: props.repairKey ?? `new:${props.entityType}` } : undefined;
  if (!presentation) return null;
  return <GuidedFields scope={`entity-${props.entityType}`} presentations={{ [props.fieldName]: presentation }} aliases={{ [presentation.label]: props.fieldName }} required={props.field?.required ? [props.fieldName] : []} repairKeys={{ [props.fieldName]: props.repairKey }} errors={{ [props.fieldName]: props.error }}>{RawFieldControl({ ...props, presentation })}</GuidedFields>;
}

function RawFieldControl({ fieldName, field, value, draft, currency, entityType, creating, onChange, repairKey, error, recordedUnit, instrumentType, presentation: suppliedPresentation }: {
  fieldName: string; field: EditorField | undefined; value: unknown; draft: PersonalDraft; currency: unknown;
  entityType: PersonalObjectType; creating: boolean; repairKey?: string; error?: string | undefined;
  recordedUnit?: string;
  instrumentType?: unknown;
  presentation?: FinancialField;
  onChange: (value: string | boolean | readonly string[] | null) => void;
}) {
  if (!field || field.derived) return null;
  const presentation = suppliedPresentation ?? entityField(fieldName, entityType, field, creating, value, recordedUnit)!;
  const label = presentation.label;
  if (field.type.startsWith("object") || (value !== null && typeof value === "object" && (!field.ref || !Array.isArray(value) || value.some(item => item !== null && typeof item === "object")))) return <section className="financial-fact" aria-label={label}>
    <strong>{label}</strong>
    <p>Structured dated facts · preserved as recorded. Import a corrected model to change these allocations.</p>
    <details><summary>View {label}</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(value ?? null, null, 2)}</pre></details>
  </section>;
  if (internalReference(field)) return null;
  const unsupportedReturn = entityType === "Investment" && ["expected_return", "volatility"].includes(fieldName);
  if (unsupportedReturn || (!creating && !field.mutable && value !== undefined)) return <div className="financial-fact" role="group" aria-label={label}>
    <strong>{label}</strong>
    <p>{value === undefined || value === null || value === "" ? "Not set" :
      field.type === "money" ? formatExactMoney(value, currency) :
      field.type === "rate" ? formatRate(value) :
      field.ref ? referenceLabel(draft, field.ref, value) : String(value).replaceAll("_", " ")}</p>
    <small>{unsupportedReturn ? FIELD_HELP[fieldName] : "Read-only · set at creation. This fact cannot be overwritten on this record."}</small>
    {unsupportedReturn && value !== undefined && value !== null && <>
      <p>This stored value prevents deterministic forecasting. It is preserved until you explicitly clear it. Supported return changes use the linked assumption or What-If workflow.</p>
      <button type="button" className="secondary" data-repair={repairKey} onClick={() => onChange(null)}>Clear stored {label}</button>
    </>}
  </div>;
  const required = field.required;
  const domainOptions: Readonly<Record<string, readonly { value: string; label: string }[]>> = {
    instrument_subtype: [{ value: "tips", label: "Inflation-protected Treasury (TIPS)" }, { value: "series_ee", label: "Series EE savings bond" }, { value: "treasury_bill", label: "Treasury bill · discount, held to maturity" }, { value: "treasury_note", label: "Treasury note · par, fixed coupon" }, { value: "treasury_bond", label: "Treasury bond · par, fixed coupon" }, { value: "cd", label: "Certificate of deposit · one year or less" }, { value: "long_equity_call", label: "Long listed equity call" }],
    interest_convention: [{ value: "effective_annual_monthly", label: "Effective annual / APY · monthly cash credit" }, { value: "nominal_annual_simple", label: "Nominal annual simple · fixed coupon / CD interest" }],
    crediting_frequency: [{ value: "monthly", label: "Monthly (CD)" }, { value: "semiannual", label: "Every six months (Treasury / CD)" }, { value: "annual", label: "Annual (CD)" }],
  };
  const domainChoices = domainOptions[fieldName]?.filter(option => fieldName !== "instrument_subtype" || (instrumentType === "option" ? option.value === "long_equity_call" : instrumentType === "bond" ? option.value !== "long_equity_call" : false));
  if (domainChoices) return <label>{label}<select aria-label={label} value={String(value ?? "")} onChange={event => onChange(event.target.value || null)}><option value="">Not set</option>{domainChoices.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}{value && !domainChoices.some(option => option.value === value) ? <option value={String(value)}>Stored unsupported variant</option> : null}</select></label>;
  if (field.type === "boolean") return <label className="check">
    <input aria-label={label} type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} />
    <span>{label}{FIELD_HELP[fieldName] && <small>{FIELD_HELP[fieldName]}</small>}</span>
  </label>;
  if (field.enumValues) return <label>{label}
    <select aria-label={label} required={required} value={String(value ?? "")} onChange={(event) => onChange(event.target.value)}>
      <option value="">{field.required ? "Select an option" : "Not set"}</option>
      {field.enumValues.filter((option) => !(creating && entityType === "Asset" && fieldName === "asset_type" && ["cash", "investment"].includes(option)))
        .map((option) => <option key={option} value={option}>{option.replaceAll("_", " ")}</option>)}
    </select>
    {FIELD_HELP[fieldName] && <small>{FIELD_HELP[fieldName]}</small>}
  </label>;
  if (field.ref) {
    const expenseFunding = (entityType === "Expense" && fieldName === "payment_account_id") || ["funding_account_id", "settlement_account_id"].includes(fieldName);
    const targets = referenceTargets(field.ref);
    const options = targets.flatMap((target) => objectEntries(draft, target).filter((item) => !expenseFunding || isCashFlowPaymentAccount(item)).map((item) => ({
      id: objectId(target, item), label: objectLabel(target, item),
      context: entitySummary(target, item, draft, typeof currency === "string" ? currency : undefined),
    })));
    const hasReference = Array.isArray(value) ? value.length > 0 : Boolean(value);
    if (options.length === 0) return <div className="reference-state" role="note">
      <strong>{label}</strong>
      <p>{hasReference ? referenceLabel(draft, field.ref, value) + ". " : ""}{expenseFunding ? "No checking, savings, or cash funding accounts available. Add one under Money → Accounts; retirement and brokerage accounts cannot fund spending." : `No ${targets.map((type) => TITLES[type].toLowerCase()).join(" or ")} available. Add a record in its editor to choose this relationship.`}</p>
      {hasReference && <small>The stored reference is preserved; inspect Technical details for its ID.</small>}
    </div>;
    const selected = Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
    const missing = selected.filter((id) => !options.some((option) => option.id === id));
    if (field.type === "uuid[]") return <label>{label}
      <select aria-label={label} multiple value={selected} onChange={(event) => onChange(Array.from(event.target.selectedOptions, (option) => option.value))}>
        {missing.map((id) => <option key={id} value={id}>Unavailable reference</option>)}
        {options.map((option) => <option key={option.id} value={option.id}>{option.label} · {option.context}</option>)}
      </select>
      <small>Select one or more relationships. {missing.length > 0 && "An existing relationship is unavailable; its ID is in Technical details."}</small>
    </label>;
    return <label>{label}
      {expenseFunding && missing.length > 0 && <span role="note" className="reference-state">
        Stored funding: {referenceLabel(draft, field.ref, value)}. This relationship is incompatible or unavailable and is preserved until you choose a checking, savings, or cash account. Do not model retirement contributions as Spending.
      </span>}
      <select aria-label={label} required={required} aria-invalid={missing.length > 0} value={expenseFunding && missing.length > 0 ? "" : String(value ?? "")} onChange={(event) => onChange(event.target.value)}>
        <option value="">{field.required ? "Select a relationship" : "Not set"}</option>
        {!expenseFunding && missing.map((id) => <option key={id} value={id}>Unavailable reference</option>)}
        {options.map((option) => <option key={option.id} value={option.id}>{option.label} · {option.context}</option>)}
      </select>
      <small>{referenceLabel(draft, field.ref, value)}{missing.length > 0 && " · inspect Technical details for the stored ID"}</small>
    </label>;
  }
  if (field.type === "rate" || presentation.format === "percent") return <PercentageInput label={label} presentation={presentation} fieldKey={fieldName} value={String(value ?? "")} onChange={onChange} required={required} repairKey={repairKey} error={error} />;
  return <label>{label}
    <input aria-label={label} required={required} type={field.type === "date" ? "date" : "text"} value={String(value ?? "")}
      inputMode={["money", "rate", "decimal"].includes(field.type) ? "decimal" : undefined}
      placeholder={field.required ? "Required" : "Optional"} onChange={(event) => onChange(event.target.value)} />
    {FIELD_HELP[fieldName] && <small>{FIELD_HELP[fieldName]}</small>}
    {field.type === "money" && <small>Currency: {String(currency ?? "not specified")}. {value ? formatExactMoney(value, currency) : "Enter a decimal amount."}</small>}
    {field.type === "decimal" && <small>Decimal value; retain the supplied units and precision.</small>}
    {!creating && !field.mutable && value === undefined && <small>Missing creation-time fact: supply once. It cannot be overwritten afterward.</small>}
  </label>;
}
