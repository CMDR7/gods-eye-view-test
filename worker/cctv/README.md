# GEV CCTV API Worker

Dedicated Cloudflare Worker for the Web Core CCTV metadata-first contract.

## Routes

- `GET /api/cctv/health`
- `GET /api/cctv/sources?west=&south=&east=&north=&limit=&cursor=`
- `GET /api/cctv/frame/:id`

Fintraffic / Digitraffic is the only provider in this first vertical slice. The Worker does not accept arbitrary upstream URLs. Camera IDs are provider-qualified (`fi-cxxxxxxxx`) and the frame URL is constructed server-side under the fixed HTTPS weathercam host.

## Configuration

Set the non-secret Worker variable `GEV_CCTV_ALLOWED_ORIGINS` to a comma-separated list of exact Web Core origins before deployment. Do not use `*`. Include the production Pages origin and any stable preview origin explicitly. Local development may use `http://localhost:4173` only in a local, non-production configuration.

No API key or secret is required for the Fintraffic catalogue. The `Digitraffic-User` header identifies the consuming application.

## Cache and quota behavior

- No D1, KV, R2, Durable Object, Cron Trigger or scheduled job.
- A per-isolate in-memory catalogue snapshot uses a 10-minute fresh window and a 30-minute stale-good window.
- Frame requests independently obtain/refresh the trusted catalogue before validating a preset ID. A valid frame request no longer depends on a prior `/sources` request reaching the same isolate.
- When a stale snapshot is available, the request returns it while a background refresh is attempted. A cold isolate fetches the provider catalogue synchronously.
- This cache is intentionally a first implementation baseline, not a durable global cache. Cold isolates/colos can fetch independently. Benchmark request volume and Worker CPU before deciding whether D1 or another shared cache is justified.
- Still images are fetched only on explicit frame requests. A small per-isolate frame-request throttle is best-effort, not a global rate limiter.
- Frame responses are bounded to 5 MiB and 8 seconds; catalogue responses are bounded to 12 MiB and 12 seconds.
- No image sweeps, video, HLS, or historical frame storage.

## Catalogue normalization

- Eligible presets are deduplicated as they are normalized using a `Map`, avoiding the former second full-array `Map` pass and temporary duplicate array.
- Final deterministic ordering uses direct ASCII lexical comparison on provider-qualified IDs rather than locale collation. Provider IDs are constrained to the ASCII `fi-c########` form.
- Duplicate IDs retain the prior last-record-wins behavior.
- This is a bounded CPU/allocation reduction, not a solution to full GeoJSON download/decode/`JSON.parse` cost. Cold-miss CPU must still be measured after deployment.
- A 2,000-station synthetic regression test validates unique IDs, deterministic ordering and duplicate semantics; it is a correctness/scale test, not a benchmark of Cloudflare CPU.

## Response caching

- Cloudflare Workers Cache is enabled in `wrangler.jsonc`; eligible responses are cached before Worker execution and use Cloudflare's tiered cache.
- Fresh `/api/cctv/sources` viewport responses are cacheable for 60 seconds with up to 5 minutes of stale-while-revalidate.
- The full request URL, including viewport and pagination query parameters, remains the cache key; distinct viewports do not share camera results.
- Responses retain `Vary: Origin` so cached CORS responses remain origin-specific. Unlisted origins are rejected before a response can be cached.
- Stale-good catalogue responses use `Cache-Control: no-store`; edge caching must not extend the Worker's 30-minute stale-good window.
- Health and frame responses remain non-public/private as before. Frame requests are still user initiated.
- This reduces repeated identical viewport requests and can serve cache hits without executing Worker code. It does **not** eliminate CPU cost for a cold cache miss or a new viewport. The cache is not a durable catalogue database and is not a substitute for measuring cold-path CPU.
- Workers Cache is tiered and belongs to this Worker; behavior is controlled by `cache.enabled` and response `Cache-Control` headers. See [Cloudflare Workers Cache](https://developers.cloudflare.com/workers/cache/) and [configuration](https://developers.cloudflare.com/workers/cache/configuration/).

## Local tests

Run `node --test worker.test.mjs` from this directory. The repository Web Core CI also runs this suite.

## Deployment gate

This Worker is not deployed by this change. No deploy workflow is included. Provisioning, binding, production origin configuration and deployment require separate approval.


## Camera view selection

- Presets sharing the same provider coordinates are grouped into one map marker to avoid overlapping, unpickable Cesium entities.
- The marker retains the exact provider coordinates. The inspection panel exposes each preset in a camera-view selector; still-image loading remains explicit for the selected preset.
- Grouping is client-side presentation only. Provider IDs and per-preset frame URLs remain distinct.
