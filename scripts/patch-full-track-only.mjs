import fs from 'node:fs';

function replaceRequired(file, oldText, newText) {
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes(oldText)) throw new Error('Expected source pattern not found in ' + file);
  fs.writeFileSync(file, source.replace(oldText, newText));
}

replaceRequired(
  'src/services/youtubeService.ts',
  '        const singleTrack = serverData.results.find((r: any) => {',
  '        const playableResults = serverData.results.filter((r: any) => Number(r.duration || 0) >= 90);\\n        const singleTrack = playableResults.find((r: any) => {'
);
replaceRequired(
  'src/services/youtubeService.ts',
  '        const selected = singleTrack || serverData.results[0];',
  '        const selected = singleTrack || playableResults[0];'
);
replaceRequired(
  'src/services/youtubeService.ts',
  '          const first = altData.results[0];',
  '          const first = altData.results.find((r: any) => Number(r.duration || 0) >= 90);'
);
replaceRequired(
  'src/components/YouTubePlayerController.tsx',
  '    const interval = setInterval(updatePosition, 60);',
  '    const interval = setInterval(updatePosition, 250);'
);
replaceRequired(
  'server.ts',
  "          duration: 220,\\n          durationFormatted: '3:40',",
  "          duration: 0,\\n          durationFormatted: 'Duración desconocida',"
);
replaceRequired(
  'netlify/functions/search-video.mts',
  '          duration: 210,',
  '          duration: 0,'
);
console.log('Short/unknown-duration search results rejected; player UI polling reduced.');
