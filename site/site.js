// BautaBase homepage: mobile navigation, service tabs, reveal on scroll, copy button.

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Navigation: border once scrolled, and the mobile menu.
const nav = document.querySelector('[data-nav]');
const toggle = document.querySelector('[data-nav-toggle]');
const menu = document.getElementById('nav-menu');

const onScroll = () => nav.classList.toggle('is-scrolled', window.scrollY > 8);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();

function setMenu(open) {
  toggle.setAttribute('aria-expanded', String(open));
  menu.classList.toggle('is-open', open);
}
toggle.addEventListener('click', () => setMenu(toggle.getAttribute('aria-expanded') !== 'true'));
menu.addEventListener('click', (e) => {
  if (e.target.closest('a')) setMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    toggle.focus();
  }
});
window.matchMedia('(min-width: 1101px)').addEventListener('change', (e) => {
  if (e.matches) setMenu(false);
});

// Header dropdowns (disclosure pattern): click or keyboard to open; Escape or a click outside closes.
const drops = [...document.querySelectorAll('[data-drop]')];
function setDrop(drop, open) {
  drop.classList.toggle('is-open', open);
  drop.querySelector('button')?.setAttribute('aria-expanded', String(open));
}
for (const drop of drops) {
  drop.querySelector('button')?.addEventListener('click', () => {
    const open = !drop.classList.contains('is-open');
    for (const d of drops) setDrop(d, false);
    setDrop(drop, open);
  });
  drop.addEventListener('focusout', (e) => {
    if (!drop.contains(/** @type {Node | null} */ (e.relatedTarget))) setDrop(drop, false);
  });
}
document.addEventListener('click', (e) => {
  for (const d of drops) if (!d.contains(/** @type {Node} */ (e.target))) setDrop(d, false);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const d of drops)
    if (d.classList.contains('is-open')) {
      setDrop(d, false);
      d.querySelector('button')?.focus();
    }
});

// Service tabs (WAI-ARIA tabs pattern; vertical on wide screens, horizontal on small ones).
for (const root of document.querySelectorAll('[data-tabs]')) {
  const list = root.querySelector('[role="tablist"]');
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  const select = (tab, focus = true) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    }
    if (focus) tab.focus();
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  };
  for (const tab of tabs) tab.addEventListener('click', () => select(tab, false));
  list.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (next) select(tabs[(i + next + tabs.length) % tabs.length]);
    else if (e.key === 'Home') select(tabs[0]);
    else if (e.key === 'End') select(tabs[tabs.length - 1]);
    else return;
    e.preventDefault();
  });
  // The service index is vertical on wide screens and becomes a horizontal strip on small ones.
  if (list.getAttribute('aria-orientation') === 'vertical') {
    const orient = window.matchMedia('(max-width: 800px)');
    const setOrientation = () => list.setAttribute('aria-orientation', orient.matches ? 'horizontal' : 'vertical');
    orient.addEventListener('change', setOrientation);
    setOrientation();
  }
}

// Reveal sections as they scroll into view.
const targets = document.querySelectorAll(
  '.section-head, .services, .schema, .studio, .sentinel-grid, .sentinel-report, .topology, .dev-grid, .layers, .uses, .principles, .start-grid, .paths',
);
if (reduceMotion || !('IntersectionObserver' in window)) {
  for (const el of targets) el.classList.add('in');
} else {
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('in');
        io.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -10% 0px', threshold: 0.08 },
  );
  for (const el of targets) {
    el.classList.add('reveal');
    io.observe(el);
  }
}

// Copy buttons.
for (const button of document.querySelectorAll('[data-copy]')) {
  const status = button.closest('.terminal')?.querySelector('.copy-status');
  button.addEventListener('click', async () => {
    const text = document.querySelector(button.dataset.copy)?.textContent ?? '';
    try {
      await navigator.clipboard.writeText(text);
      if (status) status.textContent = 'Copied to the clipboard.';
    } catch {
      if (status) status.textContent = 'Copying is blocked here: select the text instead.';
    }
    setTimeout(() => status && (status.textContent = ''), 3000);
  });
}

