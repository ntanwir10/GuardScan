/**
 * JavaScript / TypeScript source analysis on the TypeScript compiler AST.
 *
 * Syntactic only: `createSourceFile` with no Program or type checker, so the
 * cost stays linear in file size on hostile input. Errors lean towards missed
 * findings (any same-named reference counts as a use).
 */
import type * as TS from 'typescript';
import * as fs from 'fs';
import * as path from 'path';
import type { SourceAnalysis, FnInfo, ClassInfo } from './source-analysis';
import { isWithinRoot, readInventoryText } from './package-inventory';

let tsModule: typeof TS | null = null;

function getTs(): typeof TS {
  if (!tsModule) {
    // Lazy: typescript is large and only needed when a JS/TS file is scanned.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    tsModule = require('typescript') as typeof TS;
  }
  return tsModule;
}

const SAFE_NUMBERS = new Set(['0', '1', '100', '1000']);

interface LexedJs {
  comments: string;
  noComments: string;
  /** Comments, JSX text and string, template and regex interiors blanked; delimiters and `${…}` expressions kept. */
  code: string;
  /** The scanner hit an unterminated string, template, regex or comment, so the views may be misaligned with the source. */
  lexError: boolean;
}

/**
 * True when a `/` after a token of this kind starts a regex literal rather than a division: after an operator,
 * punctuation other than a closing bracket, a reserved word such as `return`, or at the start of the file.
 * (After `}` and `>` the reading is ambiguous; lexJs fails open there instead.)
 */
function regexAllowedAfter(K: typeof TS.SyntaxKind, kind: TS.SyntaxKind | undefined): boolean {
  if (kind === undefined) {return true;}
  switch (kind) {
  case K.Identifier: case K.PrivateIdentifier: case K.NumericLiteral: case K.BigIntLiteral: case K.StringLiteral:
  case K.NoSubstitutionTemplateLiteral: case K.TemplateTail: case K.RegularExpressionLiteral:
  case K.CloseParenToken: case K.CloseBracketToken: case K.CloseBraceToken: case K.PlusPlusToken: case K.MinusMinusToken:
  case K.ThisKeyword: case K.SuperKeyword: case K.NullKeyword: case K.TrueKeyword: case K.FalseKeyword:
    return false;
  default:
    // Contextual keywords (`type`, `get`, …) are usually identifiers (`await`/`of`/`yield` fail open in lexJs). The public typings do not export the
    // compiler's FirstContextualKeyword..LastContextualKeyword bounds; AbstractKeyword..OfKeyword covers that range.
    return !(kind >= K.AbstractKeyword && kind <= K.OfKeyword);
  }
}

/**
 * Split source into comment text and comment-free text with the TypeScript scanner. Regex literal starts come from
 * the parser when `regexStarts` is given, and from the previous significant token otherwise.
 */
