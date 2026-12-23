export type Target = 'path' | 'query' | 'body' | 'headers' | 'ua' | 'auth';

export interface RuleDef {
  id: string;
  category: string;
  severity: number;
  targets: Target[];
  pattern: string;
  description: string;
  mitigation: string;
}

export interface CompiledRule extends RuleDef {
  re: RegExp;
  source: string;
  /** The pattern looks for null bytes (\x00 or \u0000): it is matched against input that keeps them. */
  nul: boolean;
}

export interface Match {
  ruleId: string;
  category: string;
  severity: number;
  target: Target;
}

const TARGETS = new Set<Target>(['path', 'query', 'body', 'headers', 'ua', 'auth']);
const MAX_INSPECT = 64 * 1024;

/**
 * Reject patterns that are likely to backtrack catastrophically (ReDoS), such
 * as nested quantifiers "(a+)+" or "(\w*)*". Rules may come from a remote
 * feed, so a malicious feed must not be able to freeze the server.
 */
export function looksReDoSProne(pattern: string): boolean {
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) return true;
  if (/(\.\*){2,}|(\.\+){2,}/.test(pattern)) return true;
  return false;
}

export function validateRule(r: unknown): RuleDef {
  const o = r as Record<string, unknown>;
  const fail = (m: string): never => {
    throw new Error(`Invalid rule ${String(o?.id ?? '?')}: ${m}`);
  };
  if (!o || typeof o !== 'object') fail('not an object');
  if (typeof o.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(o.id)) fail('bad id');
  if (typeof o.category !== 'string' || !/^[a-z_]{2,40}$/.test(o.category)) fail('bad category');
  if (typeof o.severity !== 'number' || !Number.isInteger(o.severity) || o.severity < 1 || o.severity > 5)
    fail('severity must be 1..5');
  if (!Array.isArray(o.targets) || o.targets.length === 0 || !o.targets.every((t) => TARGETS.has(t as Target)))
    fail('bad targets');
  if (typeof o.pattern !== 'string' || o.pattern.length === 0 || o.pattern.length > 600) fail('pattern length');
  if (looksReDoSProne(o.pattern as string)) fail('pattern looks vulnerable to catastrophic backtracking');
  try {
    new RegExp(o.pattern as string, 'i');
  } catch {
    fail('pattern does not compile');
  }
  return {
    id: o.id as string,
    category: o.category as string,
    severity: o.severity as number,
    targets: o.targets as Target[],
    pattern: o.pattern as string,
    description: typeof o.description === 'string' ? o.description.slice(0, 300) : '',
    mitigation: typeof o.mitigation === 'string' ? o.mitigation.slice(0, 600) : '',
  };
}

export function compileRules(defs: RuleDef[], source: string): CompiledRule[] {
  return defs.map((d) => ({ ...d, source, re: new RegExp(d.pattern, 'i'), nul: NUL_PATTERN.test(d.pattern) }));
}

const NUL_PATTERN = /\\x00|\\u0000/;
/** Raw or encoded null bytes (%00, \u0000, &#0;) that normalize() would remove. */
const MAYBE_NUL = /\u0000|%(25)*00|\\u0000|&#(x0{1,6}|0{1,7});?/i;

/**
 * Undo common evasion tricks before matching: repeated URL-encoding, HTML
 * entities, SQL inline comments (UN/**\/ION), unicode full-width letters,
 * null bytes and whitespace padding. With `keepNul`, null bytes are kept, for rules that look for them.
 */
export function normalize(input: string, max = MAX_INSPECT, keepNul = false): string {
  let s = input.length > max ? input.slice(0, max) : input;
  for (let i = 0; i < 3; i++) {
    if (!/%[0-9a-f]{2}|\+/i.test(s)) break;
    // Each run of %XX is decoded on its own: one malformed sequence anywhere in the field (a
    // "100%" in a body, a stray &z=%25) must not stop the rest from being decoded.
    const d = s.replace(/\+/g, ' ').replace(/(?:%[0-9a-f]{2})+/gi, decodeRun);
    if (d === s) break;
    s = d;
  }
  s = s
    .normalize('NFKC') // full-width ＜ｓｃｒｉｐｔ＞ -> <script>
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d{1,7});?/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(
      /&(lt|gt|quot|apos|amp);/gi,
      (_, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e.toLowerCase() as 'lt'],
    )
    .replace(/\\u([0-9a-f]{4})/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/\u0000/g, keepNul ? '\u0000' : '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ') // SQL inline comments used as whitespace
    .toLowerCase();
  return s;
}

/** A run of %XX: as UTF-8 when it is valid UTF-8, otherwise byte by byte. */
function decodeRun(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
}

function safeChar(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export interface Inspectable {
  path: string;
  query: string;
  body: string;
  headers: string;
  ua: string;
  auth: string;
}

/** `bodyMax`: how much of the body to inspect (SENTINEL_INSPECT_BYTES); other parts stop at 64 KiB. */
export function inspect(rules: CompiledRule[], req: Inspectable, bodyMax = MAX_INSPECT): Match[] {
  const normalized: Record<Target, string> = {
    path: normalize(req.path),
    query: normalize(req.query),
    body: normalize(req.body, bodyMax),
    headers: normalize(req.headers),
    ua: req.ua.toLowerCase(),
    auth: req.auth.toLowerCase(),
  };
  // Null bytes are removed before matching (so UN%00ION still reads as UNION); rules that look for
  // them see a second view that keeps them, computed only when the input may contain one.
  const withNul: Partial<Record<Target, string>> = {};
  const nulView = (t: Target): string => {
    if (t === 'ua' || t === 'auth') return normalized[t];
    if (withNul[t] === undefined) {
      const raw = t === 'body' ? req.body.slice(0, bodyMax) : req[t];
      withNul[t] = MAYBE_NUL.test(raw) ? normalize(raw, t === 'body' ? bodyMax : MAX_INSPECT, true) : '';
    }
    return withNul[t];
  };
  const matches: Match[] = [];
  for (const rule of rules) {
    for (const t of rule.targets) {
      const v = rule.nul ? nulView(t) : normalized[t];
      if (v && rule.re.test(v)) {
        matches.push({ ruleId: rule.id, category: rule.category, severity: rule.severity, target: t });
        break;
      }
    }
  }
  return matches;
}
