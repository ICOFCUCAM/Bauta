# Archived hero: the stepped emerald foundation

The homepage hero as it was from commit `2312f10` to `9780fd2` (live as deploy `stopalava-2989f9f8`):
applications, Sentinel and PostgreSQL standing on a four-tier emerald foundation (your
infrastructure, Sentinel security, services, PostgreSQL). It was replaced by the earlier
framed-card hero (from commit `e49298e`), which is the one in `site/` now.

The drawing itself is also live on the platform overview (`/platform`), in an "Architecture"
section: `scripts/site-architecture.html` holds its markup (classes renamed `hx-` to `hf-` so it
can't clash with the homepage hero), and its styles are the `hf-*` block at the end of
`site/site.css`.

![The archived hero](hero.webp)

- `hero.html`: the hero section of `site/index.html`.
- `site.css`: the whole stylesheet it was drawn with (the hero rules are spread through it).
- `hero.webp`: how it looked at 1440 px.

To bring it back, restore both files from the last commit that had it:

```bash
git checkout 9780fd2 -- site/index.html site/site.css
```

Then re-apply anything added to those two files since (`git log 9780fd2..HEAD -- site/`).
