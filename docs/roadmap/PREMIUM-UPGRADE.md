# Premium upgrade: an honest review and 240 upgrades

Written on 2026-12-25 after looking again at Studio's pages, the new navigation and the public site.
It is a proposal for the owner to choose from. Nothing in it is built yet, and nothing in it changes
BautaBase's API contracts, data or integrations unless an item says so. Items marked **(approval)** need
a new dependency, an image, spending or a change to a public contract (master mandate, section 13).

## Is it professional and premium today?

**Professional: mostly yes. Premium and top tier: not yet.**

What holds up:

- The breadth is real. Almost every Supabase dashboard heading has a working page behind it, plus
  Sentinel, failover, SCIM, SAML and more that Supabase doesn't have.
- The shell is now a clear hierarchy: grouped navigation, a menu for each workspace, breadcrumbs,
  a command menu and a branch switcher.
- Permissions, audit and safety checks are consistent, and there are browser tests for each page.

What keeps it from looking premium:

1. **The palette.** Warm beige paper and deep green read as calm, but also as dated and a little
   flat. Top-tier consoles (Linear, Vercel, Supabase, Stripe) use a near-neutral base, one sharp
   accent and very deliberate contrast, with a dark mode that is designed, not inverted.
2. **Density and rhythm.** Body text is a sensible 13.5 px, but rows and menu entries are tall (34–36 px),
   headers and gaps are generous and many pages leave half the screen empty. Information per screen
   is low.
3. **Pages are mostly text and tables.** The Overview is a list of facts and a checklist; there are
   few live charts, status visuals or previews. A premium console _shows_ the system.
4. **Little motion or feedback.** Pages swap in at once with a "Loading…" line; no skeletons, no
   transitions, no optimistic updates, no progress for long jobs.
5. **Inconsistent components.** Buttons, chips, segmented controls and tabs come in several sizes;
   some pages use plain links where an action button belongs.
6. **The engine behind Studio.** Studio is hand-written DOM code (about 47 000 lines of JavaScript
   with `h()` helpers): no components with state, no virtualised lists, a full re-render on each
   route and no shared data cache. It works, but it limits how smooth and fast it can feel at scale.
7. **Studio and the website don't match.** The public site is already close to premium: a serif
   headline, a layered architecture picture with depth and soft shadows, and generous but deliberate
   spacing. Studio, which people use every day, has none of that care yet. What the site still lacks
   is motion, an interactive demo and customer proof.

## How to read the list

Each group starts with the items that change the most for the least effort. **E** items are about the
engine: Studio's front-end runtime and the server under it. The owner picks; then each picked group
becomes a phase with its own plan, tests and screenshots for approval, like the navigation was.

## 1. Studio engine (front end)

1. **(approval)** Move Studio to a component framework with fine-grained reactivity (for example
   Preact with Signals or SolidJS, about 10 KB), page by page behind the same router, so no
   address changes.
2. A shared data cache for admin API calls: deduplicate, keep data fresh in the background, and
   refetch when the tab is focused again.
3. Route-level code splitting: load each workspace's code only when it opens.
4. Virtualised tables and lists, so a million-row table or a long log scrolls at 60 fps.
5. Optimistic updates with rollback for common edits (rename, toggle, delete).
6. Skeleton screens shaped like each page, instead of "Loading…".
7. Keep a page's state when you go back (scroll position, filters, open panels).
8. Prefetch a workspace's data when its menu entry is hovered.
9. A Service Worker that caches Studio's assets for instant reloads and works on a weak network.
10. Web Workers for heavy work in the browser: CSV parsing, diffing, syntax highlighting.
11. A typed admin API client generated from the OpenAPI document, used everywhere.
12. An error boundary for each page: a failed widget shows a retry, not a broken page.
13. One live connection for Studio (WebSocket or server-sent events) that pushes changes instead of
    polling.
14. A real-user performance budget enforced in CI: page weight, interaction delay, layout shift.
15. Strict TypeScript across Studio, which is checked JavaScript today.
16. Component-level visual regression tests (pixel diffs) for every design-system piece.
17. A component explorer (storybook-like) that runs from the repo, without a new service.
18. Accessibility checks run on every page in CI (axe rules), failing the build on a regression.

## 2. Server engine

