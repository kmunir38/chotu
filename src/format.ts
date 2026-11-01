/** App-server reset timestamps use Unix seconds; Date expects milliseconds. */
export function resetTime(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 1_000_000_000) return "Unavailable";
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "Unavailable" : date.toLocaleString();
}
