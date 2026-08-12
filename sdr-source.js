/**
 * SDR source support: build an Ultra HDR gain map from an ordinary 8-bit image.
 *
 * An 8-bit photo has suffered two separate losses, and conflating them produces bad
 * results, so this runs them as a cascade — detect, reconstruct, then invert:
 *
 *   1. Clipping detection (highlight-recovery.js) sorts pixels into intact, partially
 *      clipped and fully clipped.
 *
 *   2. Highlight reconstruction recovers *truncated* data. Where one or two channels
 *      hit the ceiling, the survivors plus the local scene colour constrain what the
 *      lost channel was, so this is real recovery from evidence. It also fixes the
 *      colour cast a uniform multiplier would preserve — a sun that clipped to pink
 *      goes white-hot instead of staying pink. Where all three channels died there is
 *      no evidence, so those pixels are invented to look plausible: small blown regions
 *      read as lamps and get a large domed boost, large ones read as sky and get a
 *      modest flat lift.
 *
 *   3. Inverse tone mapping (inverse-tonemap.js) recovers *compressed* data — the
 *      shoulder the camera applied to fit the scene into 0-1. This is a different
 *      problem from clipping and applies to every pixel, so it runs last, over the
 *      reconstructed values.
 *
 * Only step 2's fully-clipped branch is invention; the rest is recovery under stated
 * assumptions. The output is a spec-conformant Ultra HDR file, and callers should still
 * tell the user which share of the picture fell into the invented case.
 */
import { sRGBToLinear } from './hdrify-core.js';
import { analyseClipping, buildChromaGuide, distanceToDetail, measureRegions } from './highlight-recovery.js';
import { createInverseToneMap } from './inverse-tonemap.js';

/**
 * Ultra HDR / Adobe gain map constants, matching hdrify's own encoder defaults so the
 * gain map we hand-build decodes identically to one hdrify produced itself.
 */
const OFFSET_SDR = [1 / 64, 1 / 64, 1 / 64];
const OFFSET_HDR = [1 / 64, 1 / 64, 1 / 64];
const GAMMA = [1, 1, 1];

/** Rec.709 luminance weights, applied to linear light (not to sRGB-encoded values). */
const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

/**
 * How much brighter than the base headroom a small blown region may go. A lamp at
 * night reads far brighter than an overcast sky covering half the frame, and region
 * size is the cue that separates them.
 */
const SPECULAR_GAIN = 0.7;

/**
 * Region radius, as a fraction of the shorter image side, at which a blown region is
 * judged half-way between "light source" and "large bright surface".
 */
const SPECULAR_SCALE = 0.015;

/** Shape of the falloff from a blown region's rim to its core. Above 1 domes the core. */
const FALLOFF = 1.5;

/**
 * sRGB decode is per-channel and pure, and an 8-bit source has only 256 possible
 * channel values, so a lookup table is exact and avoids tens of millions of
 * transcendental calls on a large photo.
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
 * Headroom presets. The value is the boost delivered to the image's own highlights —
 * not to abstract display white, which real photographs do not contain. Blown light
 * sources may exceed it by up to SPECULAR_GAIN.
 */
export const HDR_STRENGTHS = { subtle: 2, balanced: 3.5, bold: 5 };

/**
 * Percentile of linear luminance treated as "the highlights" of the image. High enough
 * to ignore a handful of stray bright pixels, low enough that the boost lands on content
 * that actually occupies visible area.
 */
const ANCHOR_PERCENTILE = 0.995;
const ANCHOR_BINS = 1024;

/**
 * Find the luminance the headroom setting should be delivered against.
 *
 * Without this the curve peaks at display white, so a photo whose brightest pixel sits
 * at 0.7 linear receives a small fraction of the requested boost and the output declares
 * near-zero headroom — which is exactly how this shipped broken the first time.
 */
