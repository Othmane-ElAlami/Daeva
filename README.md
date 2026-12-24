# Daeva

[![License: 0BSD](https://img.shields.io/badge/License-0BSD-blue.svg)](https://opensource.org/licenses/0BSD)
[![Deployed on Cloudflare Pages](https://img.shields.io/badge/Deployed-Cloudflare%20Pages-f38020.svg)](https://daeva.pages.dev)

Open-source AION 2 build and meta analyzer that studies leaderboard data to identify popular skills, stigmas, equipment patterns, and other build trends.

> **Version 0.12.0-beta**
>
> Daeva remains in beta. NCSOFT's mode-specific ranking API is unavailable. Daeva temporarily discovers high-Combat-Power characters through [Shugo.GG's public Combat Power leaderboard](https://shugo.gg/leaderboard) and fetches their builds from official character APIs. Combat Power is not a Nightmare, Abyss, Arena, Raid or other game-mode ranking. This temporary source does not satisfy the `1.0.0` gate.
>
> See the [Changelog](CHANGELOG.md) for recent updates.

## What Daeva Does

Daeva currently analyzes the highest-Combat-Power available characters of a selected class and region. Historical game-mode snapshots remain separately viewable. It provides data-driven recommendations on:

- Top active and passive skills
- Must-have stigma combinations
- Popular equipment and substats
- Arcana choices and synergy patterns
- Quick Build analysis for current trends

By aggregating configurations from the official APIs and community platforms, Daeva reports observed build trends rather than claiming to mathematically determine the "perfect" build.

## How It Works

Daeva uses a resilient scraping and aggregation architecture:

`Leaderboard Provider` → `Player Build Fetch` → `Aggregation` → `Analyzer`

The analyzer first reuses a healthy prefetched Combat Power dataset from D1.
Fresh data is served directly, and a complete stale dataset remains usable for
up to seven days while the scheduled job prepares its replacement. A recent
smaller interactive sample can satisfy a smaller request, but is explicitly
labeled as an incomplete population.

When no matching usable dataset can satisfy the request, discovery uses:

1. **Shugo Combat Power**: Public CP-ranked characters, with upstream class, region, server and faction filtering.
2. **Full-build D1 cache**: Fresh or stale snapshots of the same CP region/class population, retained for up to seven days.
3. **Historical aggregate snapshot**: The same population's stored aggregates, with Quick Build disabled.
4. **Explicit unavailable state**: No fabricated or silently substituted players.

Build data (equipment, active/stigma/passive skills, arcana, runes, stones, ItemLevel and CP) comes from NCSOFT's character and item APIs. A transport proxy is used only if direct official requests fail. The old Official and mode-specific Shugo providers remain intact. Set `LEADERBOARD_SOURCE_MODE=mode-specific` when official rankings return to restore the original discovery strategy and selectors.

## Data Freshness

Shugo includes characters whose profiles have been opened there. CP updates on profile lookups; the top 500 of each region is refreshed nightly. This is a discovery sample, not a census of every character. Global, Korea and Taiwan run different game versions and are analyzed separately.

The analyzer credits **Shugo.GG** and labels the basis **Combat Power**. It shows the known top-500 refresh timestamp and states that individual entry freshness varies. Response `generatedAt` is not treated as the time every score updated. Official profile CP can differ from the stored discovery CP; rank order uses discovery CP. Cache timestamps describe when builds were fetched, not when the whole leaderboard updated.

Historical Nightmare/Abyss/Arena/etc. aggregates keep their original mode and timestamp. They are never merged into current CP results. Historical aggregates cannot provide player-level Quick Build templates. See [the source contract and pipeline audit](docs/data-sources.md).

## Local Development Setup

### Prerequisites

- [Node.js](https://nodejs.org/) v25+
- A [Cloudflare](https://cloudflare.com) account (for D1 and Pages)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)

### 1. Install dependencies

```bash
npm install
```

### 2. Database Setup

The app uses a Cloudflare D1 database (`player-cache`) for caching player equipment. To set up the local SQLite database, run this once:

```bash
npx wrangler d1 execute player-cache --local --command="CREATE TABLE IF NOT EXISTS player_cache (character_id TEXT NOT NULL, server_id TEXT NOT NULL, region TEXT, equip_data TEXT NOT NULL, equip_details TEXT NOT NULL, item_level REAL, fetched_at INTEGER NOT NULL, PRIMARY KEY (character_id, server_id))"
npx wrangler d1 execute player-cache --local --file=migrations/add_prefetch_cache.sql
npx wrangler d1 execute player-cache --local --file=migrations/add_meta_snapshots.sql
npx wrangler d1 execute player-cache --local --file=migrations/add_rate_limits.sql
npx wrangler d1 execute player-cache --local --file=migrations/add_admin_events.sql
npx wrangler d1 execute player-cache --local --file=migrations/add_login_attempts.sql
```

For an existing `player_cache` without `item_level`, apply `migrations/add_item_level.sql` once. CP cache namespaces use the existing schema; no CP migration is needed.

### 3. Environment Variables

Create `.env.local` for the Next.js app and `.dev.vars` for the Wrangler local environment. Use these placeholders (do not commit real secrets):

```env
# .dev.vars / .env.local
ADMIN_SECRET=your-secret-here
API_URL=http://localhost:3000
LEADERBOARD_SOURCE_MODE=combat-power
WORKER_SUBREQUEST_LIMIT=50
PREFETCH_CACHE_TTL_MINUTES=420
PREFETCH_MIN_REFRESH_MINUTES=330
```

Note: `CLOUDFLARE_API_TOKEN` is used exclusively for CI/CD deployment via GitHub Actions. Never commit it.

Worker fetch budgets default to the 50-subrequest Free/Bundled plan cap, with five requests reserved. Set `WORKER_SUBREQUEST_LIMIT=1000` only for a deployment with a sufficient paid-plan limit. Lower-cap invocations complete one player's official item details at a time and resume from complete D1 builds.

Player-cache reads use bounded SQL batches to stay below D1's separate 50-query Free-plan limit. Interrupted browser connections retry the same analysis checkpoint up to three attempts; completed builds remain available with a Resume Scan action if the connection cannot recover. Source explanations and freshness details are available in collapsible analyzer sections.

### 4. Start the development server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

## Background Prefetching

A GitHub Actions workflow calls the authenticated `POST /api/prefetch/run` endpoint every six hours (03:17, 09:17, 15:17 and 21:17 UTC). It runs 8 classes × 3 supported regions, using direct upstream class filtering. A region-wide top 100 cannot supply the top 100 of each class, so those queries are intentionally distinct.

Startup validates the complete discovery configuration before starting a refresh.
Interrupted responses, including truncated HTTP-200 JSON, are retried up to twice.
An unsupported mode/class/region or exhausted recovery fails explicitly before
discovery, enrichment or cache writes.

API checkpoint, upload and publication requests retry temporary server errors
after 30/60 seconds, including non-JSON 503 responses. Retries send the same
request without repeating discovery or character enrichment. `Retry-After` can
extend each wait up to two minutes; longer requested pauses fail explicitly.
Connection failures and interrupted/malformed responses, including truncated
HTTP-200 JSON, use the same 30/60-second recovery window. Diagnostics retain the
transport error code when available.
If the ordinary attempts end with a Shugo discovery timeout, the runner waits
four minutes before one final request with the same run token or page checkpoint.
The Worker reports this timeout separately from malformed, unauthorized or
empty responses.
Malformed-response diagnostics include a bounded, redacted body summary and the
Cloudflare Ray ID when present. Exhausted publication recovery retains the last
complete dataset and the already prepared individual character caches.

Scheduled runners acknowledge each uploaded build in its own API invocation.
That invocation validates and stores one build and renews progress; each following
preparation invocation reads and normalizes at most one cached character. Splitting these steps
reduces peak Worker CPU work without repeating official enrichment. Once the last
build is prepared, the runner sends a publication checkpoint. Only a complete
validated population can replace the full snapshot. Older runners retain their
existing upload behavior.

For normal uploads and cache checks, the runner retains the discovered list
locally and sends only the current player and its lease. The Worker returns a
small acknowledgement. Discovery, paging and final publication still validate
the complete continuation. If the first response is lost, the runner retries
with the same lease token rather than waiting for its own lease to expire.

Scheduled build requests start at least 500 ms apart per upstream host. HTTP 429
responses pause all workers using that host and honor `Retry-After`, with bounded
30/60/120/240-second backoff. That host then slows to one request per second.
An upstream `Retry-After` on a service/gateway error also pauses queued workers
for that host; healthy requests to a different host can continue.
Only the failed request is repeated; fetched item
details and completed players remain available. Paired direct profile and
equipment 404s trigger an official character search for the ranked ID on its
original server, faction and class. The search checks up to five pages and
confirms absence only when it can verify the complete result. Prefetch then
continues to the next rank before requesting item details. Other unavailable
responses and inconclusive searches fall back to Shugo's proxy of
the same official JSON. Unresolved proxy requests can retry after 5/15 seconds.
If a scheduled profile or equipment read still times out on the
proxy, it gets one retry five minutes later. The runner renews its lease during
this wait and retains completed builds and any successful parallel read.
Character identity must match before the build can be used.
HTTP-429 waits have a separate ten-minute allowance. Concurrent item requests
share the charge for overlapping cooldown time on the same host. An 80-minute
upstream deadline leaves room for cleanup within the 90-minute Actions job.
Jobs renew their D1 lease during long waits and retain the last complete dataset
on failure.
Overlapping jobs for the same region/class queue instead of running together.
Runner summaries distinguish cache hits, enrichment, retries, rate limits and
immediate fallbacks for unavailable responses (`upstreamFallbacks`).

Taiwan's official server currently sends an incomplete TLS certificate chain.
The scheduled Node step supplies the missing public Sectigo OV R36 intermediate
via `NODE_EXTRA_CA_CERTS`, preserving certificate and hostname verification.
The bundled [certificate](scripts/certs/sectigo-ov-r36.pem) comes from the
[issuer URL in the server certificate](http://crt.sectigo.com/SectigoPublicServerAuthenticationCAOVR36.crt).
Its SHA-256 fingerprint is `6542D176BED50F193C0CE297AE44ECD8A0A86BEC2EDE682769344059B4E78530`;
the workflow verifies its signature against Ubuntu's trusted roots before use.
This runner-only workaround can be removed when the server supplies its chain.
Certificate errors fail without retries on that host and remain explicit errors
if the first-party proxy cannot resolve them.

After scheduled item recovery is exhausted, no unused equipment slots are fetched.
In-flight work settles, successful details remain available, and only confirmed
missing-item failures recheck equipment for changes. Transport failures fail the
refresh directly instead of spending minutes on the rest of an unusable build.

If an individual profile or item remains unavailable, the scheduler can try the
next CP-ranked character to prepare 100 complete available builds. It retains
the actual ranks and reports omitted profiles in source details and admin status.
A scheduled refresh can omit up to 25 unavailable profiles. To go beyond 25,
it must have prepared at least three complete builds per omission, allowing up
to 33 omissions for a top-100 population. Six consecutive unavailable profiles
stop the refresh. Rate limits, authentication errors and transport failures
remain job failures. Diagnostics report the limit and counts on failure.
A refresh publishes only when the complete dataset is ready.

There is no server-startup prefetch loop. Region/class jobs run with at most three active jobs. The authenticated API owns Shugo discovery, cache reuse, refresh leases and publication. `scripts/prefetch-combat-power.mjs` fetches missing official character/item builds on the GitHub Actions runner, avoiding Worker CPU limits during enrichment. It uses the same build-fetching code as interactive analysis, with four item workers and one character at a time per scheduled job. Those workers share the same 500 ms per-host request spacing; extra workers absorb response latency without raising that request-rate cap. Interactive enrichment retains two item workers. Complete official character caches younger than six hours are reused. A complete job publishes its full player builds and aggregates to D1; continuation work and failed/partial refreshes preserve the previous full snapshot. Recently completed jobs are skipped for 330 minutes; datasets are fresh for 420 minutes and remain usable as stale data for up to seven days.

The analyzer consumes these datasets before live discovery or enrichment. Cold
requests and scheduled refreshes coordinate using a lease in the existing D1
cache row. Other users wait for the shared result instead of starting duplicate
enrichment. No extra cache table or migration is required.

The authenticated `GET /api/prefetch/status` reports all 24 populations, build and
target counts, completeness, last success/attempt, expiry, nominal next scheduled
run and failures. Coverage counts complete populations, not small samples.
The workflow verifies successful JSON and explicit completion; upstream 503s,
empty responses and partial final results fail the job rather than appearing
as successful warming.

Scheduled continuation batches carry completed character identities without
reloading the entire build population. A separate final invocation restores,
aggregates and publishes the complete dataset; freshness checks read only cache
metadata. Runner uploads must match the next discovered character's region,
class, identifiers, rank and leaderboard CP, and retain their actual build-fetch
timestamp. Stale player rows are filtered in SQL before their build JSON is
transferred or parsed. Missing/mismatched official profiles can retry once;
scheduled item failures retry that item once while retaining successful details.
That separate item retry also applies after a transport exhausts its attempts
with a timeout, temporary server error or network failure. Authentication errors,
exhausted rate limits, lost leases and the job deadline cannot restart that retry.
Invalid direct profile stats, equipment/skills or item payloads also use the
validated first-party proxy fallback. Both transports must return the expected
character/server IDs and complete official stats; a zero Item Level is unavailable.
After unresolved item retries, scheduled runs recheck equipment once. A changed
failed slot triggers one complete character rebuild from fresh official data;
unchanged malformed items remain failures. Old and new equipment are never combined.
After a confirmed item miss, scheduled jobs stop starting new item requests for
that character and collect the results of requests already in flight. If those
results include a transport or authentication error, it is reported first and
the character cannot be skipped as unavailable.
Transport/authentication failures during the recheck stop preparation; they cannot
be hidden behind earlier missing-item errors or treated as an omittable character.
Unresolved failures stop the refresh and retain the last usable population.
Workflow/status diagnostics identify the stage, character rank, failed item/slot
or HTTP/Cloudflare error code when available. Authentication secrets are redacted.

Each region/class job has a 90-minute timeout. CP runner jobs allow at most 320 API batches, covering separate upload/preparation checkpoints, up to 100 complete build uploads, bounded omissions and a final publication request. API calls have a one-minute timeout and bounded retries; another refresh's lease is polled for at most 30 minutes. The legacy/manual Worker enrichment path retains its fetch budget, and interactive analysis retains its continuation safeguards. An unresolved refresh never publishes a partial population.

Temporary API server failures retry after 30 and 60 seconds. A Shugo discovery
timeout gets the additional four-minute recovery window described above.
Workflow logs and authenticated refresh status retain the redacted reason when
recovery is exhausted.

Shugo may retain corrupt duplicate lookup records. Daeva discards one only when
a valid entry with the same official profile-image character key, region,
server, name, class and faction is present. If needed, Daeva checks adjacent
pages within the three-page scan for that evidence. The valid entry keeps its
actual ID, CP and rank. Bounded pagination fills the population with unique builds,
and `discoveryDuplicatesIgnored` records the count in source/status metadata.
Unmatched malformed IDs still fail discovery; official profile IDs are checked
when builds are fetched.

Six-hour refreshes track profile lookups between Shugo's nightly top-500 checks without the old 30-minute, 56-mode-job traffic. Prefetch can be disabled with `PREFETCH_ENABLED=false`. Source configuration also controls future mode-specific jobs. Reassess cadence/cache TTL when official rankings return.

## Scripts & Testing

| Script                | Description                          |
| --------------------- | ------------------------------------ |
| `npm run dev`         | Start the Next.js development server |
| `npm run build`       | Build the Next.js app                |
| `npm run pages:build` | Build for Cloudflare Pages           |
| `npm run test`        | Run Vitest unit/integration tests    |
| `npm run lint`        | Run ESLint                           |

## Contributing

We welcome contributions! Please read our [Contributing Guidelines](CONTRIBUTING.md) to learn how to propose features, report bugs, and submit pull requests.

## Security

Please review our [Security Policy](SECURITY.md) for information on supported versions and how to privately report vulnerabilities. Do not file public issues for security exploits.

## Data attribution

Player discovery uses [Shugo.GG](https://shugo.gg/leaderboard). Daeva is an independent community project; Shugo.GG does not endorse or maintain it. Official character/build data is provided by NCSOFT.

## Disclaimer

Daeva is an independent community project and is not affiliated with, maintained, or endorsed by NCSoft.
