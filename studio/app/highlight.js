// @ts-check
import { h } from './dom.js';

/**
 * A small syntax highlighter for the code Studio shows (Connect, Client libraries): comments,
 * strings, numbers, keywords and environment variable names. It only wraps text in spans, built
 * with text nodes, never HTML, so code from anywhere is shown and never run.
 */

const KEYWORDS = new Set(
  (
    'import from export default const let var function return async await if else for while new class ' +
    'extends type interface public private static void def lambda with as in of is not and or None True ' +
    'False null true false undefined this self final val fun package using namespace struct enum try ' +
    'catch throw finally yield where select print func let guard dependencies repositories implementation'
  ).split(' '),
);

/** Line comments per language. @param {string} lang */
const lineComment = (lang) =>
  /^(python|py|sh|bash|shell|yaml|yml|env|toml|dotenv|ruby)$/.test(lang)
    ? /#.*/y
    : lang === 'sql'
      ? /--.*/y
      : /\/\/.*/y;

/**
 * Highlight `code` as `lang`. Returns `pre.code` with the text inside spans.
 * @param {string} code @param {string} [lang]
 */
export function highlight(code, lang = '') {
  const env = lang === 'env' || lang === 'dotenv';
  /** @type {[RegExp, string][]} */
  const rules = [
    [/\/\*[\s\S]*?\*\//y, 'tok-c'],
    [lineComment(lang), 'tok-c'],
    [/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y, 'tok-s'],
    [/\b\d+(?:\.\d+)?\b/y, 'tok-n'],
    [/[A-Za-z_][\w$]*/y, 'word'],
  ];
  /** @type {(string | HTMLElement)[]} */
  const out = [];
  let plain = '';
  const flush = () => {
    if (plain) out.push(plain);
    plain = '';
  };
  let i = 0;
  // A dotenv file: the name before `=` at the start of a line is a variable, the rest a value.
  if (env) {
    code.split('\n').forEach((line, n) => {
      if (n) out.push('\n');
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      if (m) out.push(h('span', { class: 'tok-k' }, m[1]), '=', h('span', { class: 'tok-s' }, m[2]));
      else if (line.startsWith('#')) out.push(h('span', { class: 'tok-c' }, line));
      else out.push(line);
    });
    return h('pre', { class: 'code hl', 'data-lang': lang }, out);
  }
  while (i < code.length) {
    let matched = false;
    for (const [re, cls] of rules) {
      re.lastIndex = i;
      const m = re.exec(code);
      if (!m || !m[0]) continue;
      if (cls === 'word') {
        if (KEYWORDS.has(m[0])) {
          flush();
          out.push(h('span', { class: 'tok-k' }, m[0]));
        } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(m[0])) {
          flush();
          out.push(h('span', { class: 'tok-v' }, m[0]));
        } else plain += m[0];
      } else {
        flush();
        out.push(h('span', { class: cls }, m[0]));
      }
      i += m[0].length;
      matched = true;
      break;
    }
    if (!matched) plain += code[i++];
  }
  flush();
  return h('pre', { class: 'code hl', 'data-lang': lang }, out);
}
