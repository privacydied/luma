/**
 * Clipping analysis for 8-bit sources.
 *
 * Two distinct situations hide behind the word "blown", and they deserve opposite
 * treatment:
 *
 *   Partially clipped — one or two channels hit the ceiling, the rest survived. The
 *   surviving channels plus the local colour of the scene genuinely constrain what the
 *   lost channel was, so this is reconstruction from real evidence.
 *
 *   Fully clipped — all three channels are dead. Nothing is recoverable and anything we
 *   put there is invented, so the goal shifts from accuracy to plausibility: light
 *   sources should fall off from a hot core, and a small blown spot should read much
 *   brighter than a large one.
 *
 * This module supplies the primitives; sdr-source.js decides what to do with them.
 */

/**
 * Channel value at or above which we treat a channel as clipped. Not 255, because JPEG
 * ringing and quantisation routinely land a genuinely saturated pixel a few levels shy
 * of the ceiling.
 */
export const CLIP_LEVEL = 250;

/** Cell size, in pixels, of the local-colour guide grid. */
const GUIDE_CELL = 8;

/**
 * Classify every pixel by how many channels are clipped.
 *
 * @returns {{clipMask: Uint8Array, fullMask: Uint8Array, partialCount: number, fullCount: number}}
 *   clipMask holds a per-pixel bitfield (bit 0 red, bit 1 green, bit 2 blue).
 *   fullMask is 1 where all three channels are clipped.
 */
export function analyseClipping(rgba, width, height) {
  const total = width * height;
  const clipMask = new Uint8Array(total);
  const fullMask = new Uint8Array(total);
  let partialCount = 0;
  let fullCount = 0;

  for (let i = 0; i < total; i += 1) {
    const idx = i * 4;
    let bits = 0;
    if (rgba[idx] >= CLIP_LEVEL) bits |= 1;
    if (rgba[idx + 1] >= CLIP_LEVEL) bits |= 2;
    if (rgba[idx + 2] >= CLIP_LEVEL) bits |= 4;
    clipMask[i] = bits;
    if (bits === 7) {
      fullMask[i] = 1;
      fullCount += 1;
    } else if (bits !== 0) {
      partialCount += 1;
    }
  }

  return { clipMask, fullMask, partialCount, fullCount };
}

/**
 * Build a coarse pyramid of local scene colour, averaged over unclipped pixels only.
 *
 * Reconstruction assumes chromaticity varies slowly across a neighbourhood, which is
 * what lets surviving channels stand in for a lost one. The pyramid supplies that
 * neighbourhood colour, and its coarser levels cover blown regions too large for any
 * nearby cell to have unclipped data.
 *
 * Working at 1/8 resolution keeps this cheap: a full-resolution guide for a 12 MP photo
 * would cost hundreds of megabytes, and buys nothing, because the quantity being
 * estimated is smooth by assumption.
 *
 * @returns {(x: number, y: number, out: Float32Array) => boolean} Sampler writing linear
 *   RGB into `out`, returning false when the image has no unclipped pixels at all.
 */
