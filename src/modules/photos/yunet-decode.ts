/**
 * Decoding for YuNet (OpenCV Zoo `face_detection_yunet_2023mar.onnx`), the same steps as OpenCV's
 * `FaceDetectorYN`: for each stride, every grid cell has a class score, an objectness score and a box
 * (centre offset in cells, log width and height). Pure functions so they can be tested without the model.
 * Landmarks (`kps_*`) are never read: only the number of faces matters.
 */

export const YUNET_INPUT = 640;
export const YUNET_STRIDES = [8, 16, 32] as const;

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

/** The three outputs YuNet gives for one stride, flattened (rows × cols cells). */
export interface StrideOutputs {
  cls: ArrayLike<number>;
  obj: ArrayLike<number>;
  bbox: ArrayLike<number>;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Every candidate box at or above `minScore`, in input (640 × 640) pixels. */
export function decodeYuNet(
  outputs: Record<(typeof YUNET_STRIDES)[number], StrideOutputs>,
  minScore: number,
  inputSize = YUNET_INPUT,
): FaceBox[] {
  const boxes: FaceBox[] = [];
  for (const stride of YUNET_STRIDES) {
    const { cls, obj, bbox } = outputs[stride];
    const cols = inputSize / stride;
    const cells = cols * cols;
    for (let i = 0; i < cells; i++) {
      const score = Math.sqrt(clamp01(cls[i] ?? 0) * clamp01(obj[i] ?? 0));
      if (score < minScore) continue;
      const row = Math.floor(i / cols);
      const col = i % cols;
      const at = (k: number) => bbox[i * 4 + k] ?? 0;
      const cx = (col + at(0)) * stride;
      const cy = (row + at(1)) * stride;
      const width = Math.exp(at(2)) * stride;
      const height = Math.exp(at(3)) * stride;
      boxes.push({ x: cx - width / 2, y: cy - height / 2, width, height, score });
    }
  }
  return boxes;
}

function iou(a: FaceBox, b: FaceBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/** Greedy non-maximum suppression: keeps the best box of each overlapping group. */
export function nonMaxSuppression(boxes: FaceBox[], iouThreshold = 0.3): FaceBox[] {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept: FaceBox[] = [];
  for (const box of sorted) {
    if (kept.every((k) => iou(k, box) <= iouThreshold)) kept.push(box);
  }
  return kept;
}

export type FaceCheck = 'solo' | 'none' | 'multiple';

/**
 * Counts the faces that matter for the main photo: confident (already filtered by score) and big
 * enough, as a share of the photo's own area (the letterbox padding doesn't count).
 */
export function classifyFaces(
  faces: FaceBox[],
  photo: { width: number; height: number },
  minArea: number,
): FaceCheck {
  const area = photo.width * photo.height;
  const clear = faces.filter((f) => (f.width * f.height) / area >= minArea);
  if (clear.length === 0) return 'none';
  return clear.length === 1 ? 'solo' : 'multiple';
}
