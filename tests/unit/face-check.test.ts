import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { createYuNetFaceCounter, toYuNetInput } from '../../src/modules/photos/face-counter.js';
import {
  YUNET_INPUT,
  classifyFaces,
  decodeYuNet,
  nonMaxSuppression,
  type FaceBox,
  type StrideOutputs,
} from '../../src/modules/photos/yunet-decode.js';

const silentLogger = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} } as never;

/** Empty YuNet outputs (every score 0) with cells set by hand. */
function outputs(
  cells: { stride: 8 | 16 | 32; row: number; col: number; cls: number; obj: number; box: number[] }[],
) {
  const make = (stride: number): StrideOutputs => {
    const n = (YUNET_INPUT / stride) ** 2;
    return { cls: new Float32Array(n), obj: new Float32Array(n), bbox: new Float32Array(n * 4) };
  };
  const out = { 8: make(8), 16: make(16), 32: make(32) };
  for (const c of cells) {
    const cols = YUNET_INPUT / c.stride;
    const i = c.row * cols + c.col;
    (out[c.stride].cls as Float32Array)[i] = c.cls;
    (out[c.stride].obj as Float32Array)[i] = c.obj;
    (out[c.stride].bbox as Float32Array).set(c.box, i * 4);
  }
  return out;
}

const box = (x: number, y: number, size: number, score = 0.9): FaceBox => ({
  x,
  y,
  width: size,
  height: size,
  score,
});

describe('YuNet decoding', () => {
  it('decodes a cell into a box in input pixels, scored sqrt(cls × obj)', () => {
    // Stride 32, row 5, col 10, centred in the cell, width/height exp(1) cells.
    const face = decodeYuNet(
      outputs([{ stride: 32, row: 5, col: 10, cls: 0.81, obj: 1, box: [0.5, 0.5, 1, 1] }]),
      0.5,
    )[0]!;
    expect(face.score).toBeCloseTo(0.9);
    const size = Math.exp(1) * 32;
    expect(face.width).toBeCloseTo(size);
    expect(face.x).toBeCloseTo(10.5 * 32 - size / 2);
    expect(face.y).toBeCloseTo(5.5 * 32 - size / 2);
  });

  it('drops candidates under the score threshold and clamps scores to 0–1', () => {
    const decoded = decodeYuNet(
      outputs([
        { stride: 8, row: 1, col: 1, cls: 0.5, obj: 0.5, box: [0, 0, 0, 0] }, // 0.5
        { stride: 16, row: 2, col: 2, cls: 2, obj: 0.9, box: [0, 0, 0, 0] }, // clamped: sqrt(0.9)
      ]),
      0.8,
    );
    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.score).toBeCloseTo(Math.sqrt(0.9));
  });

  it('keeps the best of overlapping boxes and separate faces apart', () => {
    const kept = nonMaxSuppression([
      box(100, 100, 100, 0.9),
      box(105, 105, 100, 0.95),
      box(400, 100, 100, 0.85),
    ]);
    expect(kept.map((b) => b.score)).toEqual([0.95, 0.85]);
  });
});

describe('main photo verdict', () => {
  const photo = { width: 1000, height: 1000 };
  it('one clear face is solo; none is none; two clear faces are multiple', () => {
    expect(classifyFaces([box(300, 300, 400)], photo, 0.03)).toBe('solo');
    expect(classifyFaces([], photo, 0.03)).toBe('none');
    expect(classifyFaces([box(100, 100, 300), box(600, 100, 300)], photo, 0.03)).toBe('multiple');
  });

  it('ignores small faces in the background', () => {
    // 50 × 50 is 0.25% of the photo: someone far behind the member.
    expect(classifyFaces([box(300, 300, 400), box(900, 50, 50)], photo, 0.03)).toBe('solo');
    expect(classifyFaces([box(900, 50, 50)], photo, 0.03)).toBe('none');
  });
});

describe('YuNet input', () => {
  it('letterboxes to 640 × 640 in BGR planes, padding bottom and right', async () => {
    // 200 × 100, pure red: scale 3.2, image fills the top 320 rows.
    const jpeg = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    const input = await toYuNetInput(jpeg);
    const plane = YUNET_INPUT * YUNET_INPUT;
    expect(input.scale).toBeCloseTo(3.2);
    expect(input.data).toHaveLength(3 * plane);
    expect(input.data[2 * plane]).toBeGreaterThan(240); // R plane, top-left
    expect(input.data[0]).toBeLessThan(15); // B plane, top-left
    expect(input.data[2 * plane + 600 * YUNET_INPUT]).toBe(0); // padding below the photo
  });
});

describe('YuNet model (real)', () => {
  it('finds no face in a plain gradient', async () => {
    const gradient = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 160, b: 120 } },
    })
      .composite([
        {
          input: Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff2dd"/><stop offset="1" stop-color="#291a23"/></linearGradient></defs><rect width="800" height="600" fill="url(#g)"/></svg>',
          ),
        },
      ])
      .jpeg()
      .toBuffer();
    const counter = createYuNetFaceCounter({ minScore: 0.8, minArea: 0.03, logger: silentLogger });
    await expect(counter.count(gradient)).resolves.toBe('none');
  }, 30_000);
});
