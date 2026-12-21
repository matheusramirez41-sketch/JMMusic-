const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });

const clean = (value, max = 180) =>
  typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "";

const normalize = (value) => clean(value, 300).normalize("NFKC").toLocaleLowerCase("en");

function parseLrc(input) {
  if (typeof input !== "string" || input.length > 500_000) {
    throw new Error("synced_lyrics must be a string under 500 KB");
  }
  const lines = [];
  const stamp = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of input.split(/\r?\n/)) {
    const text = rawLine.replace(stamp, "").trim();
    stamp.lastIndex = 0;
    let match;
    while ((match = stamp.exec(rawLine)) !== null) {
      const fraction = Number((match[3] || "0").padEnd(3, "0")) / 1000;
      const time = Number(match[1]) * 60 + Number(match[2]) + fraction;
      if (Number.isFinite(time) && text) lines.push({ time, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.CORS_ORIGIN || "*";
  const allowOrigin = allowed === "*" || allowed.split(",").map((x) => x.trim()).includes(origin)
    ? (allowed === "*" ? "*" : origin)
    : "null";
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

async function rateLimit(request, env) {
  if (!env.API_LIMITER) return true;
  const key = request.headers.get("CF-Connecting-IP") || "anonymous";
  const result = await env.API_LIMITER.limit({ key });
  return result.success;
}

async function providerAllowed(env, key) {
  if (!env.PROVIDER_LIMITER) return true;
  const result = await env.PROVIDER_LIMITER.limit({ key });
  return result.success;
}

function authorized(request, env) {
  const expected = env.ADMIN_TOKEN;
  const actual = request.headers.get("Authorization") || "";
  return Boolean(expected && actual.startsWith("Bearer ") && actual.slice(7) === expected);
}

function lyricPayload(row) {
  const synced = row.synced_lyrics || null;
  return {
    id: row.id,
    track_name: row.track_name,
    artist_name: row.artist_name,
    album_name: row.album_name,
    duration_seconds: row.duration_seconds,
    language: row.language,
    plain_lyrics: row.plain_lyrics || null,
    synced_lyrics: synced,
    lines: synced ? parseLrc(synced) : [],
    has_word_sync: Boolean(row.has_word_sync),
    source: { name: row.source_name, url: row.source_url },
    attribution_required: true,
  };
}

function lyricCacheKey(track, artist, album, duration) {
  const raw = [normalize(track), normalize(artist), normalize(album || ""), duration || ""].join("|");
  return "lyric:v1:" + raw;
}

async function localLookup(env, track, artist, album, duration) {
  if (!env.DB) throw new Error("D1 binding DB is not configured");
  const key = lyricCacheKey(track, artist, album, duration);
  if (env.CACHE) {
    try {
      const cached = await env.CACHE.get(key, "json");
      if (cached) return cached.row || null;
    } catch (error) { console.warn("Lyrics KV cache read failed", error); }
  }
  const db = typeof env.DB.withSession === "function" ? env.DB.withSession("first-unconstrained") : env.DB;
  let sql = "SELECT * FROM lyrics WHERE status='published' AND lower(track_name)=lower(?) AND lower(artist_name)=lower(?)";
  const args = [track, artist];
  if (album) { sql += " AND (album_name IS NULL OR lower(album_name)=lower(?))"; args.push(album); }
  if (duration) { sql += " AND (duration_seconds IS NULL OR abs(duration_seconds-?) <= 2)"; args.push(duration); }
  sql += " ORDER BY CASE WHEN synced_lyrics IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC LIMIT 1";
  const row = await db.prepare(sql).bind(...args).first();
  if (env.CACHE) {
    try { await env.CACHE.put(key, JSON.stringify({ row: row || null }), { expirationTtl: row ? 3600 : 60 }); }
    catch (error) { console.warn("Lyrics KV cache write failed", error); }
  }
  return row;
}

async function lrclibGet(env, track, artist, album, duration) {
  if (!await providerAllowed(env, "lrclib-get")) throw Object.assign(new Error("JMMusic is protecting the external lyrics provider quota"), { status: 503, retryAfter: 30 });
  const base = (env.LRCLIB_BASE_URL || "https://lrclib.net").replace(/\/$/, "");
  const headers = {
    "User-Agent": env.LRCLIB_USER_AGENT || "JMMusic Lyrics API/1.0",
    "Accept": "application/json",
  };
  const exactUrl = new URL(base + "/api/get");
  exactUrl.searchParams.set("track_name", track);
  exactUrl.searchParams.set("artist_name", artist);
  if (album) exactUrl.searchParams.set("album_name", album);
  if (duration) exactUrl.searchParams.set("duration", String(duration));
  let response = await fetch(exactUrl, { headers, signal: AbortSignal.timeout(8000) });
  let data = null;
  if (response.status === 404) {
    const searchUrl = new URL(base + "/api/search");
    searchUrl.searchParams.set("q", [track, artist].filter(Boolean).join(" "));
    response = await fetch(searchUrl, { headers, signal: AbortSignal.timeout(8000) });
    if (response.ok) {
      const candidates = await response.json();
      const targetTrack = normalize(track);
      const targetArtist = normalize(artist);
      const ranked = (Array.isArray(candidates) ? candidates : []).map((item) => {
        const candidateTrack = normalize(item.trackName || item.name || "");
        const candidateArtist = normalize(item.artistName || "");
        const titleScore = candidateTrack === targetTrack ? 2 : (candidateTrack.includes(targetTrack) || targetTrack.includes(candidateTrack) ? 1 : 0);
        const artistScore = candidateArtist === targetArtist ? 2 : (candidateArtist.includes(targetArtist) || targetArtist.includes(candidateArtist) ? 1 : 0);
        return { item, score: titleScore + artistScore };
      }).sort((a, b) => b.score - a.score);
      if (ranked[0]?.score >= 3) data = ranked[0].item;
    }
    if (!data && !response.ok && response.status !== 404) {
      if (response.status === 429) {
        const retry = Number(response.headers.get("Retry-After") || 30);
        throw Object.assign(new Error("Lyrics provider rate limit reached"), { status: 503, retryAfter: Math.min(Math.max(retry, 1), 300) });
      }
      throw Object.assign(new Error("Lyrics provider unavailable"), { status: 502 });
    }
  } else if (response.status === 429) {
    const retry = Number(response.headers.get("Retry-After") || 30);
    throw Object.assign(new Error("Lyrics provider rate limit reached"), { status: 503, retryAfter: Math.min(Math.max(retry, 1), 300) });
  } else if (!response.ok) {
    throw Object.assign(new Error("Lyrics provider unavailable"), { status: 502 });
  } else {
    data = await response.json();
  }
  if (!data) return null;
  return {
    id: data.id,
    track_name: data.trackName || data.name || track,
    artist_name: data.artistName || artist,
    album_name: data.albumName || null,
    duration_seconds: data.duration || null,
    plain_lyrics: data.plainLyrics || null,
    synced_lyrics: data.syncedLyrics || null,
    lines: data.syncedLyrics ? parseLrc(data.syncedLyrics) : [],
    has_word_sync: Boolean(data.hasWordSync),
    source: { name: "LRCLIB", url: "https://lrclib.net" },
    storage: "provider-only",
    attribution_required: true,
  };
}


// Extra providers are configured by the operator, never by the client.
// Each endpoint must implement the small JMMusic JSON contract documented in README.
function configuredProviders(env) {
  let configured = [];
  try { configured = JSON.parse(env.LYRICS_PROVIDERS || "[]"); } catch { return []; }
  if (!Array.isArray(configured)) return [];
  return configured.filter((p) =>
    p && typeof p.name === "string" && typeof p.base_url === "string" &&
    /^https:\/\//i.test(p.base_url) && p.type === "jmmusic-json"
  ).slice(0, 4);
}

async function extraProviderGet(provider, env, track, artist, album, duration) {
  if (!await providerAllowed(env, "provider-" + provider.name)) return null;
  const url = new URL(provider.base_url.replace(/\/$/, "") + "/v1/lyrics");
  url.searchParams.set("track_name", track);
  url.searchParams.set("artist_name", artist);
  if (album) url.searchParams.set("album_name", album);
  if (duration) url.searchParams.set("duration_seconds", String(duration));
  const headers = { Accept: "application/json" };
  if (provider.api_key_env && env[provider.api_key_env]) headers.Authorization = "Bearer " + env[provider.api_key_env];
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(7000) });
  if (response.status === 404) return null;
  if (response.status === 429) throw new Error(provider.name + " rate limit");
  if (!response.ok) throw new Error(provider.name + " unavailable");
  const data = await response.json();
  const synced = typeof data.synced_lyrics === "string" ? data.synced_lyrics : null;
  if (!synced) return null;
  return {
    track_name: data.track_name || track, artist_name: data.artist_name || artist,
    album_name: data.album_name || null, duration_seconds: data.duration_seconds || null,
    language: data.language || "und", plain_lyrics: data.plain_lyrics || null,
    synced_lyrics: synced, lines: parseLrc(synced), has_word_sync: Boolean(data.has_word_sync),
    source: { name: provider.name, url: provider.base_url },
    storage: "provider-only", attribution_required: true,
  };
}


async function musixmatchGet(env, track, artist, album, duration) {
  if (!env.MUSIXMATCH_API_KEY) return null;
  if (!await providerAllowed(env, "musixmatch")) return null;
  const url = new URL("https://api.musixmatch.com/ws/1.1/matcher.subtitle.get");
  url.searchParams.set("apikey", env.MUSIXMATCH_API_KEY);
  url.searchParams.set("q_track", track);
  url.searchParams.set("q_artist", artist);
  url.searchParams.set("subtitle_format", "lrc");
  if (duration) {
    url.searchParams.set("f_subtitle_length", String(duration));
    url.searchParams.set("f_subtitle_length_max_deviation", "3");
  }
  const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(7000) });
  if (response.status === 404) return null;
  if (response.status === 429) throw Object.assign(new Error("Musixmatch rate limit"), { status: 503, retryAfter: 30 });
  if (!response.ok) throw new Error("Musixmatch unavailable");
  const payload = await response.json();
  const message = payload?.message;
  const subtitle = message?.body?.subtitle;
  if (!subtitle?.subtitle_body) return null;
  const synced = subtitle.subtitle_body;
  const lines = parseLrc(synced);
  if (!lines.length) return null;
  return {
    track_name: track, artist_name: artist, album_name: album || null,
    duration_seconds: Number(subtitle.subtitle_length) || duration || null,
    language: subtitle.subtitle_language || "und", plain_lyrics: null,
    synced_lyrics: synced, lines, has_word_sync: false,
    source: { name: "Musixmatch", url: "https://www.musixmatch.com" },
    storage: "provider-only", attribution_required: true,
    copyright_notice: subtitle.lyrics_copyright || null,
  };
}

