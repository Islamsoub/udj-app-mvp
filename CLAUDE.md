# Global Claude Instructions

These rules apply to every project.

## Root Cause

No quick fixes. Always diagnose to the root cause and devise proper solutions. Never apply patches or workarounds unless the user explicitly asks.

---

## Security & Secrets

- Never hardcode secrets or commit them to git
- Use separate API tokens/credentials for dev, staging, and prod environments
- Validate all input server-side — never trust client data
- Add rate limiting on auth and write operations

## Architecture & Code Quality

- Design architecture before building — do not let it emerge from spaghetti
- Break up large view controllers/components early
- Wrap external API calls in a clean service layer (easier to cache, swap, or extend later)
- Version database schema changes through proper migrations
- Use real feature flags, not commented-out code

## Observability

- Add crash reporting from day one
- Implement persistent logging (not just console output)
- Include a /health endpoint for every service

## Environments & Deployment

- Maintain a real staging environment that mirrors production
- Set CORS to specific origins, never *
- Set up CI/CD early — deploys come from the pipeline, not a laptop
- Document how to run, build, and deploy the project

## Testing & Resilience

- Test unhappy paths: network failures, unexpected API responses, malformed data
- Test backup restores at least once — do not wait for an emergency
- Do not assume the happy path is sufficient

## Time Handling

- Store all timestamps in UTC
- Convert to local time only on display

## Discipline

- Fix hacky code now or create a tracked ticket with a deadline — later never comes
- Do not skip fundamentals just because the code compiles and runs

---

# Repository map

One repo, four deployables. Every rule below is scoped to one of them — check
which before applying it.

| Folder | What | Stack | CI job |
|---|---|---|---|
| `/` (app, components, hooks, services, stores, constants, locales) | Student mobile app | React Native + Expo, TypeScript | `check` |
| `admin/` | Admin portal | Next.js 16 App Router, React 19, Tailwind 4 | `admin` |
| `pwa/` | Student web app | Next.js 16 App Router, React 19, CSS Modules | `pwa` |
| `backend/` | API | Express 5, Prisma 5, Postgres (Supabase) | `backend` |

Live addresses:
- Landing page: https://unipocket.io
- Student website (pwa/): https://app.unipocket.io
- Admin portal (admin/): https://admin.unipocket.io
- API (backend/): https://api.unipocket.io

The old pwa-test, admin-test and api-test addresses no longer exist.

Hosting:
- backend/ runs on Render and auto-deploys from `develop`.
- pwa/ and admin/ run on Cloudflare Workers (OpenNext, each folder's
  wrangler.jsonc). Both redeploy on their own a few minutes after a merge to
  `develop`.
- The landing page is not in `develop`: its folder `landing/` (static HTML,
  privacy page included) lives on the branch `feature/landing-page`.

`admin/`, `pwa/` and `backend/` each install independently, with their own
package.json and lockfile. Run npm inside the folder you are working in, never
at the repo root for those three.

CI (.github/workflows/ci.yml) typechecks all four, runs expo-doctor on the app
and builds pwa/. It runs no tests. Run them by hand before a pull request:
`npm test` at the repo root (app helpers, node --test) and in backend/
(tsx --test).

Design reference lives in `design/spec-pack/` — screen specs, tokens, assets
and reference renders exported from Claude Design. See its INDEX.md.

---

# Mobile app (React Native / Expo) — rules

Everything in this section applies to the Expo app at the repo root only. The
admin portal, the PWA and the backend have their own sections below.

## Project overview
Offline-first student mobile app for Universite de Djibouti.
Stack: React Native + Expo (TypeScript), expo-router, expo-sqlite (SQLCipher), expo-secure-store, Zustand, axios, i18next/react-i18next, Node.js backend, PostgreSQL (Supabase), Prisma.
Data layer: the custom `useOfflineQuery` hook (hooks/useOfflineQuery.ts) is the primary data-fetching layer for every server-backed screen — NOT TanStack Query directly. `@tanstack/react-query` is installed but screens read/write through useOfflineQuery's stale-while-revalidate flow (getCached → fetchFresh → updateCache → re-read canonical from SQLite). When adding a data screen, use useOfflineQuery; do not call useQuery directly.
Platforms: Android-first. iOS secondary (no announcement until Phase 2).
Languages: French (LTR, default) + Arabic (RTL).

