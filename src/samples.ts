// Bundled sample flights (Leaf vario, 2026-12-03). Each file is its own lazy
// chunk, so the samples cost nothing until "Load sample flights" is clicked.

const SAMPLE_LOADERS = import.meta.glob<string>('../sample-data/**/*.igc', { query: '?raw', import: 'default' });

export async function loadSampleFiles(): Promise<Array<{ name: string; text: string }>> {
  const entries = Object.entries(SAMPLE_LOADERS).sort(([a], [b]) => a.localeCompare(b));
  return Promise.all(
    entries.map(async ([path, load]) => ({ name: path.split('/').pop() ?? path, text: await load() })),
  );
}
