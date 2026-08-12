# Luma Ultra HDR converter

A static, browser-only converter that turns ordinary images (PNG, JPEG, WebP) or scene-linear sources (Radiance HDR, OpenEXR) into Ultra HDR. It creates a backward-compatible JPEG containing:

- an SDR base rendition;
- an embedded gain-map JPEG;
- Ultra HDR XMP + MPF metadata;
- ISO 21496-1 binary APP2 metadata on both JPEG renditions.

No native build, package install, upload API, or server-side image processing is required. The vendored `hdrify` runtime performs HDR decoding and gain-map generation; `iso21496.js` serializes the same ISO fraction wire format used by Google libultrahdr.

## Run

The site is fully static, so any file server works. For local development:

```bash
python3 server.py
```

The default address is `http://0.0.0.0:4173`. Override it with `LUMA_PORT`.

`server.py` is a development convenience only — it is not needed to deploy. The site is
published from this repository to GitHub Pages at
<https://privacydied.github.io/luma/>.

## Supported input

**Scene-linear sources — real highlights**

- Radiance RGBE (`.hdr`)
- OpenEXR (`.exr`; supported compression/channel layouts depend on hdrify)

These carry genuine above-white luminance. The SDR base is produced by tone mapping
(ACES or Reinhard) and the gain map records the measured HDR/SDR ratio.

**SDR sources — synthesised highlights**

- PNG, JPEG, WebP, GIF, BMP (decoded with the browser's own image decoders)

An 8-bit photo has suffered two *different* losses, and they need opposite treatment:

- **Truncation.** Channels that hit the ceiling were chopped off. Recovering them is
  highlight reconstruction — it works from spatial context and surviving channel ratios.
- **Compression.** The camera's shoulder squashed the scene range into 0–1. Highlights
  below the clipping point are intact, just sat on. Undoing that is inverse tone mapping,
  and it applies to every pixel.

So the pipeline is a cascade — **detect → reconstruct → invert**:

| Stage | Module | What it does |
| --- | --- | --- |
| 1. Detect | `highlight-recovery.js` | Sorts pixels into intact / partially clipped / fully clipped |
| 2. Reconstruct | `highlight-recovery.js` | Rebuilds truncated channels; invents only where all three died |
| 3. Invert | `inverse-tonemap.js` | Undoes the shoulder over the reconstructed values |

**Stage 2 is real recovery for partially clipped pixels.** When one or two channels
clipped, the survivors plus the local scene colour genuinely constrain what was lost — a
coarse pyramid of unclipped neighbourhood colour supplies the chromaticity, and the
surviving channels supply the scale. This also fixes a colour cast that a uniform
multiplier would preserve: a sun that clipped to pink goes white-hot rather than staying
pink. Verified against a synthetic probe where the true pre-clipping ratio was known:
recovered R/G of **1.793 against a ground truth of 1.778**, from a file in which that
ratio had been crushed to 1.111.

Where all three channels died there is no evidence, so those pixels are **invented**.
The aim there is plausibility rather than accuracy: region size decides the boost (a
small blown spot reads as a lamp, a large one as sky) and a distance transform domes the
falloff so light sources fall off from a hot core instead of reading as flat plates.

**Stage 3 is the analytic inverse of a Reinhard-family shoulder**, not a tuned ramp. It
is the identity below the shoulder start, its slope at the join is exactly 1 (so there is
no contour across a smooth sky), and it reaches the requested headroom exactly at the
image's **highlight anchor** — the 99.5th percentile of its linear luminance.

Anchoring to the image rather than to display white is not a detail; getting it wrong is
what made the first version useless. A curve that peaks at 1.0 only delivers its full
boost to pure white, which no real photograph contains, so an ordinary frame received a
sliver of the requested boost and the file declared `HDRCapacityMax` of **0.29 stops**.
Viewers read that as "this is an SDR image" and rendered it flat — correctly. Anchored to
the picture's own highlights, the same frame now declares **2.06 stops (4.16× peak gain)**.

Above the anchor the Reinhard inverse has a pole, so it must not be extrapolated there —
the brightest few per cent of pixels would shoot past it and pin to the ceiling in a hard
step. The curve hands over to a bounded geometric ramp at the anchor instead. Verified
monotonic, finite, and within the ceiling across every headroom × anchor combination.

The result is a spec-conformant Ultra HDR file. The UI reports what share of the picture
was reconstructed versus invented, both before and after conversion.

Unlike the scene-linear path, the SDR base rendition is the source image copied through
byte for byte — no tone mapper round trip — so viewers that ignore the gain map show
exactly the image that was uploaded.

## Vendored code

- `hdrify-core.js`: hdrify 0.12.1, MIT
- `jpeg-encoder.js` / `jpeg-decoder.js`: jpeg-js 0.4.4, BSD-3-Clause
- `buffer.js`: browser Buffer shim and included license notices

See `THIRD_PARTY_NOTICES.md` for source links and licenses.
