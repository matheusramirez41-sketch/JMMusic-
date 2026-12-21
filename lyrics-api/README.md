# JMMusic Lyrics API

A standalone Cloudflare Worker + D1 service for JMMusic. The API prioritizes JMMusic-owned records, then fans out to LRCLIB and up to four operator-configured synchronized-lyrics providers. External results are kept separate from the first-party catalog.

## Important content policy

A public lyrics API does not grant redistribution rights. LRCLIB's own terms state that third-party lyrics may be copyrighted and that the API consumer is responsible for lawful use. Therefore:

- LRCLIB results are fetched live and are **not copied into D1 or permanently cached**.
- Only original, licensed, or documented public-domain lyrics may be added to the JMMusic catalog.
- Every stored record requires an HTTPS source URL and rights-proof URL.
- Do not bulk-scrape LRCLIB or bypass its rate limits. Identify the client, honor 429/Retry-After, and keep requests sequential.
- The JMMusic catalog grows through rights-cleared imports and verified contributions, not by silently cloning someone else's database.

## API

- `GET /health` — checks D1, KV cache, and D1 read-replica session support.
- `GET /v1/lyrics?track_name=...&artist_name=...&album_name=...&duration_seconds=...` — own catalog first, then parallel lookup across LRCLIB, Musixmatch (if configured), and additional compatible providers; returns the first synchronized match.
- `GET /v1/lyrics/search?q=...` — searches JMMusic plus LRCLIB and all configured providers; external matches remain clearly separated.
- `GET /v1/catalog` — paginated browse of JMMusic-owned published tracks only (`q`, `artist`, `page`, `limit`).
- `GET /v1/catalog/stats` — first-party catalog counts (tracks, artists, synced/plain records).
- `GET /v1/lyrics/search?q=...` or `?track_name=...&artist_name=...` — searches JMMusic's catalog and returns LRCLIB metadata separately.
- `GET /v1/lyrics/:id` — retrieves one published JMMusic record.
- `POST /v1/admin/lyrics` — imports a rights-cleared record. Requires `Authorization: Bearer <ADMIN_TOKEN>`.

Synced lines are returned as `lines: [{time, text}]`, with seconds as floating-point values. The original LRC string is retained for exact timing.

## Multiple provider connectors\n\nLRCLIB is built in. Musixmatch is also supported directly when its API key is configured. Its synchronized subtitle endpoint requires an eligible plan with subtitle access; an ordinary free account/key should not be assumed to include synced lines. Set the Worker secret with `npx wrangler secret put MUSIXMATCH_API_KEY`. The key stays on the Worker and is never shipped in the APK. Musixmatch documents `matcher.subtitle.get` for time-synced subtitles and requires an API key. See [Musixmatch subtitle endpoint](https://www.postman.com/musixmatch-dev/musixmatch-apis/request/pfer6zd/matcher-subtitle-get) and [API authentication](https://www.postman.com/musixmatch-dev/musixmatch-apis/collection/pqm8o6w/lyrics-api).\n\nTo add up to four more compatible providers, set the Worker variable `LYRICS_PROVIDERS` to a JSON array. Each entry is operator-controlled and must point to an HTTPS endpoint implementing the JMMusic JSON connector contract:\n\n```json\n[\n  { "name": "ProviderA", "type": "jmmusic-json", "base_url": "https://lyrics-provider.example", "api_key_env": "PROVIDER_A_TOKEN" },\n  { "name": "ProviderB", "type": "jmmusic-json", "base_url": "https://another-provider.example" }\n]\n```\n\nFor lookup, the connector must support `GET /v1/lyrics?track_name=...&artist_name=...&album_name=...&duration_seconds=...` and return JSON containing `synced_lyrics` (LRC), `track_name`, `artist_name`, optional `album_name`, `duration_seconds`, `language`, and `has_word_sync`. For search, it must support `GET /v1/lyrics/search?q=...` and return `{ "results": [{ "track_name": "...", "artist_name": "...", "has_synced_lyrics": true }] }`. If `api_key_env` is supplied, create that named Worker secret; its value is sent as a Bearer token. Configure only providers whose API terms allow this use. Requests run concurrently with a 6–7 second timeout; provider results are not persisted. The list is capped at four additional providers to protect latency and quotas.\n\nThis connector contract does not magically create provider accounts or API access. A provider is active only after a real compatible endpoint and any required credentials are configured.\n\n## Deploy

1. Create a Cloudflare D1 database named `jmmusic-lyrics`.
2. Replace `REPLACE_WITH_D1_DATABASE_ID` in `wrangler.toml` with the returned ID.
3. From this directory, run `npx wrangler d1 migrations apply jmmusic-lyrics --remote`.
4. Set secrets: `npx wrangler secret put ADMIN_TOKEN` and `npx wrangler secret put RATE_LIMIT_SALT`.
5. Deploy: `npx wrangler deploy`.
6. Set `CORS_ORIGIN` to the production app origin if known; `*` is only a development default.

Do not put ADMIN_TOKEN or any Cloudflare API token in the APK or Git.

## Capacity and costs

The Worker is stateless and runs at Cloudflare's edge. D1 read queries use `withSession("first-unconstrained")` so Cloudflare can route them to regional read replicas. Workers KV is used as a global cache for JMMusic-owned catalog lookups (one-hour positive TTL, one-minute negative TTL); admin writes invalidate the matching key. Live third-party lyrics are never copied into KV or D1 and use `Cache-Control: no-store`. KV is eventually consistent, so it is a read cache, not the source of truth. The Free plan still has hard quotas and is not unlimited; measure traffic and upgrade when real usage requires it.

## Local checks

```sh
npm test
npm run check
```

## Catalog policy and growth

The JMMusic catalog is the source of truth for stored lyrics. Browse endpoints never mix in third-party records. A cache hit is served from Workers KV; a miss reads D1 using Cloudflare regional read sessions. External LRCLIB results remain visibly separate and are not imported automatically. Grow the catalog with original, licensed, or documented public-domain lyrics; do not claim coverage for tracks that have not been imported and rights-checked.

## JMMusic integration

Use `GET /v1/lyrics` with the actual track title, artist, album, and duration. If the response has `synced_lyrics`, drive the active line from the audio player's current time. Do not call the provider on every progress tick; fetch once per track and keep the response in the app's local cache.
