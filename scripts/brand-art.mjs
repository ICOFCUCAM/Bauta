#!/usr/bin/env node
/**
 * Stopalava's architecture artwork, in three levels, generated from one set of parts so every
 * surface shares the same geometry, palette and materials:
 *
 *   Level 1 (hero)     – the full architecture on the homepage (hand-built in site/index.html).
 *   Level 2 (feature)  – one component lifted out of the system, in the hero's materials, for
 *                        section headers: site/art/feature-*.svg
 *   Level 3 (diagram)  – flat, static diagrams in the same layout and colours, for the docs:
 *                        docs/images/architecture/*.svg, and site/art/diagram-*.svg for the
 *                        website's inner pages
 *
 * The files are self-contained SVG (no scripts, no external fonts or images), so they work in an
 * <img>, on GitHub and offline.
 *
 *   node scripts/brand-art.mjs          write the files
 *   node scripts/brand-art.mjs --check  exit 1 if any file differs from what would be written
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------- shared language

const C = {
  ink: '#10261b',
  muted: '#4d6157',
  forest: '#0d4a2d',
  green: '#1f8a55',
  neon: '#2fd67a',
  mint: '#b6f5cf',
  ivory: '#fbfaf5',
  line: '#d7e6dc',
};
const FONT = "font-family=\"'Instrument Sans', 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif\"";

/** 24-unit line icons, the same ones the homepage uses. */
const ICON = {
  apps: '<path d="M12 3 3 7.5l9 4.5 9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  shield:
    '<path d="M12 3 4.5 6v5.6c0 4.6 3.1 7.9 7.5 9.4 4.4-1.5 7.5-4.8 7.5-9.4V6z"/><path d="m8.6 12.2 2.4 2.4 4.4-4.6"/>',
  db: '<ellipse cx="12" cy="5.5" rx="7.5" ry="2.8"/><path d="M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13"/><path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  auth: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5.5 5.5"/><circle cx="10.5" cy="9" r="2"/><path d="M7.2 14c.7-1.4 1.9-2.1 3.3-2.1s2.6.7 3.3 2.1"/>',
  storage:
    '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6"/><path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  realtime:
    '<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>',
  functions: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4.5l-3 15"/>',
  webhooks:
    '<circle cx="12" cy="6" r="2.5"/><circle cx="5.5" cy="17.5" r="2.5"/><circle cx="18.5" cy="17.5" r="2.5"/><path d="m10.8 8.2-4 7M13.2 8.2l4 7M8 17.5h8"/>',
  server:
    '<rect x="4" y="3.5" width="16" height="5" rx="1.2"/><rect x="4" y="9.5" width="16" height="5" rx="1.2"/><rect x="4" y="15.5" width="16" height="5" rx="1.2"/><path d="M7.5 6h.01M7.5 12h.01M7.5 18h.01"/>',
  disk: '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M7 14h.01M10 14h7"/>',
  archive: '<path d="M3 4h18v4H3zM5 8v12h14V8M10 12h4"/>',
  globe:
    '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.7 5.4 3.7 8.5s-1.2 5.9-3.7 8.5c-2.5-2.6-3.7-5.4-3.7-8.5S9.5 6.1 12 3.5"/>',
};
const SERVICES = [
  ['auth', 'Auth', 'Users & access'],
  ['storage', 'Storage', 'Files & objects'],
  ['realtime', 'Realtime', 'Events & presence'],
  ['functions', 'Edge Functions', 'Server-side logic'],
  ['webhooks', 'Webhooks', 'Database events'],
];
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const icon = (name, x, y, size, stroke, width = 1.7) =>
  `<g transform="translate(${x} ${y}) scale(${size / 24})" fill="none" stroke="${stroke}" stroke-width="${(width * 24) / size}" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</g>`;
const text = (x, y, s, size, fill, weight = 600, extra = '') =>
  `<text x="${x}" y="${y}" ${FONT} font-size="${size}" font-weight="${weight}" fill="${fill}"${extra}>${esc(s)}</text>`;
