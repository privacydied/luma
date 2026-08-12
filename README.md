# Luma Ultra HDR converter

A static, browser-only converter for Radiance HDR and OpenEXR images. It creates a backward-compatible JPEG containing:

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

The default address is `http://0.0.0.0:4173`. Override it with `CREHSHI_PORT`.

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

An 8-bit image has no highlight data left: everything above diffuse white was clipped
when the file was written. For these, `sdr-source.js` applies inverse tone mapping — a
knee-and-ramp curve that lifts bright regions into headroom while leaving midtones and
shadows untouched, using one multiplier per pixel so hue and saturation do not drift.

The result is a spec-conformant Ultra HDR file whose gain map is **plausible, not
measured**. A blown-out sky becomes brighter; it does not regain its clouds. The UI says
so before and after conversion.

Unlike the scene-linear path, the SDR base rendition is the source image copied through
byte for byte — no tone mapper round trip — so viewers that ignore the gain map show
exactly the image that was uploaded.

## Vendored code

- `hdrify-core.js`: hdrify 0.12.1, MIT
- `jpeg-encoder.js` / `jpeg-decoder.js`: jpeg-js 0.4.4, BSD-3-Clause
- `buffer.js`: browser Buffer shim and included license notices

See `THIRD_PARTY_NOTICES.md` for source links and licenses.
