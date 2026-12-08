import type { ImageRow } from './store';

// The size an image shows at: half its pixels (a 2x image), at most 300 wide, aspect kept.
export function displaySize(width: number, height: number): { width: number; height: number } {
  const w = Math.round(Math.min(width / 2, 300));
  return { width: w, height: Math.round((height * w) / width) };
}

// An image is allowed only if it is one of the uploaded ones (of the right kind), shown at its
// display size. Tolerates a malformed template: validateTemplate reports that.
export function templateImageProblems(template: unknown, lookup: (url: string) => ImageRow | null): string[] {
  const problems: string[] = [];
  const t = (template && typeof template === 'object' ? template : {}) as Record<string, any>;
  const check = (url: unknown, kind: ImageRow['kind'], path: string, owner: string, w: unknown, h: unknown) => {
    if (typeof url !== 'string' || url === '') return; // required-ness is validateTemplate's
    const row = lookup(url);
    if (!row || row.kind !== kind) {
      problems.push(`"template.${path}" must be an uploaded image`);
      return;
    }
    const want = displaySize(row.width, row.height);
    if (w !== want.width || h !== want.height) problems.push(`"template.${owner}" size must be ${want.width} × ${want.height}, the image's display size`);
  };
  const logo = t.logo && typeof t.logo === 'object' ? t.logo : {};
  check(logo.url, 'logo', 'logo.url', 'logo', logo.width, logo.height);
  const c = t.campaign && typeof t.campaign === 'object' ? t.campaign : {};
  check(c.bannerUrl, 'banner', 'campaign.bannerUrl', 'campaign', c.bannerWidth, c.bannerHeight);
  return problems;
}

export const lookupIn = (images: ImageRow[]) => (url: string): ImageRow | null => images.find((i) => i.url === url) ?? null;
