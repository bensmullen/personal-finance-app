import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// This identifies a direct invocation only. Source trust is checked separately.
export function isCliEntrypoint(moduleUrl) {
  const script = process.argv[1];
  // In eval/print mode argv[1] is user data and can itself name this module.
  if (!script || process.execArgv.some((arg) => /^(?:-[ep]|-pe|--(?:eval|print))(?:=|$)/.test(arg))) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(script);
  } catch {
    return false;
  }
}
