import { HDR_STRENGTHS, SDR_MIME_TYPES, normaliseStrength } from './sdr-source.js';
import { createInverseToneMap } from './inverse-tonemap.js';
import { sRGBToLinear } from './hdrify-core.js';

const $ = (selector) => document.querySelector(selector);
const fileInput = $('#file-input');
const dropZone = $('#drop-zone');
const workspace = $('#workspace');
const progressPanel = $('#progress-panel');
const resultPanel = $('#result-panel');
const errorMessage = $('#error-message');
let selectedFile = null;
let selectedSource = null;
let worker = null;
let resultUrl = null;

let previewWorker = null;
let previewUrl = null;
let previewToken = 0;
let previewTimer = null;
// The anchor is a property of the image, so the curve can only be drawn truthfully once
// a render has reported one back. Until then, assume highlights reach display white.
let lastAnchor = 1;

const SLIDERS = {
  headroom: '#in-headroom',
  floor: '#in-floor',
  shoulder: '#in-shoulder',
  specular: '#in-specular',
};

const formatBytes = (bytes) => {
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(unit ? 1 : 0)} ${units[unit]}`;
};

/**
 * Classify a dropped file. `kind` drives the whole pipeline: 'hdr' sources carry real
 * scene-linear highlights, 'sdr' sources do not and get a synthesised gain map.
 */
function getSource(file) {
  const extension = file?.name.split('.').pop()?.toLowerCase();
  if (!extension) return null;
  if (extension === 'hdr') return { kind: 'hdr', format: 'hdr', label: 'HDR' };
  if (extension === 'exr') return { kind: 'hdr', format: 'exr', label: 'EXR' };
  const mimeType = SDR_MIME_TYPES[extension];
  if (mimeType) {
    return { kind: 'sdr', format: 'sdr', label: extension.toUpperCase(), mimeType: file.type || mimeType };
  }
  return null;
}

function setProgress(value, label) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  $('#progress-bar').style.width = `${clamped}%`;
  $('#progress-value').textContent = `${clamped}%`;
  if (label) $('#progress-label').textContent = label;
}

/**
 * Read a File while reporting how much has arrived.
 *
 * Blob.arrayBuffer() resolves in one step and cannot report progress, which leaves the
 * bar parked at zero for seconds on a large image. Streaming gives real byte counts,
 * and the assembled buffer is still transferable to the worker.
 */
async function readFileWithProgress(file, onProgress) {
  if (typeof file.stream !== 'function') return file.arrayBuffer();

  const reader = file.stream().getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received, file.size);
  }

  const buffer = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer.buffer;
}

/** Current slider positions, clamped and completed by the encoder's own normaliser. */
function readStrength() {
  const raw = {};
  for (const [key, selector] of Object.entries(SLIDERS)) raw[key] = Number($(selector).value);
  return normaliseStrength(raw);
}

function writeStrength(strength) {
  for (const [key, selector] of Object.entries(SLIDERS)) $(selector).value = String(strength[key]);
  renderReadouts();
}

/** Keep the numeric badges beside each slider in step with its position. */
function renderReadouts() {
  const s = readStrength();
  $('#val-headroom').textContent = `${s.headroom.toFixed(1)}×`;
  $('#val-floor').textContent = `${s.floor.toFixed(2)}×`;
  $('#val-shoulder').textContent = s.shoulder.toFixed(2);
  $('#val-specular').textContent = s.specular.toFixed(2);
}

/**
 * Draw boost against input brightness.
 *
 * The x axis is sRGB-encoded, not linear, so the curve is spaced the way the tones
 * actually look rather than bunched into the top eighth of the plot. The y axis is log,
 * because doubling is the unit that matters here and a linear axis would flatten
 * everything below the peak into the baseline.
 */
function drawCurve() {
  const canvas = $('#curve');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const pad = { l: 46, r: 12, t: 14, b: 26 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  // Read the palette from CSS rather than hard-coding it, so the graph follows the
  // theme instead of quietly assuming a light background.
  const css = getComputedStyle(document.documentElement);
  const colour = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  const inkColour = colour('--ink', '#eceade');
  const lineColour = colour('--line', '#29322c');
  const mutedColour = colour('--muted', '#8f9891');
  const accentColour = colour('--acid', '#d7ff45');

  const strength = readStrength();
  const ceiling = strength.headroom * (1 + strength.specular);
  const toneMap = createInverseToneMap({
    headroom: strength.headroom,
    anchor: lastAnchor,
    ceiling,
    shoulderFraction: strength.shoulder,
    floor: strength.floor,
  });

  const maxStops = Math.max(1, Math.log2(ceiling));
  const yFor = (boost) => pad.t + plotH - (Math.log2(Math.max(1, boost)) / maxStops) * plotH;

  ctx.clearRect(0, 0, W, H);

  // Horizontal gridlines at whole stops, which is how the result is described elsewhere.
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (let stop = 0; stop <= maxStops + 0.001; stop += 1) {
    const y = pad.t + plotH - (stop / maxStops) * plotH;
    ctx.strokeStyle = lineColour;
    ctx.globalAlpha = stop === 0 ? 1 : 0.55;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(W - pad.r, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = mutedColour;
    ctx.textAlign = 'right';
    ctx.fillText(`${stop === 0 ? '1' : 2 ** stop}×`, pad.l - 8, y);
  }

  // A tone strip along the bottom so the axis reads as brightness, not as a number.
  for (let px = 0; px < plotW; px += 1) {
    const byte = Math.round((px / (plotW - 1)) * 255);
    ctx.fillStyle = `rgb(${byte},${byte},${byte})`;
    ctx.fillRect(pad.l + px, H - pad.b + 6, 1, 6);
  }

  ctx.strokeStyle = inkColour;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let px = 0; px < plotW; px += 1) {
    const level = sRGBToLinear((px / (plotW - 1)));
    const y = yFor(toneMap(level));
    if (px === 0) ctx.moveTo(pad.l + px, y);
    else ctx.lineTo(pad.l + px, y);
  }
  ctx.stroke();

  // Mark where the lift begins, which is the slider most people reach for first.
  ctx.lineWidth = 1;
  ctx.strokeStyle = accentColour;
  ctx.setLineDash([3, 3]);
  const shoulderLevel = strength.shoulder * Math.min(1, Math.max(0.35, lastAnchor));
  const shoulderX = pad.l + Math.round(linearToSrgbApprox(shoulderLevel) * (plotW - 1));
  ctx.beginPath();
  ctx.moveTo(shoulderX, pad.t);
  ctx.lineTo(shoulderX, pad.t + plotH);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = mutedColour;
  ctx.textAlign = 'left';
  ctx.fillText('lift starts', Math.min(shoulderX + 5, W - pad.r - 54), pad.t + 8);
}

/** Inverse of sRGBToLinear, needed only to place a marker on the encoded x axis. */
function linearToSrgbApprox(v) {
  const x = Math.min(1, Math.max(0, v));
  return x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
}

function setPreviewState(text) {
  $('#preview-state').textContent = text;
}

/** Rebuild the preview, coalescing bursts of slider movement into one render. */
function schedulePreview() {
  if (!previewWorker) return;
  clearTimeout(previewTimer);
  $('#tuner').classList.add('is-rendering');
  setPreviewState('rendering…');
  previewTimer = setTimeout(() => {
    previewToken += 1;
    previewWorker.postMessage({ kind: 'render', token: previewToken, strength: readStrength() });
  }, 180);
}

function startPreview(file, source) {
  stopPreview();
  if (source.kind !== 'sdr') return;
  previewWorker = new Worker('./preview-worker.js', { type: 'module' });
  previewWorker.onmessage = ({ data }) => {
    if (data.type === 'source-ready') {
      schedulePreview();
      return;
    }
    if (data.type === 'preview') {
      // A slower earlier render can land after a newer one; ignore it rather than
      // letting the picture flick back to stale settings.
      if (data.token !== previewToken) return;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(new Blob([data.buffer], { type: 'image/jpeg' }));
      $('#preview-image').src = previewUrl;
      lastAnchor = data.stats?.anchor ?? 1;
      $('#tuner').classList.remove('is-rendering');
      setPreviewState(`+${(data.metadata?.hdrCapacityMax ?? 0).toFixed(2)} EV`);
      drawCurve();
      return;
    }
    if (data.type === 'error') {
      $('#tuner').classList.remove('is-rendering');
      setPreviewState('preview unavailable');
    }
  };
  previewWorker.onerror = () => {
    $('#tuner').classList.remove('is-rendering');
    setPreviewState('preview unavailable');
  };
  file.arrayBuffer().then((buffer) => {
    previewWorker?.postMessage({ kind: 'source', buffer, mimeType: source.mimeType }, [buffer]);
  });
}

function stopPreview() {
  clearTimeout(previewTimer);
  previewWorker?.terminate();
  previewWorker = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  $('#preview-image').removeAttribute('src');
  setPreviewState('');
  $('#tuner').classList.remove('is-rendering');
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = false;
  progressPanel.hidden = true;
  workspace.hidden = !selectedFile;
}

function clearResult() {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = null;
  resultPanel.hidden = true;
}

function reset() {
  worker?.terminate();
  worker = null;
  stopPreview();
  selectedFile = null;
  selectedSource = null;
  fileInput.value = '';
  clearResult();
  errorMessage.hidden = true;
  progressPanel.hidden = true;
  workspace.hidden = true;
  dropZone.hidden = false;
}

function selectFile(file) {
  const source = file && getSource(file);
  if (!source) {
    showError('Choose a PNG, JPEG or WebP image, or a Radiance .hdr / OpenEXR .exr file.');
    return;
  }
  if (file.size > 350 * 1024 * 1024) {
    showError('This file is over 350 MB. Choose a smaller source to avoid exhausting browser memory.');
    return;
  }
  selectedFile = file;
  selectedSource = source;
  clearResult();
  errorMessage.hidden = true;
  dropZone.hidden = true;
  workspace.hidden = false;

  // Controls are per-source: tone mapping and exposure only mean something when there
  // is real scene-linear data to map down, headroom only when we are inventing it.
  workspace.dataset.source = source.kind;
  $('#file-name').textContent = file.name;
  $('#file-size').textContent = `${source.label} · ${formatBytes(file.size)}`;
  $('#file-type').textContent = source.label;
  $('#synthetic-note').hidden = source.kind !== 'sdr';
  lastAnchor = 1;
  drawCurve();
  startPreview(file, source);
}

async function convert() {
  if (!selectedFile || !selectedSource || worker) return;
  errorMessage.hidden = true;
  workspace.hidden = true;
  progressPanel.hidden = false;
  setProgress(0, 'Reading file');

  try {
    // Reading owns the first fifth of the bar; the worker's own 0-100 maps onto the rest.
    const buffer = await readFileWithProgress(selectedFile, (received, size) => {
      const fraction = size ? received / size : 0;
      setProgress(fraction * 20, `Reading file · ${formatBytes(received)} of ${formatBytes(size)}`);
    });
    setProgress(20, 'Starting converter');

    worker = new Worker('./converter-worker.js', { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        setProgress(20 + data.value * 0.8, data.label);
      } else if (data.type === 'done') {
        const blob = new Blob([data.buffer], { type: 'image/jpeg' });
        resultUrl = URL.createObjectURL(blob);
        const baseName = selectedFile.name.replace(/\.[^.]+$/, '');
        const headroom = data.metadata?.hdrCapacityMax ?? 0;
        $('#result-preview').src = resultUrl;
        $('#result-meta').textContent =
          `${data.width} × ${data.height} · ${formatBytes(blob.size)} · +${headroom.toFixed(2)} EV headroom · ISO + XMP`;
        const caveat = $('#result-caveat');
        caveat.hidden = !data.synthesised;
        if (data.synthesised && data.stats) {
          // Separating the two counts matters: one number is recovered detail, the
          // other is invention, and the user should be able to tell them apart.
          const { partialCount, fullCount } = data.stats;
          const pixels = data.width * data.height;
          const share = (n) => `${((n / pixels) * 100).toFixed(1)}%`;
          caveat.textContent = fullCount || partialCount
            ? `Reconstructed ${share(partialCount)} of pixels from surviving colour channels. `
              + `${share(fullCount)} were fully blown and had their highlights invented.`
            : 'Nothing in this image was clipped, so its highlights come from the tone curve alone.';
        }
        $('#download-button').href = resultUrl;
        $('#download-button').download = `${baseName}-ultra-hdr.jpg`;
        progressPanel.hidden = true;
        resultPanel.hidden = false;
        worker.terminate();
        worker = null;
      } else if (data.type === 'error') {
        worker.terminate();
        worker = null;
        showError(data.message);
      }
    };
    worker.onerror = ({ message }) => {
      worker?.terminate();
      worker = null;
      showError(message || 'The converter stopped unexpectedly.');
    };
    worker.postMessage({
      buffer,
      format: selectedSource.format,
      mimeType: selectedSource.mimeType,
      options: {
        toneMapping: $('#tone-mapping').value,
        quality: Number($('#quality').value),
        exposure: Number($('#exposure').value),
        strength: readStrength(),
        maxContentBoost: null,
      },
    }, [buffer]);
  } catch (error) {
    worker?.terminate();
    worker = null;
    showError(error?.message || String(error));
  }
}

for (const selector of Object.values(SLIDERS)) {
  $(selector).addEventListener('input', () => {
    $('#hdr-strength').value = 'custom';
    renderReadouts();
    drawCurve();
    schedulePreview();
  });
}

$('#hdr-strength').addEventListener('change', (event) => {
  const preset = HDR_STRENGTHS[event.target.value];
  if (!preset) return; // "Custom" just leaves the sliders where the user put them
  writeStrength(normaliseStrength(preset));
  drawCurve();
  schedulePreview();
});

writeStrength(normaliseStrength(HDR_STRENGTHS.balanced));
drawCurve();

$('#choose-button').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => selectFile(fileInput.files?.[0]));
$('#remove-button').addEventListener('click', reset);
$('#again-button').addEventListener('click', reset);
$('#convert-button').addEventListener('click', convert);

for (const eventName of ['dragenter', 'dragover']) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add('is-dragging');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove('is-dragging');
  });
}
dropZone.addEventListener('drop', (event) => selectFile(event.dataTransfer?.files?.[0]));
dropZone.addEventListener('click', (event) => {
  if (event.target === dropZone) fileInput.click();
});
