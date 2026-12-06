#!/usr/bin/env node
// Lint ratchet: fails if any file has more ESLint errors or warnings than eslint-baseline.json.
// Run by `lint:ratchet`; `--write-baseline` updates the baseline.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { evaluateBaseline, parseEslintReport } = require('./eslint-ratchet-lib');
const {resolveToolInvocation} = require('./process-invocation');

const BASELINE_FILE = path.join(__dirname, 'eslint-baseline.json');
const invocation = resolveToolInvocation(
  'npx',
  ['--no-install', 'eslint', 'src', '--ext', '.ts', '--format', 'json']
);
const result = spawnSync(
  invocation.command,
  invocation.args,
  {
    cwd: process.cwd(),
    encoding: 'utf-8',
    maxBuffer: 50 * 1024 * 1024,
  }
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

let report;
try {
  report = parseEslintReport(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const current = Object.fromEntries(
  report
    .map(file => [
      path.relative(process.cwd(), file.filePath).split(path.sep).join('/'),
      { errors: file.errorCount || 0, warnings: file.warningCount || 0 },
    ])
    .filter(([, counts]) => counts.errors > 0 || counts.warnings > 0)
    .sort(([left], [right]) => left.localeCompare(right))
);

if (process.argv.includes('--write-baseline')) {
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(current, null, 2)}\n`, 'utf-8');
  console.log(`Wrote per-file ESLint baseline to ${path.relative(process.cwd(), BASELINE_FILE)}.`);
  process.exit(0);
}

if (!fs.existsSync(BASELINE_FILE)) {
  console.error('ESLint baseline is missing. Run npm run lint:ratchet:update after reviewing all violations.');
  process.exit(1);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8'));
const {regressions, improvements} = evaluateBaseline(current, baseline, fs.existsSync);

if (improvements.length > 0) {
  console.log('ESLint improved in:');
  improvements.forEach(message => console.log(`  ${message}`));
  console.log('Review the improvements, then lower the baseline with npm run lint:ratchet:update.');
}

if (regressions.length > 0) {
  console.error('Per-file ESLint ratchet failed:');
  regressions.forEach(message => console.error(`  ${message}`));
  process.exit(1);
}

const totals = Object.values(current).reduce(
  (sum, counts) => ({
    errors: sum.errors + counts.errors,
    warnings: sum.warnings + counts.warnings,
  }),
  { errors: 0, warnings: 0 }
);
console.log(`Per-file ESLint ratchet passed (${totals.errors} errors, ${totals.warnings} warnings).`);
