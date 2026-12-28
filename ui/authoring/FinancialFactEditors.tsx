"use client";
import { EditorFailure } from "./LocalFailure.js";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { annualFieldOwners, annualFieldsFor, resolveAnnualFinancialFact, recordAnnualFinancialFact, contributionFactSources, authoredAnnualFacts, type AnnualField } from "../../src/application/financialFacts.js";
import type { FactScope } from "../../src/application/factResolution.js";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import { FieldShell, captureEditorReturn, focusRepair } from "./FieldShell.js";
import { financialField, fieldProblem } from "./fieldContract.js";
import { referenceLabel, objectEntries } from "../entityPresentation.js";
import { payrollPrerequisites } from "../../src/application/contributionYearFacts.js";
import { authoringFailure } from "./contributionChoices.js";
const OwnerEditor = createContext<(field: AnnualField, scope: FactScope) => void>(() => {});
const OpeningReference = createContext<string | undefined>(undefined);
export function useAuthoredAnnualFacts(draft: PersonalDraft) {
  const openingReference = useContext(OpeningReference);
  return (character: string, scope: FactScope) => authoredAnnualFacts(draft, character, scope, openingReference);
}
const choices: Partial<Record<AnnualField, readonly string[]>> = {
  filingStatus: ["single", "married_joint", "married_separate", "head_of_household", "qualifying_surviving_spouse"],
  hsaCoverage: ["self", "family"], planHasRoth: ["true", "false"], hsaFullYearEligible: ["true", "false"],
  workplacePlanCovered: ["true", "false"], spouseWorkplacePlanCovered: ["true", "false"], livesWithSpouse: ["true", "false"],
};
const filingLabels: Readonly<Record<string, string>> = { single: "Single", married_joint: "Married filing jointly", married_separate: "Married filing separately", head_of_household: "Head of household", qualifying_surviving_spouse: "Qualifying surviving spouse" };
const factLabel = (field: AnnualField, value: unknown) => field === "filingStatus" ? filingLabels[String(value)] ?? "Status needs correction" : typeof value === "boolean" ? value ? "Yes" : "No" : String(value);
export function AnnualRepair({ field, scope }: { field: AnnualField; scope: FactScope }) {
  const open = useContext(OwnerEditor);
  return <button type="button" className="calm-action" onClick={() => open(field, scope)}>
    Review {scope.taxYear} {financialField(annualFieldOwners[field].fieldKey).label.toLowerCase()}{scope.sponsorId && ` · ${scope.sponsorId}`}
  </button>;
}
export function AnnualFilingRepair({ draft, personId, year }: { draft: PersonalDraft; personId: string; year: string }) {
  const open = useContext(OwnerEditor);
  const person = objectEntries(draft, "Person").find(item => item.person_id === personId);
  if (!person || !/^[0-9]{4}$/.test(year)) return null;
  return <button type="button" onClick={() => open("filingStatus", { personId, householdId: String(person.household_id), taxYear: Number(year) })}>Review {year} filing status · {referenceLabel(draft, "Person", personId)}</button>;
}
export function FinancialFactEditors({ draft, setDraft, openingReference, children }: { draft: PersonalDraft; setDraft: (draft: PersonalDraft) => void; openingReference?: string; children: ReactNode }) {
  const [target, setTarget] = useState<{ field: AnnualField; scope: FactScope }>();
  return <OpeningReference.Provider value={openingReference}><OwnerEditor.Provider value={(field, scope) => setTarget({ field, scope })}>{children}
    {target && <AnnualFactDialog key={`${target.field}:${JSON.stringify(target.scope)}`} draft={draft} setDraft={setDraft} {...target} close={() => setTarget(undefined)} />}
  </OwnerEditor.Provider></OpeningReference.Provider>;
}
function AnnualFactDialog({ draft, setDraft, field, scope, close }: { draft: PersonalDraft; setDraft: (draft: PersonalDraft) => void; field: AnnualField; scope: FactScope; close: () => void }) {
  const openingReference = useContext(OpeningReference);
  const resolved = resolveAnnualFinancialFact(draft, field, scope, openingReference);
  const meta = financialField(annualFieldOwners[field].fieldKey);
  const original = resolved.value === undefined ? "" : String(resolved.value);
  const futureAssumption = openingReference !== undefined && scope.taxYear > Number(openingReference.slice(0, 4));
  const [value, setValue] = useState(original), [error, setError] = useState(""), [discard, setDiscard] = useState(false);
  const root = useRef<HTMLElement>(null);
  const dismiss = () => value === original ? close() : setDiscard(true);
  const problem = choices[field] ? !choices[field]!.includes(value) ? "Choose an established value for this year." : undefined : fieldProblem(meta, value, true);
  useEffect(() => {
    const restoreFocus = captureEditorReturn();
    const overflow = document.body.style.overflow; document.body.style.overflow = "hidden";
    focusRepair(root.current?.querySelector<HTMLElement>("input, select") ?? root.current?.querySelector<HTMLElement>("button"));
    return () => { document.body.style.overflow = overflow; restoreFocus(); };
  }, []);
  return <div className="drawer-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <aside className="drawer" ref={root} role="dialog" aria-modal="true" aria-label={`Edit ${meta.label}`} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); dismiss(); }
      if (event.key === "Tab") {
        const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, summary') ?? []).filter(control => control.getClientRects().length);
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
        if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
      }
    }}>
      <div className="panel-head"><h2>{meta.label}</h2><button type="button" onClick={dismiss}>Close editor</button></div>
      <p>{referenceLabel(draft, "Person", scope.personId)} · {scope.taxYear}{scope.sponsorId && ` · ${scope.sponsorId}`}</p>
      <small>Saved once · {resolved.repair.owner}</small>
      {field === "filingStatus" && <p role="note">One household filing status for all of {scope.taxYear}. Tax calculations and IRA eligibility use this same annual fact.</p>}
      {futureAssumption && <small>Future-year planning assumption · saving explicitly confirms {scope.taxYear} only.</small>}
      {resolved.status === "true_conflict" && <EditorFailure operation={meta.label + " · " + scope.taxYear} problem="Recorded sources disagree. Confirm the correct value to reconcile the listed sources." action="Review annual value" />}
      {!!resolved.sources.length && <details open={resolved.status === "true_conflict"}><summary>Recorded sources</summary><ul>{resolved.sources.map(source => <li key={source.id}>{source.label}: {factLabel(field, source.value)}</li>)}</ul></details>}
      {field === "ageAtYearEnd" ? <><p>Age on December 31: {original || "Date of birth needed"}. This is calculated from the person's recorded birth date.</p><p>Update the person's date of birth in Household & People; annual age has no independent edit.</p></> :
        <form onSubmit={event => {
          event.preventDefault(); if (problem) return;
          try { setDraft(recordAnnualFinancialFact(draft, { id: crypto.randomUUID(), field, scope,
            value: value === "true" ? true : value === "false" ? false : value, provenance: futureAssumption ? "assumption" : "observed", reconciledSources: resolved.sources.map(source => source.id), ...(openingReference === undefined ? {} : { openingReference }) })); close(); }
          catch (failure) { setError(authoringFailure(failure)); }
        }}>
          <FieldShell fieldKey={annualFieldOwners[field].fieldKey} required error={problem} repairKey={`annual:${field}`} presentation={{ ...meta, semanticFamily: annualFieldOwners[field].semanticId, semanticBinding: field, semanticScope: JSON.stringify(scope), source: `${resolved.repair.owner} · ${scope.taxYear} · ${referenceLabel(draft, "Person", scope.personId)}` }}>
            {choices[field] ? <select aria-label={meta.label} value={value} onChange={event => setValue(event.target.value)}><option value="">Not established</option>{choices[field]!.map(option => <option key={option} value={option}>{option === "true" ? "Yes" : option === "false" ? "No" : field === "filingStatus" ? filingLabels[option] : option.replaceAll("_", " ")}</option>)}</select>
              : <input aria-label={meta.label} inputMode="decimal" placeholder={meta.example} value={value} onChange={event => setValue(event.target.value)} />}
          </FieldShell>
          <small>Save confirms this year and these named sources only. Original evidence and prior contribution totals are preserved.</small>
          {error && <EditorFailure operation={meta.label + " · " + scope.taxYear} problem={error} action="Review annual fact" />}
          <button className="primary" type="submit" disabled={!!problem}>Confirm & save fact</button>
        </form>}
      {discard && <section role="alert" data-notification="discard-annual"><p>Discard unsaved changes?</p><button onClick={close}>Discard changes</button><button autoFocus onClick={() => setDiscard(false)}>Continue editing</button></section>}
    </aside>
  </div>;
}
export function AnnualFactsReview({ draft, character, scope }: { draft: PersonalDraft; character: string; scope: FactScope }) {
  const open = useContext(OwnerEditor);
  const openingReference = useContext(OpeningReference);
  if (!scope.personId || !Number.isSafeInteger(scope.taxYear)) return <p>Choose an account and contribution year to review eligibility.</p>;
  return <details className="financial-section"><summary>Annual eligibility · {scope.taxYear}</summary><dl>{annualFieldsFor(character).map(field => {
    const resolved = resolveAnnualFinancialFact(draft, field, scope, openingReference), meta = financialField(annualFieldOwners[field].fieldKey);
    return <div key={field} data-semantic-fact={resolved.semanticId}><dt>{meta.label} <details className="field-help"><summary role="button" aria-label={`Help for ${meta.label}`} title={`${meta.description} Example: ${meta.example}`}>?</summary><span role="note">{meta.description} Unit: {meta.unit}. Example: {meta.example}. {meta.suggestion}</span></details></dt><dd>{resolved.status === "true_conflict" ? "Conflicting sources" : resolved.value === undefined ? "Not established" : factLabel(field, resolved.value)}{resolved.status === "assumed" && <small>Confirmed annual assumption</small>}
      {field !== "ageAtYearEnd" && <button type="button" onClick={() => open(field, scope)}>{resolved.status === "true_conflict" ? "Reconcile" : "Review"} {meta.label.toLowerCase()}</button>}
      {field === "ageAtYearEnd" && <small>From date of birth · Household & People</small>}
    </dd></div>;
  })}</dl><small>Each value belongs to its named source editor; this summary does not edit a second copy. Later years need their own dated facts.</small></details>;
}
export function AnnualFactsOwner({ draft, owner }: { draft: PersonalDraft; owner: "people" | "income" | "investment" }) {
  const open = useContext(OwnerEditor);
  const openingReference = useContext(OpeningReference);
  const people = objectEntries(draft, "Person"), sources = contributionFactSources(draft);
  const [personId, setPersonId] = useState(""), [year, setYear] = useState(openingReference?.slice(0, 4) ?? ""), [sponsorId, setSponsorId] = useState("");
  const person = people.find(item => item.person_id === personId) ?? people[0];
  const scope: FactScope = { personId: String(person?.person_id ?? ""), householdId: String(person?.household_id ?? ""), taxYear: Number(year), ...(sponsorId ? { sponsorId } : {}) };
  return <details className="financial-section" data-fact-owner={owner}><summary>{owner === "people" ? "Tax & health coverage by year" : owner === "income" ? "Annual earned pay & prior employer wages" : "Employer plan eligibility by year"}</summary>
    <FieldShell fieldKey="owner_id"><select aria-label="Annual facts person" value={scope.personId} onChange={event => setPersonId(event.target.value)}>{people.map(item => <option key={String(item.person_id)} value={String(item.person_id)}>{referenceLabel(draft, "Person", item.person_id)}</option>)}</select></FieldShell>
    <FieldShell fieldKey="taxYear" required><input aria-label="Annual facts year" type="number" min="2026" max="9998" value={year} onChange={event => setYear(event.target.value)} /></FieldShell>
    {owner !== "people" && <FieldShell fieldKey="planKey"><select aria-label="Annual facts employer plan" value={sponsorId} onChange={event => setSponsorId(event.target.value)}><option value="">Choose employer plan</option>{[...new Set(sources.flatMap(source => source.scope.personId === scope.personId && source.scope.sponsorId ? [source.scope.sponsorId] : []))].map(id => <option key={id} value={id}>{id}</option>)}</select></FieldShell>}
    <dl>{(Object.keys(annualFieldOwners) as AnnualField[]).filter(field => annualFieldOwners[field].owner === owner && field !== "ageAtYearEnd").map(field => {
      const resolved = resolveAnnualFinancialFact(draft, field, scope, openingReference), meta = financialField(annualFieldOwners[field].fieldKey);
      return <div key={field}><dt>{meta.label}</dt><dd>{resolved.status === "true_conflict" ? "Conflicting sources" : resolved.value === undefined ? "Not established" : factLabel(field, resolved.value)}{resolved.status === "assumed" && <small>Confirmed annual assumption</small>} <button type="button" disabled={!scope.personId || !year || Number(year) < 2026 || !!annualFieldOwners[field].sponsor && !sponsorId} onClick={() => open(field, scope)}>Review {meta.label.toLowerCase()}</button></dd></div>;
    })}</dl>
  </details>;
}