function findHighlightAnchor(rgba, total) {
  const histogram = new Uint32Array(ANCHOR_BINS);
  for (let i = 0; i < total; i += 1) {
    const idx = i * 4;
    const y = LUMA_R * SRGB_TO_LINEAR[rgba[idx]]
      + LUMA_G * SRGB_TO_LINEAR[rgba[idx + 1]]
      + LUMA_B * SRGB_TO_LINEAR[rgba[idx + 2]];
    const bin = Math.min(ANCHOR_BINS - 1, (y * ANCHOR_BINS) | 0);
    histogram[bin] += 1;
  }

  const cutoff = total * ANCHOR_PERCENTILE;
  let seen = 0;
  for (let bin = 0; bin < ANCHOR_BINS; bin += 1) {
    seen += histogram[bin];
    if (seen >= cutoff) return (bin + 1) / ANCHOR_BINS;
  }
  return 1;
}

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
 * Build an Ultra HDR encoding result from an SDR image.
 *
 * The base rendition is the source image copied through byte for byte. hdrify's own
 * encodeGainMap derives its base by tone mapping the HDR input, which is right for a
 * scene-linear source but would put an SDR source through a pointless lossy round trip.
 * Because a gain map only ever stores the ratio HDR/SDR, keeping the base untouched is
 * both simpler and lossless for viewers that ignore the gain map.
 *
 * @param {{width: number, height: number, rgba: Uint8ClampedArray}} source
 * @param {{maxBoost?: number, onProgress?: (fraction: number, label: string) => void}} [options]
 */
