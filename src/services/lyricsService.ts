import { PRELOADED_SYNCED_LRC } from './curatedLyrics';

const lyricsMemoryCache = new Map<string, { syncedLyrics: SyncedLyricLine[] | null; plainLyrics: string | null; trackTitle: string; artist: string }>();

// Load any cached lyrics from localStorage into memory on startup
try {
  const stored = localStorage.getItem('jmmusic_lyrics_cache');
  if (stored) {
    const parsed = JSON.parse(stored);
    Object.keys(parsed).forEach(k => lyricsMemoryCache.set(k, parsed[k]));
  }
} catch {}

function saveLyricsToCache(key: string, data: { syncedLyrics: SyncedLyricLine[] | null; plainLyrics: string | null; trackTitle: string; artist: string }) {
  lyricsMemoryCache.set(key, data);
  try {
    const obj: Record<string, any> = {};
    let count = 0;
    // Keep up to 60 most recent tracks in localStorage
    lyricsMemoryCache.forEach((v, k) => {
      if (count < 60) {
        obj[k] = v;
        count++;
      }
    });
    localStorage.setItem('jmmusic_lyrics_cache', JSON.stringify(obj));
  } catch {}
}

export interface SyncedLyricLine {
  time: number; // in seconds
  text: string;
}

/**
 * Parses LRC format strings:
 * [00:12.34] Lyric line text
 */
export function parseLrc(lrcText: string): SyncedLyricLine[] {
  if (!lrcText) return [];
  const lines = lrcText.split(/\r?\n/);
  const result: SyncedLyricLine[] = [];
  const timeRegex = /\[(\d{2}):(\d{2})\.?(\d{2,3})?\]/g;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Find all timestamps in the line (handles multi-timestamp lines like [00:12.34][00:15.20] Hello)
    const matches = Array.from(trimmed.matchAll(timeRegex));
    if (matches.length > 0) {
      const pureText = trimmed.replace(timeRegex, '').trim();
      if (!pureText) continue;

      for (const m of matches) {
        const minutes = parseInt(m[1], 10);
        const seconds = parseInt(m[2], 10);
        const ms = m[3] ? parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) : 0;
        const totalSeconds = minutes * 60 + seconds + ms / 1000;

        result.push({
          time: Number(totalSeconds.toFixed(2)),
          text: pureText
        });
      }
    }
  }

  return result.sort((a, b) => a.time - b.time);
}

/**
 * Synthesizes synchronized karaoke lyric lines from plain lyrics text,
 * ensuring complete lyrics coverage across the song duration when only plain text is available.
 */
export function createSyncedLyricsFromPlain(plainText: string, duration = 210): SyncedLyricLine[] {
  if (!plainText) return [];
  const rawLines = plainText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (rawLines.length === 0) return [];

  // Filter out pure credit/metadata lines if any
  const lines = rawLines.filter(l => !/^(paroles|written by|lyrics by|produced by|letra de|producido por|copyright)/i.test(l));
  if (lines.length === 0) return [];

  const safeDuration = Math.max(duration || 210, lines.length * 3.2);
  // Natural lead intro: starts at ~6s or 4% of song
  const startOffset = Math.min(8.0, Math.max(3.0, safeDuration * 0.04));
  // Leave ~10s for outro
  const usableDuration = Math.max(20, safeDuration - startOffset - 10);
  const timeStep = usableDuration / lines.length;

  return lines.map((text, idx) => ({
    time: Number((startOffset + idx * timeStep).toFixed(2)),
    text
  }));
}

/**
 * Cleans YouTube/Music metadata noise to maximize hit rate on lyric databases
 */
function normalizeLyricKey(str: string): string {
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSearchQuery(title: string, artist?: string): { cleanTitle: string; cleanArtist: string; primaryArtist: string } {
  let cleanArtist = (artist || '')
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  let cleanTitle = title
    .replace(/\([^)]*?(official|video|audio|remaster|letra|lyrics|4k|hd|en\s+vivo|live|visualizer|videoclip|360|clip)[^)]*?\)/gi, '')
    .replace(/\[[^\]]*?(official|video|audio|remaster|letra|lyrics|4k|hd|en\s+vivo|live|visualizer|videoclip|360|clip)[^\]]*?\]/gi, '')
    .replace(/\b(official\s+video|video\s+oficial|audio\s+oficial|letra|lyrics|visualizer|videoclip|360°?\s*visualizer)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  // If title has "Artist - Song", extract Song
  if (cleanTitle.includes(' - ')) {
    const parts = cleanTitle.split(' - ');
    if (parts.length >= 2) {
      if (!cleanArtist || cleanArtist === 'YouTube' || cleanArtist === 'Music' || cleanArtist.toLowerCase().includes(parts[0].trim().toLowerCase())) {
        cleanArtist = parts[0].trim();
        cleanTitle = parts.slice(1).join(' - ').trim();
      } else {
        cleanTitle = parts[parts.length - 1].trim();
      }
    }
  }

  // If title has "Song | Artist" or "Artist | Song", extract Song
  if (cleanTitle.includes(' | ')) {
    const parts = cleanTitle.split(' | ');
    if (cleanArtist && parts[1].toLowerCase().includes(cleanArtist.toLowerCase())) {
      cleanTitle = parts[0].trim();
    } else if (cleanArtist && parts[0].toLowerCase().includes(cleanArtist.toLowerCase())) {
      cleanTitle = parts[1].trim();
    } else {
      cleanTitle = parts[0].trim();
    }
  }

  // Remove trailing featuring tags from title
  cleanTitle = cleanTitle.replace(/\s+(feat\.?|ft\.?)\s+.*$/i, '').trim();

  // Primary artist: first artist before &, x, comma, ft.
  const primaryArtist = cleanArtist.split(/&|,|\bx\b|feat\.?|ft\.?/i)[0].trim();

  return { cleanTitle, cleanArtist, primaryArtist };
}

