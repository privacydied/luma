const $ = (selector) => document.querySelector(selector);
const fileInput = $('#file-input');
const dropZone = $('#drop-zone');
const workspace = $('#workspace');
const progressPanel = $('#progress-panel');
const resultPanel = $('#result-panel');
const errorMessage = $('#error-message');
let selectedFile = null;
let worker = null;
let resultUrl = null;

const formatBytes = (bytes) => {
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(unit ? 1 : 0)} ${units[unit]}`;
};

function getFormat(file) {
  const extension = file.name.split('.').pop()?.toLowerCase();
  return extension === 'exr' ? 'exr' : extension === 'hdr' ? 'hdr' : null;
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
  fileInput.value = '';
  clearResult();
  errorMessage.hidden = true;
  progressPanel.hidden = true;
  workspace.hidden = true;
  dropZone.hidden = false;
}

function selectFile(file) {
  const format = file && getFormat(file);
  if (!format) {
    showError('Choose a Radiance .hdr or OpenEXR .exr image. SDR files do not contain the extra light needed for real Ultra HDR.');
    return;
  }
  if (file.size > 350 * 1024 * 1024) {
    showError('This file is over 350 MB. Choose a smaller source to avoid exhausting browser memory.');
    return;
  }
  selectedFile = file;
  clearResult();
  errorMessage.hidden = true;
  dropZone.hidden = true;
  workspace.hidden = false;
  $('#file-name').textContent = file.name;
  $('#file-size').textContent = `${format.toUpperCase()} · ${formatBytes(file.size)}`;
  $('#file-type').textContent = format.toUpperCase();
}

async function convert() {
  if (!selectedFile || worker) return;
  errorMessage.hidden = true;
  workspace.hidden = true;
  progressPanel.hidden = false;
  $('#progress-bar').style.width = '4%';
  $('#progress-value').textContent = '4%';
  $('#progress-label').textContent = 'Reading source';

  try {
    const buffer = await selectedFile.arrayBuffer();
    worker = new Worker('./converter-worker.js', { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        $('#progress-bar').style.width = `${data.value}%`;
        $('#progress-value').textContent = `${data.value}%`;
        $('#progress-label').textContent = data.label;
      } else if (data.type === 'done') {
        const blob = new Blob([data.buffer], { type: 'image/jpeg' });
        resultUrl = URL.createObjectURL(blob);
        const baseName = selectedFile.name.replace(/\.[^.]+$/, '');
        $('#result-preview').src = resultUrl;
        $('#result-meta').textContent = `${data.width} × ${data.height} · ${formatBytes(blob.size)} · ISO + XMP`;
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
      format: getFormat(selectedFile),
      options: {
        toneMapping: $('#tone-mapping').value,
        quality: Number($('#quality').value),
        exposure: Number($('#exposure').value),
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
