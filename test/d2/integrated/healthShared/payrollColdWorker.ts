import { readFileSync } from "node:fs";
import { fixture } from "./payrollFixture.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest } from "../../../../ui/forecast/protocol.js";

const path = process.env.PFM_HEALTH_PAYROLL_PAYLOAD;
if (!path) throw new Error("Missing cold payroll selection");
const sources = fixture(process.env.PFM_HEALTH_PAYROLL_PUBLISHER!, true, {
  forwardMonths: Number(process.env.PFM_HEALTH_PAYROLL_MONTHS), measureSourceWork: true,
});
const message = JSON.parse(readFileSync(path, "utf8")) as EvidenceWorkerRequest;
if (message.operation !== "monthly_evidence") throw new Error("Expected selected monthly evidence");
let received = false, bound = false;
const response = executeForecastWorkerRequest(message, { now: () => 0 }, event => {
  if (event.outcome !== "progress") return;
  if (event.phase === "received") {
    received = true;
    sources.amendWage({ employmentId: "withdrawn-at-cold-receipt" });
  }
  if (event.phase === "source_bound") {
    bound = true;
    sources.amendWage({});
  }
});
process.stdout.write(JSON.stringify({ ...response, received, bound }));
