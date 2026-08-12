const ISO_URN = new TextEncoder().encode('urn:iso:std:iso:ts:21496:-1\0');

function fraction(value, signed = false) {
  if (!Number.isFinite(value) || (!signed && value < 0)) {
    throw new Error(`Cannot encode ${value} as an ISO 21496-1 fraction`);
  }

  const negative = value < 0;
  const v = Math.abs(Math.fround(value));
  const maxNumerator = signed ? 0x7fffffff : 0xffffffff;
  const maxDenominator = v <= 1 ? 0xffffffff : Math.floor(maxNumerator / v);
  let denominator = 1;
  let previousDenominator = 0;
  let current = v - Math.floor(v);
  let numerator = Math.round(v);

  for (let iteration = 0; iteration < 39 && current !== 0; iteration += 1) {
    const exactNumerator = denominator * v;
    numerator = Math.round(exactNumerator);
    if (exactNumerator === numerator) break;

    current = 1 / current;
    const nextDenominator = previousDenominator + Math.floor(current) * denominator;
    if (!Number.isFinite(nextDenominator) || nextDenominator > maxDenominator) break;
    previousDenominator = denominator;
    denominator = nextDenominator;
    current -= Math.floor(current);
  }

  numerator = Math.round(denominator * v);
  return { numerator: negative ? -numerator : numerator, denominator };
}

function serializeMetadata(metadata) {
  const channelCount = 3;
  const size = 5 + 16 + channelCount * 40;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;

  const u16 = (value) => { view.setUint16(offset, value, false); offset += 2; };
  const u32 = (value) => { view.setUint32(offset, value >>> 0, false); offset += 4; };
  const s32 = (value) => { view.setInt32(offset, value | 0, false); offset += 4; };
  const unsigned = (value) => {
    const result = fraction(value, false);
    u32(result.numerator);
    u32(result.denominator);
  };
  const signed = (value) => {
    const result = fraction(value, true);
    s32(result.numerator);
    u32(result.denominator);
  };

  // ISO 21496-1 JPEG wire format, matching libultrahdr gainmapmetadata.cpp.
  u16(0); // minimum version
  u16(0); // writer version
  bytes[offset++] = 0x80 | 0x40; // RGB gain map + use base color space
  unsigned(metadata.hdrCapacityMin);
  unsigned(metadata.hdrCapacityMax);

  for (let channel = 0; channel < channelCount; channel += 1) {
    signed(metadata.gainMapMin[channel]);
    signed(metadata.gainMapMax[channel]);
    unsigned(metadata.gamma[channel]);
    signed(metadata.offsetSdr[channel]);
    signed(metadata.offsetHdr[channel]);
  }

  return bytes;
}

function app2(payload) {
  if (payload.length + 2 > 0xffff) throw new Error('ISO metadata is too large for JPEG APP2');
  const segment = new Uint8Array(payload.length + 4);
  segment[0] = 0xff;
  segment[1] = 0xe2;
  new DataView(segment.buffer).setUint16(2, payload.length + 2, false);
  segment.set(payload, 4);
  return segment;
}

function isoSegment(metadata) {
  const body = metadata ? serializeMetadata(metadata) : new Uint8Array(4);
  const payload = new Uint8Array(ISO_URN.length + body.length);
  payload.set(ISO_URN);
  payload.set(body, ISO_URN.length);
  return app2(payload);
}

function insert(source, position, addition) {
  const result = new Uint8Array(source.length + addition.length);
  result.set(source.subarray(0, position));
  result.set(addition, position);
  result.set(source.subarray(position), position + addition.length);
  return result;
}

function findMpf(bytes) {
  for (let position = 2; position + 8 < bytes.length;) {
    if (bytes[position] !== 0xff) { position += 1; continue; }
    const marker = bytes[position + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) { position += 2; continue; }
    const length = (bytes[position + 2] << 8) | bytes[position + 3];
    if (marker === 0xe2 && bytes[position + 4] === 0x4d && bytes[position + 5] === 0x50 &&
        bytes[position + 6] === 0x46 && bytes[position + 7] === 0x00) return position;
    position += length + 2;
  }
  throw new Error('Ultra HDR MPF directory was not found');
}

function findSecondary(bytes) {
  for (let position = 2; position + 1 < bytes.length; position += 1) {
    if (bytes[position] === 0xff && bytes[position + 1] === 0xd8) return position;
  }
  throw new Error('Ultra HDR gain-map JPEG was not found');
}

function patchMpfSizes(bytes, mpfPosition, primarySize, secondarySize) {
  const payload = mpfPosition + 4;
  const tiff = payload + 4;
  const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ifd = tiff + view.getUint32(tiff + 4, littleEndian);
  const count = view.getUint16(ifd, littleEndian);
  let entries = -1;

  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (view.getUint16(entry, littleEndian) === 0xb002) {
      entries = tiff + view.getUint32(entry + 8, littleEndian);
      break;
    }
  }
  if (entries < 0) throw new Error('MPF image entries were not found');

  view.setUint32(entries + 4, primarySize, littleEndian);
  view.setUint32(entries + 20, secondarySize, littleEndian);
}

export function addIso21496(legacyUltraHdr, metadata) {
  const primaryIso = isoSegment(null);
  const gainMapIso = isoSegment(metadata);
  const oldMpf = findMpf(legacyUltraHdr);
  const oldSecondary = findSecondary(legacyUltraHdr);

  let result = insert(legacyUltraHdr, oldMpf, primaryIso);
  const mpfPosition = oldMpf + primaryIso.length;
  const secondaryPosition = oldSecondary + primaryIso.length;
  result = insert(result, secondaryPosition + 2, gainMapIso);
  patchMpfSizes(
    result,
    mpfPosition,
    secondaryPosition,
    result.length - secondaryPosition,
  );
  return result;
}

export function inspectUltraHdr(bytes) {
  const text = new TextDecoder('latin1').decode(bytes);
  return {
    hasIso21496: text.includes('urn:iso:std:iso:ts:21496:-1'),
    hasGainMapXmp: text.includes('http://ns.adobe.com/hdr-gain-map/1.0/'),
    hasMpf: text.includes('MPF\0'),
  };
}
