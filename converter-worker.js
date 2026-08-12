import { encodeGainMap, readExr, readHdr, writeJpegGainMap } from './hdrify-core.js';
import { addIso21496, inspectUltraHdr } from './iso21496.js';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ type: 'progress', value: 10, label: 'Decoding HDR pixels' });
    await Promise.resolve();
    const bytes = new Uint8Array(data.buffer);
    const image = data.format === 'exr' ? readExr(bytes) : readHdr(bytes);

    self.postMessage({ type: 'progress', value: 34, label: 'Tone mapping SDR base' });
    await Promise.resolve();
    const encoded = encodeGainMap(image, {
      toneMapping: data.options.toneMapping,
      exposure: data.options.exposure,
      maxContentBoost: data.options.maxContentBoost || undefined,
    });

    self.postMessage({ type: 'progress', value: 68, label: 'Compressing JPEG layers' });
    await Promise.resolve();
    const legacy = writeJpegGainMap(encoded, {
      quality: data.options.quality,
      format: 'ultrahdr',
    });

    self.postMessage({ type: 'progress', value: 88, label: 'Writing ISO 21496-1 metadata' });
    const output = addIso21496(legacy, encoded.metadata);
    const inspection = inspectUltraHdr(output);
    if (!inspection.hasIso21496 || !inspection.hasGainMapXmp || !inspection.hasMpf) {
      throw new Error('Output validation failed');
    }

    self.postMessage({
      type: 'done',
      buffer: output.buffer,
      width: image.width,
      height: image.height,
      inspection,
      metadata: encoded.metadata,
    }, [output.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
