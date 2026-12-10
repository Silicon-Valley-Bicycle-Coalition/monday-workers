// A loop, not /\/+$/: that regex backtracks polynomially on a long run of slashes (CodeQL).
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}