export function encodeSdrGainMap(source, options = {}) {
  const { width, height, rgba } = source;
  const total = width * height;
  const maxBoost = Math.max(options.maxBoost ?? HDR_STRENGTHS.balanced, 1);
  const report = options.onProgress ?? (() => {});
  const ceiling = maxBoost * (1 + SPECULAR_GAIN);
  // Stage 3 of the cascade, aimed at this image's own highlights rather than at display
  // white, so the headroom setting is actually delivered.
  const anchor = findHighlightAnchor(rgba, total);
  const toneMap = createInverseToneMap(maxBoost, anchor, ceiling);

  report(0, 'Analysing clipped highlights');
  const { clipMask, fullMask, partialCount, fullCount } = analyseClipping(rgba, width, height);

  // Each structure is only worth its memory if the corresponding case actually occurs;
  // a well-exposed photo skips both and costs nothing beyond the classification pass.
  const guide = partialCount > 0 ? buildChromaGuide(rgba, clipMask, width, height, SRGB_TO_LINEAR) : null;

  let dist = null;
  let labels = null;
  let radii = null;
  if (fullCount > 0) {
    report(0.25, 'Shaping blown regions');
    dist = distanceToDetail(fullMask, width, height);
    ({ labels, radii } = measureRegions(fullMask, dist, width, height));
  }

  const specularRadius = Math.max(2, SPECULAR_SCALE * Math.min(width, height));
  const guideColour = new Float32Array(3);
  const hdr = new Float32Array(3);
  const lin = new Float32Array(3);

  /** Estimate the linear HDR colour of one pixel, writing three channels into `hdr`. */
  const estimate = (i, x, y) => {
    const idx = i * 4;
    lin[0] = SRGB_TO_LINEAR[rgba[idx]];
    lin[1] = SRGB_TO_LINEAR[rgba[idx + 1]];
    lin[2] = SRGB_TO_LINEAR[rgba[idx + 2]];
    const bits = clipMask[i];

    if (bits === 7) {
      // Fully clipped: invent. Boost by region size, domed from rim to core so a light
      // source falls off like one instead of reading as a flat plate.
      const label = labels ? labels[i] : 0;
      const radius = label ? radii[label] : 0;
      const specularity = specularRadius / (specularRadius + radius);
      const peak = maxBoost * (1 + SPECULAR_GAIN * specularity);
      const t = radius > 0 ? Math.min(1, dist[i] / radius) : 0;
      const boost = maxBoost + (peak - maxBoost) * t ** FALLOFF;
      hdr[0] = lin[0] * boost;
      hdr[1] = lin[1] * boost;
      hdr[2] = lin[2] * boost;
      return;
    }

    if (bits !== 0 && guide && guide(x, y, guideColour)) {
      // Partially clipped: reconstruct. Surviving channels say how bright this pixel is
      // relative to the local scene colour; that ratio rebuilds the lost channels.
      let scale = 0;
      let counted = 0;
      for (let c = 0; c < 3; c += 1) {
        if (bits & (1 << c)) continue;
        if (guideColour[c] > 1e-4) {
          scale += lin[c] / guideColour[c];
          counted += 1;
        }
      }
      if (counted > 0) {
        scale /= counted;
        for (let c = 0; c < 3; c += 1) {
          // A clipped channel was at least its recorded value, never less.
          hdr[c] = (bits & (1 << c)) ? Math.min(ceiling, Math.max(lin[c], guideColour[c] * scale)) : lin[c];
        }
        // Reconstruction happens in the display domain, so the inverse tone map still
        // applies on top — a reconstructed highlight was shoulder-compressed too.
        const boost = toneMap(LUMA_R * hdr[0] + LUMA_G * hdr[1] + LUMA_B * hdr[2]);
        hdr[0] = Math.min(ceiling, hdr[0] * boost);
        hdr[1] = Math.min(ceiling, hdr[1] * boost);
        hdr[2] = Math.min(ceiling, hdr[2] * boost);
        return;
      }
    }

    // Intact pixel: nothing was truncated, so only the shoulder needs undoing.
    const boost = toneMap(LUMA_R * lin[0] + LUMA_G * lin[1] + LUMA_B * lin[2]);
    hdr[0] = lin[0] * boost;
    hdr[1] = lin[1] * boost;
    hdr[2] = lin[2] * boost;
  };

  // Pass 1: measure the largest gain this picture actually produces, so the gain map's
  // log range covers the range in use instead of a nominal ceiling. An image with no
  // bright pixels legitimately ends up with almost no headroom.
  report(0.45, 'Measuring headroom');
  let maxGain = 1;
  for (let y = 0, i = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, i += 1) {
      estimate(i, x, y);
      for (let c = 0; c < 3; c += 1) {
        const gain = (hdr[c] + OFFSET_HDR[c]) / (lin[c] + OFFSET_SDR[c]);
        if (gain > maxGain) maxGain = gain;
      }
    }
  }

  // Matches hdrify: a degenerate log range would divide by zero in the normalisation.
  const maxContentBoost = Math.max(maxGain, 1.0001);
  const minLog2 = 0; // minContentBoost of 1: the gain map never darkens a pixel.
  const maxLog2 = Math.log2(maxContentBoost);
  const invLogRange = 1 / (maxLog2 - minLog2);

  report(0.7, 'Writing gain map');
  const sdr = new Uint8ClampedArray(total * 4);
  const gainMap = new Uint8ClampedArray(total * 4);

  for (let y = 0, i = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, i += 1) {
      const idx = i * 4;

      // Base rendition: the user's own pixels, so a legacy viewer sees the original.
      sdr[idx] = rgba[idx];
      sdr[idx + 1] = rgba[idx + 1];
      sdr[idx + 2] = rgba[idx + 2];
      sdr[idx + 3] = 255;

      estimate(i, x, y);
      for (let c = 0; c < 3; c += 1) {
        const gain = (hdr[c] + OFFSET_HDR[c]) / (lin[c] + OFFSET_SDR[c]);
        const normalised = Math.max(0, Math.min(1, (Math.log2(gain) - minLog2) * invLogRange));
        gainMap[idx + c] = Math.round(255 * normalised ** GAMMA[c]);
      }
      gainMap[idx + 3] = 255;
    }
  }

  return {
    sdr,
    gainMap,
    width,
    height,
    stats: { partialCount, fullCount, maxContentBoost, anchor },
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
