const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB chunks
let uploadQueue = [];
let isProcessingQueue = false;
let txDetailsOpen = false;
let activeAbortController = null;
let uploadCancelled = false;

function toggleTransferDetails() {
  txDetailsOpen = !txDetailsOpen;
  document.getElementById('txDetails').style.display = txDetailsOpen ? 'block' : 'none';
  document.getElementById('txChevron').textContent = txDetailsOpen ? '▼' : '▲';
}

async function cancelAllUploads() {
  uploadCancelled = true;
  if (activeAbortController) {
    activeAbortController.abort();
  }

  for (const item of uploadQueue) {
    if (item.status === 'uploading' || item.status === 'queued') {
      fetch('/api/upload/cancel', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Upload-ID': item.uploadID }
      }).catch(() => {});
    }
  }

  uploadQueue = [];
  isProcessingQueue = false;
  txDetailsOpen = false;
  document.getElementById('txDetails').style.display = 'none';
  document.getElementById('transferDrawer').style.display = 'none';
  document.getElementById('txBar').style.width = '0%';
}

function enqueueFilesForUpload(fileList, username, subpath) {
  if (!fileList || fileList.length === 0) return;
  uploadCancelled = false;

  for (const file of fileList) {
    uploadQueue.push({
      uploadID: Date.now() + '_' + Math.random().toString(36).slice(2, 10),
      file,
      username,
      subpath,
      status: 'queued',
      errorMsg: '',
      bytesSent: 0
    });
  }

  document.getElementById('transferDrawer').style.display = 'block';
  renderTransferUI();

  if (!isProcessingQueue) {
    processUploadQueue();
  }
}

async function computeChunkSHA256(buffer) {
  if (window.crypto && window.crypto.subtle) {
    try {
      const digest = await window.crypto.subtle.digest('SHA-256', buffer);
      return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    } catch (_) {
      return '';
    }
  }
  return '';
}

async function processUploadQueue() {
  isProcessingQueue = true;

  while (!uploadCancelled) {
    const nextItem = uploadQueue.find(item => item.status === 'queued');
    if (!nextItem) break;

    nextItem.status = 'uploading';
    renderTransferUI();

    await uploadSingleItem(nextItem);
    renderTransferUI();
  }

  isProcessingQueue = false;

  if (!uploadCancelled && uploadQueue.length > 0 && uploadQueue.every(i => i.status === 'done')) {
    setTimeout(() => {
      if (!isProcessingQueue && !uploadCancelled) {
        document.getElementById('transferDrawer').style.display = 'none';
        uploadQueue = [];
        txDetailsOpen = false;
        document.getElementById('txDetails').style.display = 'none';
        document.getElementById('txBar').style.width = '0%';
      }
    }, 2500);
  }
}

async function uploadSingleItem(item) {
  const { file, username, subpath, uploadID } = item;
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const targetName = subpath ? `${subpath}/${file.name}` : file.name;

  let nextChunkIdx = 0;
  const chunkProgress = new Array(totalChunks).fill(0);

  async function worker() {
    while (!uploadCancelled) {
      const i = nextChunkIdx++;
      if (i >= totalChunks) return;

      const start = i * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const chunk = file.slice(start, end);

      const buf = await chunk.arrayBuffer();
      const shaHex = await computeChunkSHA256(buf);

      let chunkUploaded = false;
      while (!chunkUploaded && !uploadCancelled) {
        activeAbortController = new AbortController();
        try {
          const headers = {
            'X-User': username,
            'X-Upload-ID': uploadID,
            'X-Chunk-Index': i.toString(),
            'X-Total-Chunks': totalChunks.toString(),
            'X-File-Name': encodeURIComponent(targetName)
          };
          if (shaHex) headers['X-Chunk-SHA256'] = shaHex;

          const res = await fetch('/api/upload/chunk', {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: chunk,
            signal: activeAbortController.signal
          });

          if (res.status === 401) {
            item.status = 'error';
            item.errorMsg = 'Session expired — sign in again';
            document.getElementById('loginModal').classList.add('open');
            return;
          }
          if (res.status === 413) {
            item.status = 'error';
            item.errorMsg = 'Storage limit reached';
            return;
          }
          if (!res.ok) {
            const msg = await res.text();
            item.status = 'error';
            item.errorMsg = msg.trim() || 'Upload failed';
            return;
          }

          chunkUploaded = true;
          chunkProgress[i] = end - start;
          item.bytesSent = chunkProgress.reduce((a, b) => a + b, 0);
          renderTransferUI();
        } catch (err) {
          if (uploadCancelled || (err && err.name === 'AbortError')) return;
          document.getElementById('txStatus').textContent = 'Connection lost — waiting to reconnect...';
          await new Promise(r => setTimeout(r, 2500));
        }
      }
    }
  }

  await Promise.all([worker(), worker()]);
  if (uploadCancelled || item.status === 'error') return;

  item.status = 'done';
  item.bytesSent = file.size;
  loadFiles(currentSubpath);
  refreshSession();
}