export function PayrollReadiness({ draft, character, scope }: { draft: PersonalDraft; character: string; scope: FactScope }) {
  const read = useAuthoredAnnualFacts(draft);
  if (!scope.personId || !Number.isInteger(scope.taxYear) || scope.taxYear < 2026 || scope.taxYear > 9998 ||
    (!character.endsWith("_hsa") && !scope.sponsorId?.trim())) return null;
  try {
    const facts = read(character, scope);
    const issues = payrollPrerequisites(character, facts);
    return <>{issues.map(reason => {
      const field = reason === "PLAN_COMPENSATION_REQUIRED" ? "eligiblePlanCompensation" :
        reason === "ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED" ? facts.planHasRoth ? "priorYearSponsorWages" : "planHasRoth" :
        reason === "HSA_FULL_YEAR_ELIGIBILITY_AND_COVERAGE_REQUIRED" ? facts.hsaFullYearEligible ? "hsaCoverage" : "hsaFullYearEligible" :
        reason.startsWith("HSA_FAMILY_ALLOCATION") ? "hsaFamilyAllocation" : undefined;
      if (reason === "CONTRIBUTION_LAW_YEAR_UNAVAILABLE") return <p key={reason}>The {scope.taxYear} limit requires a supported forecast law selection. Check projected law in Current Plan.</p>;
      return <div className="repair-summary" role="note" key={reason}>
        <p>{scope.taxYear} · {authoringFailure(new Error(reason))}</p>
        {field && <AnnualRepair field={field} scope={scope} />}
      </div>;
    })}</>;
  } catch (error) {
    return <p role="note">{authoringFailure(error)}</p>;
  }
}