export function buildChromaGuide(rgba, clipMask, width, height, toLinear) {
  const levels = [];
  let lw = Math.max(1, Math.ceil(width / GUIDE_CELL));
  let lh = Math.max(1, Math.ceil(height / GUIDE_CELL));
  levels.push({ w: lw, h: lh, r: new Float32Array(lw * lh), g: new Float32Array(lw * lh), b: new Float32Array(lw * lh), n: new Float32Array(lw * lh) });

  const base = levels[0];
  for (let y = 0; y < height; y += 1) {
    const cy = (y / GUIDE_CELL) | 0;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (clipMask[i] !== 0) continue; // only unclipped pixels describe true scene colour
      const idx = i * 4;
      const j = cy * base.w + ((x / GUIDE_CELL) | 0);
      base.r[j] += toLinear[rgba[idx]];
      base.g[j] += toLinear[rgba[idx + 1]];
      base.b[j] += toLinear[rgba[idx + 2]];
      base.n[j] += 1;
    }
  }

  // Coarser levels by 2x2 weighted reduction, so a lookup can always fall back to a
  // wider neighbourhood when the fine cell sits inside a large blown area.
  while (lw > 1 || lh > 1) {
    const prev = levels[levels.length - 1];
    const nw = Math.max(1, Math.ceil(lw / 2));
    const nh = Math.max(1, Math.ceil(lh / 2));
    const level = { w: nw, h: nh, r: new Float32Array(nw * nh), g: new Float32Array(nw * nh), b: new Float32Array(nw * nh), n: new Float32Array(nw * nh) };
    for (let y = 0; y < prev.h; y += 1) {
      const ny = y >> 1;
      for (let x = 0; x < prev.w; x += 1) {
        const s = y * prev.w + x;
        if (prev.n[s] === 0) continue;
        const d = ny * nw + (x >> 1);
        level.r[d] += prev.r[s];
        level.g[d] += prev.g[s];
        level.b[d] += prev.b[s];
        level.n[d] += prev.n[s];
      }
    }
    levels.push(level);
    lw = nw;
    lh = nh;
  }

  const root = levels[levels.length - 1];
  if (root.n[0] === 0) return () => false; // every pixel clipped: nothing to learn from

  return (x, y, out) => {
    // Bilinear across the finest grid, weighted by how much real data each cell holds,
    // so the guide does not show 8-pixel blocking where cells differ in coverage.
    const fx = x / GUIDE_CELL - 0.5;
    const fy = y / GUIDE_CELL - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    let r = 0;
    let g = 0;
    let b = 0;
    let wsum = 0;
    for (let dy = 0; dy <= 1; dy += 1) {
      const gy = y0 + dy;
      if (gy < 0 || gy >= base.h) continue;
      const wy = dy ? ty : 1 - ty;
      for (let dx = 0; dx <= 1; dx += 1) {
        const gx = x0 + dx;
        if (gx < 0 || gx >= base.w) continue;
        const j = gy * base.w + gx;
        if (base.n[j] === 0) continue;
        const w = (dx ? tx : 1 - tx) * wy;
        if (w <= 0) continue;
        const inv = w / base.n[j];
        r += base.r[j] * inv;
        g += base.g[j] * inv;
        b += base.b[j] * inv;
        wsum += w;
      }
    }
    if (wsum > 0) {
      out[0] = r / wsum;
      out[1] = g / wsum;
      out[2] = b / wsum;
      return true;
    }

    // Inside a large blown region: widen the search until a level has coverage.
    let cx = (x / GUIDE_CELL) | 0;
    let cy = (y / GUIDE_CELL) | 0;
    for (let k = 1; k < levels.length; k += 1) {
      const level = levels[k];
      cx >>= 1;
      cy >>= 1;
      const j = Math.min(level.h - 1, cy) * level.w + Math.min(level.w - 1, cx);
      if (level.n[j] > 0) {
        out[0] = level.r[j] / level.n[j];
        out[1] = level.g[j] / level.n[j];
        out[2] = level.b[j] / level.n[j];
        return true;
      }
    }
    return false;
  };
}

/**
 * Chamfer distance from each fully-clipped pixel to the nearest pixel that retains some
 * detail. Drives the falloff: zero at the rim, largest at the core of a blown region.
 *
 * Two sequential passes with 1 / √2 weights approximate Euclidean distance closely
 * enough for a smooth shading term, at O(pixels) instead of the cost of an exact
 * transform.
 */
