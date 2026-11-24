# Archived hero: the hard-drive platter

The homepage hero from commit `9035340` to `7ec0082` (2026-11-24): applications, Sentinel and
PostgreSQL standing on a hard-drive platter, with the green line entering the spindle, a read/write
arm, a slow spin and edge shading. It was replaced by the sculptural foundation (`ef24feb`), then
the stepped four-tier foundation (`2312f10`, archived in `../hero-foundation/`).

It is kept as the architectural reference for the connections, service nodes and PostgreSQL
composition, which the site's three-level visual system (`854355e`) is built from.

![The archived platter hero](hero.webp)

- `hero.webp`: how it looked at 1440 px, captured from commit `7ec0082`.
- `drawing@2x.png`: the drawing alone at twice the resolution (1276×1258), for slides and documents.
- `hero.html`: the hero section of `site/index.html` at that commit.
- `site.css`: the whole stylesheet it was drawn with (the hero rules are spread through it).

To see it again, check out that commit's two files:

```bash
git checkout 7ec0082 -- site/index.html site/site.css
```

Then re-apply anything added to those two files since (`git log 7ec0082..HEAD -- site/`).
