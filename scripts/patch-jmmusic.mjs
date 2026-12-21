import fs from 'node:fs';
import path from 'node:path';

function edit(file, transform) {
  const full = path.join(process.cwd(), file);
  const source = fs.readFileSync(full, 'utf8');
  const next = transform(source);
  if (next === source) throw new Error('Patch did not change ' + file);
  fs.writeFileSync(full, next);
}

edit('src/components/YouTubePlayerController.tsx', source => {
  const oldGuard = "if (hasStartedPlayingRef.current && (hasReachedEnd || hasPlayedLegitimately)) {";
  if (!source.includes(oldGuard)) throw new Error('YouTube end guard not found');
  source = source.replace(oldGuard, "if (hasStartedPlayingRef.current && hasReachedEnd) {");
  source = source.replace('}, 40);' + String.fromCharCode(10) + String.fromCharCode(10) + '    return () => {' + String.fromCharCode(10) + '      if (progressIntervalRef.current)', '}, 250);' + String.fromCharCode(10) + String.fromCharCode(10) + '    return () => {' + String.fromCharCode(10) + '      if (progressIntervalRef.current)');
  return source;
});

edit('src/components/NowPlayingView.tsx', source => {
  const start = source.indexOf('  const handleShazamIdentify = async () => {');
  const end = source.indexOf('\n  };', start);
  if (start < 0 || end < 0) throw new Error('Shazam handler not found');
  const replacement = [
    '  const handleShazamIdentify = async () => {',
    '    setIsShazamListening(false);',
    "    setShazamToast('El reconocimiento real requiere integrar ShazamKit y configurar un token de Apple. Este botón no debe fingir que identificó una canción.');",
    '    window.setTimeout(() => setShazamToast(null), 6000);',
    '  };'
  ].join('\n');
  return source.slice(0, start) + replacement + source.slice(end + 5);
});

edit('src/components/SearchBar.tsx', source => {
  source = source.replace('  ListMusic\n} from \\'lucide-react\\';', '  ListMusic,\n  AlignLeft\n} from \\'lucide-react\\';');
  source = source.replace("export type SearchFilterType = 'all' | 'songs' | 'artists' | 'albums';", "export type SearchFilterType = 'all' | 'songs' | 'artists' | 'albums' | 'lyrics';");
  source = source.replace("    { id: 'albums', label: 'Álbumes', icon: Disc3 },", "    { id: 'albums', label: 'Álbumes', icon: Disc3 },\n    { id: 'lyrics', label: 'Por letra', icon: AlignLeft },");
  source = source.replace('placeholder="Buscar canción, artista o álbum (ej. Bad Bunny, Coldplay, Shakira, Queen...)"', "placeholder={filterType === 'lyrics' ? 'Escribe una frase que recuerdes de la canción...' : 'Buscar canción, artista o álbum (ej. Bad Bunny, Coldplay, Shakira, Queen...)'}");
  return source;
});

edit('src/services/lyricsService.ts', source => {
  if (source.includes('export async function searchLyricsByPhrase')) return source;
  const addition = [
    '',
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
    '/** Search LRCLIB records by a remembered lyric phrase and verify the phrase in returned lyric text. */',
    'export async function searchLyricsByPhrase(phrase: string): Promise<LyricSearchHit[]> {',
    '  const query = phrase.trim();',
    '  if (query.length < 4) return [];',
    "  const response = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(query), {",
    '    signal: AbortSignal.timeout(10000),',
    "    headers: { 'Lrclib-Client': 'JMMusic/1.0 (https://github.com/matheusramirez41-sketch/JMMusic-)' }",
    '  });',
    "  if (!response.ok) throw new Error('El servicio de letras respondió ' + response.status);",
    '  const records = await response.json();',
    '  if (!Array.isArray(records)) return [];',
    '  const normalizedQuery = normalizeLyricSearchText(query);',
    '  return records.filter((record: any) => {',
    "    const lyrics = [record.plainLyrics || '', record.syncedLyrics || ''].join(' ');",
    '    return normalizeLyricSearchText(lyrics).includes(normalizedQuery);',
    '  }).slice(0, 20).map((record: any) => {',
    "    const lyrics = (record.plainLyrics || record.syncedLyrics || '').replace(new RegExp('\\\\[[^\\\\]]+\\\\]', 'g'), '');",
    "    const snippet = lyrics.replace(new RegExp('\\\\s+', 'g'), ' ').slice(0, 240);",
    '    return {',
    '      id: Number(record.id),',
    "      trackName: String(record.trackName || record.name || 'Canción sin título'),",
    "      artistName: String(record.artistName || 'Artista desconocido'),",
    "      albumName: String(record.albumName || ''),",
    '      duration: Number(record.duration || 0),',
    '      snippet',
    '    };',
    '  });',
    '}',
    ''
  ].join('\n');
  return source + addition;
});

