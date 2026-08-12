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
 * The curve here is the analytic inverse of a Reinhard-family shoulder rather than a
 * hand-tuned ramp, which buys three properties worth having:
 *
 *   - Below the shoulder start it is exactly the identity, so midtones, skin tones and
 *     shadows do not move at all.
 *   - Its slope at the shoulder start is exactly 1, so it joins the identity region
 *     without a gradient discontinuity — no visible contour across a smooth sky.
 *   - It reaches the requested headroom exactly at display white, so the "+2 EV" on the
 *     control means what it says.
 */

/**
 * Display-linear luminance at which the shoulder is assumed to begin. Below this a
 * rendering transform is treated as effectively linear. 0.55 linear is about 199/255 in
 * sRGB, which is roughly where consumer camera curves start bending.
 */
export const SHOULDER_START = 0.55;

/**
 * Build the inverse shoulder for a given headroom.
 *
 * Forward model (what the camera did), for scene luminance s above the shoulder T:
 *
 *   d = T + (1-T) · v/(1+v),  where v = (s-T)/k
 *
 * which is Reinhard applied to the above-shoulder portion. Inverting and re-solving so
 * that display white maps to exactly `headroom` gives:
 *
 *   u = (d-T)/(1-T),   s = T + k·u/(1 - a·u)
 *
 * with k fixed by the slope-1 condition at the join (k = 1-T) and `a` fixed by the
 * requirement that u=1 maps to s=headroom.
 *
 * @param {number} headroom - Scene luminance that display white should expand to (>1).
 * @returns {(luminance: number) => number} Multiplier to apply to a pixel's linear RGB.
 */
export function createInverseToneMap(headroom) {
  const T = SHOULDER_START;
  const span = 1 - T;
  const target = Math.max(headroom, 1 + 1e-6);

  // Slope of 1 at the join, so the curve leaves the identity region smoothly.
  const k = span;
  // Chosen so u = 1 (display white) lands exactly on `target`.
  const a = 1 - k / (target - T);

  return (luminance) => {
    if (luminance <= T) return 1;
    const clamped = Math.min(luminance, 1);
    const u = (clamped - T) / span;
    const scene = T + (k * u) / (1 - a * u);
    // Applied as a single multiplier across R, G and B so that expanding the luminance
    // does not drag hue or saturation with it.
    return scene / clamped;
  };
}
