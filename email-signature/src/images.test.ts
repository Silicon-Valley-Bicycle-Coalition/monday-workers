import { describe, expect, it } from 'vitest';
import { displaySize, imageKey, imageSize } from './images';
import { jpeg, png } from '../test/imageBytes';

describe('imageSize', () => {
  it('reads a 2×1 PNG from its IHDR', () => {
    expect(imageSize(png(2, 1), 'image/png')).toEqual({ width: 2, height: 1 });
  });
  it('reads a 2×1 baseline JPEG from its SOF0, and SOF1 and SOF2', () => {
    expect(imageSize(jpeg(2, 1), 'image/jpeg')).toEqual({ width: 2, height: 1 });
    expect(imageSize(jpeg(812, 533, 0xc1), 'image/jpeg')).toEqual({ width: 812, height: 533 });
    expect(imageSize(jpeg(812, 533, 0xc2), 'image/jpeg')).toEqual({ width: 812, height: 533 });
  });
  it('is null for garbage, truncated bytes, zero sizes and the wrong declared type', () => {
    expect(imageSize(new Uint8Array([1, 2, 3, 4]), 'image/png')).toBeNull();
    expect(imageSize(new Uint8Array(), 'image/jpeg')).toBeNull();
    expect(imageSize(png(2, 1).slice(0, 20), 'image/png')).toBeNull();
    expect(imageSize(jpeg(2, 1).slice(0, 30), 'image/jpeg')).toBeNull();
    expect(imageSize(png(0, 1), 'image/png')).toBeNull();
    expect(imageSize(jpeg(2, 1), 'image/png')).toBeNull();
    expect(imageSize(png(2, 1), 'image/jpeg')).toBeNull();
    expect(imageSize(png(2, 1), 'image/gif')).toBeNull();
  });
});

describe('displaySize', () => {
  it('halves the pixels, then scales to at most 300 wide, rounded', () => {
    expect(displaySize(812, 533)).toEqual({ width: 300, height: 197 });
    expect(displaySize(316, 138)).toEqual({ width: 158, height: 69 });
  });
});

describe('imageKey', () => {
  it('is email/signature-<kind>-<first 16 hex>.<png|jpg>', () => {
    const hex = 'ab'.repeat(32);
    expect(imageKey('banner', hex, 'image/png')).toBe('email/signature-banner-abababababababab.png');
    expect(imageKey('logo', hex, 'image/jpeg')).toBe('email/signature-logo-abababababababab.jpg');
  });
});
