import { householdSourceRegistrations } from "./householdSourceHost.js";
import { bindHouseholdForecastWorker } from "./workerHost.js";
import type { ForecastWorkerRequest, ForecastWorkerResponse, EvidenceWorkerRequest, EvidenceWorkerResponse, StandaloneWorkerRequest, StandaloneWorkerResponse } from "./protocol.js";

// A narrow port avoids mixing DOM and WebWorker library declarations.
const port = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ForecastWorkerRequest | EvidenceWorkerRequest | StandaloneWorkerRequest>) => void) | null;
  postMessage(response: ForecastWorkerResponse | EvidenceWorkerResponse | StandaloneWorkerResponse): void;
};
const receive = bindHouseholdForecastWorker(householdSourceRegistrations, { now: () => performance.now() }, response => port.postMessage(response));
port.onmessage = event => receive(event.data);