function lexJs(
  ts: typeof TS, content: string, jsx: boolean, regexStarts: Set<number> | undefined, jsxRanges: Map<number, number>,
  codeOnly = false
): LexedJs {
  let lexError = false;
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    jsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    content,
    () => {lexError = true;}
  );
  const K = ts.SyntaxKind;
  const comments: string[] = [];
  const noComments: string[] = [];
  const code: string[] = [];
  const blank = (t: string) => t.replace(/[^\r\n]/g, ' ');
  // Keep `open` leading and `close` trailing delimiter characters, blank the interior.
  const literal = (t: string, open: number, close: number) =>
    t.length < open + close ? t : t.slice(0, open) + blank(t.slice(open, t.length - close)) + t.slice(t.length - close);
  const templateDepth: number[] = [];
  let previous: TS.SyntaxKind | undefined;
  let beforePrevious: TS.SyntaxKind | undefined;
  let lineBreak = false;
  const controlParens: boolean[] = [];

  for (;;) {
    const start = scanner.getTextPos();
    const jsxEnd = jsxRanges.get(start);
    if (jsxEnd !== undefined) {
      const text = content.slice(start, jsxEnd);
      if (!codeOnly) {
        noComments.push(text);
        comments.push(blank(text));
      }
      code.push(blank(text));
      scanner.setTextPos(jsxEnd);
      continue;
    }
    let kind = scanner.scan();
    if (kind === K.EndOfFileToken) {break;}
    // After `}` (object literal or block end) or `>` (`fn<T> / x` or `n > /re/`) a `/` may divide or start a regex,
    // which only the parser can tell; a wrong guess could turn `/[//]/` into a comment that hides code, so report the
    // file as unlexable (raw fallback).
    // The same holds after `await`, `of` and `yield`, which start an expression (`await /re/`) or are identifiers
    // (`let of = 2; of / x`), and on a new line after `break label`/`continue label`, which a newline ends.
    if (!regexStarts && (previous === K.CloseBraceToken || previous === K.GreaterThanToken ||
        previous === K.AwaitKeyword || previous === K.OfKeyword || previous === K.YieldKeyword ||
        (lineBreak && previous === K.Identifier &&
          (beforePrevious === K.BreakKeyword || beforePrevious === K.ContinueKeyword))) &&
        (kind === K.SlashToken || kind === K.SlashEqualsToken)) {
      lexError = true;
    }
    const regexStart = regexStarts ? regexStarts.has(scanner.getTokenStart()) : regexAllowedAfter(K, previous);
    if ((kind === K.SlashToken || kind === K.SlashEqualsToken) && regexStart) {
      kind = scanner.reScanSlashToken();
    } else if (kind === K.CloseBraceToken && templateDepth.length > 0 && templateDepth[templateDepth.length - 1] === 0) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === K.TemplateTail) {
        templateDepth.pop();
      }
    } else if (kind === K.TemplateHead) {
      templateDepth.push(0);
    } else if (kind === K.OpenBraceToken && templateDepth.length > 0) {
      templateDepth[templateDepth.length - 1]++;
    } else if (kind === K.CloseBraceToken && templateDepth.length > 0) {
      templateDepth[templateDepth.length - 1]--;
    }
    const text = scanner.getTokenText();
    if (kind === K.NewLineTrivia || (kind === K.MultiLineCommentTrivia && text.includes('\n'))) {
      lineBreak = true;
    } else if (kind !== K.WhitespaceTrivia && kind !== K.SingleLineCommentTrivia && kind !== K.ShebangTrivia &&
        kind !== K.MultiLineCommentTrivia) {
      // After an operand on the same line, `!` is TypeScript's non-null assertion (`size! / 2`, `size ! / 2`), which
      // ends the operand; after a line break it may start a new statement, where it is the prefix operator.
      const nonNull = kind === K.ExclamationToken && !lineBreak && !regexAllowedAfter(K, previous);
      // A keyword right after `.` or `?.` is a property name (`obj.default / 2`): an operand, like an identifier.
      // `as const` names a type, so `1 as const / x` divides like after an identifier.
      const property = ((previous === K.DotToken || previous === K.QuestionDotToken) &&
        kind >= K.FirstKeyword && kind <= K.LastKeyword) || (previous === K.AsKeyword && kind === K.ConstKeyword);
      // The `)` closing `if (…)`, `while (…)`, `for (…)`, `for await (…)` or `with (…)` ends a condition, so a regex may
      // follow it.
      if (kind === K.OpenParenToken) {
        controlParens.push(previous === K.IfKeyword || previous === K.WhileKeyword || previous === K.ForKeyword ||
          previous === K.WithKeyword || (previous === K.AwaitKeyword && beforePrevious === K.ForKeyword));
      }
      const controlClose = kind === K.CloseParenToken && controlParens.pop() === true;
      beforePrevious = previous;
      previous = nonNull ? K.CloseParenToken : property ? K.Identifier : controlClose ? K.SemicolonToken : kind;
      lineBreak = false;
    }
    if (kind === K.SingleLineCommentTrivia || kind === K.MultiLineCommentTrivia || kind === K.ShebangTrivia) {
      if (!codeOnly) {
        comments.push(text);
        noComments.push(blank(text));
      }
      code.push(blank(text));
    } else {
      if (!codeOnly) {
        comments.push(blank(text));
        noComments.push(text);
      }
      if (kind === K.StringLiteral || kind === K.NoSubstitutionTemplateLiteral || kind === K.TemplateTail) {
        code.push(literal(text, 1, 1));
      } else if (kind === K.TemplateHead || kind === K.TemplateMiddle) {
        code.push(literal(text, 1, 2));
      } else if (kind === K.RegularExpressionLiteral) {
        code.push(literal(text, 1, text.length - text.lastIndexOf('/')));
      } else {
        code.push(text);
      }
    }
  }
  return { comments: comments.join(''), noComments: noComments.join(''), code: code.join(''), lexError };
}

