import { installPlanningReview } from "./planningPublications.js";
import { installComparisonSession } from "../../test/d2/integrated/ordinaryHousehold/comparisonSession.js";
import { installMedicareSession } from "../../test/d2/integrated/ordinaryHousehold/medicareSession.js";
import type { EvidenceWorkerResponse } from "../../ui/forecast/protocol.js";

function installBrowserPublications() {
  const medicare = installMedicareSession([2], true);
  installComparisonSession();
  installPlanningReview(medicare);

  const port = globalThis as unknown as { postMessage(message: unknown): void };
  const deliver = port.postMessage.bind(port);
  port.postMessage = (message: EvidenceWorkerResponse) => {
    deliver(message);
    // Simulate the publisher withdrawing February's no-election original at
    // the last progress boundary. January has already been admitted normally.
    if (medicare.selectionMetrics.reads > 0 && message.operation === "monthly_evidence" &&
        message.outcome === "progress" && message.phase === "projected" && message.startIndex === 1) {
      medicare.runs[0]!.months[1]!.publishers.controls.route = () => undefined;
    }
  };
}

export const householdSourceRegistrations: readonly (() => void)[] = Object.freeze([installBrowserPublications]);
