/**
 * Inverse tone mapping — stage 3 of the SDR-to-HDR cascade.
 *
 * This is a different problem from highlight reconstruction and is deliberately kept in
 * its own module to stop the two blurring together:
 *
 *   Highlight reconstruction (highlight-recovery.js) recovers data that was *clipped* —
 *   channels that hit the ceiling and were truncated. It works from spatial context and
 *   surviving channel ratios, and it only applies to clipped pixels.
 *
 *   Inverse tone mapping recovers data that was *compressed* — the camera or renderer
 *   squashed a wide scene range into 0-1 with a shoulder, so highlights below the
 *   clipping point are intact but sat on. Undoing that shoulder restores luminance
 *   ratios, and it applies to every pixel, clipped or not.
 *
 * A real photo has both, so the pipeline runs detect → reconstruct → invert.
 *
 * The curve is the analytic inverse of a Reinhard-family shoulder rather than a tuned
 * ramp, which buys three properties worth having:
 *
 *   - Below the shoulder start it is exactly the identity, so midtones, skin tones and
 *     shadows do not move at all.
 *   - Its slope at the shoulder start is exactly 1, so it joins the identity region
 *     without a gradient discontinuity — no visible contour across a smooth sky.
 *   - It reaches the requested headroom exactly at the image's highlight anchor.
 *
 * That last point is the one that took a bug to learn. Anchoring the peak boost to
 * *display white* rather than to the image's own highlights meant a real photo — whose
 * brightest pixel sits well below 1.0 — only ever received a fraction of the requested
 * boost. A typical frame came out declaring 0.29 stops of headroom, which every viewer
 * correctly rendered as "basically SDR". The headroom setting has to be delivered
 * against content that actually exists in the picture.
 */

/**
 * Where the shoulder starts, as a fraction of the highlight anchor. Below this the curve
 * is the identity, so shadows and midtones are untouched; above it the lift ramps in.
 * Lower means a broader slice of the tonal range participates and the result reads as
 * more obviously HDR.
 */
export const SHOULDER_FRACTION = 0.4;

/** Anchor is clamped into this range so a very dark frame is not blown up wholesale. */
export const MIN_ANCHOR = 0.35;

/**
 * Build the inverse shoulder.
 *
 * Forward model (what the camera did), for scene luminance s above the shoulder T:
 *
 *   d = T + (1-T) · v/(1+v),  where v = (s-T)/k
 *
 * which is Reinhard applied to the above-shoulder portion. Inverting, and solving so
 * that the anchor maps to exactly `headroom`x, gives:
 *
 *   u = (d-T)/(anchor-T),   s = T + k·u/(1 - a·u)
 *
 * with k fixed by the slope-1 condition at the join (k = anchor-T) and `a` fixed by the
 * requirement that u=1 maps to headroom·anchor.
 *
 * @param {number} headroom - Multiplier the anchor luminance should expand by.
 * @param {number} anchor - Display-linear luminance of the image's highlights.
 * @param {number} ceiling - Hard cap on the returned multiplier.
 * @returns {(luminance: number) => number} Multiplier to apply to a pixel's linear RGB.
 */
export function createInverseToneMap(options = {}) {
  const {
    headroom = 2,
    anchor = 1,
    ceiling = Infinity,
    shoulderFraction = SHOULDER_FRACTION,
    // Gain applied to every pixel, including shadows and midtones. At 1 the curve only
    // touches highlights; above 1 the whole picture is displayed above SDR white, which
    // is what makes greys and midtones glow rather than just speculars.
    //
    // A floor is a *gain*, not a lift: black times anything is still black, so shadows
    // keep their depth and the image reads as luminous instead of washed out.
    floor = 1,
  } = options;

  const a1 = Math.min(1, Math.max(MIN_ANCHOR, anchor));
  const T = shoulderFraction * a1;
  const span = a1 - T;
  const total = Math.max(headroom, 1 + 1e-6);
  // The floor carries part of the headroom, so the curve only has to supply the rest.
  const base = Math.min(Math.max(floor, 1), total);
  const target = Math.max(total / base, 1 + 1e-6);

  // Slope of 1 at the join, so the curve leaves the identity region smoothly.
  const k = span;
  // Chosen so u = 1 (the anchor) lands exactly on target·anchor.
  const a = 1 - span / (target * a1 - T);

  // The Reinhard inverse has a pole just above its anchor, so it must not be
  // extrapolated there: the top few per cent of pixels would shoot past it and pin to
  // the ceiling in a hard step. Above the anchor the curve therefore hands over to a
  // bounded geometric ramp, which stays monotonic and continuous in value at the join.
  const cap = Math.max(total, ceiling);
  const innerCap = cap / base;
  const upperSpan = 1 - a1;
  const ratio = innerCap / target;

  return (level) => {
    // Everything gets at least the floor, which is what lifts midtones and greys.
    if (level <= T) return base;

    if (level >= a1) {
      if (upperSpan <= 1e-6) return Math.min(cap, base * target);
      const t = Math.min(1, (level - a1) / upperSpan);
      return Math.min(cap, base * target * ratio ** t);
    }

    const u = (level - T) / span;
    const denom = 1 - a * u;
    if (denom <= 1e-6) return Math.min(cap, base * target); // unreachable for u < 1
    const scene = T + (k * u) / denom;
    // Applied as a single multiplier across R, G and B so that expanding the level does
    // not drag hue or saturation with it.
    return Math.min(cap, (base * scene) / level);
  };
}