interface FnRec extends FnInfo {
  node: TS.Node;
  listed: boolean;
}

interface ClassRec {
  info: ClassInfo;
  fields: Set<string>;
}

/** Resolve options for runtime cycle analysis once per directory. */
export function cycleVerbatimMode(root: string): (file: string) => boolean {
  const modes = new Map<string, boolean>();
  const canonicalRoot = fs.realpathSync(root);
  const inRoot = (file: string): string | undefined => {
    try {
      if (!isWithinRoot(root, file) && !isWithinRoot(canonicalRoot, file)) {return undefined;}
      const real = fs.realpathSync(file);
      return isWithinRoot(canonicalRoot, real) && fs.statSync(real).isFile() ? real : undefined;
    } catch {return undefined;}
  };
  return function mode(file: string): boolean {
    const directory = path.dirname(file);
    const cached = modes.get(directory);
    if (cached !== undefined) {return cached;}
    if (!isWithinRoot(root, directory)) {return false;}
    const config = inRoot(path.join(directory, 'tsconfig.json'));
    const inherited = (): boolean => directory === root ? false : mode(directory);
    const ts = config ? getTs() : undefined;
    const settings = config && ts ? ts.getParsedCommandLineOfConfigFile(config, {}, {
      ...ts.sys,
      getCurrentDirectory: () => canonicalRoot,
      readDirectory: () => [],
      fileExists: file => inRoot(file) !== undefined,
      readFile: file => {
        const real = inRoot(file);
        if (!real) {return undefined;}
        try {return readInventoryText(real, {maxBytes: 2 * 1024 * 1024, noFollow: true});} catch {return undefined;}
      },
      onUnRecoverableConfigFileDiagnostic: () => {},
    }) : undefined;
    const verbatim = config ? (settings?.options.verbatimModuleSyntax ?? false) : inherited();
    modes.set(directory, verbatim);
    return verbatim;
  };
}

/**
 * JS/TS source with comments and string, template and regex interiors blanked (same length, newlines kept), or
 * undefined when the scanner hit an unterminated token and the view could be misaligned. Scanner only, no parse:
 * the parser's error recovery costs about 2 µs per character on hostile input, the scanner about 20 ns.
 */
// Calls whose arguments are source code, in direct, optional (`eval?.(…)`), parenthesized (`(eval)(…)`) and indirect
// (`(0, eval)(…)`) form, whatever the first argument is (`new vm.Script(prefix + '…')`, `Function(name, '…')`).
// `Script`/`SourceTextModule`: `new vm.Script('…')` compiles its source to run later.
const CODE_SINKS = 'Function|eval|execScript|runInNewContext|runInContext|runInThisContext|compileFunction|Script|SourceTextModule';
// Timers run their first argument as code when it is a string or a string expression (`setTimeout(prefix + '…')`), not
// when it is a callback, whose strings are data.
const TIMER_SINKS = 'setTimeout|setInterval|setImmediate';
const STRING_SINKS = `${CODE_SINKS}|${TIMER_SINKS}`;
// `eval.call(null, '…')` and `eval.apply(null, ['…'])` run their string arguments too.
// `Function` as a template tag (`Function`return …`()`) compiles the template too.
const STRING_CODE_SINK = new RegExp(String.raw`\b(?:${STRING_SINKS})\s*(?:\?\.\s*)?\(|\(\s*(?:0\s*,\s*)?(?:${STRING_SINKS})\s*\)\s*\(|` +
  String.raw`\b(?:${CODE_SINKS})\s*\.\s*(?:call|apply)\s*\(|\bFunction\s*\x60`);