19. Streaming responses for large REST reads (rows as they arrive, not buffered).
20. HTTP/2 and HTTP/3 support at the edge, with response compression that adapts per client.
21. A query planner cache for REST: prepared statements reused across requests per role.
22. Connection pooling in transaction mode as the default for the API, with per-tenant limits.
23. Read routing: send safe reads to replicas automatically, with a freshness guarantee per request.
24. Request coalescing for identical hot reads in the same moment.
25. A response cache with row-level invalidation from logical replication.
26. Background jobs on a durable queue with priorities, retries and a dashboard of their own.
27. A worker pool for CPU-heavy work (image resizing, scanning) so the API stays responsive.
28. Zero-downtime deploys: drain connections, hand over WebSockets, and roll back automatically when
    health checks fail.
29. Built-in profiling: sample CPU and memory on demand from Studio, as a flame graph.
30. OpenTelemetry traces from the edge to the database, viewable in Studio.
31. Adaptive rate limits that learn each client's normal load.
32. **(approval)** Edge Function runtimes for Node/TS and then Python, in isolated images (N1).
33. **(approval)** Keys in an external KMS through a provider-independent layer (N2).
34. Multi-region read replicas and failover (N4; architecture only for now).
35. A Terraform-ready API: everything Studio does is idempotent and addressable (N5).
36. Load tests in CI with published numbers per release, so performance claims are measured.

## 3. Visual identity and design system

37. A new palette: neutral greys with one precise accent, tuned for contrast in light and dark.
38. A dark mode designed on its own (surfaces, elevations, accent shifts), as the default for new
    users if they prefer it.
39. Density settings: compact, comfortable and spacious, saved per member.
40. A tighter type scale for consoles: 13 px body, 12 px labels, tabular figures for every number.
41. One button family: primary, secondary, ghost, danger; three sizes; loading and disabled states.
42. One form-control family with consistent heights, focus rings and inline validation.
43. Elevation tokens: hairline borders, soft shadows and layered surfaces for depth.
44. A refined icon set at 16 px and 20 px with matching stroke widths.
45. Status colours reserved for status, with icons and words, never colour alone.
46. Motion tokens: durations and easings for panels, dialogs, toasts and lists, honouring reduced
    motion.
47. Empty states with illustrations and one clear first action, written for each workspace.
48. Branded loading and transition moments (a subtle mark animation, not a spinner).
49. A design-token file shared by Studio and the website, so they look like one product.
50. High-contrast and forced-colours themes for accessibility.
51. Colour-blind-safe chart palettes, validated in CI.
52. Custom scrollbars, selection colours and focus styles that match the brand.
53. Per-project accent colours, so several projects are easy to tell apart.
54. A printable style for reports and invoices.

## 4. Navigation and shell

55. A project switcher with search, recents and favourites in the header.
56. Pin workspaces or pages to the top of the navigation.
57. Recently visited pages in the command menu.
58. Tabs inside Studio: keep several tables, queries or logs open side by side.
59. Split view: two pages at once (for example the table and its policies).
60. A resizable workspace menu, remembered per member.
61. Keyboard navigation for everything, with a shortcut sheet (`?`).
62. Breadcrumbs with a dropdown at each level to jump to siblings.
63. A global "what changed" activity feed in the header.
64. Notifications grouped by severity, with snooze and rules.
65. A status bar: connection, region, branch, latency and running jobs.
66. Deep links that restore the whole view (filters, sort, selection).
67. A focus mode that hides the navigation for editors.
68. A guided tour for new members, skippable and resumable.
69. Contextual help: each page links to its docs section and a short video.
70. Mobile Studio: a designed phone layout for monitoring and incident response.

## 5. Overview and command centre

71. Live health tiles: API, database, auth, storage, functions and realtime, each with a sparkline.
72. Request volume, error rate and latency (p50, p95, p99) charts with a time-range picker.
73. A topology map that animates live traffic between components.
74. An incident banner when something is degraded, with a link to the cause.
75. Cost and usage forecast for the month.
76. A security score with the top three fixes.
77. Recent deploys, migrations and config changes in one timeline.
78. Top slow queries and top errors, one click from the fix.
79. Customisable dashboards: members arrange the tiles they care about.
80. Shareable read-only dashboard links for stakeholders.

## 6. Database workspace

81. A spreadsheet-grade table editor: frozen columns, multi-cell selection, fill-down, paste from
    Excel.
