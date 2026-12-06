// Loads custom rules and runs them over a repository, including Semgrep patterns.
// Used by the scan command and the rules commands.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import * as yaml from 'js-yaml';
import { isWithinRoot, readInventoryText } from './package-inventory';

export interface Rule {
  id: string;
  name: string;
  description: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  category: string;
  languages?: string[];  // e.g., ['typescript', 'javascript']
  patterns?: RulePattern[];
  semgrep?: SemgrepPattern;
  autofix?: AutofixConfig;
  metadata?: {
    cwe?: string[];
    owasp?: string[];
    references?: string[];
  };
}

export interface RulePattern {
  type: 'regex' | 'ast';
  pattern: string;
  message?: string;
  exclude?: string[];  // Patterns to exclude
}

export interface SemgrepPattern {
  pattern?: string;
  patterns?: string[];  // Multiple patterns (AND logic)
  patternEither?: string[];  // Multiple patterns (OR logic)
  patternNot?: string[];  // Exclusion patterns
}

export interface AutofixConfig {
  type: 'replace' | 'insert-before' | 'insert-after' | 'remove';
  pattern?: string;  // What to replace
  replacement?: string;  // What to replace with
  message?: string;  // Description of the fix
}

export interface RuleViolation {
  ruleId: string;
  ruleName: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  category: string;
  file: string;
  line: number;
  column?: number;
  message: string;
  suggestion?: string;
  autofix?: {
    available: boolean;
    description: string;
    patch?: string;
  };
}

export interface RuleResult {
  totalViolations: number;
  violations: RuleViolation[];
  rulesSummary: {
    [ruleId: string]: {
      count: number;
      severity: string;
    };
  };
  severitySummary: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    info: number;
  };
  timestamp: string;
  errors?: RuleDiagnostic[];
}

export interface RuleDiagnostic {
  code: 'RULE_INPUT_UNREADABLE' | 'RULE_INVALID' | 'RULE_UNSUPPORTED' |
    'RULE_TIMEOUT' | 'RULE_LIMIT' | 'SEMGREP_UNAVAILABLE' | 'SEMGREP_TIMEOUT' | 'SEMGREP_FAILED' | 'SEMGREP_INVALID_OUTPUT';
  message: string;
}

export type CustomRuleMode = 'optional' | 'required';

export function resolveCustomRuleMode(
  options: {rules?: boolean; requireRules?: boolean},
  configuration?: {enabled: boolean; required: boolean}
): CustomRuleMode | undefined {
  if (options.requireRules === true) {
    if (options.rules === false) {throw new Error('--require-rules conflicts with --no-rules.');}
    return 'required';
  }
  if (options.rules === false) {return undefined;}
  if (configuration?.required === true) {return 'required';}
  return options.rules === true || configuration?.enabled === true ? 'optional' : undefined;
}

const SOURCE_LIMIT = 2 * 1024 * 1024;
const FINDING_LIMIT = 10_000;
const RUN_TIMEOUT_MS = 30_000;
const RULE_LIMIT = 256;
const SOURCE_EXTENSIONS: Record<string, string[]> = {
  typescript: ['ts', 'tsx', 'mts', 'cts'], javascript: ['js', 'jsx', 'mjs', 'cjs'], python: ['py'], java: ['java'],
  go: ['go'], rust: ['rs'], ruby: ['rb'], yaml: ['yml', 'yaml'], json: ['json'], kotlin: ['kt', 'kts'],
  csharp: ['cs'], php: ['php'], scala: ['scala'], swift: ['swift'], bash: ['sh', 'bash'], c: ['c', 'h'],
  cpp: ['cc', 'cpp', 'cxx', 'hpp', 'h'], html: ['html', 'htm'], terraform: ['tf'],
};
const DEFAULT_SEMGREP_LANGUAGES = ['javascript', 'typescript'];

export function ruleAppliesToFile(rule: Rule, file: string, semgrep = false): boolean {
  const languages = rule.languages ?? (semgrep ? DEFAULT_SEMGREP_LANGUAGES : []);
  const extension = path.extname(file).slice(1).toLowerCase();
  return languages.length === 0 || languages.some(language =>
    (semgrep && (language === 'generic' || language === 'regex')) ||
    (Object.prototype.hasOwnProperty.call(SOURCE_EXTENSIONS, language) ? SOURCE_EXTENSIONS[language].includes(extension) : language === extension)
  );
}