export function distanceToDetail(fullMask, width, height) {
  const total = width * height;
  const dist = new Float32Array(total);
  const INF = 1e9;
  const D1 = 1;
  const D2 = Math.SQRT2;

  // With no seed pixel anywhere — an image that is blown edge to edge — the sweeps have
  // nothing to propagate from and every cell would keep the sentinel, which would then
  // be read as a region radius. There is no meaningful falloff in that image, so a flat
  // field of zeroes is both correct and safe.
  let hasSeed = false;
  for (let i = 0; i < total; i += 1) {
    if (!fullMask[i]) { hasSeed = true; break; }
  }
  if (!hasSeed) return dist;

  for (let i = 0; i < total; i += 1) dist[i] = fullMask[i] ? INF : 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (dist[i] === 0) continue;
      let v = dist[i];
      if (x > 0) v = Math.min(v, dist[i - 1] + D1);
      if (y > 0) {
        v = Math.min(v, dist[i - width] + D1);
        if (x > 0) v = Math.min(v, dist[i - width - 1] + D2);
        if (x < width - 1) v = Math.min(v, dist[i - width + 1] + D2);
      }
      dist[i] = v;
    }
  }

  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const i = y * width + x;
      if (dist[i] === 0) continue;
      let v = dist[i];
      if (x < width - 1) v = Math.min(v, dist[i + 1] + D1);
      if (y < height - 1) {
        v = Math.min(v, dist[i + width] + D1);
        if (x < width - 1) v = Math.min(v, dist[i + width + 1] + D2);
        if (x > 0) v = Math.min(v, dist[i + width - 1] + D2);
      }
      dist[i] = v;
    }
  }

  return dist;
}

/**
 * Label connected blown regions (8-connectivity, union-find) and measure each one's
 * radius as the largest distance-to-detail inside it.
 *
 * Radius rather than area is what separates a lamp from a sky: a long thin blown streak
 * covers many pixels but is never far from detail, so it should still read as specular.
 *
 * Connectivity must be 8-way, not 4-way. Real blown rims are ragged — JPEG ringing and
 * sensor noise leave pixels hovering either side of CLIP_LEVEL — so under 4-connectivity
 * a large blown area sheds a halo of single-pixel islands joined to it only by corners.
 * Each island then measures a radius of about 1, reads as a specular highlight, and is
 * boosted harder than the core of the light it belongs to, sprinkling sparkle noise
 * around every blown region. 8-connectivity also matches distanceToDetail(), which
 * already propagates diagonally.
 *
 * @returns {{labels: Uint32Array, radii: Float32Array}} radii is indexed by label.
 */
export function measureRegions(fullMask, dist, width, height) {
  const total = width * height;
  const labels = new Uint32Array(total);

  // A typed array that doubles on demand, rather than a plain Array grown one element at
  // a time: a speckled mask can provisionally label a large fraction of all pixels, and
  // the boxed-number version of that costs tens of megabytes inside a worker.
  let parent = new Int32Array(1024);
  let next = 1;
  const reserve = () => {
    if (next < parent.length) return;
    const grown = new Int32Array(parent.length * 2);
    grown.set(parent);
    parent = grown;
  };

  const find = (a) => {
    let x = a;
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]; // halve the path as we walk it
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (!fullMask[i]) continue;

      // The four already-visited neighbours of an 8-connected scan.
      const left = x > 0 && fullMask[i - 1] ? labels[i - 1] : 0;
      const up = y > 0 && fullMask[i - width] ? labels[i - width] : 0;
      const upLeft = y > 0 && x > 0 && fullMask[i - width - 1] ? labels[i - width - 1] : 0;
      const upRight = y > 0 && x < width - 1 && fullMask[i - width + 1] ? labels[i - width + 1] : 0;

      let label = left || up || upLeft || upRight;
      if (!label) {
        reserve();
        label = next;
        parent[next] = next;
        next += 1;
      } else {
        if (left) union(label, left);
        if (up) union(label, up);
        if (upLeft) union(label, upLeft);
        if (upRight) union(label, upRight);
      }
      labels[i] = label;
    }
  }

  const radii = new Float32Array(next);
  for (let i = 0; i < total; i += 1) {
    if (!labels[i]) continue;
    const root = find(labels[i]);
    labels[i] = root;
    if (dist[i] > radii[root]) radii[root] = dist[i];
  }

  return { labels, radii };
}