82. Inline foreign-key previews and jump-to-row.
83. A visual schema designer with drag-to-relate and generated migrations.
84. Live ER diagram that updates as the schema changes.
85. A query builder for people who don't write SQL, which produces SQL.
86. SQL editor with completion from the live schema, formatting, linting and snippets.
87. Query plans drawn as a tree with costs, and suggested indexes.
88. Saved queries shared with the team, with version history.
89. Query results as charts in one click.
90. Data import wizard for CSV, JSON, Excel and Parquet with type detection.
91. Data export with schedules (to S3 or email).
92. Row history: who changed a row and when, with restore (where auditing is on).
93. A policy simulator: see which rows a user would see under row level security.
94. Index advisor that tests a suggested index on a branch before applying.
95. Table health: bloat, vacuum and size trends.
96. Column statistics and data-quality checks (nulls, duplicates, outliers).
97. Branch diff of data, not only schema.
98. Point-in-time preview: browse a table as it was at a past moment.
99. Extensions gallery with descriptions, compatibility and one-click enable.
100.  A migration timeline with risk ratings and one-click rollback where safe.

## 7. Authentication workspace

101. A user profile page with sessions, devices, identities, MFA and audit in one view.
102. User segments and filters saved as views.
103. Bulk actions on users (invite, disable, export).
104. A sign-in flow designer that previews the hosted pages live.
105. Hosted, brandable sign-in pages with themes.
106. Passwordless and passkey-first templates.
107. Risk-based sign-in (new device, impossible travel) with step-up.
108. Session analytics: active users, retention and sign-in methods over time.
109. Email template editor with live preview and test sends.
110. Organisation and team support for B2B apps (multi-tenant users).
111. Roles and permissions for end users, managed in the UI.
112. User impersonation for support, fully audited.
113. Device trust and session revocation by device.
114. Leaked-password checks against breach lists, done without sending the full password hash.
115. A sign-in log map and anomaly alerts.

## 8. Storage workspace

116. A file browser with grid and list views, thumbnails and previews.
117. Drag-and-drop uploads with progress, pause and resume.
118. Image transformations previewed live (resize, crop, format).
119. A media library with search by name, type and metadata.
120. Lifecycle rules (move to cold storage, expire) in the UI.
121. Signed-URL generator with expiry and a QR code.
122. Per-bucket usage and bandwidth charts.
123. Virus-scan results and quarantine view.
124. CDN cache status and purge per file.
125. Versioned objects with restore.

## 9. Edge Functions workspace

126. An in-browser code editor with types, completion and inline errors.
127. Deploy from the browser with a diff against the running version.
128. Live logs streaming next to the code.
129. A request tester with saved requests and environments.
130. Per-function metrics: invocations, duration, errors and cold starts.
131. Function templates gallery (Stripe webhook, OpenAI proxy, image pipeline...).
132. Step-through traces for a single invocation.
133. Secrets per environment with rotation reminders.
134. Scheduled functions in a calendar view.
135. Gradual rollouts: send a share of traffic to a new version.

## 10. Realtime, webhooks and workflows

136. A realtime inspector that shows channels, presence and messages live.
137. Message replay for debugging.
138. Webhook delivery timeline with retry, replay and payload diff.
139. A visual workflow builder (drag steps, branches and waits).
140. Workflow run history with step timings and inputs and outputs.
141. Event catalogue: every event BautaBase emits, with schemas and examples.
142. Test events sent from the UI.
143. Dead-letter handling with bulk replay.

## 11. Connect and developer experience

144. Connect: framework detection from a pasted package.json or a GitHub repository.
145. Copy a complete starter project (zip) for the chosen framework.
146. One-click "open in StackBlitz or Codespaces" starters.
147. Live connection test from the browser, with a green tick when the app connects.
148. Environment-variable export for Vercel, Netlify, Docker and Kubernetes.
149. Generated types downloadable per language, refreshed on schema change.
150. An API playground with authentication pre-filled and request history.
151. API documentation generated per project, with examples in every SDK language.
152. A CLI with interactive prompts and shell completion.
153. Local development that mirrors production (`bauta dev`) with seed data.
154. VS Code extension: schema browser, SQL runner and function deploy.
155. GitHub app: preview branches per pull request with comments of the preview URL.
156. Migration review in pull requests (risk, diff, rollback plan).
157. SDK quick-start videos on each Connect tab.
158. MCP: one-click setup buttons for each AI client, with a test call.
159. An AI assistant grounded in this project's schema and docs, with citations.
160. Code samples that copy with the project's real keys masked until revealed.

## 12. Observability

161. A log explorer with a query language, saved searches and live tail.
162. Log patterns: group similar lines automatically.
163. Traces linked to logs and to slow queries.
164. Alerts with rules, channels (email, Slack, PagerDuty, webhook) and quiet hours.
165. Service-level objectives with error budgets and burn-rate alerts.
166. Incident timeline: what changed before a spike.
167. Synthetic checks from outside (uptime and latency per region).
168. A public status page for the project.
169. Anomaly detection on traffic and errors.
170. Exports to Grafana, Datadog and other tools through OpenTelemetry.

