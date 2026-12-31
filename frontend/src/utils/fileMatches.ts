// Limit DOM work independently of the size of the workspace. Paths arrive
// sorted, so each rank needs only its first page, even for a one-letter query.
export const FILE_RESULT_LIMIT = 50;

function subsequence(value: string, query: string, start: number): boolean {
  for (let i = 0; i < query.length; i++) {
    const at = value.indexOf(query[i], start);
    if (at < 0) return false;
    start = at + 1;
  }
  return true;
}

function rank(path: string, query: string): number {
  const value = path.toLowerCase();
  const base = value.lastIndexOf('/') + 1;
  if (value === query) return 0;
  if (value.startsWith(query, base)) return base + query.length === value.length ? 1 : 2;
  if (value.includes(query, base)) return 3;
  if (subsequence(value, query, base)) return 4;
  if (value.includes(query)) return 5;
  return subsequence(value, query, 0) ? 6 : -1;
}

export function matchFiles(paths: string[], input: string, recent: string[]) {
  const query = input.trim().toLowerCase();
  if (!query) {
    const first = recent.filter((path) => paths.includes(path));
    for (const path of paths) {
      if (first.length >= FILE_RESULT_LIMIT) break;
      if (!first.includes(path)) first.push(path);
    }
    return { files: first, count: paths.length };
  }

  const buckets: string[][] = [];
  let count = 0;
  for (const path of paths) {
    const score = rank(path, query);
    if (score < 0) continue;
    count++;
    const bucket = (buckets[score] ??= []);
    if (bucket.length < FILE_RESULT_LIMIT) bucket.push(path);
  }
  return { files: buckets.flat().slice(0, FILE_RESULT_LIMIT), count };
}