async function providerGet(env, track, artist, album, duration) {
  const providers = configuredProviders(env);
  const tasks = [
    lrclibGet(env, track, artist, album, duration),
    musixmatchGet(env, track, artist, album, duration),
    ...providers.map((p) => extraProviderGet(p, env, track, artist, album, duration)),
  ];
  const results = await Promise.allSettled(tasks);
  const found = results
    .filter((r) => r.status === "fulfilled" && r.value && r.value.synced_lyrics)
    .map((r) => r.value);
  if (found.length) return found[0];
  const errors = results.filter((r) => r.status === "rejected");
  if (errors.length === results.length) throw Object.assign(new Error("All configured lyrics providers are unavailable"), { status: 502 });
  return null;
}

async function browseCatalog(env, url) {
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  const page = Math.max(1, Math.min(10000, Number(url.searchParams.get("page")) || 1));
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 30));
  const offset = (page - 1) * limit;
  const q = clean(url.searchParams.get("q"), 120);
  const artist = clean(url.searchParams.get("artist"), 180);
  const db = typeof env.DB.withSession === "function" ? env.DB.withSession("first-unconstrained") : env.DB;
  const where = ["status='published'"];
  const args = [];
  if (q) { where.push("(lower(track_name) LIKE lower(?) OR lower(artist_name) LIKE lower(?))"); args.push("%" + q + "%", "%" + q + "%"); }
  if (artist) { where.push("lower(artist_name)=lower(?)"); args.push(artist); }
  const clause = where.join(" AND ");
  const rows = await db.prepare("SELECT id, track_name, artist_name, album_name, duration_seconds, language, synced_lyrics IS NOT NULL AS has_synced_lyrics, plain_lyrics IS NOT NULL AS has_plain_lyrics, source_name FROM lyrics WHERE " + clause + " ORDER BY artist_name, track_name LIMIT ? OFFSET ?").bind(...args, limit, offset).all();
  const count = await db.prepare("SELECT COUNT(*) AS total FROM lyrics WHERE " + clause).bind(...args).first();
  return json({ catalog: "JMMusic", page, limit, total: count?.total || 0, pages: Math.ceil((count?.total || 0) / limit), results: rows.results || [] }, 200, { "cache-control": "public, max-age=30, s-maxage=300" });
}