## Critical rules
- ALWAYS use --legacy-peer-deps for every npm install. No exceptions.
- NEVER use AsyncStorage for tokens. JWT and refresh token go in expo-secure-store only.
- NEVER hardcode hex colors. Always reference constants/theme.ts tokens.
- NEVER use arbitrary spacing values (5px, 7px, 11px etc). Use the 8px grid from theme.ts.
- NEVER use FlatList. Always use @shopify/flash-list for all lists.
- Numbers, times, and student IDs always render in Plus Jakarta Sans regardless of active language (even in Arabic mode).
- All layouts use start/end instead of left/right in StyleSheet for RTL compatibility.
- Always use SafeAreaView from react-native-safe-area-context. Never the RN built-in.
- Minimum touch target: 44x44px on all tappable elements. Use hitSlop to extend small elements.
- Never show a blank screen. Always render cached SQLite data behind skeletons or error states.
- Every user-facing string goes through i18next — never hardcode text in components.
- RTL layout must be tested for every UI change. A feature is not done until it works in both FR and AR.

## Branch workflow
- main: protected, release only. Never commit directly.
- develop: integration branch. Feature branches merge here.
- feature/screen-name: one per screen or task. Always branch from develop.
  fix/, feat/ and docs/ prefixes are used the same way.
- develop refuses direct pushes: every change arrives through a pull request.
- Islam merges each pull request himself, one at a time, with a merge commit
  (never squash), locked to the commit that was reviewed:
  `gh pr merge <n> --merge --match-head-commit <sha> --repo Islamsoub/udj-app-mvp`.
  No merge-all loops.

## Design system — Sagal handoff (source of truth)

### Primary color: JADE GREEN (not blue — training round is discarded)
- jade50:  #E6F7F1  (tag backgrounds, tints)
- jade100: #B3E4D3  (border on jade backgrounds)
- jade200: #7FCEAF  (light accent)
- jade300: #3FB88E  (light interactive)
- jade400: #1D9E75  (PRIMARY — all CTAs, active tabs, brand accents)
- jade600: #0F6E56  (hover, pressed state)
- jade900: #0A3D2E  (splash screen background ONLY)
- jadeDM:  #2ECC96  (dark mode primary)

### Semantic colors
- warning:  #F59E0B  (attendance alerts, at-risk)
- danger:   #EF4444  (errors, lockout, grade risk)
- info:     #3B82F6  (news, announcements, loading)
- exam:     #8B5CF6  (exam slots, session expired)
- offline:  #F97316  (offline banner dot)
- success:  #1D9E75  (same as jade400)

### Surface colors (light mode)
- background:    #F5F7F6
- surface:       #FFFFFF  (cards, modals, inputs)
- border:        #E8ECE9
- textPrimary:   #1C2320
- textSecondary: #6B7B74
- textTertiary:  #9EADA7  (placeholder, disabled)

### Dark mode surfaces
- dmBgDeep:    #0D1512
- dmBgPrimary: #141E1A
- dmSurface:   #1C2B26
- dmCard:      #243328

### Fonts (all bundled locally in assets/fonts/ — never load from Google Fonts at runtime)
- Body/UI: Plus Jakarta Sans (weights: 300, 400, 500, 600, 700, 800)
- Arabic:  Noto Naskh Arabic
- Mono:    DM Mono (student IDs, times, version numbers)

### Typography scale
- H1:       FR 28px/800, lh 1.15, ls -0.02em | AR 30px/700, lh 1.3
- H2:       FR 22px/700, lh 1.2              | AR 24px/700, lh 1.35
- H3:       FR 18px/600, lh 1.3              | AR 19px/600, lh 1.4
- Body:     FR 14px/400, lh 1.6              | AR 15px/400, lh 1.8
- BodySM:   FR 12px/400, lh 1.6              | AR 13px/400, lh 1.7
- Caption:  FR 11px/500, ls 0.02em           | AR uses BodySM
- Label:    FR 10px/600 UPPERCASE ls 0.1em   | AR uses Caption
- NumberGPA: 36px/800, lh 1, ls -0.03em     | ALWAYS Plus Jakarta Sans
- Mono:     DM Mono 12px/400                | ALWAYS Plus Jakarta Sans in AR mode

