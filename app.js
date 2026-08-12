import { HDR_STRENGTHS, SDR_MIME_TYPES } from './sdr-source.js';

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
        maxBoost: HDR_STRENGTHS[$('#hdr-strength').value] ?? HDR_STRENGTHS.balanced,
        maxContentBoost: null,
      },
    }, [buffer]);
  } catch (error) {
    worker?.terminate();
    worker = null;
    showError(error?.message || String(error));
  }
}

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