edit('src/components/BrowseView.tsx', source => {
  source = source.replace(
    "import { SearchBar, SearchFilterType } from './SearchBar';",
    "import { SearchBar, SearchFilterType } from './SearchBar';\nimport { searchLyricsByPhrase } from '../services/lyricsService';\\nimport type { LyricSearchHit } from '../services/lyricsService';"
  );
  source = source.replace(
    "  const [apiAlbumResults, setApiAlbumResults] = useState<AlbumItem[]>([]);",
    "  const [apiAlbumResults, setApiAlbumResults] = useState<AlbumItem[]>([]);\n  const [lyricSearchResults, setLyricSearchResults] = useState<LyricSearchHit[]>([]);\n  const [lyricSearchError, setLyricSearchError] = useState<string | null>(null);"
  );
  const oldSearch = [
    '    setIsSearchingApi(true);',
    '    try {',
    '      const { tracks: foundTracks, albums: foundAlbums } = await searchGlobalMusicWithAlbums(query, filter);',
    '      setApiSearchResults(foundTracks);',
    '      setApiAlbumResults(foundAlbums);',
    '    } catch (err) {',
    "      console.warn('Search error:', err);",
    '      setApiSearchResults([]);',
    '      setApiAlbumResults([]);',
    '    } finally {',
    '      setIsSearchingApi(false);',
    '    }'
  ].join('\n');
  const newSearch = [
    '    setIsSearchingApi(true);',
    '    setLyricSearchError(null);',
    '    try {',
    "      if (filter === 'lyrics') {",
    '        setApiSearchResults([]);',
    '        setApiAlbumResults([]);',
    '        const hits = await searchLyricsByPhrase(query);',
    '        setLyricSearchResults(hits);',
    '      } else {',
    '        setLyricSearchResults([]);',
    '        const { tracks: foundTracks, albums: foundAlbums } = await searchGlobalMusicWithAlbums(query, filter);',
    '        setApiSearchResults(foundTracks);',
    '        setApiAlbumResults(foundAlbums);',
    '      }',
    '    } catch (err) {',
    "      console.warn('Search error:', err);",
    '      setApiSearchResults([]);',
    '      setApiAlbumResults([]);',
    '      setLyricSearchResults([]);',
    "      setLyricSearchError('No se pudo consultar el catálogo de letras. Inténtalo de nuevo.');",
    '    } finally {',
    '      setIsSearchingApi(false);',
    '    }'
  ].join('\n');
  if (!source.includes(oldSearch)) throw new Error('BrowseView search handler not found');
  source = source.replace(oldSearch, newSearch);
  source = source.replace(
    '    setApiAlbumResults([]);\n    setSelectedAlbum(null);',
    '    setApiAlbumResults([]);\n    setLyricSearchResults([]);\n    setLyricSearchError(null);\n    setSelectedAlbum(null);'
  );
  const marker = '          {/* 1. ARTIST HEADER (If searching an artist or artist match detected) */}';
  const results = [
    "          {searchFilter === 'lyrics' && (",
    '            <section className="space-y-3 rounded-3xl border border-cyan-500/20 bg-slate-900/70 p-5">',
    '              <h3 className="text-lg font-black text-white">Coincidencias en la letra</h3>',
    '              <p className="text-xs text-slate-400">Resultados verificados contra el texto de la letra disponible.</p>',
    '              {lyricSearchError && <p className="text-sm text-rose-300">{lyricSearchError}</p>}',
    '              {!isSearchingApi && !lyricSearchError && lyricSearchResults.length === 0 && (',
    '                <p className="text-sm text-slate-400">No encontré una letra que contenga esa frase. Prueba con una frase más larga y exacta.</p>',
    '              )}',
    '              {lyricSearchResults.map(hit => {',
    '                const resultTrack: Track = {',
    "                  id: 'lyrics-' + hit.id, title: hit.trackName, artist: hit.artistName,",
    "                  album: hit.albumName || 'Desconocido', duration: hit.duration || 210,",
    "                  audioUrl: '', coverUrl: DEFAULT_ALBUM_COVER, accentColor: '#06b6d4', genre: '', plays: 0",
    '                };',
    '                return (',
    '                  <button key={hit.id} type="button" onClick={() => onPlayTrack(resultTrack)}',
    '                    className="w-full rounded-2xl border border-slate-700 bg-slate-950/80 p-3 text-left hover:border-cyan-400/60">',
    '                    <span className="block text-sm font-bold text-white">{hit.trackName}</span>',
    "                    <span className=\"block text-xs text-slate-400\">{hit.artistName}{hit.albumName ? ' • ' + hit.albumName : ''}</span>",
    '                    <span className="mt-2 block text-xs leading-relaxed text-cyan-100/80">“{hit.snippet}”</span>',
    '                  </button>',
    '                );',
    '              })}',
    '            </section>',
    '          )}',
    ''
  ].join('\n');
  if (!source.includes(marker)) throw new Error('BrowseView results insertion point not found');
  return source.replace(marker, results + marker);
});
console.log('JMMusic fixes applied: premature end guard, honest Shazam state, lyric phrase search.');
