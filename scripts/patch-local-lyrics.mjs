import fs from 'node:fs';
const file = 'src/services/lyricsService.ts';
let source = fs.readFileSync(file, 'utf8');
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
  '/** Search only lyrics already bundled or cached on this device; no fake global-catalog search. */',
  'export function searchLyricsByPhrase(phrase: string): LyricSearchHit[] {',
  '  const query = normalizeLyricSearchText(phrase);',
  '  if (query.length < 4) return [];',
  '  const results: LyricSearchHit[] = [];',
  '  const seen = new Set<string>();',
  '  const addMatch = (title: string, artist: string, lyrics: string) => {',
  '    const normalized = normalizeLyricSearchText(lyrics);',
  '    const index = normalized.indexOf(query);',
  '    const key = normalizeLyricSearchText(title + " " + artist);',
  '    if (index < 0 || seen.has(key)) return;',
  '    seen.add(key);',
  '    const snippet = lyrics.slice(Math.max(0, index - 70), Math.min(lyrics.length, index + phrase.length + 100)).replace(new RegExp("\\\\s+", "g"), " ").trim();',
  '    results.push({ id: results.length + 1, trackName: title, artistName: artist, albumName: "", duration: 0, snippet });',
  '  };',
  '  lyricsMemoryCache.forEach(item => {',
  '    const lyrics = item.plainLyrics || (item.syncedLyrics || []).map(line => line.text).join("\\n");',
  '    addMatch(item.trackTitle, item.artist, lyrics);',
  '  });',
  '  Object.values(PRELOADED_SYNCED_LRC).forEach(item => {',
  '    const lyrics = parseLrc(item.lrc).map(line => line.text).join("\\n");',
  '    addMatch(item.title, item.artist, lyrics);',
  '  });',
  '  return results.slice(0, 20);',
  '}',
  ''
].join('\n');

fs.writeFileSync(file, source.slice(0, start) + replacement);
console.log('Local cached-lyrics phrase search enabled.');
