import fs from 'node:fs';
const file = 'src/services/lyricsService.ts';
let source = fs.readFileSync(file, 'utf8');
const apiStart = source.indexOf('export async function searchAndFetchLyrics(');
const lookupStart = source.indexOf('  try {\\n    // 3. Exact match query with full artist name', apiStart);
const returnNull = source.indexOf('\\n  return null;\\n}', lookupStart);
if (apiStart < 0 || lookupStart < 0 || returnNull < 0) throw new Error('Lyrics lookup section not found for API integration');

const apiLookup = [
  '  try {',
  '    const fetchFromApi = async (artist: string) => {',
  '      const url = new URL("https://jmmusic-lyrics-api.matheusramirez41.workers.dev/v1/lyrics");',
  '      url.searchParams.set("track_name", cleanTitle);',
  '      url.searchParams.set("artist_name", artist);',
  '      const response = await fetch(url.toString(), { signal: AbortSignal.timeout(12000) });',
  '      if (response.status === 404) return null;',
  '      if (!response.ok) throw new Error("JMMusic Lyrics API: " + response.status);',
  '      const data: any = await response.json();',
  '      const parsed = Array.isArray(data.lines) && data.lines.length',
  '        ? data.lines.map((line: any) => ({ time: Number(line.time), text: String(line.text || "") })).filter((line: SyncedLyricLine) => Number.isFinite(line.time) && line.text)',
  '        : (data.synced_lyrics ? parseLrc(data.synced_lyrics) : []);',
  '      const plain = data.plain_lyrics || data.plainLyrics || (parsed.length ? parsed.map((line: SyncedLyricLine) => line.text).join("\\n") : null);',
  '      if (!parsed.length && !plain) return null;',
  '      const payload = {',
  '        syncedLyrics: parsed.length ? parsed : null,',
  '        plainLyrics: plain,',
  '        trackTitle: data.track_name || data.trackName || cleanTitle,',
  '        artist: data.artist_name || data.artistName || artist',
  '      };',
  '      saveLyricsToCache(key1, payload);',
  '      saveLyricsToCache(normKey1, payload);',
  '      return payload;',
  '    };',
  '    let payload = await fetchFromApi(cleanArtist);',
  '    if (!payload && primaryArtist && primaryArtist !== cleanArtist) payload = await fetchFromApi(primaryArtist);',
  '    if (payload) return payload;',
  '  } catch (error) {',
  '    console.warn("JMMusic Lyrics API lookup notice:", error);',
  '  }'
].join('\\n');

source = source.slice(0, lookupStart) + apiLookup + source.slice(returnNull);

const start = source.indexOf('export interface LyricSearchHit {');
if (start < 0) throw new Error('Lyric search patch section not found');

const replacement = [
  'export interface LyricSearchHit {',
  '  id: number;',
  '  trackName: string;',
  '  artistName: string;',
  '  albumName: string;',
  '  duration: number;',
  '  snippet: string;',
  '}',
  '',
  'function normalizeLyricSearchText(value: string): string {',
  "  return value.toLowerCase().normalize('NFD').replace(new RegExp('\\\\p{M}', 'gu'), '')",
  "    .replace(new RegExp('[^a-z0-9\\\\s]', 'g'), ' ').replace(new RegExp('\\\\s+', 'g'), ' ').trim();",
  '}',
  '',
  '/** Search the JMMusic catalog and external metadata through our API; lyrics text is not copied into search results. */',
  'export async function searchLyricsByPhrase(phrase: string): Promise<LyricSearchHit[]> {',
  '  const query = phrase.trim();',
  '  if (query.length < 4) return [];',
  '  const response = await fetch("https://jmmusic-lyrics-api.matheusramirez41.workers.dev/v1/lyrics/search?q=" + encodeURIComponent(query), { signal: AbortSignal.timeout(12000) });',
  '  if (!response.ok) throw new Error("JMMusic Lyrics API: " + response.status);',
  '  const data: any = await response.json();',
  '  const local = Array.isArray(data.results) ? data.results.map((hit: any) => ({ id: Number(hit.id), trackName: String(hit.track_name), artistName: String(hit.artist_name), albumName: String(hit.album_name || ""), duration: Number(hit.duration_seconds || 0), snippet: "Coincidencia encontrada en el catálogo JMMusic." })) : [];',
  '  const external = Array.isArray(data.external) ? data.external.map((hit: any) => ({ id: -Math.abs(Number(hit.provider_id)), trackName: String(hit.track_name), artistName: String(hit.artist_name), albumName: String(hit.album_name || ""), duration: Number(hit.duration_seconds || 0), snippet: "Coincidencia encontrada en LRCLIB a través de JMMusic." })) : [];',
  '  return [...local, ...external].slice(0, 20);',
  '}',
  ''
].join('\n');

fs.writeFileSync(file, source.slice(0, start) + replacement);

const browseFile = 'src/components/BrowseView.tsx';
let browse = fs.readFileSync(browseFile, 'utf8');
browse = browse.replace(
  'Resultados verificados contra el texto de la letra disponible.',
  'Busca frases en el catálogo de JMMusic y en las fuentes conectadas a su API.'
).replace(
  'No encontré una letra que contenga esa frase. Prueba con una frase más larga y exacta.',
  'No encontré coincidencias para esa frase en el catálogo disponible.'
);
fs.writeFileSync(browseFile, browse);

const searchFile = 'src/components/SearchBar.tsx';
let search = fs.readFileSync(searchFile, 'utf8');
search = search.replace(
  'Escribe una frase que recuerdes de la canción...',
  'Busca una frase que recuerdes de la canción...'
);
fs.writeFileSync(searchFile, search);

const playerFile = 'src/components/NowPlayingView.tsx';
let player = fs.readFileSync(playerFile, 'utf8');
player = player.replace("useState<string>('Shazam Sincronizada')", "useState<string>('Letras sincronizadas')");
player = player.replace("'Identificar con Shazam'", "'Shazam no configurado'");
player = player.replace('title="Identificar la canción con Shazam y sincronizar su letra oficial completa"', 'title="Requiere integrar ShazamKit y configurar un token de Apple"');
fs.writeFileSync(playerFile, player);

console.log('Local cached-lyrics phrase search enabled; Shazam claims made explicit.');
