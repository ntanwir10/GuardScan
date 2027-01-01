// Decides whether the opt-in API and compliance scanners run, and names the ones a scan left out.
import type { ScanEngineResult } from './scan-engine';

export interface OptionalCheckFlags {
  api?: boolean;
  compliance?: boolean;
}

const OPTIONAL_CHECKS = [
  {scanner: 'api', label: 'API checks (--api)'},
  {scanner: 'compliance', label: 'compliance hints (--compliance)'},
] as const;

/** Both are broad heuristics, so each runs only when a flag or the configuration asks for it. */
export function resolveOptionalChecks(
  options: OptionalCheckFlags, configuration?: OptionalCheckFlags
): {includeApi: boolean; includeCompliance: boolean} {
  return {
    includeApi: options.api === true || configuration?.api === true,
    includeCompliance: options.compliance === true || configuration?.compliance === true,
  };
}

/** One line for the summary, so a scan never looks like it covered a check that was off. */
export function optionalCheckLines(result: ScanEngineResult): string[] {
  const off = OPTIONAL_CHECKS.filter(({scanner}) => result.scannerResults.some(
    item => item.scanner === scanner && item.skipReason === 'disabled'
  ));
  return off.length > 0 ? [`Not run: ${off.map(check => check.label).join(', ')}`] : [];
}
