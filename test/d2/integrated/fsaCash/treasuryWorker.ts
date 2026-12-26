import { readFileSync } from "node:fs";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { installTreasuryFsaPublishers, treasuryFsaScenario } from "./treasuryScenario.js";

const path = process.env.PFM_TREASURY_FSA_REQUEST;
if (path === undefined) throw new Error("Missing synthetic monthly evidence request");
const { request, withdraw, mode }: { request: EvidenceWorkerRequest; withdraw: boolean; mode: "elected" | "no_election" } = JSON.parse(readFileSync(path, "utf8"));
const fixture = treasuryFsaScenario(mode);
installTreasuryFsaPublishers([fixture]);
const phases: string[] = [];
const port = globalThis as unknown as { onmessage: (event: { data: EvidenceWorkerRequest }) => void;
  postMessage: (response: EvidenceWorkerResponse) => void };
port.postMessage = response => {
  if (response.outcome === "progress") {
    phases.push(response.phase);
    if (withdraw && response.phase === "projected") fixture.withdraw(true);
  } else process.stdout.write(JSON.stringify({ response, phases }));
};
await import("../../../../ui/forecast/household.worker.js");
port.onmessage({ data: request });