/**
 * Fetches real synchronized lyrics from LRCLIB API with instant memory & local cache
 */
export async function searchAndFetchLyrics(
  trackName: string,
  artistName?: string
): Promise<{ syncedLyrics: SyncedLyricLine[] | null; plainLyrics: string | null; trackTitle: string; artist: string } | null> {
  const { cleanTitle, cleanArtist, primaryArtist } = cleanSearchQuery(trackName, artistName);
  const key1 = `${cleanTitle.toLowerCase()}:::${cleanArtist.toLowerCase()}`;
  const key2 = `${cleanTitle.toLowerCase()}:::${primaryArtist.toLowerCase()}`;
  const normKey1 = `${normalizeLyricKey(cleanTitle)}:::${normalizeLyricKey(cleanArtist)}`;
  const normKey2 = `${normalizeLyricKey(cleanTitle)}:::${normalizeLyricKey(primaryArtist)}`;

  // 1. Instant fast-path from pre-loaded authentic LRC catalog (always highest priority)
  for (const k of [normKey1, normKey2, key1, key2]) {
    if (PRELOADED_SYNCED_LRC[k]) {
      const item = PRELOADED_SYNCED_LRC[k];
      const parsed = parseLrc(item.lrc);
      const payload = {
        syncedLyrics: parsed,
        plainLyrics: parsed.map(l => l.text).join('\n'),
        trackTitle: item.title,
        artist: item.artist
      };
      saveLyricsToCache(key1, payload);
      saveLyricsToCache(normKey1, payload);
      return payload;
    }
  }

  // 2. Check in-memory cache
  for (const k of [key1, key2, normKey1, normKey2]) {
    if (lyricsMemoryCache.has(k)) {
      return lyricsMemoryCache.get(k)!;
    }
  }

  try {
    const fetchFromApi = async (artist: string) => {
      const url = new URL("https://jmmusic-lyrics-api.matheusramirez41.workers.dev/v1/lyrics");
      url.searchParams.set("track_name", cleanTitle);
      url.searchParams.set("artist_name", artist);
      const response = await fetch(url.toString(), { signal: AbortSignal.timeout(12000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("JMMusic Lyrics API: " + response.status);
      const data: any = await response.json();
      const parsed = Array.isArray(data.lines) && data.lines.length
        ? data.lines.map((line: any) => ({ time: Number(line.time), text: String(line.text || "") })).filter((line: SyncedLyricLine) => Number.isFinite(line.time) && line.text)
        : (data.synced_lyrics ? parseLrc(data.synced_lyrics) : []);
      const plain = data.plain_lyrics || data.plainLyrics || (parsed.length ? parsed.map((line: SyncedLyricLine) => line.text).join("\n") : null);
      if (!parsed.length && !plain) return null;
      const payload = {
        syncedLyrics: parsed.length ? parsed : null,
        plainLyrics: plain,
        trackTitle: data.track_name || data.trackName || cleanTitle,
        artist: data.artist_name || data.artistName || artist
      };
      saveLyricsToCache(key1, payload);
      saveLyricsToCache(normKey1, payload);
      return payload;
    };
    let payload = await fetchFromApi(cleanArtist);
    if (!payload && primaryArtist && primaryArtist !== cleanArtist) payload = await fetchFromApi(primaryArtist);
    if (payload) return payload;
  } catch (error) {
    console.warn("JMMusic Lyrics API lookup notice:", error);
  }
  return null;
}

export interface LyricSearchHit {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  snippet: string;
}

function normalizeLyricSearchText(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(new RegExp('\\p{M}', 'gu'), '')
    .replace(new RegExp('[^a-z0-9\\s]', 'g'), ' ').replace(new RegExp('\\s+', 'g'), ' ').trim();
}

/** Search the JMMusic catalog and external metadata through our API; lyrics text is not copied into search results. */
export async function searchLyricsByPhrase(phrase: string): Promise<LyricSearchHit[]> {
  const query = phrase.trim();
  if (query.length < 4) return [];
  const response = await fetch("https://jmmusic-lyrics-api.matheusramirez41.workers.dev/v1/lyrics/search?q=" + encodeURIComponent(query), { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("JMMusic Lyrics API: " + response.status);
  const data: any = await response.json();
  const local = Array.isArray(data.results) ? data.results.map((hit: any) => ({ id: Number(hit.id), trackName: String(hit.track_name), artistName: String(hit.artist_name), albumName: String(hit.album_name || ""), duration: Number(hit.duration_seconds || 0), snippet: "Coincidencia encontrada en el catálogo JMMusic." })) : [];
  const external = Array.isArray(data.external) ? data.external.map((hit: any) => ({ id: -Math.abs(Number(hit.provider_id)), trackName: String(hit.track_name), artistName: String(hit.artist_name), albumName: String(hit.album_name || ""), duration: Number(hit.duration_seconds || 0), snippet: "Coincidencia encontrada en LRCLIB a través de JMMusic." })) : [];
  return [...local, ...external].slice(0, 20);
}
