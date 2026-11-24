import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect, type CompiledRule, type Inspectable } from './rules.js';

/**
 * Rule coverage testing (design 12): a maintained corpus of attack samples that must be detected and
 * benign requests that must not be blocked, run against the rules as they are now (including custom
 * overrides, rules in observe mode and rules switched off), so a change that opens a gap shows up.
 */

interface Sample extends Partial<Inspectable> {
  category?: string;
  expect?: string;
}

export interface Corpus {
  attacks: Sample[];
  benign: Sample[];
}

let cached: Corpus | undefined;
export function loadCorpus(): Corpus {
  if (!cached) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    cached = JSON.parse(readFileSync(path.resolve(here, '..', '..', 'rules', 'corpus.json'), 'utf8')) as Corpus;
  }
  return cached;
}

const request = (s: Sample): Inspectable => ({
  path: s.path ?? '/rest/v1/items',
  query: s.query ?? '',
  body: s.body ?? '',
  headers: s.headers ?? '',
  ua: s.ua ?? 'Mozilla/5.0',
  auth: s.auth ?? '',
});

const describe = (s: Sample) =>
  Object.entries(s)
    .filter(([k]) => k !== 'category' && k !== 'expect')
    .map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`)
    .join('; ');

export function runCoverage(
  rules: CompiledRule[],
  modeOf: (ruleId: string) => 'observe' | 'enforce' | 'off',
  blockScore: number,
  corpus: Corpus = loadCorpus(),
) {
  const live = rules.filter((r) => modeOf(r.id) !== 'off');
  const byCategory = new Map<string, { samples: number; detected: number; observed_only: number }>();
  const missed: { category: string; expected_rule: string | null; sample: string; observed_only: boolean }[] = [];
  for (const s of corpus.attacks) {
    const category = s.category ?? 'other';
    const c = byCategory.get(category) ?? { samples: 0, detected: 0, observed_only: 0 };
    c.samples++;
    const matches = inspect(live, request(s));
    const enforced = matches.filter((m) => modeOf(m.ruleId) === 'enforce');
    if (enforced.length) c.detected++;
    else {
      if (matches.length) c.observed_only++;
      missed.push({
        category,
        expected_rule: s.expect ?? null,
        sample: describe(s),
        observed_only: matches.length > 0,
      });
    }
    byCategory.set(category, c);
  }
  const falsePositives: { sample: string; score: number; rules: string[] }[] = [];
  for (const s of corpus.benign) {
    const matches = inspect(live, request(s)).filter((m) => modeOf(m.ruleId) === 'enforce');
    const score = matches.reduce((n, m) => n + m.severity, 0);
    if (score >= blockScore) falsePositives.push({ sample: describe(s), score, rules: matches.map((m) => m.ruleId) });
  }
  const attacks = corpus.attacks.length;
  const detected = attacks - missed.length;
  return {
    attacks,
    detected,
    detection_rate: attacks ? Math.round((detected / attacks) * 1000) / 10 : 100,
    benign: corpus.benign.length,
    false_positives: falsePositives,
    categories: [...byCategory].map(([category, c]) => ({ category, ...c })),
    missed,
  };
}