### Spacing (8px base grid — no arbitrary values ever)
- sp2:  2px   (icon-text tight gap)
- sp4:  4px   (badge padding vertical)
- sp6:  6px   (label-value gap in grade cells)
- sp8:  8px   (BASE UNIT)
- sp12: 12px  (card padding vertical)
- sp16: 16px  (card padding, list item padding)
- sp20: 20px  (section gaps within screen)
- sp24: 24px  (screen horizontal padding)
- sp32: 32px  (between sections on same screen)
- sp48: 48px  (header bar height, bottom nav height)
- sp64: 64px  (scroll padding-bottom above nav)

### Border radius
- rSm:   6px    (small buttons)
- rMd:   8px    (inputs, chips)
- rLg:   12px   (buttons, cards)
- rXl:   16px   (large cards)
- r2xl:  20px   (modals, bottom sheets)
- rFull: 9999px (pills, tags, avatars)

### Bottom navigation bar
- Height: 56px + safe area inset
- Background: #FFFFFF, top border: 1px solid #E8ECE9
- Icon: 24x24px SVG stroke-only
- Inactive stroke: #9EADA7 | Active stroke: #1D9E75
- Active icon background: #E6F7F1 pill (12px radius)
- Label: 10px / 500 inactive / 700 active
- AR mode: tab order mirrors — Profil leftmost, Accueil rightmost

### Skeleton shimmer
- Colors: #E8ECE9 to #D4EDE5 (jade tint) to #E8ECE9
- Animation: 1.6s ease-in-out infinite
- Must mirror exact layout of loaded state — same heights, same positions

### Offline banner
- Background: #FFEDD5, border: #FBD38D, dot: #F97316, text: #9A3412
- Full-width below header, non-dismissable, shows last sync timestamp
- Auto-appears on network drop, auto-dismisses on reconnect

## SQLite schema (do not modify without a migration)
Defined in services/db.ts. The DB is encrypted with SQLCipher AES-256 (see Security decisions). An 8th meta table, `schema_version`, tracks the migration version. New columns are added via additive `ALTER TABLE` migrations (addColumnSafe), never by editing the base CREATE TABLE.
- schedules: id, student_id, subject_name, subject_code, lecturer_name, room, day_of_week, start_time, end_time, semester, is_exam DEFAULT 0, cached_at (+ coefficient, subject_name_ar via migration)
- grades: id, student_id, subject_code, semester, cc_score, exam_score, final_score, coefficient, passed, cached_at (+ subject_name, subject_name_ar via migration)
- news_cache: id, title, body, category, published_at, bookmarked DEFAULT 0, read DEFAULT 0, cached_at
- student_profile: student_id PK, name, programme, faculty, year, photo_url, cached_at
- attendance: id, student_id, subject_code, sessions_total, sessions_present, threshold DEFAULT 0.85, cached_at
- notifications: id PK, type, title_fr, body_fr, is_read DEFAULT 0, created_at, cached_at
- course_notes: id PK, subject_code, day_of_week, note, created_at (+ server_id, upload_failed, student_id via migration). The server (/student/course-notes) is the source of truth; this table holds copies of server notes, plus notes written before the server stored them (pending upload) or refused by it (device only). Logout keeps the last two: they exist nowhere else (services/courseNotesStore.ts).

Also cache, cleared with their main table: news_categories; attendance_absences and attendance_summary (with attendance); grades_summary (with grades).
saved_articles (services/savedArticlesStore.ts): the student's saved news, server-backed (/student/saved-articles); news_cache.bookmarked is derived from it.

