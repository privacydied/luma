import { encodeGainMap, readExr, readHdr, writeJpegGainMap } from './hdrify-core.js';
import { addIso21496, inspectUltraHdr } from './iso21496.js';
import { decodeSdrImage, encodeSdrGainMap } from './sdr-source.js';

/**
 * Build the SDR base + gain map pair for a scene-linear source (.hdr / .exr), where
 * the highlight data is real and only needs tone mapping down to an SDR base.
 */
function encodeHdrSource(bytes, data, report) {
  report(10, 'Decoding HDR pixels');
  const image = data.format === 'exr' ? readExr(bytes) : readHdr(bytes);

  report(34, 'Tone mapping SDR base');
  const encoded = encodeGainMap(image, {
    toneMapping: data.options.toneMapping,
    exposure: data.options.exposure,
    maxContentBoost: data.options.maxContentBoost || undefined,
  });

  return { encoded, width: image.width, height: image.height };
}

/**
 * Build the pair for an ordinary 8-bit source (.png / .jpg / .webp), where there is no
 * real highlight data and the gain map is synthesised. See sdr-source.js.
 */
async function encodeSdrSource(bytes, data, report) {
  report(10, 'Decoding image');
  const source = await decodeSdrImage(bytes, data.mimeType);

  // Highlight analysis is the slow part on a large photo, so its internal progress is
  // mapped onto the 30-65% band rather than leaving the bar parked.
  const encoded = encodeSdrGainMap(source, {
    strength: data.options.strength,
    onProgress: (fraction, label) => report(Math.round(30 + fraction * 35), label),
  });

  return { encoded, width: source.width, height: source.height };
}

self.onmessage = async ({ data }) => {
  try {
    const report = (value, label) => self.postMessage({ type: 'progress', value, label });
    const bytes = new Uint8Array(data.buffer);
    const isSdr = data.format === 'sdr';

    await Promise.resolve();
    const { encoded, width, height } = isSdr
      ? await encodeSdrSource(bytes, data, report)
      : encodeHdrSource(bytes, data, report);

    report(68, 'Compressing JPEG layers');
    await Promise.resolve();
    const legacy = writeJpegGainMap(encoded, {
      quality: data.options.quality,
      format: 'ultrahdr',
    });

    report(88, 'Writing ISO 21496-1 metadata');
    const output = addIso21496(legacy, encoded.metadata);
    const inspection = inspectUltraHdr(output);
    if (!inspection.hasIso21496 || !inspection.hasGainMapXmp || !inspection.hasMpf) {
      throw new Error('Output validation failed');
    }

    self.postMessage({
      type: 'done',
      buffer: output.buffer,
      width,
      height,
      synthesised: isSdr,
      stats: encoded.stats ?? null,
      inspection,
      metadata: encoded.metadata,
    }, [output.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