async function catalogStats(env) {
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  const db = typeof env.DB.withSession === "function" ? env.DB.withSession("first-unconstrained") : env.DB;
  const stats = await db.prepare("SELECT COUNT(*) AS tracks, COUNT(DISTINCT artist_name) AS artists, SUM(CASE WHEN synced_lyrics IS NOT NULL THEN 1 ELSE 0 END) AS synced_tracks, SUM(CASE WHEN plain_lyrics IS NOT NULL THEN 1 ELSE 0 END) AS plain_tracks FROM lyrics WHERE status='published'").first();
  return json({ catalog: "JMMusic", ...stats, source_of_truth: "JMMusic D1", global_cache: Boolean(env.CACHE) }, 200, { "cache-control": "public, max-age=30, s-maxage=300" });
}

async function searchCatalog(request, env, url) {
  const q = clean(url.searchParams.get("q"), 120);
  const track = clean(url.searchParams.get("track_name"), 180);
  const artist = clean(url.searchParams.get("artist_name"), 180);
  if (!q && !track) return json({ error: "Provide q or track_name" }, 400);
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  let local = { results: [] };
  const db = typeof env.DB.withSession === "function" ? env.DB.withSession("first-unconstrained") : env.DB;
  try {
    local = q
      ? await db.prepare(
          "SELECT id, track_name, artist_name, album_name, duration_seconds, language, synced_lyrics IS NOT NULL AS has_synced_lyrics, plain_lyrics IS NOT NULL AS has_plain_lyrics, source_name FROM lyrics WHERE status='published' AND (lower(plain_lyrics) LIKE lower(?) OR lower(synced_lyrics) LIKE lower(?)) ORDER BY track_name LIMIT 20"
        ).bind("%" + q + "%", "%" + q + "%").all()
      : await db.prepare(
          "SELECT id, track_name, artist_name, album_name, duration_seconds, language, synced_lyrics IS NOT NULL AS has_synced_lyrics, plain_lyrics IS NOT NULL AS has_plain_lyrics, source_name FROM lyrics WHERE status='published' AND (lower(track_name) LIKE lower(?) OR lower(artist_name) LIKE lower(?)) ORDER BY track_name LIMIT 20"
        ).bind("%" + track + "%", "%" + artist + "%").all();
  } catch (error) {
    console.warn("JMMusic D1 catalog temporarily unavailable; continuing with providers", error);
  }
  let external = [];
  try {
    if (!await providerAllowed(env, "lrclib-search")) throw new Error("External lyrics search is temporarily throttled");
    const remoteUrl = new URL((env.LRCLIB_BASE_URL || "https://lrclib.net") + "/api/search");
    const searchTerm = q || (track + " " + artist).trim();
    remoteUrl.searchParams.set("q", searchTerm);
    const remote = await fetch(remoteUrl, {
      headers: { "User-Agent": env.LRCLIB_USER_AGENT || "JMMusic Lyrics API/1.0", "Accept": "application/json" },
      signal: AbortSignal.timeout(7000),
    });
    if (remote.ok) {
      const records = await remote.json();
      const needle = normalize(searchTerm);
      external = (Array.isArray(records) ? records : []).filter((x) => {
        const lyricText = normalize((x.plainLyrics || "") + " " + (x.syncedLyrics || ""));
        return q ? lyricText.includes(needle) : true;
      }).slice(0, 20).map((x) => ({
        provider: "LRCLIB", provider_id: x.id, track_name: x.trackName, artist_name: x.artistName,
        album_name: x.albumName, duration_seconds: x.duration, has_synced_lyrics: Boolean(x.syncedLyrics),
        has_word_sync: Boolean(x.hasWordSync),
      }));
    }
  } catch { /* Local results remain available if the provider is down. */ }

  const extraSearches = await Promise.allSettled(configuredProviders(env).map(async (provider) => {
    if (!await providerAllowed(env, "provider-search-" + provider.name)) return [];\n    const remoteUrl = new URL(provider.base_url.replace(/\/$/, "") + "/v1/lyrics/search");
    remoteUrl.searchParams.set("q", q || (track + " " + artist).trim());
    const headers = { Accept: "application/json" };
    if (provider.api_key_env && env[provider.api_key_env]) headers.Authorization = "Bearer " + env[provider.api_key_env];
    const response = await fetch(remoteUrl, { headers, signal: AbortSignal.timeout(6000) });
    if (!response.ok) return [];
    const payload = await response.json();
    return (Array.isArray(payload.results) ? payload.results : []).slice(0, 20).map((x) => ({
      provider: provider.name, track_name: x.track_name, artist_name: x.artist_name,
      album_name: x.album_name || null, duration_seconds: x.duration_seconds || null,
      has_synced_lyrics: Boolean(x.has_synced_lyrics),
    }));
  }));
  for (const result of extraSearches) if (result.status === "fulfilled") external.push(...result.value);
  return json({
    results: local.results.map((x) => ({
      id: x.id, track_name: x.track_name, artist_name: x.artist_name, album_name: x.album_name,
      duration_seconds: x.duration_seconds, language: x.language,
      has_synced_lyrics: Boolean(x.has_synced_lyrics), has_plain_lyrics: Boolean(x.has_plain_lyrics),
      source: x.source_name, catalog: "JMMusic",
    })),
    external,
    providers_queried: ["LRCLIB", ...(env.MUSIXMATCH_API_KEY ? ["Musixmatch"] : []), ...configuredProviders(env).map((p) => p.name)],
    note: "External provider results are returned separately and are not copied into the JMMusic catalog. Storage depends on each provider license and terms.",
  }, 200, { "cache-control": "public, max-age=30, s-maxage=120" });
}