Not cache, also in the encrypted database (new tables, no base CREATE TABLE edited):
- card_codes: student_id PK, prefix, first_minute, macs, clock_offset_ms, fetched_at — the next 24 h of signed student-card codes (services/studentCard.ts). Refilled online when under 12 h is left. Deleted on logout, not by "clear cache".
- session_student: one row, the signed-in profile as JSON (services/sessionStudent.ts), created on first use. Lets a cold start without a connection enter the app as that student. Deleted on logout and when the server refuses the session.

## API
- Base URL from .env EXPO_PUBLIC_API_URL — never hardcode
- All requests use HTTPS. HTTP rejected.
- JWT access token: 15min TTL. Refresh token: 30 days. Both in expo-secure-store.
- 401 response: trigger SessionExpiredSheet via Zustand flag — never navigate away from current screen.
- Sign out only when the server refuses the session (no refresh token, 401 or 403 on refresh — `sessionRefused` in services/api.ts). No answer, a timeout or a 5xx keeps the session and the cached data.
- One refresh in flight for the whole app (`refreshTokens` in services/api.ts). Never post /auth/refresh anywhere else: the backend rotates on use, and a second use of the same token is refused.
- Cold start without a connection: restoreSession returns 'offline' and the app opens on cached data; the session is finished when the network returns.
- Rate limit on /auth/login: 10 req/min per IP.

## Screens (18 route screens in app/ + error boundary)
Original MVP scope was 13; the app has since grown. Actual route files in app/ (excluding _layout.tsx and the index redirect):

Auth group (app/(auth)/):
01. Splash                 — 2 states, no nav, dark bg #0A3D2E only
02. Login                  — 5 states, no nav, RTL required, biometric
03. Onboarding             — multi-step, no nav, RTL required

Tabs group (app/(tabs)/):
04. Home/Agenda            — 6 states, Tab 1, RTL, full offline
05. Schedule               — 6 states, Tab 2, RTL, full offline
06. Grades                 — 6 states, Tab 3, RTL, full offline
07. News                   — 6 states, Tab 4, RTL, partial offline
08. Profile/QR             — 6 states, Tab 5, RTL, QR offline

Root stack (app/):
09. Attendance             — 6 states, stack from Home, RTL, per-record justification
10. Article Reader         — push onto NewsStack, RTL
11. Notifications          — grouped by date, unread dots
12. Settings               — stack from Profile, RTL
13. Info Center            — FAQ, contacts, forms
14. Programme Detail       — programme info page
15. Faculty Detail         — faculty info page
16. Storage Detail         — cache breakdown + per-table clearing
17. Account Info           — account details
18. Verify Card            — camera scanner for student cards (public check, POST /verify/card), from Settings
    _layout.tsx            — exports ErrorBoundary, the global Expo Router error boundary

Bottom-sheet modals (not routes — rendered in-screen): Course Detail Sheet, Grade Calculator Sheet, GPA History Sheet, Justify Sheet.

## Out of scope for MVP
- Moodle LMS integration
- QR attendance check-in for lecturers
- Student-lecturer messaging
- Tuition fee payment
- Digital library
- AI study assistant
- iOS App Store announcement
- Self-service password reset (admin-assisted only in MVP)

## Performance targets (all must pass before launch)
- Screen load on 3G: < 3s to full content
- Skeleton appearance: < 500ms from tap
- SQLite reads: < 200ms
- APK installed size: < 30MB
- List scroll: 60fps minimum
- QR generation: < 100ms local
- Push notification delivery: < 30s end-to-end
- Backend P95: < 500ms all GET endpoints
- Crash-free sessions: > 99.5% (Sentry)

## Security rules (all P0)
- Student A JWT must return 403 on Student B resources — test with 2 accounts before every release
- bcrypt cost factor 12. Never plaintext passwords.
- No PII in logs — strip student ID, name, grades from all error reports
- QR: HMAC-SHA256 signed, 60s expiry, signing key never leaves server
- Auth lockout: 3 failed attempts, 5-minute countdown, auto-unlock

## Keyboard Handling Rules (edge-to-edge era)

1. Every action button in a bottom sheet with a TextInput must
   call Keyboard.dismiss() as the first line of its onPress handler.

2. Every ScrollView that contains a TextInput + action button
   must have keyboardShouldPersistTaps="handled".

