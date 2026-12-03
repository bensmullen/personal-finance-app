import { readFileSync } from "node:fs";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { bank } from "./scenario.js";
import { control, installIrmaaPublishers, nativeIrmaaFixture, publishIrmaa, syntheticIrmaaRequest } from "./irmaaScenario.js";

const path = process.env.PFM_IRMAA_REPLAY_FIXTURE;
if (!path) throw new Error("Missing synthetic replay fixture path");
const { artifact, selected, mode } = JSON.parse(readFileSync(path, "utf8"));
const f = nativeIrmaaFixture(2);
// Install the factory via the fixture import and reconstruct the producer's
// own test publication. Transport bytes never seed either original port.
installIrmaaPublishers({ expense: mode !== "no-expense", legal: mode !== "no-legal" });
publishIrmaa(syntheticIrmaaRequest(), f.context, f.kernel);
control.expenseReads = 0;
try {
  const restored = restorePortableHouseholdReplayArtifact(artifact);
  const replayed = replayHouseholdForecastWindow(restored, selected);
  process.stdout.write(JSON.stringify({ cash: replayed.state.accounts[bank()]!.cash.toJSON(),
    expenseRead: control.expenseReads > 0 }));
} catch (error) {
  if (mode === "registered") throw error;
  process.stdout.write(JSON.stringify({ rejected: true, expenseRead: control.expenseReads > 0 }));
}