// The script is fixed. Repository rules enter the context only as plain data.
const regexScan = new Script(`
  (() => {
    const hits = [];
    const lines = text.split('\\n');
    for (const [index, pattern] of patterns.entries()) {
      const regex = new RegExp(pattern.pattern, 'gm');
      const exclusions = (pattern.exclude ?? []).map(source => new RegExp(source));
      for (const [lineIndex, line] of lines.entries()) {
        if (exclusions.some(exclusion => exclusion.test(line))) {continue;}
        regex.lastIndex = 0;
        const match = regex.exec(line);
        if (!match) {continue;}
        if (hits.length >= limit) {return {hits, truncated: true};}
        let patch;
        if (autofix) {
          switch (autofix.type) {
            case 'replace': patch = autofix.pattern && autofix.replacement
              ? line.replace(new RegExp(autofix.pattern), autofix.replacement) : line;
              break;
            case 'insert-before': patch = autofix.replacement ? autofix.replacement + '\\n' + line : line; break;
            case 'insert-after': patch = autofix.replacement ? line + '\\n' + autofix.replacement : line; break;
            case 'remove': patch = ''; break;
          }
        }
        hits.push({index, line: lineIndex + 1, column: match.index, patch});
      }
    }
    return {hits, truncated: false};
  })()
`);

interface RegexHit {
  index: number;
  line: number;
  column: number;
  patch?: string;
}

export class RuleEngine {
  private rules: Map<string, Rule> = new Map();
  private readonly RULES_DIR = '.guardscan/rules';
  private readonly BUILTIN_RULES_DIR = path.join(__dirname, '../../rules');

  constructor(includeBuiltins = true) {
    if (includeBuiltins) {this.loadBuiltinRules();}
  }

  /**
   * Load built-in rules
   */
  private loadBuiltinRules(): void {
    const builtinRules = this.getBuiltinRules();
    for (const rule of builtinRules) {
      this.rules.set(rule.id, rule);
    }
  }

