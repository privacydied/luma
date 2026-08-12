/**
 * SDR source support: synthesise an Ultra HDR gain map from an ordinary 8-bit image.
 *
 * This is inverse tone mapping, NOT HDR recovery. A PNG/JPEG/WebP holds one
 * display-referred rendition whose highlights were already clipped when the file was
 * written; the detail above diffuse white is gone and no amount of processing brings
 * it back. What happens here is that bright regions are given headroom so they can be
 * displayed above SDR white on an HDR screen. A blown-out sky becomes a brighter flat
 * region, not a sky with clouds in it.
 *
 * The output is a fully spec-conformant Ultra HDR file. Its gain map is plausible,
 * not measured. Callers should say so in the UI.
 */
import { sRGBToLinear } from './hdrify-core.js';

/**
 * Ultra HDR / Adobe gain map constants. These match hdrify's own encoder defaults so
 * the gain map we hand-build decodes identically to one hdrify produced itself.
 */
const OFFSET_SDR = [1 / 64, 1 / 64, 1 / 64];
const OFFSET_HDR = [1 / 64, 1 / 64, 1 / 64];
const GAMMA = [1, 1, 1];

/** Rec.709 luminance weights, applied to linear light (not to sRGB-encoded values). */
const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

/**
 * Linear luminance at which the highlight lift begins. Below this a pixel keeps its
 * original brightness, so midtones, skin tones and shadows are left alone — lifting
 * those would just wash the picture out rather than make it look like HDR.
 * 0.55 linear is around 199/255 in sRGB.
 */
const KNEE = 0.55;

/**
 * Exponent of the lift ramp. Above 1 the onset is gradual, which keeps the knee from
 * showing up as a visible contour across smooth gradients such as skies.
 */
const RAMP = 1.6;

/**
 * sRGB decode is per-channel and pure, and an 8-bit source only has 256 possible
 * channel values, so a lookup table gives exact results and avoids tens of millions
 * of transcendental calls on a large photo.
 */
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) SRGB_TO_LINEAR[i] = sRGBToLinear(i / 255);

/** Extensions accepted as SDR sources, mapped to the MIME type used to decode them. */
export const SDR_MIME_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

/**
 * Headroom presets. The value is the maximum HDR/SDR ratio applied to the brightest
 * pixels, so 2 is +1 EV of headroom, 4 is +2 EV, 6 is about +2.6 EV.
 */
export const HDR_STRENGTHS = { subtle: 2, balanced: 4, bold: 6 };

/**
 * Decode an ordinary image file to raw sRGB bytes using the browser's own decoders,
 * which is why PNG/JPEG/WebP all work without shipping a decoder for each.
 *
 * @param {Uint8Array} bytes - Encoded image file.
 * @param {string} mimeType - MIME type to hint the decoder with.
 * @returns {Promise<{width: number, height: number, rgba: Uint8ClampedArray}>}
 */
export async function decodeSdrImage(bytes, mimeType) {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw new Error('This browser cannot decode SDR images in a worker. Try a current version of Chrome, Edge, Firefox or Safari.');
  }

  const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error('This file could not be decoded as an image. It may be corrupt, or in a format this browser does not support.');
  }

  const { width, height } = bitmap;
  if (!width || !height) {
    bitmap.close();
    throw new Error('The image decoded to zero pixels.');
  }

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    bitmap.close();
    throw new Error('This browser refused a 2D canvas inside a worker, so SDR images cannot be decoded.');
  }

  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = context.getImageData(0, 0, width, height).data;
  return { width, height, rgba };
}

/**
 * Highlight lift curve: identity below the knee, ramping to maxBoost at peak white.
 *
 * @param {number} luminance - Linear luminance in [0, 1].
 * @param {number} maxBoost - HDR/SDR ratio applied at luminance 1.
 * @returns {number} Multiplier to apply to every channel of this pixel.
 */
function boostForLuminance(luminance, maxBoost) {
  if (luminance <= KNEE) return 1;
  const t = (luminance - KNEE) / (1 - KNEE);
  return 1 + (maxBoost - 1) * t ** RAMP;
}