// A timer's first argument that starts as a function expression: optional `(`s, `async`, `function`, name and
// parameters, then the body's `{`.
const FUNCTION_START = /^([\s(]*)(?:async\s+)?function\b[^{]{0,200}\{/;
const TIMER_NAME = new RegExp(String.raw`^(?:${TIMER_SINKS})$`);
// The text before `=>` when the argument is itself an arrow: a parameter list or name, maybe `async`.
const ARROW_START = /^\s*(?:async\s*)?(?:[\w$]+|\([^()]*\))\s*$/;

/** The code view (`lexJs` code only), or undefined when the file must be scanned raw. */
export function maskJs(content: string, filePath: string, language: 'javascript' | 'typescript'): string | undefined {
  const jsx = /\.[jt]sx$/i.test(filePath) || language === 'javascript';
  // shortcut: JSX text has no string delimiters (`<p>don't {eval(x)}</p>`), which only the parser can tell apart;
  // scan files with JSX-looking closing or self-closing tags raw until JSX ranges are found without a full parse.
  if (jsx && /<\/[A-Za-z]|\/>/.test(content)) {
    return undefined;
  }
  const lexed = lexJs(getTs(), content, jsx, undefined, new Map(), true);
  return lexed.lexError ? undefined : lexed.code;
}

const STRING_CODE_SINK_ALL = new RegExp(STRING_CODE_SINK.source, 'g');
const SINK_NAME = new RegExp(String.raw`\b(?:${STRING_SINKS})\b`);

/** Index of the backtick that closes the template opened at `start` in the code view, or -1. Nested templates in `${…}` count. */
export function templateEnd(code: string, start: number): number {
  const depths = [0];
  for (let k = start + 1; k < code.length; k++) {
    const ch = code[k];
    const top = depths.length - 1;
    if (ch === '`') {
      if (depths[top] > 0) {
        depths.push(0);
      } else {
        depths.pop();
        if (depths.length === 0) {return k;}
      }
    } else if (ch === '{') {
      depths[top]++;
    } else if (ch === '}') {
      depths[top]--;
    }
  }
  return -1;
}

/**
 * The code view with every string and template literal inside the arguments of a code-executing call put back from
 * `content` (`Function('a', 'return eval(a)')`, `new vm.Script(prefix + '…')`): that text runs as code. A timer
 * (`setTimeout`) counts only through its first argument, and not when that is a callback (`() => …`, `function`).
 * Undefined when such a call or literal is not closed, so the caller can scan the raw text. One pass: a call inside
 * one already read is skipped, and a timer callback is read only up to its `=>`, which must sit at the timer's own
 * argument level (an arrow nested deeper is part of a source expression read to its end, so nested timers are not
 * rescanned).
 */
export function restoreSinkStrings(content: string, code: string): string | undefined {
  const parts: string[] = [];
  let kept = 0;
  let scanned = 0;
  // Each `{` mapped to its `}` (code view), built on first use: a function callback's body is skipped in O(1).
  let braces: Int32Array | undefined;
  const closingBrace = (at: number): number => {
    if (!braces) {
      braces = new Int32Array(code.length).fill(-1);
      const stack: number[] = [];
      for (let k = 0; k < code.length; k++) {
        if (code[k] === '{') {stack.push(k);} else if (code[k] === '}' && stack.length > 0) {braces[stack.pop()!] = k;}
      }
    }
    return braces[at];
  };
  for (const match of code.matchAll(STRING_CODE_SINK_ALL)) {
    if (match.index < scanned) {continue;}
    if (match[0].endsWith('`')) {
      // A `Function` tag: the template is the source.
      const start = match.index + match[0].length - 1;
      const end = templateEnd(code, start);
      if (end < 0) {return undefined;}
      parts.push(code.slice(kept, start + 1), content.slice(start + 1, end));
      kept = end;
      scanned = end;
      continue;
    }
    const name = SINK_NAME.exec(match[0]);
    const timer = name !== null && TIMER_NAME.test(name[0]);
    const open = match.index + match[0].indexOf('(', name ? name.index + name[0].length : 0);
    // A timer whose whole first argument is a function expression takes a callback; `(function () {}, '…')` does not.
    const fn = timer ? FUNCTION_START.exec(code.slice(open + 1, open + 400)) : null;
    if (fn) {
      const body = closingBrace(open + fn[0].length);
      const extra = fn[1].split('(').length - 1;
      if (body >= 0 && new RegExp(String.raw`^\s*(?:\)\s*){${extra}}[,)]`).test(code.slice(body + 1, body + 1 + 8 * extra + 64))) {
        continue;
      }
    }
    const spans: Array<[number, number]> = [];
    let depth = 1;
    let nest = 0; // `[`/`{` depth, so a comma in `[a, 'b'].join('')` is not an argument boundary
    let j = open + 1;
    let ended = false; // the call (or a timer's first argument) closed
    let callback = false;
    for (; j < code.length; j++) {
      const ch = code[j];
      if ((ch === '"' || ch === "'" || ch === '`') && content[j] === ch) {
        const end = ch === '`' ? templateEnd(code, j) : code.indexOf(ch, j + 1);
        if (end < 0) {return undefined;}
        spans.push([j, end]);
        j = end;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')' && --depth === 0) {
        ended = true;
        break;
      } else if (ch === '[' || ch === '{') {
        nest++;
      } else if (ch === ']' || ch === '}') {
        nest--;
      } else if (timer && ch === ',' && depth === 1 && nest === 0) {
        ended = true; // a timer's later arguments go to its callback
        break;
      } else if (timer && depth === 1 && nest === 0 && ch === '=' && code[j + 1] === '>' &&
          ARROW_START.test(code.slice(open + 1, j))) {
        // The whole first argument is an arrow (`(a) => …`, `async x => …`). An arrow elsewhere (a conditional branch,
        // `setTimeout(wrap(() => …))`) does not make it a callback, so its strings are restored too.
        callback = true;
        break;
      }
    }
    if (callback) {continue;}
    if (!ended) {return undefined;}
    for (const [start, end] of spans) {
      parts.push(code.slice(kept, start + 1), content.slice(start + 1, end));
      kept = end;
    }
    scanned = j;
  }
  if (parts.length === 0) {return code;}
  parts.push(code.slice(kept));
  return parts.join('');
}

/**
 * 0-based first and last line of each top-level function, class or variable statement, keyed by declared name.
 * Function overload signatures (no body) are skipped. Syntactic only; undefined when the parser throws.
 */
export function topLevelDeclarations(content: string, filePath: string): Map<string, {start: number; end: number}> | undefined {
  const ts = getTs();
  const isTs = /\.[cm]?tsx?$/i.test(filePath);
  const jsx = /\.[jt]sx$/i.test(filePath) || !isTs;
  let sf: TS.SourceFile;
  try {
    sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false,
      isTs ? (jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : ts.ScriptKind.JSX);
  } catch {
    return undefined;
  }
  const declarations = new Map<string, {start: number; end: number}>();
  for (const statement of sf.statements) {
    const names = (ts.isFunctionDeclaration(statement) && statement.body) || ts.isClassDeclaration(statement)
      ? [statement.name?.text]
      : ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.map(d => ts.isIdentifier(d.name) ? d.name.text : undefined)
        : [];
    const range = {
      start: sf.getLineAndCharacterOfPosition(statement.getStart(sf)).line,
      end: sf.getLineAndCharacterOfPosition(statement.getEnd()).line,
    };
    for (const name of names) {
      if (name && !declarations.has(name)) {declarations.set(name, range);}
    }
  }
  return declarations;
}

export function analyzeJs(content: string, filePath: string, language: 'javascript' | 'typescript', verbatim = false): SourceAnalysis {
  const ts = getTs();
  const K = ts.SyntaxKind;
  const isTs = language === 'typescript';
  const result: SourceAnalysis = {
    language,
    noComments: content,
    comments: '',
    functions: [],
    classes: [],
    emptyCatchLines: [],
    unreachableLines: [],
    unusedVariables: [],
    magicNumbers: [],
    imports: [],
    cyclomatic: 1,
    cognitive: 0,
  };

  const jsx = /\.[jt]sx$/i.test(filePath) || !isTs;
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    isTs ? (jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : ts.ScriptKind.JSX
  );
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  // Iterative walk (hostile nesting must not overflow the stack) for the parser's own regex literal ranges.
  const regexStarts = new Set<number>();
  const jsxRanges = new Map<number, number>();
  const pending: TS.Node[] = [sf];
  while (pending.length > 0) {
    const n = pending.pop() as TS.Node;
    if (n.kind === K.RegularExpressionLiteral) {
      regexStarts.add(n.getStart(sf));
    }
    if (ts.isJsxText(n) && n.end > n.pos) {jsxRanges.set(n.pos, n.end);}
    ts.forEachChild(n, c => { pending.push(c); });
  }
  const lexed = lexJs(ts, content, jsx, regexStarts, jsxRanges);
  result.noComments = lexed.noComments;
  result.comments = lexed.comments;

  const refs = new Map<string, number[]>();
  const decls: Array<{ name: string; pos: number; line: number; scopeStart: number; scopeEnd: number }> = [];
  const fnStack: FnRec[] = [];
  const classStack: ClassRec[] = [];
  let cognitive = 0;

  const isTypeOnlyDeclaration = (n: TS.ImportDeclaration | TS.ExportDeclaration): boolean => {
    if (ts.isExportDeclaration(n)) {
      return n.isTypeOnly || (!verbatim && !!n.exportClause && ts.isNamedExports(n.exportClause) && n.exportClause.elements.length > 0 &&
        n.exportClause.elements.every(e => e.isTypeOnly));
    }
    const clause = n.importClause;
    if (!clause) {
      return false;
    }
    if (clause.isTypeOnly) {
      return true;
    }
    return !verbatim && !clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(e => e.isTypeOnly);
  };
  // The isolated emitter removes bindings used only in type positions without loading project files.
  let retainedImports: Set<string> | undefined;
  const keepsRuntimeImport = (node: TS.ImportDeclaration, specifier: string): boolean => {
    if (!isTs || verbatim || !node.importClause || !specifier.startsWith('.')) {return true;}
    if (!retainedImports) {
      const output = ts.transpileModule(content, {
        fileName: filePath,
        compilerOptions: {module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve},
      }).outputText;
      const emitted = ts.createSourceFile(filePath, output, ts.ScriptTarget.Latest, false, ts.ScriptKind.JSX);
      retainedImports = new Set<string>();
      for (const statement of emitted.statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
          retainedImports.add(statement.moduleSpecifier.text);
        }
      }
    }
    return retainedImports.has(specifier);
  };

  const isFunctionLike = (n: TS.Node): n is TS.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n);

  const nameOf = (n: TS.FunctionLikeDeclaration): string | undefined => {
    if (ts.isConstructorDeclaration(n)) {
      return 'constructor';
    }
    const own = (n as TS.FunctionDeclaration).name;
    if (own && (ts.isIdentifier(own) || ts.isStringLiteral(own) || ts.isPrivateIdentifier(own))) {
      return own.text;
    }
    const p = n.parent;
    if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
      return p.name.text;
    }
    if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      return p.name.text;
    }
    if (p && ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken) {
      if (ts.isPropertyAccessExpression(p.left)) {
        return p.left.name.text;
      }
      if (ts.isIdentifier(p.left)) {
        return p.left.text;
      }
    }
    return undefined;
  };

  const isPropertyNamePosition = (n: TS.Identifier): boolean => {
    const p = n.parent;
    if (!p) {
      return false;
    }
    return (
      (ts.isPropertyAccessExpression(p) && p.name === n) ||
      (ts.isPropertyAssignment(p) && p.name === n) ||
      ((ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) ||
        ts.isMethodSignature(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) ||
        ts.isEnumMember(p)) && p.name === n) ||
      (ts.isQualifiedName(p) && p.right === n)
    );
  };

  const scopeOf = (n: TS.Node): TS.Node => {
    let cur: TS.Node | undefined = n.parent;
    while (cur && !isFunctionLike(cur) && !ts.isSourceFile(cur)) {
      cur = cur.parent;
    }
    return cur || sf;
  };

  const checkUnreachable = (statements: readonly TS.Statement[]) => {
    for (let i = 0; i < statements.length - 1; i++) {
      const k = statements[i].kind;
      if (k === K.ReturnStatement || k === K.ThrowStatement || k === K.BreakStatement || k === K.ContinueStatement) {
        // Classes and ordinary enums run code when evaluated; only ambient or const enums and `declare` classes do not.
        const ambient = (s: TS.Statement): boolean =>
          !!ts.getModifiers(s as TS.HasModifiers)?.some(mod => mod.kind === K.DeclareKeyword || (ts.isEnumDeclaration(s) && mod.kind === K.ConstKeyword));
        const next = statements.slice(i + 1).find(s =>
          !ts.isFunctionDeclaration(s) && !ts.isInterfaceDeclaration(s) && !ts.isTypeAliasDeclaration(s) &&
          !ts.isEmptyStatement(s) && !((ts.isEnumDeclaration(s) || ts.isClassDeclaration(s)) && ambient(s))
        );
        if (next) {
          result.unreachableLines.push(lineOf(next.getStart(sf)));
        }
        return;
      }
    }
  };

  const isInsideConstant = (n: TS.Node): boolean => {
    for (let cur: TS.Node | undefined = n.parent; cur; cur = cur.parent) {
      if (isFunctionLike(cur) || ts.isClassLike(cur)) {
        return false;
      }
      if (ts.isVariableDeclarationList(cur)) {
        return (cur.flags & ts.NodeFlags.Const) !== 0;
      }
      if (ts.isEnumMember(cur) || ts.isLiteralTypeNode(cur) || ts.isElementAccessExpression(cur)) {
        return true;
      }
      if ((ts.isPropertyDeclaration(cur)) && cur.modifiers?.some(m => m.kind === K.ReadonlyKeyword)) {
        return true;
      }
      if (cur.kind >= K.FirstStatement && cur.kind <= K.LastStatement) {
        return false;
      }
    }
    return false;
  };

  const visit = (node: TS.Node, nesting: number): void => {
    let childNesting = nesting;

    if (ts.isIdentifier(node)) {
      if (!isPropertyNamePosition(node)) {
        const list = refs.get(node.text);
        if (list) {
          list.push(node.getStart(sf));
        } else {
          refs.set(node.text, [node.getStart(sf)]);
        }
      }
    } else if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) {
      checkUnreachable(node.statements);
    } else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      checkUnreachable(node.statements);
    }

    if (isFunctionLike(node) && node.body) {
      const name = nameOf(node);
      const rec: FnRec = {
        node,
        listed: name !== undefined,
        name: name ?? 'anonymous',
        startLine: lineOf(node.getStart(sf)),
        endLine: lineOf(node.end),
        paramCount: node.parameters.filter(p => !(ts.isIdentifier(p.name) && p.name.text === 'this')).length,
        returnCount: 0,
      };
      fnStack.push(rec);
      if (fnStack.length > 1) {
        childNesting = nesting + 1;
      }
    } else if (ts.isClassLike(node)) {
      classStack.push({
        info: { name: node.name?.text ?? 'anonymous', line: lineOf(node.getStart(sf)), methodCount: 0, fieldCount: 0 },
        fields: new Set(),
      });
      // Overload signatures belong to one method: count a name once, and only when it has no implementation.
      const methodKey = (m: TS.MethodDeclaration): string => `${m.modifiers?.some(mod => mod.kind === K.StaticKeyword) ? 's:' : ''}${m.name.getText(sf)}`;
      const implemented = new Set<string>();
      for (const m of node.members) {
        if (ts.isMethodDeclaration(m) && m.body) {
          implemented.add(methodKey(m));
        }
      }
      const bodyless = new Set<string>();
      let hasConstructor = false;
      for (const m of node.members) {
        const cls = classStack[classStack.length - 1];
        if (ts.isMethodDeclaration(m) && !m.body) {
          const key = methodKey(m);
          if (!implemented.has(key) && !bodyless.has(key)) {
            bodyless.add(key);
            cls.info.methodCount++;
          }
        } else if (ts.isConstructorDeclaration(m)) {
          if (!hasConstructor) {cls.info.methodCount++;}
          hasConstructor = true;
        } else if (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
          cls.info.methodCount++;
        } else if (ts.isPropertyDeclaration(m) && !m.modifiers?.some(mod => mod.kind === K.StaticKeyword)) {
          cls.fields.add(m.name.getText(sf));
        }
      }
    } else if (ts.isReturnStatement(node) && fnStack.length > 0) {
      fnStack[fnStack.length - 1].returnCount++;
    } else if (ts.isIfStatement(node)) {
      result.cyclomatic++;
      const isElseIf = ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
      cognitive += isElseIf ? 1 : 1 + nesting;
      visit(node.expression, nesting);
      visit(node.thenStatement, nesting + 1);
      if (node.elseStatement) {
        if (ts.isIfStatement(node.elseStatement)) {
          visit(node.elseStatement, nesting);
        } else {
          cognitive += 1;
          visit(node.elseStatement, nesting + 1);
        }
      }
      return;
    } else if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
               ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      result.cyclomatic++;
      cognitive += 1 + nesting;
      childNesting = nesting + 1;
    } else if (ts.isSwitchStatement(node)) {
      cognitive += 1 + nesting;
      childNesting = nesting + 1;
    } else if (ts.isCaseClause(node)) {
      result.cyclomatic++;
    } else if (ts.isCatchClause(node)) {
      result.cyclomatic++;
      cognitive += 1 + nesting;
      childNesting = nesting + 1;
      const inner = content.slice(node.block.getStart(sf) + 1, node.block.end - 1);
      if (inner.trim() === '') {
        result.emptyCatchLines.push(lineOf(node.getStart(sf)));
      }
    } else if (ts.isConditionalExpression(node)) {
      result.cyclomatic++;
      cognitive += 1 + nesting;
      childNesting = nesting + 1;
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken || op === K.BarBarToken || op === K.QuestionQuestionToken) {
        result.cyclomatic++;
        const p = node.parent;
        const continuesChain = p && ts.isBinaryExpression(p) && p.operatorToken.kind === op && p.left === node;
        if (!continuesChain) {
          cognitive += 1;
        }
      } else if (op === K.EqualsToken && classStack.length > 0 && fnStack.length > 0 &&
                 ts.isConstructorDeclaration(fnStack[fnStack.length - 1].node) &&
                 ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === K.ThisKeyword) {
        classStack[classStack.length - 1].fields.add(node.left.name.text);
      }
    } else if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && node.label) {
      cognitive += 1;
    } else if (ts.isNumericLiteral(node)) {
      const raw = node.getText(sf);
      const isMagic = (/^\d[\d_]*$/.test(raw) && raw.replace(/_/g, '').length >= 2) || /^\d+\.\d+$/.test(raw);
      if (isMagic && !SAFE_NUMBERS.has(raw) && !isInsideConstant(node)) {
        result.magicNumbers.push({ value: raw, line: lineOf(node.getStart(sf)) });
      }
    } else if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const stmt = list && ts.isVariableDeclarationList(list) ? list.parent : undefined;
      if (stmt && ts.isVariableStatement(stmt) && ts.isIdentifier(node.name) && !node.name.text.startsWith('_') &&
          !stmt.modifiers?.some(m => m.kind === K.ExportKeyword || m.kind === K.DeclareKeyword)) {
        const scope = scopeOf(stmt);
        decls.push({
          name: node.name.text,
          pos: node.name.getStart(sf),
          line: lineOf(node.getStart(sf)),
          scopeStart: scope.getStart(sf),
          scopeEnd: scope.end,
        });
      }
    } else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      // Type-only imports are erased at compile time, so they cannot form a runtime cycle.
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !isTypeOnlyDeclaration(node) &&
          (ts.isExportDeclaration(node) || keepsRuntimeImport(node, node.moduleSpecifier.text))) {
        result.imports.push(node.moduleSpecifier.text);
      }
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) &&
               ts.isStringLiteral(node.moduleReference.expression)) {
      result.imports.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]) &&
               ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === K.ImportKeyword)) {
      result.imports.push(node.arguments[0].text);
    }

    ts.forEachChild(node, child => visit(child, childNesting));

    if (isFunctionLike(node) && node.body) {
      const rec = fnStack.pop();
      if (rec && rec.listed) {
        result.functions.push({
          name: rec.name,
          startLine: rec.startLine,
          endLine: rec.endLine,
          paramCount: rec.paramCount,
          returnCount: rec.returnCount,
        });
      }
    } else if (ts.isClassLike(node)) {
      const cls = classStack.pop();
      if (cls) {
        cls.info.fieldCount = cls.fields.size;
        result.classes.push(cls.info);
      }
    }
  };

  try {
    visit(sf, 0);
  } catch (error) {
    // Pathologically deep nesting can overflow the recursive walk; keep the lexed views and skip AST findings.
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { ...result, functions: [], classes: [], emptyCatchLines: [], unreachableLines: [], unusedVariables: [], magicNumbers: [], imports: [], cyclomatic: 1, cognitive: 0 };
  }

  if (!filePath.endsWith('.d.ts')) {
    // refs are in ascending position order; count same-name references inside the scope by binary search.
    const lowerBound = (list: number[], value: number): number => {
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] < value) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    };
    for (const d of decls) {
      const list = refs.get(d.name) || [];
      const inScope = lowerBound(list, d.scopeEnd + 1) - lowerBound(list, d.scopeStart);
      const ownName = list[lowerBound(list, d.pos)] === d.pos ? 1 : 0;
      if (inScope - ownName <= 0) {
        result.unusedVariables.push({ name: d.name, line: d.line });
      }
    }
  }
  result.cognitive = Math.round(cognitive);
  return result;
}
