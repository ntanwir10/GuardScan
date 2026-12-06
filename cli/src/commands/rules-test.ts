// Implements `guardscan rules test`: runs custom rule fixtures and reports whether each rule matches as expected.
/* eslint-disable no-console -- Fixture results are the command output. */
import * as fs from 'fs';
import * as path from 'path';
import { readInventoryText } from '../core/package-inventory';
import { RuleEngine, ruleAppliesToFile } from '../core/rule-engine';
import { MAX_SECRET_FILE_BYTES, secretsDetector } from '../core/secrets-detector';

const ANNOTATION = /^\s*(?:\/\/|#|--|\/\*|<!--)\s*guardscan:\s*(expect|ok)\s+([A-Za-z0-9][A-Za-z0-9._-]{0,127})\s*(?:\*\/|-->)?\s*$/;
const ANNOTATION_PREFIX = /^\s*(?:\/\/|#|--|\/\*|<!--)\s*guardscan:\s*(?:expect|ok)\b/;

export async function rulesTestCommand(directory: string, options: {customRules?: string}): Promise<void> {
  const engine = new RuleEngine(false);
  const diagnostics = options.customRules === undefined
    ? engine.loadRepositoryRules(process.cwd(), true)
    : engine.loadCustomRules(options.customRules);
  const configured = new Map(engine.getRules().map(rule => [rule.id, rule]));
  let incomplete = diagnostics.length > 0;
  for (const issue of diagnostics) {console.error(issue.code + ': ' + issue.message);}
  let root: string;
  try {root = fs.realpathSync(directory);}
  catch {
    console.error('Unable to resolve the rule fixture directory.');
    process.exitCode = 2;
    return;
  }
  let excludedDirectories = false;
  const files = await secretsDetector.discoverFiles(root, () => {incomplete = true;}, undefined, () => {excludedDirectories = true;});
  if (excludedDirectories) {
    incomplete = true;
    console.error('Rule fixture directory contains excluded subdirectories.');
  }
  const fixtures = new Map<string, Map<number, 'expect' | 'ok'>>();
  const annotationLines = new Map<string, Set<number>>();
  const semgrepFixtures = new Set<string>();
  const sources: string[] = [];
  for (const file of files) {
    let text: string;
    try {text = readInventoryText(file, {maxBytes: MAX_SECRET_FILE_BYTES, noFollow: true});}
    catch {incomplete = true; continue;}
    if (text.includes('\0')) {continue;}
    sources.push(file);
    const lines = text.split('\n');
    const pending = new Map<string, 'expect' | 'ok'>();
    const markers = new Set<number>();
    for (const [index, line] of lines.entries()) {
      const match = ANNOTATION.exec(line);
      if (match || ANNOTATION_PREFIX.test(line)) {
        markers.add(index + 1);
        const id = match?.[2];
        const rule = id && configured.get(id);
        if (!id || !rule || pending.has(id)) {
          incomplete = true;
          console.error(`Invalid expectation at ${JSON.stringify(path.relative(root, file))}:${index + 1}`);
        } else if (!(rule.patterns?.length && ruleAppliesToFile(rule, file)) &&
            !(rule.semgrep && ruleAppliesToFile(rule, file, true))) {
          incomplete = true;
          console.error(`Rule ${id} does not apply to ${JSON.stringify(path.relative(root, file))}:${index + 1}`);
        } else {
          pending.set(id, match?.[1] === 'expect' ? 'expect' : 'ok');
          if (rule.semgrep && (!rule.patterns?.length || !ruleAppliesToFile(rule, file))) {semgrepFixtures.add(file);}
        }
        continue;
      }
      if (!line.trim() && pending.size > 0) {
        incomplete = true;
        console.error(`Fixture annotations need a source line at ${JSON.stringify(path.relative(root, file))}:${index + 1}`);
      } else {
        for (const [ruleId, type] of pending) {
          const key = JSON.stringify([file, ruleId]);
          const expectations = fixtures.get(key) ?? new Map<number, 'expect' | 'ok'>();
          expectations.set(index + 1, type);
          fixtures.set(key, expectations);
        }
      }
      pending.clear();
    }
    if (pending.size > 0) {
      incomplete = true;
      console.error(`Fixture annotations need a source line at ${JSON.stringify(path.relative(root, file))}:${lines.length}`);
    }
    if (markers.size > 0) {annotationLines.set(file, markers);}
  }
  if (fixtures.size === 0) {
    console.error('No valid custom rule fixture annotations found.');
    incomplete = true;
  }
  const actual = new Map<string, Set<number>>();
  if (sources.length && configured.size) {
    const result = await engine.runRules(sources, undefined, {includeAutofix: false, semgrepFixtures});
    for (const issue of result.errors ?? []) {console.error(issue.code + ': ' + issue.message);}
    incomplete ||= Boolean(result.errors?.length);
    for (const finding of result.violations) {
      const file = path.resolve(finding.file);
      if (annotationLines.get(file)?.has(finding.line)) {continue;}
      const key = JSON.stringify([file, finding.ruleId]);
      const lines = actual.get(key) ?? new Set<number>();
      lines.add(finding.line);
      actual.set(key, lines);
    }
  }
  let mismatches = 0;
  for (const key of new Set([...fixtures.keys(), ...actual.keys()])) {
    const expected = fixtures.get(key) ?? new Map<number, 'expect' | 'ok'>();
    const found = actual.get(key) ?? new Set<number>();
    const [file, ruleId] = JSON.parse(key) as [string, string];
    const location = JSON.stringify(path.relative(root, file));
    for (const [line, kind] of expected) {
      if (kind === 'expect' && !found.has(line)) {
        console.error(`Missed ${ruleId} at ${location}:${line}`);
        mismatches++;
      }
    }
    for (const line of found) {
      if (expected.get(line) !== 'expect') {
        console.error(`Unexpected ${ruleId} at ${location}:${line}`);
        mismatches++;
      }
    }
  }
  if (incomplete || mismatches > 0) {
    console.error(incomplete ? 'Custom rule fixture coverage is incomplete.' : 'Custom rule fixture expectations failed.');
    process.exitCode = incomplete ? 2 : 1;
  } else {
    console.log('Custom rule fixture expectations passed.');
  }
}
