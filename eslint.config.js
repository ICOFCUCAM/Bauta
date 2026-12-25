// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/',
      'studio/app/vendor/',
      'node_modules/',
      'coverage/',
      'packages/*/dist/',
      'clients/python/.venv/',
      'clients/kotlin/build/',
      'clients/csharp/**/bin/',
      'clients/csharp/**/obj/',
      // Shared byte-for-byte with the OPALAVA repository; see docs/protocols/bauta-opalava-1.md.
      'docs/protocols/',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
      ],
      'no-control-regex': 'off',
      eqeqeq: ['error', 'always'],
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    // Plain Node scripts (build and release tooling).
    files: ['**/*.mjs'],
    languageOptions: {
      globals: Object.fromEntries(['process', 'console', 'URL'].map((g) => [g, 'readonly'])),
    },
    rules: { 'no-console': 'off' },
  },
  {
    // Runs inside Deno, not Node.
    files: ['runtime/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'Deno',
          'Response',
          'Request',
          'Headers',
          'URL',
          'TextEncoder',
          'TextDecoderStream',
          'btoa',
          'atob',
          'console',
          'EventTarget',
          'Event',
          'MessageEvent',
          'CloseEvent',
          'DOMException',
          'Blob',
          'setTimeout',
        ].map((g) => [g, 'readonly']),
      ),
    },
    rules: { 'no-console': 'off', 'no-global-assign': 'off' },
  },
  {
    files: ['studio/**/*.js', 'site/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'window',
          'document',
          'location',
          'navigator',
          'fetch',
          'sessionStorage',
          'localStorage',
          'URL',
          'URLSearchParams',
          'TextDecoder',
          'TextEncoder',
          'btoa',
          'crypto',
          'Blob',
          'WebSocket',
          'Node',
          'HTMLElement',
          'HTMLInputElement',
          'IntersectionObserver',
          'MutationObserver',
          'requestAnimationFrame',
          'HTMLSelectElement',
          'HTMLTextAreaElement',
          'HTMLDialogElement',
          'Event',
          'setTimeout',
          'setInterval',
          'clearInterval',
          'clearTimeout',
          'prompt',
          'performance',
          'console',
        ].map((g) => [g, 'readonly']),
      ),
    },
    rules: {
      // Studio holds the service key: no HTML parsing of strings, no dynamic code.
      'no-restricted-properties': [
        'error',
        { property: 'innerHTML', message: 'Use h()/text nodes; never parse strings as HTML.' },
        { property: 'outerHTML', message: 'Use h()/text nodes.' },
        { property: 'insertAdjacentHTML', message: 'Use h()/text nodes.' },
        { object: 'document', property: 'write', message: 'Not allowed.' },
      ],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['scripts/**', 'src/keys.ts'],
    rules: { 'no-console': 'off' },
  },
);
