// Finds API route handlers in source files and flags insecure patterns such as missing auth or validation.
import * as fs from 'fs';
import * as path from 'path';
import { isPythonVirtualEnvironment, SCAN_IGNORED_DIRECTORY_NAMES } from './scan-ignored-directories';
import { codeView, languageOf, withFieldNames } from './source-analysis';

const CODE_EXTENSIONS = ['.js', '.ts', '.py', '.go', '.java', '.rb', '.php'];
// Route definitions, matched on the code view (comments and string bodies blanked, quotes kept). A dotted call is a
// route when it passes a path literal that starts with `/` (any receiver: `fastify.delete('/x', h)`), or, on an app or
// router receiver, a first argument followed by a handler (`app.delete('*', h)`, `router.get(routePath, h)`). So
// `app.get('env')`, `map.delete(key)` and `@patch('mod.fn')` do not count. The dotted form also covers Flask/FastAPI
// `@app.route('/x')` and `@router.get('/x')`.
// The receiver may sit on an object (`this.app`, `api.router`); the last name is the receiver.
// Generic registrations count too: FastAPI `api_route`/`add_api_route`/`websocket`, Flask `add_url_rule`, express-ws `ws`,
// Go `HandleFunc`/`Handle`.
// Any case, for Go and others (Gin `router.DELETE(…)`, chi `r.Get(…)`). Ruby may drop the parentheses before a path
// literal (`app.get '/private' do`).
const DOTTED_CALL =
  /(?<![\w$.])(?:[\w$]+\.){0,4}([\w$]+)\.(get|post|put|patch|delete|head|options|all|route|api_route|add_api_route|add_url_rule|websocket|websocket_route|ws|handlefunc|handle)(?:\s*\(\s*|[ \t]+(?=['"]\/))/gi;
// Named like an app or router: `app`, `usersRouter`, `flask_app`, Go `mux`, not `app_config` or `mapper`. Go's `http`
// package registers on its default mux with `Handle`/`HandleFunc`.
const FRAMEWORK_RECEIVER = /(?:app|router|mux)$/i;
// First argument then a handler: a path string, a static template, an identifier (`paths[i]` too), a call
// (`makePath('/x')`) or a concatenation of these (`BASE_PATH + '/users/:id'`), an array of paths or a regex path.
const ROUTE_TERM = String.raw`(?:'\s*'|"\s*"|\x60[^\x60]{0,200}\x60|[\w$.]+(?:\[[^\]\n]{0,200}\][\w$.]*)?(?:\([^()\n]{0,200}\))?)`;
const ROUTE_ARGUMENT = new RegExp(
  String.raw`^(?:${ROUTE_TERM}(?:\s*\+\s*${ROUTE_TERM}){0,8}|\[[^\]]{0,2000}\]|\/[^/\n]{0,200}\/[a-z]{0,8})\s*,`);
// The path may be passed by keyword (Litestar `@get(path='/x')`).
const LOWER_DECORATOR_ROUTE = /@(get|post|put|patch|delete|head|options)\s*\(\s*(?:path\s*=\s*)?['"]/;
const VERB_DECORATOR_ROUTE = /@(Get|Post|Put|Patch|Delete|Head|Options)(?:Mapping)?\s*\(/;

interface Route {
  verb: string;
  /** A decorator, or a receiver named like an app or router (`app`, `usersRouter`), as the auth and rate-limit checks require. */
  framework: boolean;
  /** Registered on a server object (`app`, `router`, `server`, `fastify`, …) or a decorator, not an HTTP client (`axios.delete('/x')`). */
  server: boolean;
}

// Named like a server or framework object (`app`, `apiRouter`, `httpServer`, `fastify`), not `appCache` or `mapper`.
const SERVER_RECEIVER = /(?:app|router|mux|server|fastify|koa|hapi|restify|express)$/i;

/**
 * Every route this line defines (`app.get('/a', f); app.delete('/b', g);` holds two). `code` is the line's code view;
 * `line` the raw text at the same offsets; `following` yields the next lines (code view and raw, joined), read when
 * the first argument starts or continues past this line.
 */
function routesOn(code: string, line: string, following: () => [string, string] = () => ['', '']): Route[] {
  const routes: Route[] = [];
  for (const call of code.matchAll(DOTTED_CALL)) {
    let end = call.index + call[0].length;
    let [argCode, argLine] = [code, line];
    if (end >= code.length) {
      // The first argument starts on a following line (`app.delete(\n  '/x',`).
      const [nextCode, nextLine] = following();
      end = Math.max(0, nextCode.search(/\S/));
      [argCode, argLine] = [nextCode, nextLine];
    } else if (/^\[[^\]]*$/.test(code.slice(end))) {
      // An array of paths continues on the following lines (`app.delete([\n  '/a',\n], h)`).
      const [nextCode, nextLine] = following();
      [argCode, argLine] = [`${code} ${nextCode}`, `${line} ${nextLine}`];
    }
    const framework = FRAMEWORK_RECEIVER.test(call[1]) || (call[1] === 'http' && /^handle/i.test(call[2]));
    // A path literal, also passed by keyword (FastAPI `path="/x"`, Flask `rule="/x"`).
    const keyword = /^(?:path|rule)\s*=\s*/.exec(argCode.slice(end, end + 32));
    const pathStart = end + (keyword ? keyword[0].length : 0);
    const pathLiteral = /['"`]/.test(argCode[pathStart] ?? '') && argLine[pathStart + 1] === '/';
    // A decorator (`@app.delete(DELETE_PATH)`) registers the decorated function, so any path argument counts.
    const decorator = code[call.index - 1] === '@';
    if (pathLiteral || (framework && (decorator || ROUTE_ARGUMENT.test(argCode.slice(end, end + 2048))))) {
      routes.push({verb: call[2].toLowerCase(), framework, server: SERVER_RECEIVER.test(call[1])});
    }
  }
  const lower = LOWER_DECORATOR_ROUTE.exec(code);
  if (lower && line[lower.index + lower[0].length] === '/') {
    routes.push({verb: lower[1], framework: true, server: true});
  }
  const verb = VERB_DECORATOR_ROUTE.exec(code);
  if (verb) {routes.push({verb: verb[1].toLowerCase(), framework: true, server: true});}
  return routes;
}

export interface APIFinding {
  type: string;
  file: string;
  line: number;
  severity: 'critical' | 'high' | 'medium' | 'low';
  description: string;
  recommendation: string;
  category: 'REST' | 'GraphQL' | 'General';
}

const AUTH_CONTEXT = /(authenticate|authorize|@auth|requireAuth|isAuthenticated|protected|middleware.{0,40}auth)/i;
const RATE_LIMIT_CONTEXT = /(rateLimit|limiter|throttle|@RateLimit)/i;
// Next.js App Router: `app/**/route.<ext>` (also under `src/app`) exports one function per HTTP method.
const NEXT_ROUTE_FILE = /(?:^|\/)((?:src\/)?app(?:\/[^/]+)*)\/route\.(?:ts|js|tsx|jsx|mjs)$/;
const NEXT_HANDLER = /^\s*export\s+(?:async\s+function\s+|function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/;
const NEXT_REEXPORT = /^[ \t]*export\s*\{([^}]{0,500})\}(\s*from\b)?/gm;
const NEXT_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const TOP_LEVEL_DECLARATION = /^(?:export\s+)?(?:async\s+function|function|const|let|var|class)\b/;

/**
 * Route path of an App Router handler file: the directory below `app`, without route groups.
 * Dynamic segments keep their `[param]` / `[...slug]` form. Undefined for any other file.
 */
// Next.js apps usually authenticate in helpers like auth() or in middleware, which the generic patterns miss.
const NEXT_AUTH_CONTEXT = /\b(?:auth|getServerSession|getSession|currentUser|getToken|getUser|verifySession|requireUser|withAuth)\s*\(|clerk|supabase\.auth/i;

/** True when the Next.js app holding this route has a middleware (proxy since Next 16) file, where auth and rate limits usually live. */
function hasNextMiddleware(repoPath: string, relativePath: string): boolean {
  const normalized = relativePath.split(path.sep).join('/');
  const match = NEXT_ROUTE_FILE.exec(normalized);
  if (!match) {return false;}
  const base = normalized.slice(0, match.index + match[0].indexOf(match[1])) + (match[1].startsWith('src/') ? 'src/' : '');
  return ['middleware', 'proxy'].some(name => ['ts', 'js', 'mjs'].some(ext => fs.existsSync(path.join(repoPath, base, `${name}.${ext}`))));
}

export function nextRoutePath(relativePath: string): string | undefined {
  const match = NEXT_ROUTE_FILE.exec(relativePath.split(path.sep).join('/'));
  if (!match) {return undefined;}
  const segments = match[1].split('/').slice(match[1].startsWith('src/') ? 2 : 1)
    .filter(segment => !/^\(.*\)$/.test(segment));
  return '/' + segments.join('/');
}

export class APIScanner {
  /**
   * Scan for API security vulnerabilities
   */
  async scan(repoPath: string = process.cwd(), onSkippedInput: () => void = () => {}): Promise<APIFinding[]> {
    const findings: APIFinding[] = [];
    const files = this.findAPIFiles(repoPath, onSkippedInput);

    for (const file of files) {
      try {
        const content = fs.readFileSync(file, 'utf-8');
        const language = this.detectLanguage(file);
        const code = codeView(content, file);

        // REST checks only for API code (by path, such as controllers/ or *.routes.ts) or a file that defines a
        // route; the GraphQL and general checks run on every code file.
        const relativePath = path.relative(repoPath, file);
        findings.push(...this.scanRESTAPI(file, content, code, language, this.isAPIFile(relativePath)));
        const route = nextRoutePath(relativePath);
        if (route && !hasNextMiddleware(repoPath, relativePath)) {findings.push(...this.scanNextRoute(file, content, route));}
        findings.push(...this.scanGraphQL(file, content, language));
        findings.push(...this.scanGeneralAPI(file, content, withFieldNames(content, code), language));
      } catch {
        onSkippedInput();
      }
    }

    return findings;
  }

  /**
   * Find API-related files
   */
  private findAPIFiles(dir: string, onSkippedInput: () => void): string[] {
    const files: string[] = [];

    const search = (currentDir: string, depth: number) => {
      try {
        const items = fs.readdirSync(currentDir);
        for (const item of items) {
          if (SCAN_IGNORED_DIRECTORY_NAMES.has(item)) {continue;}

          const fullPath = path.join(currentDir, item);
          const stat = fs.lstatSync(fullPath);

          if (stat.isSymbolicLink()) {
            if (isCodeFile(item) || isDirectorySymlink(fullPath)) {onSkippedInput();}
            continue;
          }

          if (stat.isDirectory()) {
            if (isPythonVirtualEnvironment(fullPath)) {continue;}
            search(fullPath, depth + 1);
          } else if (isCodeFile(item) || nextRoutePath(path.relative(dir, fullPath))) {
            files.push(fullPath);
          }
        }
      } catch {
        onSkippedInput();
      }
    };

    search(dir, 0);
    return files;
  }

  /**
   * Check if the file name marks it as API code (route, controller, handler, …)
   */
  private isAPIFile(filename: string): boolean {
    const apiPatterns = [
      /route/i, /controller/i, /handler/i, /endpoint/i,
      /api/i, /service/i, /resolver/i, /graphql/i
    ];

    return isCodeFile(filename) && apiPatterns.some(pattern => pattern.test(filename));
  }

  /**
   * Detect programming language from file extension
   */
  private detectLanguage(file: string): string {
    const ext = path.extname(file);
    const langMap: Record<string, string> = {
      '.js': 'javascript',
      '.ts': 'typescript',
      '.py': 'python',
      '.go': 'go',
      '.java': 'java',
      '.rb': 'ruby',
      '.php': 'php',
    };
    return langMap[ext] || 'unknown';
  }

  /**
   * Scan for REST API vulnerabilities
   */
  private scanRESTAPI(file: string, content: string, codeContent: string, language: string, apiFile: boolean): APIFinding[] {
    const findings: APIFinding[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');
    // Following lines (code view and raw, same offsets) for arguments that continue past the line.
    const following = (i: number) => (): [string, string] =>
      [codeLines.slice(i + 1, i + 9).join(' '), lines.slice(i + 1, i + 9).join(' ')];
    const routes = lines.map((line, i) => routesOn(codeLines[i] ?? line, line, following(i)));
    // Route-shaped REST checks run only in API code or a file that defines a route. Request input (`req.body`) is
    // itself handler evidence, so input validation runs everywhere (handlers often live apart from their routes).
    const restFile = apiFile || routes.some(lineRoutes => lineRoutes.length > 0);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const code = codeLines[i] ?? line;
      const lineNum = i + 1;
      const framework = routes[i].some(route => route.framework);

      // Missing authentication/authorization
      // A multi-line registration lists its middleware on the following lines.
      const argsEnd = routes[i].length > 0 ? callEnd(codeLines, i) : i;
      if (framework && this.isMissingAuth(lines, codeLines, i, argsEnd)) {
        findings.push({
          type: 'Missing Authentication',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'API endpoint appears to lack authentication checks',
          recommendation: 'Add authentication middleware or decorator before handling requests',
          category: 'REST',
        });
      }

      // Missing rate limiting
      if (framework && this.isMissingRateLimit(lines, codeLines, i, argsEnd)) {
        findings.push({
          type: 'Missing Rate Limiting',
          file,
          line: lineNum,
          severity: 'high',
          description: 'API endpoint lacks rate limiting protection',
          recommendation: 'Implement rate limiting to prevent abuse (e.g., express-rate-limit, flask-limiter)',
          category: 'REST',
        });
      }

      // Insecure HTTP methods: a DELETE/PUT/PATCH route definition, not any `.delete(` call (Map, cache and ORM calls).
      if (routes[i].some(route => route.server && /^(delete|put|patch)$/.test(route.verb)) && !this.hasAuthCheck(lines, codeLines, i, argsEnd)) {
        findings.push({
          type: 'Unprotected Destructive Operation',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Destructive HTTP method (DELETE/PUT/PATCH) without authentication',
          recommendation: 'Require authentication and authorization for destructive operations',
          category: 'REST',
        });
      }

      // Missing input validation (code view: a JSDoc `@param` is not a `@Param()` decorator)
      if (this.isMissingInputValidation(code, language)) {
        findings.push({
          type: 'Missing Input Validation',
          file,
          line: lineNum,
          severity: 'high',
          description: 'API endpoint may lack input validation',
          recommendation: 'Use validation libraries (joi, yup, pydantic, etc.) to validate all inputs',
          category: 'REST',
        });
      }

      // Excessive data exposure
      if (restFile && /\.findAll\(\)|\.find\(\{\}\)|SELECT \* FROM/i.test(line)) {
        findings.push({
          type: 'Potential Excessive Data Exposure',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'Endpoint may return excessive data without filtering',
          recommendation: 'Only return necessary fields, implement field selection/projection',
          category: 'REST',
        });
      }

      // Missing CORS configuration
      if (restFile && /cors\(\)/i.test(line) && !/origin:/i.test(line)) {
        findings.push({
          type: 'Permissive CORS Configuration',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'CORS enabled without origin restrictions',
          recommendation: 'Specify allowed origins explicitly instead of allowing all',
          category: 'REST',
        });
      }

      // API versioning issues
      if (restFile && /(\/api\/|router\.|app\.)/.test(line) && !/\/v[0-9]/.test(line)) {
        findings.push({
          type: 'Missing API Versioning',
          file,
          line: lineNum,
          severity: 'low',
          description: 'API endpoint lacks version identifier',
          recommendation: 'Include version in URL path (e.g., /api/v1/...) for better maintainability',
          category: 'REST',
        });
      }
    }

    return findings;
  }

  /**
   * App Router handlers: each exported HTTP method is an endpoint, judged on its own lines up to the next handler.
   * shortcut: route-level context cannot see central auth (layouts, wrappers), so these findings stay below the
   * default --ci fail level; raise them once middleware matchers and shared auth helpers are resolved.
   */
  private scanNextRoute(file: string, content: string, route: string): APIFinding[] {
    const findings: APIFinding[] = [];
    const lines = content.split('\n');
    // Brace counting needs strings and comments masked: `.mjs` lexes as JS. Unmasked text (JSX, oversize, a lexer
    // failure) is counted only when it has no quote, backtick or slash, i.e. nothing to mask; otherwise the
    // declaration boundary is kept.
    const lexFile = file.replace(/\.mjs$/i, '.js');
    const masked = languageOf(lexFile) ? codeView(content, lexFile) : content;
    const countBraces = masked !== content || !/["'`/]/.test(content);
    const codeLines = masked.split('\n');
    const direct = lines.flatMap((line, index) => {
      const method = NEXT_HANDLER.exec(line)?.[1];
      return method ? [{method, index}] : [];
    });
    // Only this handler's own lines, so a protected neighbour cannot hide an unprotected one.
    const handlers = direct.map(({method, index}, position) =>
      ({method, index, context: lines.slice(index, direct[position + 1]?.index ?? lines.length).join('\n')}));
    // `export { handler as GET, POST }`: judge the local definition's lines when it is in this file.
    for (const exportMatch of content.matchAll(NEXT_REEXPORT)) {
      const exportIndex = content.slice(0, exportMatch.index).split('\n').length - 1;
      for (const specifier of exportMatch[1].split(',')) {
        const [local, exported = local] = specifier.trim().split(/\s+as\s+/);
        if (!NEXT_METHOD.test(exported) || !/^[\w$]+$/.test(local)) {continue;}
        // `from './x'` names the source module's binding, not a local one: leave it unresolved.
        if (exportMatch[2]) {
          handlers.push({method: exported, index: exportIndex, context: exportMatch[0]});
          continue;
        }
        const name = local.replace(/\$/g, '\\$');
        const definition = new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var)\\s+${name}(?![\\w$])`);
        const start = lines.findIndex(candidate => definition.test(candidate));
        if (start < 0) {
          handlers.push({method: exported, index: exportIndex, context: exportMatch[0]});
          continue;
        }
        // The body is the first `{` right after `)` or `>` (`) {`, `=> {`, `): Promise<T> {`, on the same line or the
        // next) that sits outside every type-literal brace and, for a `function`, outside its parameter list; so
        // `{ params }: {...}` and `helper?: () => {...}` in a signature are not mistaken for it. The handler ends where
        // that body closes. With no body found (a brace-less arrow, an unmasked file) it ends at the next top-level
        // declaration.
        // shortcut: an arrow handler with a block-bodied default parameter (`cb = () => {}`) is cut at that block.
        const functionDeclaration = /^(?:export\s+)?(?:async\s+)?function\b/.test(lines[start]);
        let braces = 0;
        let parens = 0;
        let opened = false;
        let previous = '';
        let end = lines.length;
        for (let i = start; i < lines.length; i++) {
          if (!opened && i > start && TOP_LEVEL_DECLARATION.test(lines[i])) {end = i; break;}
          if (!countBraces) {continue;}
          for (const ch of codeLines[i] ?? '') {
            if (ch === '(') {
              parens++;
            } else if (ch === ')') {
              parens--;
            } else if (ch === '{') {
              if (!opened && braces === 0 && (!functionDeclaration || parens === 0) && (previous === ')' || previous === '>')) {
                opened = true;
              }
              braces++;
            } else if (ch === '}') {
              braces--;
            }
            if (ch.trim()) {previous = ch;}
          }
          if (opened && braces <= 0) {end = i + 1; break;}
        }
        handlers.push({method: exported, index: start, context: lines.slice(start, end).join('\n')});
      }
    }
    handlers.forEach(({method, index, context}) => {
      const endpoint = `${method} ${route}`;
      if (!AUTH_CONTEXT.test(context) && !NEXT_AUTH_CONTEXT.test(context)) {
        findings.push({
          type: 'Missing Authentication', file, line: index + 1, severity: 'medium',
          description: `API endpoint ${endpoint} appears to lack authentication checks`,
          recommendation: 'Add authentication middleware or decorator before handling requests',
          category: 'REST',
        });
        if (/^(?:PUT|PATCH|DELETE)$/.test(method)) {
          findings.push({
            type: 'Unprotected Destructive Operation', file, line: index + 1, severity: 'medium',
            description: `Destructive HTTP method (${endpoint}) without authentication`,
            recommendation: 'Require authentication and authorization for destructive operations',
            category: 'REST',
          });
        }
      }
      if (!RATE_LIMIT_CONTEXT.test(context)) {
        findings.push({
          type: 'Missing Rate Limiting', file, line: index + 1, severity: 'low',
          description: `API endpoint ${endpoint} lacks rate limiting protection`,
          recommendation: 'Implement rate limiting to prevent abuse (e.g., express-rate-limit, flask-limiter)',
          category: 'REST',
        });
      }
    });
    return findings;
  }

  /**
   * Scan for GraphQL security issues
   */
  private scanGraphQL(file: string, content: string, language: string): APIFinding[] {
    const findings: APIFinding[] = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;

      // Missing query depth limiting
      if (/graphql|apollo|GraphQLSchema/i.test(line)) {
        const hasDepthLimit = content.includes('depthLimit') ||
                             content.includes('queryDepth') ||
                             content.includes('maxDepth');

        if (!hasDepthLimit) {
          findings.push({
            type: 'Missing Query Depth Limiting',
            file,
            line: lineNum,
            severity: 'high',
            description: 'GraphQL server lacks query depth limiting (vulnerable to DoS)',
            recommendation: 'Implement query depth limiting (e.g., graphql-depth-limit)',
            category: 'GraphQL',
          });
        }
      }

      // Missing query complexity analysis
      if (/graphql|apollo/i.test(line)) {
        const hasComplexity = content.includes('queryComplexity') ||
                             content.includes('complexityLimit') ||
                             content.includes('maxComplexity');

        if (!hasComplexity) {
          findings.push({
            type: 'Missing Query Complexity Analysis',
            file,
            line: lineNum,
            severity: 'high',
            description: 'GraphQL server lacks query complexity analysis',
            recommendation: 'Implement query complexity limits (e.g., graphql-query-complexity)',
            category: 'GraphQL',
          });
        }
      }

      // Introspection enabled in production
      if (/introspection:\s*true/i.test(line)) {
        findings.push({
          type: 'GraphQL Introspection Enabled',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'GraphQL introspection is enabled (exposes schema)',
          recommendation: 'Disable introspection in production environments',
          category: 'GraphQL',
        });
      }

      // Missing field-level authorization
      if (/@resolver|type\s+\w+\s*{/i.test(line)) {
        const hasFieldAuth = content.includes('@auth') ||
                            content.includes('@authenticated') ||
                            content.includes('checkAuth');

        if (!hasFieldAuth) {
          findings.push({
            type: 'Missing Field-Level Authorization',
            file,
            line: lineNum,
            severity: 'high',
            description: 'GraphQL resolver may lack field-level authorization',
            recommendation: 'Implement field-level authorization directives or middleware',
            category: 'GraphQL',
          });
        }
      }

      // N+1 query problem
      if (/@resolver/i.test(line) && !content.includes('dataloader')) {
        findings.push({
          type: 'Potential N+1 Query Problem',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'GraphQL resolver may have N+1 query performance issues',
          recommendation: 'Use DataLoader to batch and cache database requests',
          category: 'GraphQL',
        });
      }
    }

    return findings;
  }

  /**
   * Scan for general API security issues
   */
  private scanGeneralAPI(file: string, content: string, codeContent: string, language: string): APIFinding[] {
    const findings: APIFinding[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const code = codeLines[i] ?? line;
      const lineNum = i + 1;

      // Hardcoded API keys in headers
      if (/(Authorization|X-API-Key|Bearer)\s*[:=]\s*['"][^'"]{20,}['"]/i.test(line)) {
        findings.push({
          type: 'Hardcoded API Key',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'API key or token appears to be hardcoded',
          recommendation: 'Use environment variables or secrets manager for API keys',
          category: 'General',
        });
      }

      // Missing error handling
      if (/(res\.send|response\.json|return\s+json)/i.test(line) && !this.hasErrorHandling(lines, i)) {
        findings.push({
          type: 'Missing Error Handling',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'API endpoint may lack proper error handling',
          recommendation: 'Wrap endpoint logic in try-catch and return appropriate error responses',
          category: 'General',
        });
      }

      // Sensitive data in logs: a logged value, not a word in the message text ("API key updated").
      if (/(console\.log|logger\.|print\(|fmt\.Print)/.test(code) &&
          /(password|token|secret|key|auth)/i.test(code)) {
        findings.push({
          type: 'Sensitive Data in Logs',
          file,
          line: lineNum,
          severity: 'high',
          description: 'Potentially logging sensitive data',
          recommendation: 'Never log passwords, tokens, or other sensitive information',
          category: 'General',
        });
      }

      // Missing HTTPS enforcement
      if (/http:\/\//i.test(line) && !/(localhost|127\.0\.0\.1)/i.test(line)) {
        findings.push({
          type: 'Insecure HTTP Usage',
          file,
          line: lineNum,
          severity: 'high',
          description: 'Using HTTP instead of HTTPS for API communication',
          recommendation: 'Always use HTTPS for API endpoints',
          category: 'General',
        });
      }

      // Missing request timeout
      if (/(axios|fetch|requests\.get|http\.get)/.test(line) && !/(timeout|deadline)/i.test(line)) {
        findings.push({
          type: 'Missing Request Timeout',
          file,
          line: lineNum,
          severity: 'low',
          description: 'HTTP request lacks timeout configuration',
          recommendation: 'Set appropriate timeout values to prevent hanging requests',
          category: 'General',
        });
      }
    }

    return findings;
  }

  /**
   * Check if endpoint is missing authentication
   */
  private isMissingAuth(lines: string[], codeLines: string[], index: number, argsEnd = index): boolean {
    // Check surrounding lines of the route definition for auth middleware/decorators
    const contextLines = routeContext(lines, codeLines, index - 3, index + 1, argsEnd + 1);
    const hasAuth = /(authenticate|authorize|@auth|requireAuth|isAuthenticated|protected|middleware.*auth)/i.test(contextLines);

    return !hasAuth;
  }

  /**
   * Check if endpoint is missing rate limiting
   */
  private isMissingRateLimit(lines: string[], codeLines: string[], index: number, argsEnd = index): boolean {
    const contextLines = routeContext(lines, codeLines, index - 3, index + 1, argsEnd + 1);
    const hasRateLimit = /(rateLimit|limiter|throttle|@RateLimit)/i.test(contextLines);

    return !hasRateLimit;
  }

  /**
   * Check if there's an auth check in surrounding context
   */
  private hasAuthCheck(lines: string[], codeLines: string[], index: number, argsEnd = index): boolean {
    const contextLines = routeContext(lines, codeLines, index - 5, index + 5, argsEnd + 1);
    return /(authenticate|authorize|checkAuth|requireAuth|isAuthenticated|@auth)/i.test(contextLines);
  }

  /**
   * Check if input validation is missing
   */
  private isMissingInputValidation(line: string, language: string): boolean {
    // Route handler that accepts parameters
    const hasParams = /(req\.body|req\.params|req\.query|request\.json|@Body|@Param|@Query)/i.test(line);
    if (!hasParams) {return false;}

    // Check for validation libraries
    const hasValidation = /(joi|yup|validator|pydantic|validate|schema|@Valid|@Validated)/i.test(line);
    return !hasValidation;
  }

  /**
   * Check if error handling exists
   */
  private hasErrorHandling(lines: string[], index: number): boolean {
    const contextLines = lines.slice(Math.max(0, index - 10), Math.min(lines.length, index + 3)).join('\n');
    return /(try\s*{|catch\s*\(|except|recover|\.catch\(|error|Error)/i.test(contextLines);
  }
}

const CALL_LINES = 40;

/**
 * Index of the line that closes the call starting on `index` (code view, so parentheses in strings do not count),
 * looking at most CALL_LINES lines on; an unclosed call keeps every line it scanned.
 */
function callEnd(codeLines: string[], index: number): number {
  let depth = 0;
  const last = Math.min(codeLines.length, index + CALL_LINES) - 1;
  for (let j = index; j <= last; j++) {
    for (const ch of codeLines[j]) {
      if (ch === '(') {depth++;} else if (ch === ')') {depth--;}
    }
    if (depth <= 0) {return j;}
  }
  return last;
}

/**
 * Lines [from, rawEnd) as written (the window these checks have always read), then (rawEnd, codeEnd) of a multi-line
 * registration from the code view, so a response string or comment in the handler ('…authorize…') is not auth evidence.
 */
function routeContext(lines: string[], codeLines: string[], from: number, rawEnd: number, codeEnd: number): string {
  const raw = lines.slice(Math.max(0, from), Math.min(lines.length, rawEnd));
  const code = codeEnd > rawEnd ? codeLines.slice(rawEnd, Math.min(codeLines.length, codeEnd)) : [];
  return [...raw, ...code].join('\n');
}

function isCodeFile(filename: string): boolean {
  return CODE_EXTENSIONS.some(ext => filename.endsWith(ext));
}

function isDirectorySymlink(file: string): boolean {
  try {return fs.statSync(file).isDirectory();} catch {return false;}
}

export const apiScanner = new APIScanner();