async function adminCreate(request, env) {
  if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
  const data = await request.json().catch(() => null);
  if (!data || typeof data !== "object") return json({ error: "Invalid JSON body" }, 400);
  const track = clean(data.track_name, 180);
  const artist = clean(data.artist_name, 180);
  const album = clean(data.album_name, 180) || null;
  const duration = Number.isInteger(data.duration_seconds) && data.duration_seconds > 0 && data.duration_seconds <= 3600 ? data.duration_seconds : null;
  const language = clean(data.language || "und", 12);
  const plain = typeof data.plain_lyrics === "string" ? data.plain_lyrics.slice(0, 500_000) : null;
  const synced = typeof data.synced_lyrics === "string" ? data.synced_lyrics.slice(0, 500_000) : null;
  const rights = clean(data.rights_basis, 30);
  const proof = clean(data.rights_proof_url, 500);
  const sourceName = clean(data.source_name, 100);
  const sourceUrl = clean(data.source_url, 500);
  if (!track || !artist || (!plain && !synced)) return json({ error: "track_name, artist_name and at least one lyrics field are required" }, 400);
  if (!["original", "licensed", "public_domain"].includes(rights) || !/^https:\/\//i.test(proof) || !sourceName || !/^https:\/\//i.test(sourceUrl)) {
    return json({ error: "Rights basis, HTTPS rights proof, source name and HTTPS source URL are required" }, 400);
  }
  if (synced) {
    try { parseLrc(synced); } catch (error) { return json({ error: error.message }, 400); }
  }
  const result = await env.DB.prepare(
    "INSERT INTO lyrics(track_name, artist_name, album_name, duration_seconds, language, plain_lyrics, synced_lyrics, rights_basis, rights_proof_url, source_name, source_url, status) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published')"
  ).bind(track, artist, album, duration, language, plain, synced, rights, proof, sourceName, sourceUrl).run();
  if (env.CACHE) {
    try { await env.CACHE.delete(lyricCacheKey(track, artist, album, duration)); } catch (error) { console.warn("Lyrics KV cache invalidation failed", error); }
  }
  return json({ ok: true, id: result.meta.last_row_id, status: "published" }, 201);
}

