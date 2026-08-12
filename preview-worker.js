/**
 * Live preview worker.
 *
 * Keeps one downscaled copy of the source image and re-encodes it whenever a parameter
 * changes. Decoding is the expensive part and the pixels never change, so the source is
 * sent once and held here; each subsequent message carries only the settings.
 *
 * The preview is a real Ultra HDR JPEG, not a simulation. On a browser and display that
 * support gain maps it therefore glows exactly as the downloaded file will, which is the
 * only honest way to preview an effect that SDR rendering cannot show.
 */
import { writeJpegGainMap } from './hdrify-core.js';
import { addIso21496 } from './iso21496.js';
import { decodeSdrImage, encodeSdrGainMap } from './sdr-source.js';

/** Longest side of the preview. Small enough to re-encode interactively. */
const PREVIEW_MAX = 560;

/** Quality only has to survive being looked at, so it stays low to keep encodes quick. */
const PREVIEW_QUALITY = 82;

let source = null;

self.onmessage = async ({ data }) => {
  try {
    if (data.kind === 'source') {
      source = await decodeSdrImage(new Uint8Array(data.buffer), data.mimeType, PREVIEW_MAX);
      self.postMessage({ type: 'source-ready', width: source.width, height: source.height });
      return;
    }

    if (data.kind === 'render') {
      if (!source) return;
      const encoded = encodeSdrGainMap(source, { strength: data.strength });
      const legacy = writeJpegGainMap(encoded, { quality: PREVIEW_QUALITY, format: 'ultrahdr' });
      const output = addIso21496(legacy, encoded.metadata);
      self.postMessage({
        type: 'preview',
        // Echoed back so the UI can drop results that arrive out of order behind a
        // faster, newer render.
        token: data.token,
        buffer: output.buffer,
        stats: encoded.stats,
        metadata: encoded.metadata,
      }, [output.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: 'error', token: data?.token, message: error?.message || String(error) });
  }
};