/**
 * Build an Ultra HDR encoding result from an SDR image.
 *
 * The base rendition is the source image copied through byte for byte. hdrify's own
 * encodeGainMap derives its base by tone mapping the HDR input, which is right for a
 * scene-linear source but would put an SDR source through a pointless round trip and
 * degrade it. Because the gain map only ever stores the ratio HDR/SDR, keeping the
 * base untouched is both simpler and lossless for viewers that ignore the gain map.
 *
 * The same multiplier is applied to R, G and B so hue and saturation are preserved and
 * highlights brighten without drifting in colour.
 *
 * @param {{width: number, height: number, rgba: Uint8ClampedArray}} source
 * @param {{maxBoost?: number}} [options]
 * @returns {{sdr: Uint8ClampedArray, gainMap: Uint8ClampedArray, width: number, height: number, metadata: object}}
 */
export function encodeSdrGainMap(source, options = {}) {
  const { width, height, rgba } = source;
  const total = width * height;
  const maxBoost = Math.max(options.maxBoost ?? HDR_STRENGTHS.balanced, 1);

  // Pass 1: measure the largest gain the curve actually produces on this picture, so
  // the gain map's log range covers the range in use rather than a nominal ceiling.
  // An image with no bright pixels legitimately ends up with almost no headroom.
  let maxGain = 1;
  for (let i = 0; i < total; i += 1) {
    const idx = i * 4;
    const r = SRGB_TO_LINEAR[rgba[idx]];
    const g = SRGB_TO_LINEAR[rgba[idx + 1]];
    const b = SRGB_TO_LINEAR[rgba[idx + 2]];
    const boost = boostForLuminance(LUMA_R * r + LUMA_G * g + LUMA_B * b, maxBoost);
    if (boost <= 1) continue;
    // (x·boost + offset) / (x + offset) rises with x, so the peak channel bounds the pixel.
    const peak = Math.max(r, g, b);
    const gain = (peak * boost + OFFSET_HDR[0]) / (peak + OFFSET_SDR[0]);
    if (gain > maxGain) maxGain = gain;
  }

  // Matches hdrify: a degenerate log range would make the normalisation divide by zero.
  const maxContentBoost = Math.max(maxGain, 1.0001);
  const minLog2 = 0; // minContentBoost of 1: the gain map never darkens a pixel.
  const maxLog2 = Math.log2(maxContentBoost);
  const invLogRange = 1 / (maxLog2 - minLog2);

  const sdr = new Uint8ClampedArray(total * 4);
  const gainMap = new Uint8ClampedArray(total * 4);

  for (let i = 0; i < total; i += 1) {
    const idx = i * 4;
    const r8 = rgba[idx];
    const g8 = rgba[idx + 1];
    const b8 = rgba[idx + 2];

    // Base rendition: the user's own pixels, so a legacy viewer sees the original.
    sdr[idx] = r8;
    sdr[idx + 1] = g8;
    sdr[idx + 2] = b8;
    sdr[idx + 3] = 255;

    const r = SRGB_TO_LINEAR[r8];
    const g = SRGB_TO_LINEAR[g8];
    const b = SRGB_TO_LINEAR[b8];
    const boost = boostForLuminance(LUMA_R * r + LUMA_G * g + LUMA_B * b, maxBoost);

    const gainR = (r * boost + OFFSET_HDR[0]) / (r + OFFSET_SDR[0]);
    const gainG = (g * boost + OFFSET_HDR[1]) / (g + OFFSET_SDR[1]);
    const gainB = (b * boost + OFFSET_HDR[2]) / (b + OFFSET_SDR[2]);

    const logR = Math.max(0, Math.min(1, (Math.log2(gainR) - minLog2) * invLogRange));
    const logG = Math.max(0, Math.min(1, (Math.log2(gainG) - minLog2) * invLogRange));
    const logB = Math.max(0, Math.min(1, (Math.log2(gainB) - minLog2) * invLogRange));

    gainMap[idx] = Math.round(255 * logR ** GAMMA[0]);
    gainMap[idx + 1] = Math.round(255 * logG ** GAMMA[1]);
    gainMap[idx + 2] = Math.round(255 * logB ** GAMMA[2]);
    gainMap[idx + 3] = 255;
  }

  return {
    sdr,
    gainMap,
    width,
    height,
    metadata: {
      gamma: GAMMA,
      offsetSdr: OFFSET_SDR,
      offsetHdr: OFFSET_HDR,
      gainMapMin: [minLog2, minLog2, minLog2],
      gainMapMax: [maxLog2, maxLog2, maxLog2],
      hdrCapacityMin: 0,
      hdrCapacityMax: maxLog2,
    },
  };
}