const caps = (x, y, s, size, fill, extra = '') =>
  text(x, y, s.toUpperCase(), size, fill, 600, ` letter-spacing="${(size * 0.12).toFixed(2)}"${extra}`);
const svg = (w, h, title, body, defs = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="t">\n<title id="t">${esc(title)}</title>\n${defs ? `<defs>${defs}</defs>\n` : ''}${body}\n</svg>\n`;

// ---------------------------------------------------------------------------- components
//
// Level 2 (materials): PostgreSQLNode, SentinelNode, ServiceNode (applications and services),
// ServiceConnection, FoundationTier (the four-tier infrastructure foundation).
// Level 3 (flat): DiagramNode, RequestFlowDiagram (app → Sentinel → service → PostgreSQL),
// InfrastructureBand.
//
// ---------------------------------------------------------------------------- level 2: materials

const MATERIAL_DEFS = `
<linearGradient id="alu" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f1f4f2"/><stop offset="0.55" stop-color="#e2e6e3"/><stop offset="1" stop-color="#cdd4cf"/></linearGradient>
<radialGradient id="glass" cx="0.5" cy="0.62" r="0.62"><stop offset="0" stop-color="#25945e"/><stop offset="0.45" stop-color="#156e45"/><stop offset="0.8" stop-color="#0b472b"/><stop offset="1" stop-color="#062b1a"/></radialGradient>
<linearGradient id="slab" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#17714a"/><stop offset="0.55" stop-color="#0e5535"/><stop offset="1" stop-color="#0a432a"/></linearGradient>
<linearGradient id="card" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eef3ef"/></linearGradient>
<linearGradient id="tierTop" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3cae72"/><stop offset="0.55" stop-color="#6fd99c"/><stop offset="1" stop-color="#b4f5cf"/></linearGradient>
<linearGradient id="tierFace" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3aae73"/><stop offset="0.16" stop-color="#25894f"/><stop offset="0.7" stop-color="#176a43"/><stop offset="1" stop-color="#0f5134"/></linearGradient>
<radialGradient id="ground" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#0b3a22" stop-opacity="0.28"/><stop offset="1" stop-color="#0b3a22" stop-opacity="0"/></radialGradient>
<radialGradient id="flare" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#ffffff" stop-opacity="0.9"/><stop offset="0.35" stop-color="#b6ffd5" stop-opacity="0.5"/><stop offset="1" stop-color="#5df0a5" stop-opacity="0"/></radialGradient>
<radialGradient id="wash" cx="0.6" cy="0.6" r="0.7"><stop offset="0" stop-color="#9ed9b4" stop-opacity="0.45"/><stop offset="1" stop-color="#9ed9b4" stop-opacity="0"/></radialGradient>
<filter id="soft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="6"/></filter>
<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;

/** The PostgreSQL block: a machined aluminium frame holding a smoked emerald glass window. */
function PostgreSQLNode(x, y, w, h) {
  const r = w * 0.09;
  const i = w * 0.055;
  return `<g>
<rect x="${x + 4}" y="${y + 10}" width="${w}" height="${h}" rx="${r}" fill="#0b3a22" opacity="0.25" filter="url(#soft)"/>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="url(#alu)" stroke="#8a9a92" stroke-width="1"/>
<rect x="${x + 1.5}" y="${y + 1.5}" width="${w - 3}" height="${h - 3}" rx="${r - 1}" fill="none" stroke="#fff" stroke-opacity="0.9"/>
<rect x="${x + i}" y="${y + i}" width="${w - 2 * i}" height="${h - 2 * i}" rx="${r * 0.7}" fill="url(#glass)" stroke="#06301b" stroke-opacity="0.6"/>
<path d="M${x + i + 4} ${y + i + h * 0.16}Q${x + w / 2} ${y + i + h * 0.05} ${x + w - i - 4} ${y + i + h * 0.16}V${y + i + 6}Q${x + w - i - 4} ${y + i} ${x + w - i - 10} ${y + i}H${x + i + 10}Q${x + i + 4} ${y + i} ${x + i + 4} ${y + i + 6}Z" fill="#fff" opacity="0.14"/>
${icon('db', x + w / 2 - w * 0.12, y + h * 0.17, w * 0.24, '#ecfff4', 1.8)}
${text(x + w / 2, y + h * 0.66, 'PostgreSQL', w * 0.13, '#ffffff', 650, ' text-anchor="middle"')}
${caps(x + w / 2, y + h * 0.8, 'Database', w * 0.055, '#cdeedb', ' text-anchor="middle"')}
</g>`;
}

/** Sentinel: a deep forest slab with a lit mint rim and the shield. */
function SentinelNode(x, y, w, h) {
  return `<g>
<rect x="${x + 3}" y="${y + 8}" width="${w}" height="${h}" rx="12" fill="#0b3a22" opacity="0.25" filter="url(#soft)"/>
<rect x="${x}" y="${y + 4}" width="${w}" height="${h}" rx="12" fill="#0a3a24"/>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="url(#slab)" stroke="#a0ffcd" stroke-width="1.6" filter="url(#glow)"/>
${icon('shield', x + 18, y + h / 2 - 14, 28, '#eafff2', 1.9)}
${text(x + 60, y + h / 2 - 2, 'Sentinel', 19, '#f2fff7', 650)}
${caps(x + 60, y + h / 2 + 16, 'Request inspection', 9.5, '#bfeccf')}
<circle cx="${x + w - 18}" cy="${y + h / 2}" r="4" fill="#7df0b3" filter="url(#glow)"/>
</g>`;
}

/** A service or application card: porcelain, with the icon bare on the card. */
function ServiceNode(x, y, w, h, ic, title, sub) {
  return `<g>
<rect x="${x + 2}" y="${y + 6}" width="${w}" height="${h}" rx="11" fill="#0b3a22" opacity="0.14" filter="url(#soft)"/>
<rect x="${x}" y="${y + 2}" width="${w}" height="${h}" rx="11" fill="#dfe7e1"/>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="11" fill="url(#card)" stroke="#d3ded6"/>
${icon(ic, x + 14, y + h / 2 - 12, 24, C.forest, 1.8)}
${text(x + 50, y + h / 2 - 1, title, 15, C.ink, 650)}
${caps(x + 50, y + h / 2 + 15, sub, 8.5, C.muted)}
</g>`;
}

/** A glowing cable between two points (a gentle S-curve when not vertical). */
function ServiceConnection(x1, y1, x2, y2) {
  const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;
  return `<path d="${d}" fill="none" stroke="#7df0b3" stroke-opacity="0.35" stroke-width="7" stroke-linecap="round"/>
<path d="${d}" fill="none" stroke="${C.neon}" stroke-width="2.6" stroke-linecap="round" filter="url(#glow)"/>`;
}

/** One stepped emerald tier: a glossy top, a face with a lit rim and an optional label. */
function FoundationTier(cx, topY, topHalf, frontHalf, frontY, baseHalf, baseY, label) {
  const top = `M${cx - topHalf} ${topY}H${cx + topHalf}L${cx + frontHalf} ${frontY}H${cx - frontHalf}Z`;
  const face = `M${cx - frontHalf} ${frontY}H${cx + frontHalf}L${cx + baseHalf} ${baseY}H${cx - baseHalf}Z`;
  return `<g>
<path d="${top}" fill="url(#tierTop)" stroke="url(#tierTop)" stroke-width="6" stroke-linejoin="round"/>
<path d="${face}" fill="url(#tierFace)" stroke="url(#tierFace)" stroke-width="6" stroke-linejoin="round"/>
<path d="M${cx - frontHalf} ${frontY}H${cx + frontHalf}" stroke="#e3fff0" stroke-width="2.4" stroke-linecap="round" filter="url(#glow)"/>
${label ? caps(cx, (frontY + baseY) / 2 + 4, label, 11, '#effff5', ' text-anchor="middle"') : ''}
</g>`;
}

/** Level 2 for one service: the service node, what it really holds or emits, and its link to PostgreSQL. */
function ServiceFeature(slug, title, sub, chips, alt) {
  const chipW = 104;
  return svg(
    380,
    240,
    alt,
    `<ellipse cx="190" cy="130" rx="190" ry="115" fill="url(#wash)"/>
${ServiceNode(24, 30, 210, 58, slug, title, sub)}
${ServiceConnection(234, 59, 268, 120)}
<rect x="268" y="92" width="90" height="56" rx="9" fill="url(#alu)" stroke="#8a9a92"/>
<rect x="273" y="97" width="80" height="46" rx="6" fill="url(#glass)"/>
${icon('db', 300, 101, 26, '#ecfff4', 1.8)}
${caps(313, 138, 'PostgreSQL', 7, '#ffffff', ' text-anchor="middle"')}
${chips
  .map(
    (
      c,
      i,
    ) => `<rect x="${24 + (i % 2) * (chipW + 10)}" y="${120 + Math.floor(i / 2) * 40}" width="${chipW}" height="30" rx="15" fill="url(#card)" stroke="#d3ded6"/>
${text(24 + (i % 2) * (chipW + 10) + chipW / 2, 120 + Math.floor(i / 2) * 40 + 19, c, 11, C.forest, 600, ' text-anchor="middle"')}`,
  )
  .join('\n')}`,
    MATERIAL_DEFS,
  );
}

const LEVEL2 = {
  'feature-auth': () =>
    ServiceFeature(
      'auth',
      'Auth',
      'Users & access',
      ['Users', 'Sessions', 'Identities', 'MFA factors'],
      'Auth keeps users, sessions, linked identities and MFA factors in the auth schema of PostgreSQL',
    ),
  'feature-storage': () =>
    ServiceFeature(
      'storage',
      'Storage',
      'Files & objects',
      ['Buckets', 'Objects', 'Versions', 'Disk or S3'],
      'Storage keeps buckets and object metadata in PostgreSQL and the bytes on disk or in an S3-compatible bucket',
    ),
  'feature-realtime': () =>
    ServiceFeature(
      'realtime',
      'Realtime',
      'Events & presence',
      ['Row changes', 'Broadcast', 'Presence', 'Channels'],
      'Realtime streams row changes from PostgreSQL and carries broadcast and presence on channels',
    ),
  'feature-functions': () =>
    ServiceFeature(
      'functions',
      'Edge Functions',
      'Server-side logic',
      ['Versions', 'Secrets', 'Schedules', 'Tests'],
      'Edge Functions run your server-side code with versions, secrets, schedules and tests, next to PostgreSQL',
    ),
  'feature-webhooks': () =>
    ServiceFeature(
      'webhooks',
      'Webhooks',
      'Database events',
      ['Insert', 'Update', 'Delete', 'Signed delivery'],
      'Webhooks deliver PostgreSQL insert, update and delete events to your endpoints, signed',
    ),
  'feature-database': () =>
    svg(
      360,
      240,
      'PostgreSQL at the centre of Stopalava: one database, standing on its own plinth',
      `<ellipse cx="180" cy="150" rx="170" ry="100" fill="url(#wash)"/>
<ellipse cx="180" cy="226" rx="150" ry="12" fill="url(#ground)"/>
${FoundationTier(180, 186, 110, 122, 202, 128, 222)}
<ellipse cx="180" cy="192" rx="90" ry="8" fill="url(#flare)"/>
${PostgreSQLNode(118, 30, 124, 160)}`,
      MATERIAL_DEFS,
    ),
  'feature-sentinel': () =>
    svg(
      360,
      240,
      'Sentinel sits in the request path: every request is inspected before it reaches PostgreSQL',
      `${ServiceNode(85, 14, 190, 48, 'apps', 'Applications', 'Web · Mobile · Server')}
${ServiceConnection(180, 62, 180, 96)}
${SentinelNode(82, 96, 196, 58)}
${ServiceConnection(180, 154, 180, 196)}
<rect x="138" y="196" width="84" height="30" rx="8" fill="url(#alu)" stroke="#8a9a92"/>
<rect x="143" y="201" width="74" height="20" rx="5" fill="url(#glass)"/>
${caps(180, 215, 'PostgreSQL', 8.5, '#ffffff', ' text-anchor="middle"')}`,
      MATERIAL_DEFS,
    ),
  'feature-platform': () =>
    svg(
      380,
      240,
      'PostgreSQL connected to the five Stopalava services: Auth, Storage, Realtime, Edge Functions and Webhooks',
      `<ellipse cx="190" cy="130" rx="190" ry="120" fill="url(#wash)"/>
${SERVICES.map((_, i) => ServiceConnection(132, 84 + i * 18, 186, 14 + i * 44 + 18)).join('\n')}
${PostgreSQLNode(18, 50, 114, 140)}
${SERVICES.map(
  ([ic, t], i) => `<g>
<rect x="186" y="${14 + i * 44}" width="176" height="36" rx="9" fill="url(#card)" stroke="#d3ded6"/>
${icon(ic, 198, 14 + i * 44 + 8, 20, C.forest, 1.8)}
${text(228, 14 + i * 44 + 23, t, 13, C.ink, 650)}
</g>`,
).join('\n')}`,
      MATERIAL_DEFS,
    ),
  'feature-selfhost': () =>
    svg(
      380,
      240,
      'The Stopalava foundation: database, services and Sentinel security on infrastructure you host yourself',
      `<ellipse cx="190" cy="140" rx="190" ry="110" fill="url(#wash)"/>
<ellipse cx="190" cy="226" rx="180" ry="12" fill="url(#ground)"/>
${FoundationTier(190, 186, 158, 172, 196, 180, 222, 'Your infrastructure · Self-hosted')}
${FoundationTier(190, 146, 118, 132, 156, 138, 182, 'Sentinel security')}
${FoundationTier(190, 106, 80, 94, 116, 100, 142)}
${['auth', 'storage', 'realtime', 'functions', 'webhooks']
  .map(
    (ic, i) =>
      `<rect x="${190 - 74 + i * 30}" y="119" width="22" height="20" rx="5" fill="#0d5536" stroke="#c8ffe0" stroke-opacity="0.85"/>${icon(ic, 190 - 74 + i * 30 + 4, 122, 14, '#ffffff', 1.6)}`,
  )
  .join('')}
${FoundationTier(190, 80, 56, 62, 88, 66, 102)}
<ellipse cx="190" cy="84" rx="48" ry="5" fill="url(#flare)"/>
<rect x="152" y="18" width="76" height="66" rx="9" fill="url(#alu)" stroke="#8a9a92"/>
<rect x="157" y="23" width="66" height="56" rx="6" fill="url(#glass)"/>
${icon('db', 179, 31, 22, '#ecfff4', 1.8)}
${caps(190, 70, 'PostgreSQL', 7.5, '#ffffff', ' text-anchor="middle"')}`,
      MATERIAL_DEFS,
    ),
};

// ---------------------------------------------------------------------------- level 3: diagrams

const FLAT_DEFS = `<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${C.green}"/></marker>`;

/** Flat node: line icon, title, optional caption. `tone` picks white, PostgreSQL or Sentinel. */
function DiagramNode(x, y, w, h, ic, title, sub = '', tone = 'plain') {
  const fill = tone === 'pg' ? C.forest : tone === 'sentinel' ? '#e3f4e9' : '#ffffff';
  const stroke = tone === 'pg' ? C.forest : C.green;
  const ink = tone === 'pg' ? '#ffffff' : C.ink;
  const ic2 = tone === 'pg' ? C.mint : C.green;
  return `<g>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
${icon(ic, x + 14, y + h / 2 - 11, 22, ic2, 1.7)}
${text(x + 46, y + (sub ? h / 2 - 2 : h / 2 + 5), title, 14, ink, 650)}
${sub ? text(x + 46, y + h / 2 + 14, sub, 11, tone === 'pg' ? '#cdeedb' : C.muted, 500) : ''}
</g>`;
}
const arrow = (x1, y1, x2, y2, label = '', lx, ly) => {
  const d =
    x1 === x2 || y1 === y2
      ? `M${x1} ${y1}L${x2} ${y2}`
      : `M${x1} ${y1}C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;
  return `<path d="${d}" fill="none" stroke="${C.green}" stroke-width="1.6" marker-end="url(#arrow)"/>${
    label ? text(lx ?? (x1 + x2) / 2 + 6, ly ?? (y1 + y2) / 2 + 4, label, 11, C.muted, 500) : ''
  }`;
};
const InfrastructureBand = (x, y, w, h, label) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#f1f7f3" stroke="${C.line}"/>${caps(x + w / 2, y + h / 2 + 4, label, 10, C.green, ' text-anchor="middle"')}`;
const frame = (w, h) => `<rect width="${w}" height="${h}" rx="16" fill="${C.ivory}"/>`;

/** The standard path of one service: client → Sentinel → service → PostgreSQL, with notes. */
function RequestFlowDiagram(slug, title, sub, notes, extra = '', notesY = 220) {
  return `${frame(760, notesY > 220 ? 330 : 300)}
${DiagramNode(24, 118, 150, 54, 'globe', 'Your app', 'Client or server')}
${arrow(174, 145, 204, 145)}
${DiagramNode(204, 118, 178, 54, 'shield', 'Sentinel', 'Inspects each request', 'sentinel')}
${arrow(382, 145, 412, 145)}
${DiagramNode(412, 118, 172, 54, slug, title, sub)}
${arrow(584, 145, 608, 145)}
${DiagramNode(608, 118, 136, 54, 'db', 'PostgreSQL', 'RLS decides', 'pg')}
${notes.map((n, i) => text(24, notesY + i * 20, `• ${n}`, 12, C.ink, 500)).join('\n')}
${caps(24, 40, `Stopalava · ${title}`, 11, C.green)}
${extra}`;
}

const LEVEL3 = {
  overview: () => {
    const W = 760;
    const H = 460;
    return svg(
      W,
      H,
      'Stopalava architecture: applications send requests through Sentinel to PostgreSQL, on which Auth, Storage, Realtime, Edge Functions and Webhooks run, all on your own infrastructure',
      `${frame(W, H)}
${caps(24, 40, 'Stopalava · Architecture', 11, C.green)}
${DiagramNode(200, 60, 210, 54, 'apps', 'Applications', 'Web · Mobile · Server · Internal')}
${arrow(305, 114, 305, 146)}
${DiagramNode(200, 146, 210, 54, 'shield', 'Sentinel', 'Request inspection', 'sentinel')}
${arrow(305, 200, 305, 232)}
${DiagramNode(220, 232, 170, 70, 'db', 'PostgreSQL', 'Row level security', 'pg')}
${SERVICES.map((_, i) => arrow(390, 252 + i * 7, 520, 62 + i * 68)).join('\n')}
${SERVICES.map(([ic, t, s], i) => DiagramNode(520, 36 + i * 68, 216, 52, ic, t, s)).join('\n')}
${InfrastructureBand(24, 384, 712, 52, 'Your infrastructure · Self-hosted with Docker · Your data')}`,
      FLAT_DEFS,
    );
  },
  database: () =>
    svg(
      720,
      300,
      'Every Stopalava API reaches PostgreSQL as the caller: REST, GraphQL, Realtime and Storage requests run inside a transaction with the caller’s role, so row level security decides',
      `${frame(720, 300)}
${caps(24, 40, 'Stopalava · Database', 11, C.green)}
${['REST /rest/v1', 'GraphQL /graphql/v1', 'Realtime', 'Storage'].map((t, i) => DiagramNode(24, 62 + i * 54, 200, 42, ['apps', 'functions', 'realtime', 'storage'][i], t)).join('\n')}
${[0, 1, 2, 3].map((i) => arrow(224, 83 + i * 54, 300, 150)).join('\n')}
<rect x="300" y="110" width="160" height="80" rx="10" fill="#e3f4e9" stroke="${C.green}" stroke-width="1.5"/>
${text(316, 140, 'Database.asUser', 13, C.ink, 650)}
${text(316, 160, 'SET LOCAL ROLE', 11, C.muted, 500)}
${text(316, 176, 'request.jwt.claims', 11, C.muted, 500)}
${arrow(460, 150, 520, 150)}
${DiagramNode(520, 110, 176, 80, 'db', 'PostgreSQL', 'RLS · triggers · NOTIFY', 'pg')}
${text(24, 288, 'Every request runs in a transaction with the caller’s role; row level security decides what it may touch.', 11.5, C.muted, 500)}`,
      FLAT_DEFS,
    ),
  sentinel: () =>
    svg(
      760,
      320,
      'Sentinel inspects every request before routing (blocklist, rate limits, WAF), again after body parsing, and watches the outcome; rejected requests never reach the database',
      `${frame(760, 320)}
${caps(24, 40, 'Stopalava · Sentinel', 11, C.green)}
${DiagramNode(24, 118, 116, 54, 'globe', 'Request')}
${[
  ['onRequest', 'Blocklist · rate limit · WAF', 'shield', 'sentinel'],
  ['preHandler', 'WAF on the parsed body', 'shield', 'sentinel'],
  ['Handler', 'Runs as the caller', 'functions', 'plain'],
  ['onResponse', '404 and 401 bursts', 'shield', 'sentinel'],
]
  .map(
    ([t, cap, ic, tone], i) =>
      DiagramNode(168 + i * 148, 118, 136, 54, ic, t, '', tone) + text(168 + i * 148, 96, cap, 10.5, C.muted, 500),
  )
  .join('\n')}
${arrow(140, 145, 168, 145)}
${[0, 1, 2].map((i) => arrow(304 + i * 148, 145, 316 + i * 148, 145)).join('\n')}
${arrow(236, 172, 236, 214)}${text(246, 204, 'Rejected requests stop here', 11, '#a33a2b', 600)}
${arrow(532, 172, 532, 236)}
${DiagramNode(464, 236, 136, 48, 'db', 'PostgreSQL', '', 'pg')}`,
      FLAT_DEFS,
    ),
  auth: () =>
    svg(
      760,
      300,
      'Auth requests pass Sentinel to Stopalava Auth, which keeps users, sessions and identities in the auth schema of your PostgreSQL',
      RequestFlowDiagram('auth', 'Auth', 'Users & access', [
        'Users, sessions, factors and linked identities live in the auth schema of your database.',
        'Tokens are signed with your keys; auth.uid() exposes the user to row level security.',
        'Email, phone, passkeys, MFA and OAuth / OpenID Connect providers.',
      ]),
      FLAT_DEFS,
    ),
  storage: () =>
    svg(
      760,
      330,
      'Storage keeps object metadata in PostgreSQL under row level security and the bytes on disk or in an S3-compatible bucket',
      RequestFlowDiagram(
        'storage',
        'Storage',
        'Files & objects',
        [
          'Metadata lives in storage.objects, protected by row level security.',
          'Bytes live on disk or in any S3-compatible bucket, under a random object id.',
        ],
        `${arrow(498, 172, 498, 200)}${DiagramNode(412, 200, 172, 46, 'disk', 'Disk or S3', 'The bytes')}`,
        272,
      ),
      FLAT_DEFS,
    ),
  realtime: () =>
    svg(
      760,
      300,
      'Realtime: a row trigger sends only the primary key through NOTIFY; each subscriber’s copy of the row is re-read as that subscriber, so row level security applies',
      RequestFlowDiagram('realtime', 'Realtime', 'Events & presence', [
        'A row trigger sends only the primary key through NOTIFY (no 8 KB limit, no row data).',
        'Each row is re-read as the subscriber before it is sent: RLS applies to every event.',
        'Broadcast and Presence share the same channels and authorization.',
      ]),
      FLAT_DEFS,
    ),
  functions: () =>
    svg(
      760,
      300,
      'Edge Functions run your server-side code behind Sentinel and reach PostgreSQL through the same APIs and rules as everything else',
      RequestFlowDiagram('functions', 'Edge Functions', 'Server-side logic', [
        'Your code runs in an isolated runtime, with versions, previews, tests and schedules.',
        'It reaches the database through the same APIs and row level security as your app.',
      ]),
      FLAT_DEFS,
    ),
  webhooks: () =>
    svg(
      760,
      300,
      'Database webhooks: a row change queues an event in the same transaction; Stopalava delivers it signed to your endpoint, with retries',
      `${frame(760, 300)}
${caps(24, 40, 'Stopalava · Webhooks', 11, C.green)}
${DiagramNode(24, 118, 190, 54, 'db', 'PostgreSQL', 'Row inserted or updated', 'pg')}
${arrow(214, 145, 314, 145)}${text(264, 132, 'same transaction', 10.5, C.muted, 500, ' text-anchor="middle"')}
${DiagramNode(314, 118, 160, 54, 'webhooks', 'Webhooks', 'Queued event')}
${arrow(474, 145, 554, 145)}${text(514, 132, 'signed POST', 10.5, C.muted, 500, ' text-anchor="middle"')}
${DiagramNode(554, 118, 192, 54, 'globe', 'Your endpoint', 'HMAC-SHA256 signature')}
${text(24, 222, '• The event is queued in the same transaction as the change: rolled-back changes are never sent.', 12, C.ink, 500)}
${text(24, 242, '• Deliveries are signed, retried with backoff, and can be replayed or tested from Studio.', 12, C.ink, 500)}`,
      FLAT_DEFS,
    ),
  'self-hosting': () =>
    svg(
      720,
      330,
      'Self-hosting: Stopalava, PostgreSQL and Sentinel run on your own server with Docker; your data stays on your infrastructure',
      `${frame(720, 330)}
${caps(24, 40, 'Stopalava · Self-hosting', 11, C.green)}
<rect x="24" y="60" width="672" height="250" rx="14" fill="#f1f7f3" stroke="${C.line}"/>
${caps(44, 84, 'Your server · Docker Compose', 10, C.green)}
${DiagramNode(44, 100, 200, 54, 'server', 'Stopalava', 'APIs · Studio · Functions')}
${DiagramNode(260, 100, 200, 54, 'shield', 'Sentinel', 'In the request path', 'sentinel')}
${DiagramNode(476, 100, 200, 54, 'db', 'PostgreSQL', 'Your data', 'pg')}
${DiagramNode(44, 176, 200, 54, 'disk', 'Storage', 'Disk or S3-compatible')}
${DiagramNode(260, 176, 200, 54, 'archive', 'Backups', 'Verified · point in time')}
${DiagramNode(476, 176, 200, 54, 'globe', 'Caddy', 'HTTPS in front')}
${text(44, 266, 'One command sets it up (stopalava deploy init); diagnostics, backups and rehearsed upgrades are built in.', 11.5, C.muted, 500)}
${text(44, 286, 'Nothing leaves your infrastructure unless you configure it to.', 11.5, C.muted, 500)}`,
      FLAT_DEFS,
    ),
};

// ---------------------------------------------------------------------------- write / check

const outputs = [
  ...Object.entries(LEVEL2).map(([n, f]) => [path.join(root, 'site/art', `${n}.svg`), f()]),
  // Studio uses the service illustrations in its empty states (Studio serves only its own folder).
  ...['auth', 'storage', 'realtime', 'functions', 'webhooks'].map((n) => [
    path.join(root, 'studio/art', `feature-${n}.svg`),
    LEVEL2[`feature-${n}`](),
  ]),
  ...Object.entries(LEVEL3).map(([n, f]) => [path.join(root, 'docs/images/architecture', `${n}.svg`), f()]),
  // The website's inner pages show the same diagrams (the site serves only its own folder).
  ...Object.entries(LEVEL3).map(([n, f]) => [path.join(root, 'site/art', `diagram-${n}.svg`), f()]),
];
const check = process.argv.includes('--check');
let stale = 0;
for (const [file, content] of outputs) {
  if (check) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
      console.error(`out of date: ${path.relative(root, file)} (run node scripts/brand-art.mjs)`);
      stale++;
    }
    continue;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(path.relative(root, file));
}
if (stale) process.exit(1);