function renderTransferUI() {
  const totalBytes = uploadQueue.reduce((sum, i) => sum + i.file.size, 0);
  const sentBytes = uploadQueue.reduce((sum, i) => sum + i.bytesSent, 0);
  const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100;

  const doneCount = uploadQueue.filter(i => i.status === 'done').length;
  const totalCount = uploadQueue.length;

  document.getElementById('txBar').style.width = `${pct}%`;
  document.getElementById('txOverallPct').textContent = `${pct}%`;

  if (doneCount === totalCount && totalCount > 0) {
    document.getElementById('txOverallTitle').textContent = `Uploaded ${totalCount} ${totalCount === 1 ? 'file' : 'files'}`;
    document.getElementById('txStatus').textContent = 'All transfers complete';
  } else {
    document.getElementById('txOverallTitle').textContent = `Uploading ${Math.min(doneCount + 1, totalCount)} of ${totalCount}`;
    document.getElementById('txStatus').textContent = txDetailsOpen ? 'Click to hide details' : 'Click to view file details';
  }

  const uploading = uploadQueue.filter(i => i.status === 'uploading');
  const queued = uploadQueue.filter(i => i.status === 'queued');
  const done = uploadQueue.filter(i => i.status === 'done');
  const errors = uploadQueue.filter(i => i.status === 'error');

  let html = '';

  if (uploading.length) {
    html += `<div class="tx-section-label">Uploading</div>`;
    html += uploading.map(i => {
      const fPct = i.file.size > 0 ? Math.round((i.bytesSent / i.file.size) * 100) : 100;
      return `<div class="tx-file-row"><span class="tx-file-name">${escapeHtml(i.file.name)}</span><span style="color:var(--accent);">${fPct}%</span></div>`;
    }).join('');
  }

  if (queued.length) {
    html += `<div class="tx-section-label">Yet to Upload (${queued.length})</div>`;
    html += queued.map(i => `<div class="tx-file-row"><span class="tx-file-name">${escapeHtml(i.file.name)}</span><span style="color:var(--text-muted);">Waiting</span></div>`).join('');
  }

  if (done.length) {
    html += `<div class="tx-section-label">Uploaded (${done.length})</div>`;
    html += done.map(i => `<div class="tx-file-row"><span class="tx-file-name">${escapeHtml(i.file.name)}</span><span style="color:var(--success);">Done</span></div>`).join('');
  }

  if (errors.length) {
    html += `<div class="tx-section-label">Failed (${errors.length})</div>`;
    html += errors.map(i => `<div class="tx-file-row"><span class="tx-file-name">${escapeHtml(i.file.name)}</span><span style="color:var(--danger);">${escapeHtml(i.errorMsg)}</span></div>`).join('');
  }

  document.getElementById('txListContainer').innerHTML = html;
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}