## 13. Security (Sentinel)

171. A security centre with a posture score and trend.
172. Attack map: blocked requests by country and rule, live.
173. Rule editor with test traffic and dry-run mode.
174. Bot detection with challenge pages.
175. Secret scanning for code and logs, with rotation helpers.
176. Compliance evidence packs (SOC 2, ISO 27001, GDPR) generated from real settings.
177. Data residency controls and reports.
178. Field-level encryption managed in the UI.
179. Just-in-time privileged access with approvals, already partly built, made visual.
180. Security notices emailed with a weekly digest.

## 14. Teams, organisations and administration

181. Organisation home: all projects, members, usage and bills.
182. Roles with a permission matrix editor.
183. Approval flows for risky actions (production SQL, deletes).
184. Change requests: propose a config change, review, apply.
185. Activity audit with filters and export, per member.
186. SSO and SCIM setup wizards (SAML and OIDC) with test sign-ins.
187. Member sessions and device management.
188. Project templates for new projects.
189. Project transfer between organisations.
190. Usage quotas per project and per team.

## 15. Billing and plans (after Stripe)

191. Plans page with live usage against each limit.
192. Invoices and receipts with PDF download.
193. Spend alerts and caps.
194. Add-ons (more compute, storage, PITR) bought in the UI.
195. Cost breakdown by service and project.
196. Reseller and agency billing for clients.

## 16. Reliability and data safety

197. Backups dashboard with a restore drill button that proves restores work.
198. PITR slider: pick a time and preview before restoring.
199. Failover drills from the UI with a report.
200. Disaster-recovery runbook generated from the real setup.
201. Read replica lag charts and automatic routing switches.
202. Maintenance windows with notifications.
203. Change freeze mode for launches.
204. Upgrade assistant for BautaBase and PostgreSQL versions with a dry run on a branch.

## 17. Performance as a feature

205. Studio first load under one second on a mid-range laptop, measured in CI.
206. Instant navigation between pages (under 100 ms) from the data cache.
207. Benchmark page published per release (requests per second, latency).
208. Database performance insights with plain-language advice.
209. Automatic index and vacuum suggestions applied on a schedule, if approved.
210. Edge caching for public REST reads with per-route rules.

## 18. Public website and brand

211. A hero with a live, interactive product demo (a real sandbox project).
212. Product tours as short looping videos for each workspace.
213. A comparison page with Supabase, Firebase and Appwrite, with sources.
214. Customer stories and logos (only real ones, with permission).
215. A pricing calculator.
216. Docs with search, versioning, copy buttons and "run this" sandboxes.
217. A changelog page with visuals for each release.
218. A templates gallery of starter apps.
219. A community page (forum, Discord, GitHub discussions).
220. A trust centre: security, compliance, uptime and subprocessors.
221. Localised site and docs (Norwegian first, then other languages).
222. Blog with engineering deep dives.
223. A brand book: logo, colours, type and voice, for partners.
224. SEO and social cards generated per page.

## 19. Accessibility and internationalisation

225. WCAG 2.2 AA across Studio, checked in CI.
226. Screen-reader announcements for live updates.
227. Full keyboard operation of the table editor and SQL editor.
228. Studio translated (Norwegian, English, then more), with date and number formats per locale.
229. Right-to-left layout support.
230. Text scaling to 200% without loss.

## 20. Trust and polish details

231. Every destructive action shows exactly what will happen, with an undo where possible.
232. Every long job shows progress, time left and a cancel button.
233. Every error says what went wrong, why and what to do next, with a request id.
234. Every number has its unit and a tooltip with the exact value.
235. Every time shows relative and absolute (hover), in the member's time zone.
236. Every list can be filtered, sorted, exported and saved as a view.
237. Every setting shows who last changed it and when.
238. Every page has a "copy link" and a "share view" action.
239. Every empty page teaches the next step.
240. Release notes inside Studio, shown once after an upgrade.

## Suggested order

1. **Visual identity and design system (3)**, then apply it to the shell and Overview (5). This is the
   change people notice first.
2. **Studio engine (1)**, done page by page behind the existing router, so nothing breaks.
3. **Database, Authentication and Storage workspaces (6–8)**, the pages people use most.
4. **Server engine (2)** items that make the speed visible (19–31, 205–210).
5. The rest by owner priority.

Each phase ends with screenshots for approval before it is pushed, as the navigation did.