3. Any bottom sheet or screen with a TextInput uses
   KeyboardAwareScrollView from react-native-keyboard-controller.
   Do NOT hand-roll keyboardDidShow + paddingBottom or scrollToEnd.

4. Under edge-to-edge (mandatory on Android 15+), the keyboard is
   an inset, not a window resize. The keyboard-controller library
   handles insets natively on the UI thread.

## PressBox Rules (unified press system)

All tappable surfaces use the `PressBox` component (components/PressBox.tsx) —
never raw `Pressable`/`TouchableOpacity` in screens. It centralizes the
press animation (scale + shadow + color wash) on the UI thread,
and respects the OS "reduce motion" setting automatically.

Five tiers (the `tier` prop, default `button`):
1. lift   — scale 1.02, grows + deepens shadow. Cards/tiles
            that "lift" toward the user (agenda cards, stat cards, quick tiles).
2. settle — scale 0.98, sinks + softens shadow. Surfaces that
            press inward.
3. button — scale 0.965 + 6% wash. Primary/secondary buttons, CTAs (default).
4. icon   — scale 0.90 + 6% wash. Small icon buttons (bell, back, calc).
5. tint   — scale 1.0 (no scale) + 4% wash, slow fade-out. Inline text links,
            segmented controls, list rows.

Rules:
- No haptics. A touch never vibrates: a buzz on touch-down fired on every
  scroll that started on a card, and it was removed (Islam, 2026-11-30).
- Extend small targets to 44×44 with `hitSlop`, never by inflating the box.
- The color wash uses `colors.pressWash` from theme — never a hardcoded overlay.

Accepted exceptions (raw Pressable/Touchable allowed):
- Modal/scrim backdrops (tap-to-dismiss overlays — no press feedback wanted).
- The `ErrorBoundary` export in app/_layout.tsx (the global error boundary must
  not depend on theme/animation infra that may itself be broken).
