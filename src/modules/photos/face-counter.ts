import { fileURLToPath } from 'node:url';
import type { InferenceSession } from 'onnxruntime-node';
import sharp from 'sharp';

import type { Logger } from '../../lib/logger.js';
import {
  YUNET_INPUT,
  classifyFaces,
  decodeYuNet,
  nonMaxSuppression,
  type FaceCheck,
  type StrideOutputs,
} from './yunet-decode.js';

export type { FaceCheck } from './yunet-decode.js';

/**
 * Counts faces in a photo for the main-photo rule. Detection only: nothing about a face is kept or
 * returned except the verdict. Implementations may throw; callers decide what a failure means.
 */
export interface FaceCounter {
  count(jpeg: Buffer): Promise<FaceCheck>;
}

/** The model ships in `models/` at the repository root (same relative path from `src/` and `dist/`). */
export const YUNET_MODEL_PATH = fileURLToPath(
  new URL('../../../models/face_detection_yunet_2023mar.onnx', import.meta.url),
);

/**
 * Letterboxes the photo into YuNet's 640 × 640 input (longest side 640, padded with black at the
 * bottom and right, as OpenCV's FaceDetectorYN pads) as NCHW float32 BGR 0–255.
 */
export async function toYuNetInput(
  jpeg: Buffer,
): Promise<{ data: Float32Array; scale: number; width: number; height: number }> {
  const meta = await sharp(jpeg).metadata();
  const { width, height } = meta;
  if (!width || !height) throw new Error('Image has no size');
  const scale = YUNET_INPUT / Math.max(width, height);
  const { data } = await sharp(jpeg)
    .resize(Math.round(width * scale), Math.round(height * scale), { fit: 'fill' })
    .extend({
      right: YUNET_INPUT - Math.round(width * scale),
      bottom: YUNET_INPUT - Math.round(height * scale),
      background: { r: 0, g: 0, b: 0 },
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = YUNET_INPUT * YUNET_INPUT;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    out[i] = data[i * 3 + 2] ?? 0; // B
    out[plane + i] = data[i * 3 + 1] ?? 0; // G
    out[2 * plane + i] = data[i * 3] ?? 0; // R
  }
  return { data: out, scale, width, height };
}

/**
 * YuNet on onnxruntime (CPU). The session is created on first use and kept; inferences run one at a
 * time so memory stays flat on a small instance.
 */
export function createYuNetFaceCounter(deps: {
  minScore: number;
  minArea: number;
  logger: Logger;
  modelPath?: string;
}): FaceCounter {
  const { minScore, minArea, logger } = deps;
  let session: Promise<InferenceSession> | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const load = () => {
    session ??= import('onnxruntime-node')
      .then((ort) =>
        ort.InferenceSession.create(deps.modelPath ?? YUNET_MODEL_PATH, {
          executionProviders: ['cpu'],
          intraOpNumThreads: 1,
          interOpNumThreads: 1,
        }),
      )
      .catch((error: unknown) => {
        session = null; // try again next time
        logger.error({ err: error }, 'face model failed to load');
        throw error;
      });
    return session;
  };

  async function run(jpeg: Buffer): Promise<FaceCheck> {
    const s = await load();
    const ort = await import('onnxruntime-node');
    const input = await toYuNetInput(jpeg);
    const inputName = s.inputNames[0] ?? 'input';
    const results = await s.run({
      [inputName]: new ort.Tensor('float32', input.data, [1, 3, YUNET_INPUT, YUNET_INPUT]),
    });
    const output = (name: string) => {
      const tensor = results[name];
      if (!tensor) throw new Error(`Face model output ${name} missing`);
      return tensor.data as Float32Array;
    };
    const stride = (s: 8 | 16 | 32): StrideOutputs => ({
      cls: output(`cls_${s}`),
      obj: output(`obj_${s}`),
      bbox: output(`bbox_${s}`),
    });
    const outputs = { 8: stride(8), 16: stride(16), 32: stride(32) };
    // Back to the photo's own pixels, so the minimum area is a share of the photo.
    const faces = nonMaxSuppression(decodeYuNet(outputs, minScore)).map((f) => ({
      ...f,
      x: f.x / input.scale,
      y: f.y / input.scale,
      width: f.width / input.scale,
      height: f.height / input.scale,
    }));
    return classifyFaces(faces, input, minArea);
  }

  return {
    count(jpeg) {
      const next = queue.then(() => run(jpeg));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