// The architecture console's Sentinel feed: rotate the sample events.
const feed = document.querySelector('.sentinel-feed');
if (feed && !reduceMotion) {
  setInterval(() => {
    if (document.hidden || !feed.firstElementChild) return;
    feed.appendChild(feed.firstElementChild);
  }, 2400);
}

// Highlight the section in view in the header.
const spyLinks = [...document.querySelectorAll('[data-spy]')];
if (spyLinks.length && 'IntersectionObserver' in window) {
  const spy = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const a of spyLinks) a.setAttribute('aria-current', String(a.dataset.spy === entry.target.id));
      }
    },
    { rootMargin: '-40% 0px -55% 0px' },
  );
  for (const a of spyLinks) {
    const section = document.getElementById(a.dataset.spy ?? '');
    if (section) spy.observe(section);
  }
}

// Hero (and the architecture drawing on /platform): the architecture leans very slightly toward a mouse pointer, and the light on the
// database glass follows it. Mouse only, and never with reduced motion.
const stage = document.querySelector('.hx-stage, .hf-stage, .hp-stage');
if (stage && !reduceMotion && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
  let frame = 0;
  let pending = null;
  const apply = () => {
    frame = 0;
    if (!pending) return;
    const r = stage.getBoundingClientRect();
    const x = Math.max(-1, Math.min(1, ((pending.x - r.left) / r.width) * 2 - 1));
    const y = Math.max(-1, Math.min(1, ((pending.y - r.top) / r.height) * 2 - 1));
    stage.style.setProperty('--tx', x.toFixed(3));
    stage.style.setProperty('--ty', y.toFixed(3));
    stage.classList.add('is-tilting');
  };
  stage.addEventListener('pointermove', (e) => {
    pending = { x: e.clientX, y: e.clientY };
    if (!frame) frame = window.requestAnimationFrame(apply);
  });
  stage.addEventListener('pointerleave', () => {
    pending = null;
    stage.classList.remove('is-tilting');
    stage.style.setProperty('--tx', '0');
    stage.style.setProperty('--ty', '0');
  });
}

// Hero animations pause while the hero is out of view, to save the visitor's battery.
const hero = document.querySelector('.hx');
if (hero && 'IntersectionObserver' in window) {
  new window.IntersectionObserver(([entry]) => hero.classList.toggle('is-offscreen', !entry.isIntersecting)).observe(
    hero,
  );
}

// Documentation: the sidebar is a <details> so it collapses on phones; on wide screens it stays open.
const docsMenu = document.querySelector('.docs-menu');
if (docsMenu && window.matchMedia('(min-width: 961px)').matches) docsMenu.open = true;

// Pricing: one deployment model at a time, monthly or annual prices. Without this script both
// models are shown, with monthly prices and the annual price beside them.
const pricing = document.querySelector('[data-pricing]');
if (pricing) {
  pricing.hidden = false;
  const tabs = [...pricing.querySelectorAll('[role="tab"]')];
  const show = (model, focus) => {
    for (const t of tabs) {
      const on = t.dataset.model === model;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      if (on && focus) t.focus();
    }
    for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== model;
  };
  for (const t of tabs) {
    t.addEventListener('click', () => show(t.dataset.model, false));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const i = tabs.indexOf(t) + (e.key === 'ArrowRight' ? 1 : -1);
      show(tabs[(i + tabs.length) % tabs.length].dataset.model, true);
    });
  }
  const billing = [...pricing.querySelectorAll('[data-billing]')];
  for (const b of billing)
    b.addEventListener('click', () => {
      for (const o of billing) o.setAttribute('aria-pressed', String(o === b));
      for (const el of document.querySelectorAll('[data-monthly]'))
        el.textContent = el.dataset[b.dataset.billing] ?? '';
    });
  show(location.hash === '#self-hosted' ? 'self-hosted' : 'cloud', false);
}
