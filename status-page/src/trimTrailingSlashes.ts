// Drops trailing slashes from a configured base URL. A loop, not /\/+$/: that regex backtracks
// quadratically on a long run of slashes followed by another character (CodeQL).
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}