  loadRepositoryRules(repoRoot: string, required = false): RuleDiagnostic[] {
    try {
      const root = fs.realpathSync(repoRoot);
      const dir = fs.realpathSync(path.join(root, this.RULES_DIR));
      if (isWithinRoot(root, dir)) {return this.loadCustomRules(dir);}
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return required ? [{code: 'RULE_INPUT_UNREADABLE', message: `No custom rules directory found at ${this.RULES_DIR}.`}] : [];
      }
    }
    return [{code: 'RULE_INPUT_UNREADABLE', message: 'Unable to read the repository custom rule directory.'}];
  }

  /**
   * Load custom rules from directory
   */
  loadCustomRules(rulesDir?: string): RuleDiagnostic[] {
    const dir = rulesDir ?? this.RULES_DIR;
    const diagnostics: RuleDiagnostic[] = [];
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter(file => /\.ya?ml$/.test(file)).sort();
    } catch (error) {
      return !rulesDir && (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [
        {code: 'RULE_INPUT_UNREADABLE', message: 'Unable to read the custom rule directory.'},
      ];
    }
    if (files.length > RULE_LIMIT) {
      return [{code: 'RULE_LIMIT', message: 'The custom rule directory contains too many rule files.'}];
    }
    const loadedIds = new Set<string>();
    for (const file of files) {
      const label = 'Custom rule file ' + JSON.stringify(file);
      let content: string;
      try {
        content = readInventoryText(path.join(dir, file), {maxBytes: 256 * 1024, noFollow: true});
      } catch {
        diagnostics.push({code: 'RULE_INPUT_UNREADABLE', message: label + ' could not be read.'});
        continue;
      }
      let data: unknown;
      try {
        data = yaml.load(content);
      } catch {
        diagnostics.push({code: 'RULE_INVALID', message: label + ' contains invalid YAML.'});
        continue;
      }
      const records = Array.isArray(data) ? data : [data];
      if (records.length > RULE_LIMIT || loadedIds.size + records.length > RULE_LIMIT) {
        diagnostics.push({code: 'RULE_LIMIT', message: 'The custom rule directory contains too many rules.'});
        break;
      }
      for (const [ruleIndex, candidate] of records.entries()) {
        const entry = label + ', rule ' + (ruleIndex + 1);
        const diagnostic = this.validateRule(candidate);
        if (diagnostic) {
          diagnostics.push({code: diagnostic, message: entry + ' has an invalid or unsupported definition.'});
        } else {
          const rule = candidate as Rule;
          if (loadedIds.has(rule.id)) {
            diagnostics.push({code: 'RULE_INVALID', message: entry + ' repeats an earlier rule ID.'});
            continue;
          }
          loadedIds.add(rule.id);
          this.rules.set(rule.id, rule);
        }
      }
    }
    return diagnostics;
  }

  /**
   * Validate rule structure
   */
  private validateRule(value: unknown): 'RULE_INVALID' | 'RULE_UNSUPPORTED' | undefined {
    if (!value || typeof value !== 'object') {return 'RULE_INVALID';}
    const rule = value as Partial<Rule>;
    const present = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0;
    if (!present(rule.id) || !present(rule.name) || !present(rule.category) ||
        !rule.severity || !['critical', 'high', 'medium', 'low', 'info'].includes(rule.severity)) {
      return 'RULE_INVALID';
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rule.id) ||
        (rule.description !== undefined && typeof rule.description !== 'string')) {return 'RULE_INVALID';}
    if (rule.languages !== undefined && !(Array.isArray(rule.languages) && rule.languages.every(present))) {
      return 'RULE_INVALID';
    }
    if ((!rule.patterns?.length && !rule.semgrep) ||
        (rule.patterns !== undefined && (!Array.isArray(rule.patterns) || rule.patterns.length > 64))) {
      return 'RULE_INVALID';
    }
    for (const pattern of rule.patterns ?? []) {
      if (!pattern || !present(pattern.pattern) ||
          (pattern.message !== undefined && typeof pattern.message !== 'string') ||
          (pattern.exclude !== undefined && !(Array.isArray(pattern.exclude) &&
            pattern.exclude.length <= 64 && pattern.exclude.every(present)))) {
        return 'RULE_INVALID';
      }
      if (pattern.type !== 'regex') {return 'RULE_UNSUPPORTED';}
      try {
        for (const source of [pattern.pattern, ...(pattern.exclude ?? [])]) {new RegExp(source);}
      } catch {return 'RULE_INVALID';}
    }
    if (rule.autofix !== undefined) {
      if (!rule.autofix || !['replace', 'insert-before', 'insert-after', 'remove'].includes(rule.autofix.type) ||
          [rule.autofix.pattern, rule.autofix.replacement, rule.autofix.message].some(
            entry => entry !== undefined && typeof entry !== 'string'
          )) {return 'RULE_INVALID';}
      try {if (rule.autofix.pattern) {new RegExp(rule.autofix.pattern);}}
      catch {return 'RULE_INVALID';}
    }
    if (rule.semgrep) {
      const {pattern, patterns, patternEither, patternNot} = rule.semgrep;
      if (Object.keys(rule.semgrep).some(key => !['pattern', 'patterns', 'patternEither', 'patternNot'].includes(key))) {
        return 'RULE_UNSUPPORTED';
      }
      if (typeof rule.semgrep !== 'object' ||
          (pattern !== undefined && !present(pattern)) ||
          [patterns, patternEither, patternNot].some(value => value !== undefined &&
            !(Array.isArray(value) && value.length <= 64 && value.every(present))) ||
          (!pattern && !patterns?.length && !patternEither?.length)) {return 'RULE_INVALID';}
    }
    return undefined;
  }

  /**
   * Run all enabled rules
   */
  async runRules(
    files: string[], ruleIds?: string[], options: {includeAutofix?: boolean; semgrepFixtures?: ReadonlySet<string>} = {}
  ): Promise<RuleResult> {
    const violations: RuleViolation[] = [];
    const errors: RuleDiagnostic[] = [];
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    if (ruleIds?.some(id => !this.rules.has(id))) {
      errors.push({code: 'RULE_INVALID', message: 'At least one requested rule ID is not loaded.'});
    }
    const rulesToRun = ruleIds
      ? Array.from(this.rules.values()).filter(r => ruleIds.includes(r.id))
      : Array.from(this.rules.values());

    // Run regex-based rules
    for (const rule of rulesToRun) {
      if (rule.patterns) {
        this.runRegexRule(rule, files, errors, violations, deadline, options.includeAutofix !== false);
        if (errors.some(error => error.code === 'RULE_LIMIT') || Date.now() >= deadline) {break;}
      }
    }

    // Run semgrep-based rules if available
    const semgrepRules = rulesToRun.filter(r => r.semgrep);
    if (semgrepRules.length > 0 && files.length > 0 && Date.now() < deadline) {
      if (violations.length >= FINDING_LIMIT) {
        if (files.some(file => semgrepRules.some(rule => ruleAppliesToFile(rule, file, true)))) {
          this.addError(errors, 'RULE_LIMIT', 'The finding limit prevented Semgrep rules from running.');
        }
      } else {
        this.runSemgrepRules(semgrepRules, files, errors, violations, deadline, options.semgrepFixtures);
      }
    }
    if (Date.now() >= deadline && !errors.some(error => error.code === 'RULE_TIMEOUT' || error.code === 'SEMGREP_TIMEOUT')) {
      errors.push({code: 'RULE_TIMEOUT', message: 'The rule scan exceeded its execution timeout.'});
    }

    // Build summary
    const result: RuleResult = {
      totalViolations: violations.length,
      violations,
      rulesSummary: this.buildRulesSummary(violations),
      severitySummary: this.buildSeveritySummary(violations),
      timestamp: new Date().toISOString(),
      ...(errors.length ? {errors} : {}),
    };

    return result;
  }

  /**
   * Run regex-based rule
   */
  private runRegexRule(
    rule: Rule, files: string[], errors: RuleDiagnostic[], violations: RuleViolation[], deadline: number, includeAutofix: boolean
  ): void {
    const autofix = includeAutofix ? rule.autofix : undefined;
    for (const file of files) {
      if (Date.now() >= deadline) {return;}
      if (!ruleAppliesToFile(rule, file)) {continue;}
      let text: string;
      try {
        text = readInventoryText(file, {maxBytes: SOURCE_LIMIT, noFollow: true});
      } catch {
        this.addError(errors, 'RULE_INPUT_UNREADABLE', 'At least one applicable source file could not be read within the rule scan limit.');
        continue;
      }
      if (text.includes('\0')) {continue;}
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {return;}
      let result: {hits: RegexHit[]; truncated: boolean};
      try {
        result = regexScan.runInNewContext({text, patterns: rule.patterns, autofix, limit: FINDING_LIMIT - violations.length}, {
          timeout: Math.max(1, Math.min(remainingMs, 250)),
          contextCodeGeneration: {strings: false, wasm: false},
        }) as typeof result;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
          this.addError(errors, 'RULE_TIMEOUT', 'At least one regex rule exceeded its execution timeout.');
        } else {
          this.addError(errors, 'RULE_INVALID', 'At least one regex rule could not be evaluated.');
        }
        continue;
      }
      for (const hit of result.hits) {
        violations.push({
          ruleId: rule.id, ruleName: rule.name, severity: rule.severity, category: rule.category,
          file, line: hit.line, column: hit.column,
          message: rule.patterns?.[hit.index].message || rule.description || rule.name,
          suggestion: this.generateSuggestion(rule),
          autofix: autofix ? {available: true, description: autofix.message || 'Auto-fix available', patch: hit.patch} : undefined,
        });
      }
      if (result.truncated) {
        this.addError(errors, 'RULE_LIMIT', 'The rule scan exceeded its finding limit.');
        return;
      }
    }
  }

  private addError(errors: RuleDiagnostic[], code: RuleDiagnostic['code'], message: string): void {
    if (!errors.some(error => error.code === code)) {errors.push({code, message});}
  }

  private runSemgrepRules(
    rules: Rule[], files: string[], errors: RuleDiagnostic[], violations: RuleViolation[], deadline: number,
    fixtures?: ReadonlySet<string>
  ): void {
    const targets = new Set<string>();
    for (const file of files) {
      if (Date.now() >= deadline) {return;}
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > SOURCE_LIMIT) {throw new Error('invalid input');}
        fs.accessSync(file, fs.constants.R_OK);
        targets.add(path.resolve(file));
      } catch {
        this.addError(errors, 'RULE_INPUT_UNREADABLE', 'At least one Semgrep input could not be read within the rule scan limit.');
      }
    }
    if (targets.size === 0) {return;}

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-semgrep-'));
    const configPath = path.join(tempDir, 'rules.yml');
    let output: string;
    try {
      fs.writeFileSync(configPath, yaml.dump({rules: rules.map(rule => this.convertToSemgrepConfig(rule))}), {mode: 0o600});
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^SEMGREP_|^OTEL_/i.test(name)));
      env.SEMGREP_LOG_FILE = path.join(tempDir, 'semgrep.log');
      env.SEMGREP_SETTINGS_FILE = path.join(tempDir, 'settings.yml');
      output = execFileSync('semgrep', [
        'scan', '--config', configPath, '--json', '--metrics=off', '--disable-version-check',
        '--no-rewrite-rule-ids', '--max-target-bytes', String(SOURCE_LIMIT), '--', ...targets,
      ], {
        encoding: 'utf-8', env, timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 10 * 1024 * 1024,
      });
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {stdout?: string};
      if (failure.code === 'ENOENT') {
        this.addError(errors, 'SEMGREP_UNAVAILABLE', 'Semgrep is unavailable.');
        return;
      }
      if (failure.code === 'ETIMEDOUT') {
        this.addError(errors, 'SEMGREP_TIMEOUT', 'Semgrep exceeded its execution timeout.');
        return;
      }
      this.addError(errors, 'SEMGREP_FAILED', 'Semgrep did not complete successfully.');
      if (typeof failure.stdout !== 'string' || !failure.stdout.trim()) {return;}
      output = failure.stdout;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    try {
      const results = JSON.parse(output);
      if (!Array.isArray(results?.results) || (results.errors !== undefined && !Array.isArray(results.errors))) {
        throw new Error('invalid Semgrep output');
      }
      if (results.errors?.length) {this.addError(errors, 'SEMGREP_FAILED', 'Semgrep reported incomplete coverage.');}
      if (fixtures?.size) {
        const scanned = new Set<string>(Array.isArray(results.paths?.scanned)
          ? results.paths.scanned.filter((file: unknown): file is string => typeof file === 'string').map((file: string) => path.resolve(file))
          : []);
        if ([...fixtures].some(file => !scanned.has(path.resolve(file)))) {
          this.addError(errors, 'SEMGREP_FAILED', 'Semgrep did not report scanning all annotated fixtures.');
        }
      }
      const rulesById = new Map(rules.map(rule => [rule.id, rule]));
      for (const result of results.results) {
        if (violations.length >= FINDING_LIMIT) {
          this.addError(errors, 'RULE_LIMIT', 'The rule scan exceeded its finding limit.');
          break;
        }
        const rule = rulesById.get(result?.check_id);
        const file = typeof result?.path === 'string' ? path.resolve(result.path) : '';
        const line = result?.start?.line;
        if (!rule || !targets.has(file) || !Number.isSafeInteger(line) || line < 1) {
          this.addError(errors, 'SEMGREP_INVALID_OUTPUT', 'Semgrep returned malformed results.');
          continue;
        }
        violations.push({
          ruleId: rule.id, ruleName: rule.name, severity: rule.severity, category: rule.category,
          file, line, column: Number.isSafeInteger(result.start.col) ? result.start.col : undefined,
          message: rule.description || rule.name,
          suggestion: this.generateSuggestion(rule, false),
        });
      }
    } catch {
      this.addError(errors, 'SEMGREP_INVALID_OUTPUT', 'Semgrep returned malformed results.');
    }
  }

  /**
   * Convert rule to semgrep config format
   */
  private convertToSemgrepConfig(rule: Rule): Record<string, any> {
    const semgrepRule: Record<string, any> = {
      id: rule.id,
      message: rule.description || rule.name,
      severity: rule.severity === 'critical' || rule.severity === 'high' ? 'ERROR' : rule.severity === 'medium' ? 'WARNING' : 'INFO',
      languages: rule.languages ?? DEFAULT_SEMGREP_LANGUAGES,
    };

    const clauses = [
      ...(rule.semgrep?.pattern ? [{pattern: rule.semgrep.pattern}] : []),
      ...(rule.semgrep?.patterns ?? []).map(pattern => ({pattern})),
      ...(rule.semgrep?.patternEither?.length ? [{'pattern-either': rule.semgrep.patternEither.map(pattern => ({pattern}))}] : []),
      ...(rule.semgrep?.patternNot ?? []).map(pattern => ({'pattern-not': pattern})),
    ];
    if (clauses.length === 1) {Object.assign(semgrepRule, clauses[0]);}
    else {semgrepRule.patterns = clauses;}
    // The fix writer accepts whole lines, whereas Semgrep replacements describe match ranges.

    return semgrepRule;
  }

  /**
   * Generate suggestion from rule
   */
  private generateSuggestion(rule: Rule, includeAutofix = true): string {
    if (rule.autofix?.message) {return rule.autofix.message;}
    if (includeAutofix && rule.autofix) {return 'Apply auto-fix to resolve this issue';}

    // Generate generic suggestion based on category
    const suggestions: { [key: string]: string } = {
      'security': 'Review and fix this security vulnerability',
      'performance': 'Optimize this code for better performance',
      'maintainability': 'Refactor this code for better maintainability',
      'style': 'Update code style to match conventions',
      'best-practices': 'Follow best practices for this pattern',
    };

    const category = rule.category.toLowerCase();
    return Object.prototype.hasOwnProperty.call(suggestions, category) ? suggestions[category] : 'Review and fix this issue';
  }

  /**
   * Apply autofix to violations
   */
  async applyAutofixes(violations: RuleViolation[]): Promise<number> {
    let fixedCount = 0;
    const filePatches = new Map<string, Map<number, string>>();

    // Group violations by file and line
    for (const violation of violations) {
      if (!violation.autofix?.available || !violation.autofix.patch) {
        continue;
      }

      if (!filePatches.has(violation.file)) {
        filePatches.set(violation.file, new Map());
      }

      filePatches.get(violation.file)!.set(violation.line, violation.autofix.patch);
    }

    // Apply patches to files
    for (const [file, patches] of filePatches.entries()) {
      try {
        const content = fs.readFileSync(file, 'utf-8');
        const lines = content.split('\n');

        // Apply patches in reverse order to maintain line numbers
        const sortedLines = Array.from(patches.keys()).sort((a, b) => b - a);

        for (const lineNum of sortedLines) {
          const patch = patches.get(lineNum)!;
          lines[lineNum - 1] = patch;
          fixedCount++;
        }

        fs.writeFileSync(file, lines.join('\n'));
      } catch (error) {
        console.error(`Failed to apply autofix to ${file}:`, error);
      }
    }

    return fixedCount;
  }

  /**
   * Build rules summary
   */
  private buildRulesSummary(violations: RuleViolation[]): { [ruleId: string]: { count: number; severity: string } } {
    const summary: { [ruleId: string]: { count: number; severity: string } } = {};

    for (const violation of violations) {
      if (!Object.prototype.hasOwnProperty.call(summary, violation.ruleId)) {
        summary[violation.ruleId] = {
          count: 0,
          severity: violation.severity,
        };
      }
      summary[violation.ruleId].count++;
    }

    return summary;
  }

  /**
   * Build severity summary
   */
  private buildSeveritySummary(violations: RuleViolation[]): {
    critical: number;
    high: number;
    medium: number;
    low: number;
    info: number;
  } {
    const summary = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
    };

    for (const violation of violations) {
      summary[violation.severity]++;
    }

    return summary;
  }

  /**
   * Export rule to file
   */
  exportRule(rule: Rule, filePath: string): void {
    const yaml_content = yaml.dump(rule);
    fs.writeFileSync(filePath, yaml_content);
  }

  /**
   * Get all loaded rules
   */
  getRules(): Rule[] {
    return Array.from(this.rules.values());
  }

  /** Hash effective matcher and finding fields in a stable order. */
  ruleSetVersion(): string {
    const rules = this.getRules().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return createHash('sha256').update(JSON.stringify([
      rules.map(rule => [
        rule.id, rule.name, rule.description, rule.severity, rule.category, rule.languages,
        rule.patterns?.map(pattern => [pattern.type, pattern.pattern, pattern.message, pattern.exclude]),
        rule.semgrep && [rule.semgrep.pattern, rule.semgrep.patterns, rule.semgrep.patternEither, rule.semgrep.patternNot],
      ]),
    ])).digest('hex');
  }

  /**
   * Get rule by ID
   */
  getRule(id: string): Rule | undefined {
    return this.rules.get(id);
  }

  /**
   * Get built-in rules library
   */
  private getBuiltinRules(): Rule[] {
    return [
      // Security Rules
      {
        id: 'no-hardcoded-secrets',
        name: 'No Hardcoded Secrets',
        description: 'Detects hardcoded passwords, API keys, and tokens',
        severity: 'critical',
        category: 'security',
        languages: ['typescript', 'javascript', 'python', 'java'],
        patterns: [{
          type: 'regex',
          pattern: '(password|passwd|pwd|secret|api[_-]?key|apikey|token|auth[_-]?token)\\s*[=:]\\s*[\'"][^\'"]{8,}[\'"]',
          message: 'Hardcoded secret detected',
        }],
        autofix: {
          type: 'replace',
          pattern: '[\'"][^\'"]+[\'"]',
          replacement: 'process.env.API_KEY',
          message: 'Replace with environment variable',
        },
        metadata: {
          cwe: ['CWE-798'],
          owasp: ['A02:2021'],
          references: ['https://owasp.org/Top10/A02_2021-Cryptographic_Failures/'],
        },
      },
      {
        id: 'sql-injection',
        name: 'SQL Injection Vulnerability',
        description: 'Detects potential SQL injection vulnerabilities',
        severity: 'critical',
        category: 'security',
        languages: ['typescript', 'javascript', 'python', 'java'],
        patterns: [{
          type: 'regex',
          pattern: '(query|execute)\\s*\\([^)]*\\+[^)]*\\)',
          message: 'Potential SQL injection - use parameterized queries',
        }],
        metadata: {
          cwe: ['CWE-89'],
          owasp: ['A03:2021'],
        },
      },
      {
        id: 'xss-vulnerability',
        name: 'XSS Vulnerability',
        description: 'Detects potential cross-site scripting vulnerabilities',
        severity: 'high',
        category: 'security',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: 'innerHTML\\s*=|dangerouslySetInnerHTML',
          message: 'Potential XSS vulnerability - sanitize HTML content',
        }],
        metadata: {
          cwe: ['CWE-79'],
          owasp: ['A03:2021'],
        },
      },
      {
        id: 'eval-usage',
        name: 'Dangerous eval() Usage',
        description: 'Detects usage of eval() which can lead to code injection',
        severity: 'high',
        category: 'security',
        languages: ['typescript', 'javascript', 'python'],
        patterns: [{
          type: 'regex',
          pattern: '\\beval\\s*\\(',
          message: 'Avoid eval() - use safer alternatives',
        }],
        metadata: {
          cwe: ['CWE-95'],
        },
      },

      // Performance Rules
      {
        id: 'no-sync-fs',
        name: 'No Synchronous File Operations',
        description: 'Avoid synchronous file system operations in async contexts',
        severity: 'medium',
        category: 'performance',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: 'fs\\.(readFileSync|writeFileSync|existsSync|readdirSync)',
          message: 'Use async file operations for better performance',
        }],
        autofix: {
          type: 'replace',
          pattern: 'Sync',
          replacement: '',
          message: 'Convert to async operation',
        },
      },
      {
        id: 'no-console-log',
        name: 'No Console Logs in Production',
        description: 'Remove console.log statements before production',
        severity: 'low',
        category: 'best-practices',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: 'console\\.(log|debug|info)\\(',
          message: 'Remove console statements or use proper logging',
          exclude: ['\\.test\\.', '\\.spec\\.'],
        }],
        autofix: {
          type: 'remove',
          message: 'Remove console statement',
        },
      },

      // Code Quality Rules
      {
        id: 'no-var',
        name: 'Use const/let instead of var',
        description: 'var has function scope issues - use const or let',
        severity: 'medium',
        category: 'best-practices',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: '\\bvar\\s+',
          message: 'Use const or let instead of var',
        }],
        autofix: {
          type: 'replace',
          pattern: '\\bvar\\s+',
          replacement: 'const ',
          message: 'Replace var with const',
        },
      },
      {
        id: 'no-any',
        name: 'Avoid TypeScript any type',
        description: 'Using any defeats the purpose of TypeScript',
        severity: 'medium',
        category: 'best-practices',
        languages: ['typescript'],
        patterns: [{
          type: 'regex',
          pattern: ':\\s*any\\b',
          message: 'Use specific type instead of any',
        }],
      },
      {
        id: 'no-todo-comments',
        name: 'No TODO Comments',
        description: 'TODO comments should be tracked as issues',
        severity: 'info',
        category: 'maintainability',
        patterns: [{
          type: 'regex',
          pattern: '//\\s*TODO:',
          message: 'Create an issue instead of TODO comment',
        }],
      },

      // Error Handling Rules
      {
        id: 'no-empty-catch',
        name: 'No Empty Catch Blocks',
        description: 'Catch blocks should handle or log errors',
        severity: 'medium',
        category: 'best-practices',
        languages: ['typescript', 'javascript', 'python', 'java'],
        patterns: [{
          type: 'regex',
          pattern: 'catch\\s*\\([^)]*\\)\\s*\\{\\s*\\}',
          message: 'Empty catch block - handle or log the error',
        }],
      },
      {
        id: 'no-promise-without-catch',
        name: 'Promises should have catch handlers',
        description: 'Unhandled promise rejections can crash the application',
        severity: 'high',
        category: 'best-practices',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: '\\.then\\([^)]+\\)(?!.*\\.catch)',
          message: 'Add .catch() handler to promise chain',
        }],
      },

      // Cryptography Rules
      {
        id: 'weak-crypto',
        name: 'Weak Cryptographic Algorithm',
        description: 'MD5 and SHA1 are cryptographically broken',
        severity: 'high',
        category: 'security',
        patterns: [{
          type: 'regex',
          pattern: '\\b(md5|sha1)\\b',
          message: 'Use SHA-256 or stronger cryptographic hash',
        }],
        metadata: {
          cwe: ['CWE-327'],
        },
      },
      {
        id: 'weak-random',
        name: 'Weak Random Number Generation',
        description: 'Math.random() is not cryptographically secure',
        severity: 'medium',
        category: 'security',
        languages: ['typescript', 'javascript'],
        patterns: [{
          type: 'regex',
          pattern: 'Math\\.random\\(\\)',
          message: 'Use crypto.randomBytes() for security-sensitive operations',
        }],
        autofix: {
          type: 'replace',
          pattern: 'Math\\.random\\(\\)',
          replacement: 'crypto.randomBytes(4).readUInt32LE() / 0xffffffff',
          message: 'Replace with crypto.randomBytes()',
        },
      },

      // Additional Rules
      {
        id: 'no-deprecated-apis',
        name: 'No Deprecated APIs',
        description: 'Avoid using deprecated APIs',
        severity: 'medium',
        category: 'maintainability',
        patterns: [{
          type: 'regex',
          pattern: '@deprecated',
          message: 'This API is deprecated - check documentation for alternative',
        }],
      },
      {
        id: 'no-magic-numbers',
        name: 'No Magic Numbers',
        description: 'Use named constants instead of magic numbers',
        severity: 'low',
        category: 'maintainability',
        patterns: [{
          type: 'regex',
          pattern: '\\b([0-9]{4,}|[0-9]+\\.[0-9]{2,})\\b',
          message: 'Extract magic number to named constant',
          exclude: ['0', '1', '100', '1000'],
        }],
      },
    ];
  }
}

export const ruleEngine = new RuleEngine();
