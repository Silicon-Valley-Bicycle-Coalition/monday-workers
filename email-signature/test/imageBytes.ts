// Smallest byte strings the size reader accepts, for tests.
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >> 8) & 255, n & 255];

// Signature, then an IHDR chunk (length, type, width, height, depth, colour, 3 zero bytes). The
// CRC and image data are left out: the size reader doesn't need them.
export const png = (w: number, h: number) =>
  new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...u32(13), 73, 72, 68, 82, ...u32(w), ...u32(h), 8, 6, 0, 0, 0]);

// SOI, an APP0 segment to skip, a DQT segment to skip, then SOF0 (length 17, precision, h, w).
export const jpeg = (w: number, h: number, sof = 0xc0) =>
  new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, ...u16(16), 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xdb, ...u16(4), 0, 0,
    0xff, sof, ...u16(17), 8, ...u16(h), ...u16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
  ]);
