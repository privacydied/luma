# Luma Ultra HDR converter

A static, browser-only converter for Radiance HDR and OpenEXR images. It creates a backward-compatible JPEG containing:

- an SDR base rendition;
- an embedded gain-map JPEG;
- Ultra HDR XMP + MPF metadata;
- ISO 21496-1 binary APP2 metadata on both JPEG renditions.

No native build, package install, upload API, or server-side image processing is required. The vendored `hdrify` runtime performs HDR decoding and gain-map generation; `iso21496.js` serializes the same ISO fraction wire format used by Google libultrahdr.

## Run

```bash
python3 server.py
```

The default address is `http://0.0.0.0:4173`. Override it with `CREHSHI_PORT`.

## Supported input

- Radiance RGBE (`.hdr`)
- OpenEXR (`.exr`; supported compression/channel layouts depend on hdrify)

Ordinary JPEG and PNG files are intentionally not accepted: they contain only SDR pixels and cannot provide authentic HDR highlight information.

## Vendored code

- `hdrify-core.js`: hdrify 0.12.1, MIT
- `jpeg-encoder.js` / `jpeg-decoder.js`: jpeg-js 0.4.4, BSD-3-Clause
- `buffer.js`: browser Buffer shim and included license notices

See `THIRD_PARTY_NOTICES.md` for source links and licenses.
