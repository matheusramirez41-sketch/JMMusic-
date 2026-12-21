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

async function rateLimit(request, env, scope = "read") {
  if (!env.DB) return true;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const salt = env.RATE_LIMIT_SALT || "jmmusic-public-rate-limit";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + ip));
  const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  const windowSeconds = scope === "write" ? 3600 : 60;
  const limit = scope === "write" ? 10 : 90;
  const bucket = scope + ":" + key;
  const row = await env.DB.prepare("SELECT window_start, request_count FROM api_rate_limits WHERE bucket_key = ?")
    .bind(bucket).first();
  if (!row || now - row.window_start >= windowSeconds) {
    await env.DB.prepare("INSERT INTO api_rate_limits(bucket_key, window_start, request_count) VALUES(?, ?, 1) ON CONFLICT(bucket_key) DO UPDATE SET window_start=excluded.window_start, request_count=1")
      .bind(bucket, now).run();
    return true;
  }
  if (row.request_count >= limit) return false;
  await env.DB.prepare("UPDATE api_rate_limits SET request_count = request_count + 1 WHERE bucket_key = ?")
    .bind(bucket).run();
  return true;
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

async function localLookup(env, track, artist, album, duration) {
  if (!env.DB) throw new Error("D1 binding DB is not configured");
  let sql = "SELECT * FROM lyrics WHERE status='published' AND lower(track_name)=lower(?) AND lower(artist_name)=lower(?)";
  const args = [track, artist];
  if (album) { sql += " AND (album_name IS NULL OR lower(album_name)=lower(?))"; args.push(album); }
  if (duration) { sql += " AND (duration_seconds IS NULL OR abs(duration_seconds-?) <= 2)"; args.push(duration); }
  sql += " ORDER BY CASE WHEN synced_lyrics IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC LIMIT 1";
  return env.DB.prepare(sql).bind(...args).first();
}

async function providerGet(env, track, artist, album, duration) {
  const base = (env.LRCLIB_BASE_URL || "https://lrclib.net").replace(/\/$/, "");
  const url = new URL(base + "/api/get");
  url.searchParams.set("track_name", track);
  url.searchParams.set("artist_name", artist);
  if (album) url.searchParams.set("album_name", album);
  if (duration) url.searchParams.set("duration", String(duration));
  const response = await fetch(url, {
    headers: {
      "User-Agent": env.LRCLIB_USER_AGENT || "JMMusic Lyrics API/1.0",
      "Accept": "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) return null;
  if (response.status === 429) {
    const retry = Number(response.headers.get("Retry-After") || 30);
    throw Object.assign(new Error("Lyrics provider rate limit reached"), { status: 503, retryAfter: Math.min(Math.max(retry, 1), 300) });
  }
  if (!response.ok) throw Object.assign(new Error("Lyrics provider unavailable"), { status: 502 });
  const data = await response.json();
  return {
    id: data.id,
    track_name: data.trackName,
    artist_name: data.artistName,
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

async function searchCatalog(request, env, url) {
  const q = clean(url.searchParams.get("q"), 120);
  const track = clean(url.searchParams.get("track_name"), 180);
  const artist = clean(url.searchParams.get("artist_name"), 180);
  if (!q && !track) return json({ error: "Provide q or track_name" }, 400);
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  const local = await env.DB.prepare(
    "SELECT id, track_name, artist_name, album_name, duration_seconds, language, synced_lyrics IS NOT NULL AS has_synced_lyrics, plain_lyrics IS NOT NULL AS has_plain_lyrics, source_name FROM lyrics WHERE status='published' AND (lower(track_name) LIKE lower(?) OR lower(artist_name) LIKE lower(?)) ORDER BY track_name LIMIT 20"
  ).bind("%" + (q || track) + "%", "%" + (q || artist) + "%").all();
  let external = [];
  try {
    const remoteUrl = new URL((env.LRCLIB_BASE_URL || "https://lrclib.net") + "/api/v2/search");
    if (q) remoteUrl.searchParams.set("q", q);
    else {
      remoteUrl.searchParams.set("track_name", track);
      if (artist) remoteUrl.searchParams.set("artist_name", artist);
    }
    const remote = await fetch(remoteUrl, {
      headers: { "User-Agent": env.LRCLIB_USER_AGENT || "JMMusic Lyrics API/1.0", "Accept": "application/json" },
      signal: AbortSignal.timeout(6000),
    });
    if (remote.ok) external = (await remote.json()).slice(0, 20).map((x) => ({
      provider: "LRCLIB", provider_id: x.id, track_name: x.trackName, artist_name: x.artistName,
      album_name: x.albumName, duration_seconds: x.duration, has_synced_lyrics: x.hasSyncedLyrics,
      has_word_sync: x.hasWordSync,
    }));
  } catch { /* Local results remain available if the provider is down. */ }
  return json({
    results: local.results.map((x) => ({
      id: x.id, track_name: x.track_name, artist_name: x.artist_name, album_name: x.album_name,
      duration_seconds: x.duration_seconds, language: x.language,
      has_synced_lyrics: Boolean(x.has_synced_lyrics), has_plain_lyrics: Boolean(x.has_plain_lyrics),
      source: x.source_name, catalog: "JMMusic",
    })),
    external,
    note: "External provider results are not copied into the JMMusic catalog. Only rights-cleared submissions are stored.",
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
  return json({ ok: true, id: result.meta.last_row_id, status: "published" }, 201);
}

async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  if (url.pathname === "/health" && request.method === "GET") {
    try {
      if (!env.DB) return json({ ok: false, database: "unconfigured" }, 503);
      await env.DB.prepare("SELECT 1").first();
      return json({ ok: true, service: "JMMusic Lyrics API", version: env.API_VERSION || "1.0.0", database: "connected" });
    } catch { return json({ ok: false, database: "error" }, 503); }
  }
  if (!url.pathname.startsWith("/v1/")) return json({ error: "Not found" }, 404);
  if (!await rateLimit(request, env, request.method === "POST" ? "write" : "read")) {
    return json({ error: "Rate limit exceeded" }, 429, { "retry-after": "60" });
  }
  if (url.pathname === "/v1/lyrics/search" && request.method === "GET") return searchCatalog(request, env, url);
  if (url.pathname === "/v1/lyrics" && request.method === "GET") {
    const track = clean(url.searchParams.get("track_name"), 180);
    const artist = clean(url.searchParams.get("artist_name"), 180);
    const album = clean(url.searchParams.get("album_name"), 180);
    const duration = Number(url.searchParams.get("duration_seconds"));
    if (!track || !artist) return json({ error: "track_name and artist_name are required" }, 400);
    const validDuration = Number.isInteger(duration) && duration > 0 && duration <= 3600 ? duration : null;
    const local = await localLookup(env, track, artist, album, validDuration);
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

export { parseLrc, handle };
