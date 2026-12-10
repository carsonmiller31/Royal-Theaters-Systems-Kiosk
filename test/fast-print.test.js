const test = require('node:test');
const assert = require('node:assert/strict');
const { toMonochrome, trimBottom, buildEscPos } = require('../fast-print');

// width x height RGBA, every pixel the given [r, g, b, a]
function picture(width, height, paint) {
  const px = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) px.set(paint(x, y), (y * width + x) * 4);
  return px;
}

test('dark pixels burn dots, light and transparent ones do not', () => {
  const px = picture(16, 1, (x) => x === 0 ? [0, 0, 0, 255] : x === 1 ? [102, 102, 102, 255]
    : x === 2 ? [0, 0, 0, 0] : x === 9 ? [224, 58, 69, 255] : [240, 240, 240, 255]);
  const { bits, bytesPerRow, rows } = toMonochrome(px, 16, 1);
  assert.equal(bytesPerRow, 2);
  assert.equal(rows, 1);
  assert.equal(bits[0], 0b11000000, 'black and #666 print, transparent is paper');
  assert.equal(bits[1], 0b01000000, 'brand red prints, #f0f0f0 does not');
});

test('trimBottom drops blank paper but keeps a margin', () => {
  const px = picture(8, 100, (x, y) => (y === 10 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  assert.equal(trimBottom(toMonochrome(px, 8, 100), 16).rows, 27);
  const blank = picture(8, 50, () => [255, 255, 255, 255]);
  assert.equal(trimBottom(toMonochrome(blank, 8, 50), 0).rows, 1);
});

test('ESC/POS: reset, raster bands with exact sizes, then feed and cut', () => {
  const rows = 300;
  const bits = Buffer.alloc(72 * rows, 0xaa);
  const out = buildEscPos({ bits, bytesPerRow: 72, rows });
  assert.deepEqual([...out.subarray(0, 2)], [0x1b, 0x40]);
  assert.deepEqual([...out.subarray(2, 10)], [0x1d, 0x76, 0x30, 0, 72, 0, 0, 1], 'first band 256 rows');
  const second = 10 + 72 * 256;
  assert.deepEqual([...out.subarray(second, second + 8)], [0x1d, 0x76, 0x30, 0, 72, 0, 44, 0], 'then 44');
  assert.deepEqual([...out.subarray(-4)], [0x1d, 0x56, 0x41, 0]);
  assert.equal(out.length, 2 + 8 * 2 + 72 * rows + 4);
});
