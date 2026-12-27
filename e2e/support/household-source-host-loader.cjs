// Only the Playwright development compiler installs this module.
module.exports = function householdSourceHostLoader() {
  return 'export { householdSourceRegistrations } from "../../e2e/support/householdSourceHost.js";';
};