- The bottom tab bar (handled by the navigator's own press handling).

## Sentry (crash reporting)

Initialized in services/sentry.ts via `initSentry()`.
- `enabled: !__DEV__` — reports ONLY in production/preview builds, never in dev.
- `sendDefaultPii: false` — no personally identifiable info attached.
- `tracesSampleRate: 0.2` — 20% performance-transaction sampling.
- `beforeSend` hook — replaces student IDs (UDJ-YYYY-NNNN), bearer tokens and
  JWTs with `[redacted]` in the event message, exception values, breadcrumb
  messages/data and request URL; returns the event unchanged if scrubbing throws.
  Names and grades (utils/piiScrub.ts): the last signed-in student's own name is
  removed exactly, and values under grade keys (cc_score, finalScore, gpa,
  average, mention…) are replaced whole. Request bodies of /student/course-notes
  and /student/password are dropped.
- `beforeBreadcrumb` hook — drops `console` breadcrumbs.
- Global error boundary: the `ErrorBoundary` named export in app/_layout.tsx is
  the Expo Router error screen; runtime crashes are captured by Sentry and
  surfaced through it.
- DSN is a public ingest key (safe to ship); never add secret tokens here.

## Security decisions (v1.0 — documented accepted risks)

### SSL certificate pinning — ACCEPTED RISK
Standard HTTPS is adequate for beta. JWTs are short-lived (15 min),
stored in SecureStore, and auto-rotate. Pinning adds operational
complexity (cert hash rotation locks users out). Plan for v1.1 if
the app handles more sensitive data.

### SQLite encryption — ENABLED (SQLCipher AES-256)
SQLCipher AES-256 encryption enabled (expo-sqlite `useSQLCipher` plugin).
Key stored in SecureStore (AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY), generated
on-device via expo-crypto and applied as a raw key (no KDF) on every open.
Key loss = cache cleared, re-syncs from API. Only course notes and saved
articles not yet uploaded to the server are non-recoverable. allowBackup remains false. Requires an EAS dev/native
build — SQLCipher will not run in Expo Go.

### Student card QR — signed minute codes, offline for 24 h
The card shows one code per minute: `c2.<studentId>.<minute>.<mac>`, an
HMAC-SHA256 with QR_SECRET (backend/src/utils/studentCard.ts). A code is valid
for its own minute plus 20 s either side, so the P0 rule (signed, 60 s, key
never leaves the server) holds. The app stores the next 24 h of codes from
`GET /student/qr-token?batch=1` (table card_codes) and picks the current one
itself, so the card works offline; with none left it asks for a connection.
There is no unsigned fallback. The QR holds the link
https://app.unipocket.io/verify#t=<code>: any phone camera opens the PWA's
public check page; staff use the admin scanner (/scan), which also shows
inactive students. The public check shows an inactive student only as
"Carte non valable".

### Privacy policy — DEPLOYED
Privacy policy is hosted on the landing site (landing/privacy.html on branch
feature/landing-page, FR + AR)
and linked from the login screen and Settings → Confidentialité:
https://unipocket.io/privacy (constants/links.ts, PRIVACY_POLICY_URL).
backend/public/privacy-policy.html stays online only for app builds testers
installed before the link changed; do not link to it.
Data collected: student profile, grades, attendance, FCM push token,
course notes and saved articles (on the server, with a copy on the phone). No location. Crash reporting via Sentry
sends no PII (sendDefaultPii: false). Satisfies the Google Play
privacy-policy-URL requirement for production submission.

---

# Admin portal (admin/) — rules

Next.js 16 App Router, React 19, TypeScript strict, Tailwind CSS 4.
Dev server: `npm run dev` in admin/, documented at http://localhost:3001.
Runs on Cloudflare Workers (OpenNext, admin/wrangler.jsonc), as pwa/ does.

## Testing signed in
Anything that needs an admin session is tested at
https://admin.unipocket.io — never on a local server: the backend refuses
admin logins from any other origin. Changes not deployed there yet are
checked locally without a session
(markup, or `npm run preview` for pages like /login).

## French only
No i18n layer, no locale files, no RTL. User-facing strings are written inline
in French. Do not add i18next or translation keys here — that is a deliberate
difference from the app and the PWA.

## Styling
- Tailwind utilities only. Every color, shadow and font utility resolves to a
  CSS custom property declared in styles/globals.css — tailwind.config.ts maps
  them. Never a raw hex in className.
- lib/tokens.ts exports `C`, the same tokens as JS values. Use it only where a
  color must be a JS value: Recharts fills, inline SVG strokes. For styling,
  the Tailwind utility.
- Off-grid values (13.5px, 9px radius) are intentional — verbatim measurements
  from the reference prototype. Do not round them to the 8px grid.
- White text sits on bg-jade6 (#0f6e56, 6.20:1), hovering to bg-jade7, never on
  bg-jade (#1d9e75, 3.39:1). bg-jade is for dots, lines and icon-only marks.

## Data
- All server data goes through a hook in hooks/queries/. Never call useQuery or
  axios directly in a page or component.
- Those hooks wrap get/post/patch/del from lib/api.ts, which handles bearer
  injection and single-flight silent refresh on 401. Never import axios
  directly.
- Mutations invalidate their query key and raise a toast via useToast.
  Exception: useCardVerify (POST /admin/card/verify) is a read sent as POST;
  nothing to invalidate, and the answer is shown on the scan page.

## Structure
- components/ui/ — primitives, cva + cn()
- components/shared/ — composed, reusable
- components/shell/ — sidebar, topbar, menus
- components/forms/, components/modals/, components/providers/
- stores/ — zustand: auth, modal, scope, ui
- lib/validations.ts — Zod schemas, used with react-hook-form

## Domain
Djibouti working week runs Sunday → Thursday. Grades are on /20.

---

# PWA (pwa/) — rules

Next.js 16 App Router, React 19, TypeScript strict.

## No dependencies
package.json has exactly three runtime dependencies: next, react, react-dom.
No axios, no TanStack Query, no Zustand, no i18next. i18n, theming, the API
client and the offline cache are all hand-written in pwa/lib. This is
deliberate — adding a runtime dependency here needs a reason, not a habit.

## Styling
- CSS Modules. One `<name>.module.css` per component folder. There are no
  Tailwind utility classes in components; globals.css imports Tailwind for its
  reset only.
- Tokens are CSS custom properties in app/globals.css, under
  [data-theme="light"] and [data-theme="dark"].
- The PWA palette is NOT the mobile app palette and must not be harmonized with
  it. --bg is #F7F4EE (warm) against the app's #F5F7F6.
- Text on a jade fill is white on #0F6E56 (--on-jade-fill on --jade-fill,
  6.20:1, as on the landing page), never white on #1D9E75 (3.39:1, fails AA).
  --jade (#1D9E75) is for accents, icons, dots, bars and switch tracks only.
  Dark --jade-fill is #168666 (white 4.53:1, 3.70:1 against --bg).
- Most token comments carry a measured contrast ratio. Changing a color means
  re-measuring and updating the comment in the same edit.
- --ink3 is for non-text uses only. It is under AA and must not carry
  information.

## i18n and RTL
- lib/i18n.tsx is 'use client'. Server code imports values from
  lib/i18n-shared.ts instead — importing them from i18n.tsx fails at runtime.
- Strings live in locales/fr.json and locales/ar.json. Both, always.
- There is no [dir="rtl"] selector anywhere, and none should be added. Use
  logical properties, and lib/bidi.tsx (fmtLtr, fmtRange) for any number, time
  range, year range or percentage — without it the bidi algorithm reverses them
  in Arabic.

## Data
- Components call lib/api-client.ts and nothing else. Never fetch the backend
  directly. Exceptions, both with no session: lib/auth-client.ts (sign-in) and
  lib/card-client.ts (the public card check at /verify, through its own route
  app/api/verify; nothing retried, refreshed or cached).
- Same-origin paths only. The catch-all at app/api/backend/[...path] and the
  three app/api/auth routes are this app's own server; the browser never learns
  the backend's address.
- PWA_PROXY_SECRET is server-only. It is deliberately not NEXT_PUBLIC_ — Next
  inlines every NEXT_PUBLIC_ value into the client bundle. Never import
  api-config.ts from a client component.

## Offline
- lib/offline-cache.ts is a consent-gated IndexedDB copy of the student's own
  data, hooked into api-client's apiFetch and nowhere else.
- It holds an explicit allow-list of GET paths. A new cached endpoint must be
  added there.
- Every entry point catches. Failure is always silent — the worst outcome is
  "there is no cache".
- Bump SCHEMA_VERSION when the shape of any cached payload changes.
- public/sw.js never intercepts /api, and personal data never enters Cache
  Storage.

---

# Backend (backend/) — rules

Express 5, TypeScript (commonjs), Prisma 5, PostgreSQL on Supabase.
Deployed on Render (https://api.unipocket.io), auto-deploying from `develop`.
Tests: `npm test` in backend/ (tsx --test, tests/*.test.ts). CI does not run
them.

## Schema changes — read before touching schema.prisma
prisma/migrations/ contains only 0_baseline. Every change since has been applied
with `npx prisma db push`, not a migration. Because Render auto-deploys develop,
the database must be updated BEFORE the merge, or production runs code that
queries columns that do not exist.
Any PR touching backend/prisma/schema.prisma says so in its description.

## Environment
utils/env.ts validates every variable with Zod at boot and calls process.exit(1)
on failure. A new variable is added there, or the server will not start.
NODE_ENV defaults to 'production' — a missing value fails closed.

## Auth
- Student routes: authMiddleware, Bearer token, sets req.studentId.
- Admin routes: adminAuth, then rbac(...roles). rbac must run after adminAuth.
- FACULTY_ADMIN gets req.adminScope = { facultyId }. Scope those queries with
  facultyScopeWhere at the query level, not by filtering the response.

## Routes
/auth, /student, /news, /admin, /verify (the public card check, no sign-in,
120/min per IP), plus /health and /public static files. Routers are mounted in
src/app.ts. Admin endpoints all live under /admin.

## CORS
origin comes from the ADMIN_CORS_ORIGIN allowlist, with credentials: true for
the admin refresh cookie. Never '*'.
