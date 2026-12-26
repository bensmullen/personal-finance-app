import type { PerformanceClock } from "../../src/application/performance.js";
import { executeForecastWorkerRequest } from "./execute.js";
import type {
  EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse,
  StandaloneWorkerRequest, StandaloneWorkerResponse,
} from "./protocol.js";

type WorkerRequest = ForecastWorkerRequest | EvidenceWorkerRequest | StandaloneWorkerRequest;
type WorkerResponse = ForecastWorkerResponse | EvidenceWorkerResponse | StandaloneWorkerResponse;

/** Install independent readers in this realm before opening the request port.
 * Only the host supplies registrations. All incoming messages are data. */
export function bindHouseholdForecastWorker(
  registrations: readonly (() => void)[],
  clock: PerformanceClock,
  post: (response: WorkerResponse) => void,
): (message: WorkerRequest) => void {
  for (const install of registrations) install();
  return message => {
    const response = executeForecastWorkerRequest(message, clock, post);
    post(response);
  };
}
