// @ts-check
import { api } from '../api.js';
import { copyText, h, icon, pageHeader } from '../dom.js';
import { TARGETS } from './connect.js';

/**
 * Client libraries (M4.C3): every BautaBase SDK in the repository, its version, how to install it
 * (the same text Connect shows, from each README) and the first lines of code, with this project's
 * address and public key. None is on a package registry yet, and the page says so: the install
 * lines take the library from the repository. Only the public key is shown.
 */

const REPO = 'https://github.com/ICOFCUCAM/Bauta/tree/main';

/**
 * The libraries, in the order people reach for them. `version` is the one in the library's own
 * package file (test/unit/studio-libraries.test.ts keeps them in step); `target` is its setup in
 * Connect, which this page borrows the install line and code from.
 * @type {{ id: string; name: string; language: string; pkg: string; version: string; path: string; target: string; platforms: string }[]}
 */
export const LIBRARIES = [
  {
    id: 'js',
    name: 'JavaScript and TypeScript',
    language: 'TypeScript',
    pkg: '@bauta/client',
    version: '0.26.0',
    path: 'packages/client',
    target: 'node',
    platforms: 'Browsers, Node.js 20+, Deno and Bun',
  },
  {
    id: 'python',
    name: 'Python',
    language: 'Python',
    pkg: 'bauta',
    version: '0.10.0',
    path: 'clients/python',
    target: 'python',
    platforms: 'Python 3.10+',
  },
  {
    id: 'dart',
    name: 'Dart and Flutter',
    language: 'Dart',
    pkg: 'bauta',
    version: '0.10.0',
    path: 'clients/dart',
    target: 'flutter',
    platforms: 'Flutter (iOS, Android, web, desktop) and Dart on the server',
  },
  {
    id: 'swift',
    name: 'Swift',
    language: 'Swift',
    pkg: 'BautaBase',
    version: 'main',
    path: 'clients/swift',
    target: 'swift',
    platforms: 'iOS 15+, macOS 12+, tvOS 15+, watchOS 8+, Linux',
  },
  {
    id: 'kotlin',
    name: 'Kotlin',
    language: 'Kotlin',
    pkg: 'io.github.icofcucam:bauta-kotlin',
    version: '0.10.0',
    path: 'clients/kotlin',
    target: 'kotlin',
    platforms: 'Android (API 26+) and JVM 17+',
  },
  {
    id: 'csharp',
    name: 'C# and .NET',
    language: 'C#',
    pkg: 'BautaBase',
    version: '0.10.0',
    path: 'clients/csharp',
    target: 'csharp',
    platforms: '.NET 8+ and .NET Standard 2.1 (Unity 2021.2+, Xamarin, Mono)',
  },
];

/** A code block with a copy button. @param {string} label @param {string} text */
function block(label, text) {
  return h(
    'div',
    { class: 'code-block' },
    h(
      'div',
      { class: 'row-between' },
      h('small', { class: 'muted' }, label),
      h(
        'button',
        { type: 'button', class: 'ghost small', onclick: () => void copyText(text), 'aria-label': `Copy ${label}` },
        icon('copy'),
        ' Copy',
      ),
    ),
    h('pre', { class: 'code' }, text),
  );
}

/** #/api/~libraries */
export async function librariesPage() {
  const c = await api.get('/admin/v1/connect');
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Client libraries',
      null,
      'The BautaBase SDKs, each in the repository with its tests. None is on a package registry yet: the install lines take it from the repository.',
    ),
    h(
      'div',
      { class: 'lib-list' },
      LIBRARIES.map((lib) => {
        const t = TARGETS[lib.target];
        return h(
          'section',
          { class: 'card lib', 'data-library': lib.id },
          h(
            'div',
            { class: 'row-between' },
            h('div', null, h('h2', null, lib.name), h('p', { class: 'muted' }, lib.platforms)),
            h(
              'div',
              { class: 'lib-meta' },
              h('code', null, lib.pkg),
              h('span', { class: 'badge' }, lib.version === 'main' ? 'branch main' : `v${lib.version}`),
            ),
          ),
          block('Install', t.install),
          block(t.envFile, t.env(c.api_url, c.anon_key)),
          block('First query', t.code),
          h(
            'p',
            { class: 'lib-links' },
            h('a', { href: `${REPO}/${lib.path}#readme`, target: '_blank', rel: 'noopener noreferrer' }, 'README'),
            ' · ',
            h('a', { href: `${REPO}/${lib.path}`, target: '_blank', rel: 'noopener noreferrer' }, 'Source'),
            ' · ',
            h('a', { href: `#/connect?target=${lib.target}` }, 'Set up an app in Connect'),
          ),
        );
      }),
    ),
  );
}
