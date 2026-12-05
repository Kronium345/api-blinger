import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { processImage } from '../../src/modules/photos/image-pipeline.js';
import { expiryFor, signPhotoPath, verifyPhotoSignature } from '../../src/modules/photos/photo-url.js';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

function parse(path: string) {
  const url = new URL(path, 'http://x');
  const [, , , , photoId, size] = url.pathname.split('/');
  return {
    photoId: photoId!,
    size: size as 'full' | 'thumb',
    exp: Number(url.searchParams.get('exp')),
    viewer: url.searchParams.get('v')!,
    sig: url.searchParams.get('sig')!,
  };
}

describe('signed photo URLs', () => {
  it('accepts its own signature and refuses tampering, another viewer and expiry', () => {
    const path = signPhotoPath(SECRET, 'photo-1', 'full', 2000, 'viewer-a');
    const input = parse(path);
    expect(verifyPhotoSignature(SECRET, input, 1000)).toBe('ok');
    expect(verifyPhotoSignature(SECRET, { ...input, viewer: 'viewer-b' }, 1000)).toBe('invalid');
    expect(verifyPhotoSignature(SECRET, { ...input, size: 'thumb' }, 1000)).toBe('invalid');
    expect(verifyPhotoSignature(SECRET, { ...input, exp: 9999 }, 1000)).toBe('invalid');
    expect(verifyPhotoSignature('another-secret-another-secret-another', input, 1000)).toBe('invalid');
    expect(verifyPhotoSignature(SECRET, input, 2001)).toBe('expired');
  });

  it('rounds expiry to a quarter hour past the TTL so URLs stay cacheable', () => {
    expect(expiryFor(0, 3600)).toBe(3600);
    expect(expiryFor(1, 3600)).toBe(3600 + 900);
    expect(expiryFor(899, 3600)).toBe(3600 + 900);
  });
});

describe('image pipeline', () => {
  const photoWithGps = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: 120, g: 90, b: 60 } } })
      .withExif({
        IFD0: { Copyright: 'Fictional test image' },
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '51/1 30/1 0/1',
          GPSLongitudeRef: 'W',
          GPSLongitude: '0/1 7/1 0/1',
        },
      })
      .jpeg()
      .toBuffer();

  it('re-encodes as JPEG, removes all metadata (including GPS) and resizes', async () => {
    const input = await photoWithGps(3000, 2000);
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await processImage(input);
    const full = await sharp(out.full).metadata();
    const thumb = await sharp(out.thumb).metadata();
    expect(full.format).toBe('jpeg');
    expect(full.exif).toBeUndefined();
    expect(full.icc).toBeUndefined();
    expect(Math.max(full.width, full.height)).toBe(1600);
    expect([thumb.width, thumb.height]).toEqual([400, 400]);
    expect(thumb.exif).toBeUndefined();
    expect(out.width).toBe(1600);
  });

  it('refuses files that are not images, and images that are too small', async () => {
    await expect(processImage(Buffer.from('definitely not an image'))).rejects.toMatchObject({
      code: 'INVALID_IMAGE',
    });
    await expect(processImage(await photoWithGps(300, 800))).rejects.toMatchObject({
      code: 'IMAGE_TOO_SMALL',
    });
  });
});