async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  if (url.pathname === "/health" && request.method === "GET") {
    try {
      if (!env.DB) return json({ ok: false, database: "unconfigured" }, 503);
      await env.DB.prepare("SELECT 1").first();
      return json({ ok: true, service: "JMMusic Lyrics API", version: env.API_VERSION || "1.0.0", database: "connected", global_cache: env.CACHE ? "connected" : "unconfigured", read_replication: typeof env.DB.withSession === "function" ? "enabled" : "unavailable" });
    } catch { return json({ ok: false, database: "error" }, 503); }
  }
  if (!url.pathname.startsWith("/v1/")) return json({ error: "Not found" }, 404);
  if (!await rateLimit(request, env)) {
    return json({ error: "Rate limit exceeded" }, 429, { "retry-after": "60" });
  }
  if (url.pathname === "/v1/catalog" && request.method === "GET") return browseCatalog(env, url);
  if (url.pathname === "/v1/catalog/stats" && request.method === "GET") return catalogStats(env);
  if (url.pathname === "/v1/lyrics/search" && request.method === "GET") return searchCatalog(request, env, url);
  if (url.pathname === "/v1/lyrics" && request.method === "GET") {
    const track = clean(url.searchParams.get("track_name"), 180);
    const artist = clean(url.searchParams.get("artist_name"), 180);
    const album = clean(url.searchParams.get("album_name"), 180);
    const duration = Number(url.searchParams.get("duration_seconds"));
    if (!track || !artist) return json({ error: "track_name and artist_name are required" }, 400);
    const validDuration = Number.isInteger(duration) && duration > 0 && duration <= 3600 ? duration : null;
    let local = null;
    try {
      local = await localLookup(env, track, artist, album, validDuration);
    } catch (error) {
      console.warn("JMMusic D1 catalog temporarily unavailable; using live provider fallback", error);
    }
    if (local) {
      const payload = lyricPayload(local);
      return json(payload, 200, { "cache-control": "public, max-age=60, s-maxage=86400" });
    }
    try {
      const external = await providerGet(env, track, artist, album, validDuration);
      if (external) return json(external, 200, { "cache-control": "no-store", "x-lyrics-source": "external" });
      return json({ error: "Lyrics not found", code: "LYRICS_NOT_FOUND" }, 404);
    } catch (error) {
      return json({ error: error.message, code: "PROVIDER_UNAVAILABLE" }, error.status || 502,
        error.retryAfter ? { "retry-after": String(error.retryAfter) } : {});
    }
  }
  if (url.pathname === "/v1/admin/lyrics" && request.method === "POST") {
    if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
    try { return await adminCreate(request, env); }
    catch (error) { return json({ error: "Could not save lyric record", detail: error.message }, 500); }
  }
  const idMatch = url.pathname.match(/^\/v1\/lyrics\/(\d+)$/);
  if (idMatch && request.method === "GET") {
    if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
    const row = await env.DB.prepare("SELECT * FROM lyrics WHERE id=? AND status='published'").bind(Number(idMatch[1])).first();
    return row ? json(lyricPayload(row), 200, { "cache-control": "public, max-age=60, s-maxage=86400" }) : json({ error: "Lyrics not found" }, 404);
  }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const response = await handle(request, env).catch((error) =>
      json({ error: "Internal server error" }, 500)
    );
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
    headers.set("x-request-id", crypto.randomUUID());
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};

export { parseLrc, handle, configuredProviders };
