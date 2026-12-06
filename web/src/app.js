let currentUser = null;
let currentSubpath = '';
let currentItems = [];
let selectedPaths = new Set();
let viewerAbortController = null;

const SVG = {
  folder: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`,
  file: `<svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
  dots: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="5" r="1.5"></circle><circle cx="12" cy="12" r="1.5"></circle><circle cx="12" cy="19" r="1.5"></circle></svg>`,
  check: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
  link: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`,
  globe: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  trash: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`
};

window.addEventListener('DOMContentLoaded', () => {
  setupDragAndDrop();
  document.addEventListener('click', closeContextMenu);
  refreshSession();
});

function showToast(msg) {
  const t = document.getElementById('toastMsg');
  if (!t) return;
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => { t.style.display = 'none'; }, 2800);
}
//changes are made here : until the down change 1
async function refreshSession() {
  const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
  if (!res.ok) {
    document.getElementById('appShell').style.display = 'none';
    document.getElementById('loginModal').classList.add('open');
    return;
  }
  currentUser = await res.json();
  document.getElementById('loginModal').classList.remove('open');
  document.getElementById('appShell').style.display = 'flex';
  document.getElementById('userLabel').textContent = currentUser.username;

  const usedGB = (currentUser.used_bytes / 1e9).toFixed(2);
  const limitGB = (currentUser.storage_limit_bytes / 1e9).toFixed(1);
  document.getElementById('quotaText').textContent = `${usedGB} / ${limitGB} GB`;
  const pct = Math.min(100, (currentUser.used_bytes / currentUser.storage_limit_bytes) * 100);
  document.getElementById('quotaFill').style.width = `${pct}%`;

  document.getElementById('navAdmin').style.display = currentUser.role === 'admin' ? 'flex' : 'none';

  const wp = document.getElementById('wallpaper');
  wp.style.display = 'block';
  wp.src = `/api/user/wallpaper?t=${Date.now()}`;

  loadFiles(currentSubpath);
}

async function submitLogin() {
  const username = document.getElementById('loginUser').value.trim();
  const passcode = document.getElementById('loginPass').value;
  const wrapper = document.querySelector('.cirrus-wrapper');

  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, passcode })
  });

  if (!res.ok) {
    document.getElementById('loginError').textContent = 'Invalid username or passcode.';
    if (wrapper) {
      wrapper.classList.remove('shake');
      void wrapper.offsetWidth; // trigger reflow to replay shake
      wrapper.classList.add('shake');
    }
    return;
  }

  document.getElementById('loginError').textContent = '';
  document.getElementById('loginPass').value = '';
  refreshSession();
}

function togglePasscodeVisibility() {
  const input = document.getElementById('loginPass');
  const btn = document.getElementById('togglePassBtn');
  if (input.type === 'password') {
    input.type = 'text';
    btn.classList.add('revealed');
  } else {
    input.type = 'password';
    btn.classList.remove('revealed');
  }
  input.focus();
}

async function logout() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  currentUser = null;
  selectedPaths.clear();

  // Wipe workspace DOM and halt media immediately on lock
  document.getElementById('foldersGrid').innerHTML = '';
  document.getElementById('filesGrid').innerHTML = '';
  document.getElementById('audioList').innerHTML = '';
  const aud = document.getElementById('htmlAudio');
  if (aud) { aud.pause(); aud.src = ''; }

  document.getElementById('appShell').style.display = 'none';
  document.getElementById('loginModal').classList.add('open');
}
//change made end change 1  up

function checkCapsLock(e) {
  const badge = document.getElementById('capsBadge');
  if (!badge || !e.getModifierState) return;
  badge.classList.toggle('visible', e.getModifierState('CapsLock'));
}

function switchTab(tab) {
  ['files', 'audio', 'profile', 'admin'].forEach(t => {
    document.getElementById(`tab${t[0].toUpperCase() + t.slice(1)}`).style.display = t === tab ? 'block' : 'none';
    const nav = document.getElementById(`nav${t[0].toUpperCase() + t.slice(1)}`);
    if (nav) nav.classList.toggle('active', t === tab);
  });
  if (tab === 'audio') loadAudio('alpha');
  if (tab === 'admin') loadAdminUsers();
}

function setupDragAndDrop() {
  const overlay = document.getElementById('dropOverlay');
  let dragCounter = 0;

  window.addEventListener('dragenter', e => {
    e.preventDefault();
    dragCounter++;
    overlay.classList.add('active');
  });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('dragleave', e => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      overlay.classList.remove('active');
    }
  });
  window.addEventListener('drop', e => {
    e.preventDefault();
    dragCounter = 0;
    overlay.classList.remove('active');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0 && currentUser) {
      enqueueFilesForUpload(e.dataTransfer.files, currentUser.username, currentSubpath);
    }
  });
}

function handlePickedFiles(fileList) {
  if (!fileList || !fileList.length || !currentUser) return;
  enqueueFilesForUpload(fileList, currentUser.username, currentSubpath);
}

async function loadFiles(subpath = '') {
  currentSubpath = subpath;
  clearSelection();
  renderBreadcrumbs();

  const res = await fetch(`/api/files/list?subpath=${encodeURIComponent(subpath)}`);
  if (!res.ok) return;
  const data = await res.json();
  currentItems = data.items || [];

  const folders = currentItems.filter(i => i.is_dir);
  const files = currentItems.filter(i => !i.is_dir);

  document.getElementById('foldersSection').style.display = folders.length ? 'block' : 'none';
  document.getElementById('filesSection').style.display = files.length ? 'block' : 'none';
  document.getElementById('emptyState').style.display = (!folders.length && !files.length) ? 'block' : 'none';

  document.getElementById('foldersGrid').innerHTML = folders.map(renderBoxCard).join('');
  document.getElementById('filesGrid').innerHTML = files.map(renderBoxCard).join('');
}

function renderBoxCard(item) {
  const isSelected = selectedPaths.has(item.path);
  const safePath = item.path.replace(/'/g, "\\'");
  const safeExt = (item.ext || '').replace(/'/g, "\\'");
  const sizeLabel = item.is_dir ? 'Folder' : formatBytes(item.size);

  return `
    <div class="item-box ${isSelected ? 'selected' : ''}" data-path="${escapeAttr(item.path)}">
      <div class="box-top">
        <div class="select-check" onclick="event.stopPropagation(); toggleSelectItem('${safePath}')">
          ${isSelected ? SVG.check : ''}
        </div>
        <button class="dots-btn" onclick="event.stopPropagation(); openItemMenu(event, '${safePath}', ${item.is_dir}, ${item.is_public}, '${safeExt}')" aria-label="Options">
          ${SVG.dots}
        </button>
      </div>
      <div class="box-body" onclick="${item.is_dir ? `loadFiles('${safePath}')` : `openViewer('${safePath}', '${safeExt}')`}">
        <div class="box-icon-wrap">
          ${item.is_dir ? SVG.folder : SVG.file}
          ${!item.is_dir && item.ext ? `<span class="ext-pill">${escapeHtml(item.ext)}</span>` : ''}
        </div>
        <div class="box-title" title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</div>
        <div class="box-meta">
          ${item.is_public ? `<span class="public-dot" title="Publicly accessible"></span>` : ''}
          <span>${sizeLabel}</span>
        </div>
      </div>
    </div>
  `;
}

// Multi-Select Controls
function toggleSelectItem(path) {
  if (selectedPaths.has(path)) {
    selectedPaths.delete(path);
  } else {
    selectedPaths.add(path);
  }
  updateSelectionUI();
}

function selectAllItems() {
  currentItems.forEach(i => selectedPaths.add(i.path));
  updateSelectionUI();
}

function clearSelection() {
  selectedPaths.clear();
  updateSelectionUI();
}

function updateSelectionUI() {
  const bar = document.getElementById('selectionBar');
  const count = selectedPaths.size;
  if (bar) bar.classList.toggle('active', count > 0);
  const tabFiles = document.getElementById('tabFiles');
  if (tabFiles) tabFiles.classList.toggle('selection-mode', count > 0);
  const label = document.getElementById('selectedCountLabel');
  if (label) label.textContent = `${count} selected`;

  document.querySelectorAll('.item-box').forEach(el => {
    const p = el.getAttribute('data-path');
    const sel = selectedPaths.has(p);
    el.classList.toggle('selected', sel);
    const chk = el.querySelector('.select-check');
    if (chk) chk.innerHTML = sel ? SVG.check : '';
  });
}

function triggerBatchZipPost(pathsArray) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = '/api/files/download-batch';
  form.style.display = 'none';

  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'paths';
  input.value = JSON.stringify(pathsArray);

  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  document.body.removeChild(form);
}

function downloadSelectedZip() {
  if (selectedPaths.size === 0) return;
  triggerBatchZipPost(Array.from(selectedPaths));
}

function downloadFolderZip(relPath) {
  triggerBatchZipPost([relPath]);
}

async function deleteSelectedItems() {
  if (selectedPaths.size === 0) return;
  if (!confirm(`Delete ${selectedPaths.size} selected item(s)?`)) return;

  await fetch('/api/files/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: Array.from(selectedPaths) })
  });
  loadFiles(currentSubpath);
  refreshSession();
}

// Three-Dots Floating Context Menu
function openItemMenu(e, relPath, isDir, isPublic, ext) {
  const menu = document.getElementById('itemContextMenu');
  const safePath = relPath.replace(/'/g, "\\'");
  const accessKey = `${currentUser.username}/${relPath}`.replace(/'/g, "\\'");

  let itemsHtml = '';
  if (!isDir) {
    itemsHtml += `
      <button class="ctx-item" onclick="openViewer('${safePath}', '${ext}')">
        <span>Open</span>
      </button>
      <button class="ctx-item" onclick="copyShareLink('${safePath}', ${isPublic})">
        ${SVG.link}<span>Copy Share Link</span>
      </button>
      <button class="ctx-item" onclick="togglePublic('${accessKey}')">
        ${SVG.globe}<span>${isPublic ? 'Make Private' : 'Make Public'}</span>
      </button>
      <button class="ctx-item" onclick="downloadSingleFile('${safePath}')">
        ${SVG.download}<span>Download</span>
      </button>
      <div class="ctx-divider"></div>
    `;
  } else {
    itemsHtml += `
      <button class="ctx-item" onclick="loadFiles('${safePath}')">
        <span>Open Folder</span>
      </button>
      <button class="ctx-item" onclick="downloadFolderZip('${safePath}')">
        ${SVG.download}<span>Download (.zip)</span>
      </button>
      <div class="ctx-divider"></div>
    `;
  }

  itemsHtml += `
    <button class="ctx-item danger" onclick="deleteSingleItem('${safePath}')">
      ${SVG.trash}<span>Delete</span>
    </button>
  `;

  menu.innerHTML = itemsHtml;
  menu.classList.add('open');

  const rect = e.currentTarget.getBoundingClientRect();
  const menuWidth = 200;
  const left = Math.min(window.innerWidth - menuWidth - 12, Math.max(12, rect.right - menuWidth));
  const top = Math.min(window.innerHeight - 230, rect.bottom + 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function closeContextMenu() {
  const menu = document.getElementById('itemContextMenu');
  if (menu) menu.classList.remove('open');
}

async function copyShareLink(relPath, isPublic) {
  if (!isPublic) {
    const accessKey = `${currentUser.username}/${relPath}`;
    const res = await fetch('/api/access/toggle', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: accessKey })
    });
    if (!res.ok) return showToast('Failed enabling public link');
    loadFiles(currentSubpath);
  }

  const encodedPath = relPath.split('/').map(encodeURIComponent).join('/');
  const shareUrl = `${window.location.origin}/public/${encodedPath}`;

  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(shareUrl);
  } else {
    prompt('Public Share Link:', shareUrl);
  }
  showToast('Public link copied: ' + shareUrl);
}
function downloadSingleFile(relPath) {
  window.location.href = `/api/files/download?user=${encodeURIComponent(currentUser.username)}&path=${encodeURIComponent(relPath)}&download=true`;
}


async function deleteSingleItem(relPath) {
  if (!confirm(`Delete ${relPath}?`)) return;
  await fetch('/api/files/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: relPath })
  });
  loadFiles(currentSubpath);
  refreshSession();
}

function renderBreadcrumbs() {
  const bc = document.getElementById('breadcrumbs');
  const parts = currentSubpath ? currentSubpath.split('/') : [];
  let html = `<span class="crumb" onclick="loadFiles('')">Home</span>`;
  let acc = '';
  parts.forEach(p => {
    acc = acc ? `${acc}/${p}` : p;
    html += ` <span style="color:var(--text-muted);">/</span> <span class="crumb" onclick="loadFiles('${acc}')">${escapeHtml(p)}</span>`;
  });
  bc.innerHTML = html;
}

async function createNewFolder() {
  const name = prompt('Folder name:');
  if (!name) return;
  const full = currentSubpath ? `${currentSubpath}/${name}` : name;
  await fetch('/api/files/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: currentUser.username, path: full })
  });
  loadFiles(currentSubpath);
}

async function togglePublic(accessKey) {
  const res = await fetch('/api/access/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: accessKey })
  });
  if (res.ok) {
    const data = await res.json();
    showToast(data.is_public ? 'File is now public' : 'File set to private');
  }
  loadFiles(currentSubpath);
}

// Universal File Viewer
function renderUnsupportedPreview(body, fileUrl, ext, label) {
  const badgeText = (ext || 'FILE').toUpperCase();
  body.innerHTML = `
    <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; text-align:center; padding:30px 20px;">
      <div style="width:64px; height:64px; border-radius:16px; background:rgba(255,255,255,0.06); border:1px solid var(--glass-border); display:flex; align-items:center; justify-content:center; margin-bottom:16px;">
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="9" y1="15" x2="15" y2="15"></line>
        </svg>
      </div>
      <div style="font-size:0.75rem; font-weight:700; letter-spacing:0.06em; color:var(--accent); margin-bottom:6px;">${escapeHtml(badgeText)} • ${escapeHtml(label)}</div>
      <h4 style="font-size:1.05rem; margin-bottom:6px;">Unable to show preview</h4>
      <p style="color:var(--text-muted); font-size:0.86rem; max-width:360px; margin-bottom:20px;">
        Browser preview is not supported for this file format. Download the file to open it locally.
      </p>
      <a href="${fileUrl}&download=true" class="btn btn-primary" download>Download File</a>
    </div>
  `;
}

async function openViewer(relPath, ext) {
  if (!currentUser) return;
  if (viewerAbortController) {
    viewerAbortController.abort();
  }
  viewerAbortController = new AbortController();
  const signal = viewerAbortController.signal;

  const cleanExt = (ext || '').replace(/^\./, '').toLowerCase();
  const modal = document.getElementById('viewerModal');
  const body = document.getElementById('viewerBody');
  const fileUrl = `/api/files/download?user=${encodeURIComponent(currentUser.username)}&path=${encodeURIComponent(relPath)}`;

  document.getElementById('viewerTitle').textContent = relPath;
  document.getElementById('viewerDownloadBtn').href = fileUrl + '&download=true';
  body.innerHTML = '<p style="color:var(--text-muted); padding:20px;">Loading preview...</p>';
  modal.classList.add('open');

  const TEXT_EXTS = [
    'txt', 'md', 'json', 'xml', 'yaml', 'yml', 'log', 'go', 'js', 'ts',
    'py', 'c', 'cpp', 'h', 'hpp', 'java', 'rs', 'sh', 'bash', 'zsh',
    'html', 'css', 'sql', 'env', 'ini', 'conf', 'toml', 'gitignore'
  ];
  const DISK_IMAGE_EXTS = ['iso', 'img', 'dmg', 'vhd', 'vhdx', 'vmdk', 'ova'];

  try {
    if (DISK_IMAGE_EXTS.includes(cleanExt)) {
      renderUnsupportedPreview(body, fileUrl, cleanExt, 'Standard Disk Image');
      return;
    }

    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(cleanExt)) {
      body.innerHTML = `<img src="${fileUrl}" style="max-width:100%; max-height:100%; display:block; margin:auto;" />`;
    } else if (cleanExt === 'pdf') {
      body.innerHTML = `<iframe src="${fileUrl}" style="width:100%; height:100%; border:none;"></iframe>`;
    } else if (['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(cleanExt)) {
      body.innerHTML = `<video id="modalVideoPlayer" src="${fileUrl}" controls autoplay playsinline style="width:100%; max-height:100%; background:#000; border-radius:8px;"></video>`;
      const vid = document.getElementById('modalVideoPlayer');
      vid.onerror = () => renderUnsupportedPreview(body, fileUrl, cleanExt, 'Video Codec Not Supported');
    } else if (['mp3', 'wav', 'flac', 'm4a', 'ogg'].includes(cleanExt)) {
      body.innerHTML = `<audio id="modalAudioPlayer" src="${fileUrl}" controls autoplay style="width:100%; margin-top:40px;"></audio>`;
      const aud = document.getElementById('modalAudioPlayer');
      aud.onerror = () => renderUnsupportedPreview(body, fileUrl, cleanExt, 'Audio Format Not Supported');
    } else if (cleanExt === 'docx' && window.docx) {
      const res = await fetch(fileUrl, { credentials: 'same-origin', signal });
      const blob = await res.blob();
      body.innerHTML = '';
      await window.docx.renderAsync(blob, body);
    } else if (['xlsx', 'xls', 'csv'].includes(cleanExt) && window.XLSX) {
      const res = await fetch(fileUrl, { credentials: 'same-origin', signal });
      const buf = await res.arrayBuffer();
      const wb = window.XLSX.read(buf);
      const html = window.XLSX.utils.sheet_to_html(wb.Sheets[wb.SheetNames[0]]);
      body.innerHTML = `<div style="background:#fff; color:#000; padding:12px; border-radius:8px; overflow:auto;">${html}</div>`;
    } else if (cleanExt === 'zip') {
      const res = await fetch(`/api/archive/inspect?user=${encodeURIComponent(currentUser.username)}&path=${encodeURIComponent(relPath)}`, {
        credentials: 'same-origin',
        signal
      });
      const data = await res.json();
      body.innerHTML = `<h4>Archive Contents:</h4><ul style="margin:12px 0 18px 20px;">` +
        (data.entries || []).map(e => `<li>${escapeHtml(e.name)} (${formatBytes(e.uncompressed_size)})</li>`).join('') +
        `</ul><button class="btn btn-primary" onclick="unzipHere('${relPath.replace(/'/g, "\\'")}')">Extract All Here</button>`;
    } else if (TEXT_EXTS.includes(cleanExt)) {
      const res = await fetch(fileUrl, { credentials: 'same-origin', signal });
      const len = parseInt(res.headers.get('Content-Length') || '0', 10);
      if (len > 2 * 1024 * 1024) {
        renderUnsupportedPreview(body, fileUrl, cleanExt, 'Large Text File (> 2 MB)');
        return;
      }
      const text = await res.text();
      body.innerHTML = `<pre style="white-space:pre-wrap; font-family:monospace; font-size:0.9rem;">${escapeHtml(text)}</pre>`;
    } else {
      renderUnsupportedPreview(body, fileUrl, cleanExt, 'Binary / Unformatted File');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    renderUnsupportedPreview(body, fileUrl, cleanExt, 'Preview Unavailable');
  }
}

function closeViewer() {
  if (viewerAbortController) {
    viewerAbortController.abort();
    viewerAbortController = null;
  }
  const body = document.getElementById('viewerBody');
  const media = body.querySelector('video, audio');
  if (media) {
    media.pause();
    media.src = '';
    media.load();
  }
  document.getElementById('viewerModal').classList.remove('open');
  body.innerHTML = '';
}

async function unzipHere(relPath) {
  await fetch('/api/archive/unzip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: currentUser.username, path: relPath, dest: currentSubpath })
  });
  closeViewer();
  loadFiles(currentSubpath);
}

async function uploadWallpaper(file) {
  if (!file) return;
  await fetch('/api/user/wallpaper', { method: 'POST', body: file });
  refreshSession();
}

// Audio Tab Loader
async function loadAudio(sort) {
  const res = await fetch(`/api/audio/library?user=${currentUser.username}&sort=${sort}`);
  const data = await res.json();
  const list = document.getElementById('audioList');
  list.innerHTML = (data.tracks || []).map(t => `
    <div class="file-row" style="display:flex; align-items:center; justify-content:space-between; padding:10px 12px; cursor:pointer;"
         onclick="playTrack('${t.id}', '${t.title.replace(/'/g, "\\'")}', '${t.artist.replace(/'/g, "\\'")}', '${t.path.replace(/'/g, "\\'")}', ${t.has_cover})">
      <div>
        <div style="font-weight:500;">${escapeHtml(t.title)}</div>
        <div style="font-size:0.82rem; color:var(--text-muted);">${escapeHtml(t.artist)} • ${escapeHtml(t.album)}</div>
      </div>
      <span style="color:var(--text-muted); font-size:0.82rem;">Play</span>
    </div>
  `).join('');
}

function playTrack(id, title, artist, path, hasCover) {
  const bar = document.getElementById('audioPlayerBar');
  bar.style.display = 'flex';
  document.getElementById('nowTitle').textContent = title;
  document.getElementById('nowArtist').textContent = artist;
  const cover = document.getElementById('nowCover');
  cover.src = hasCover ? `/api/audio/cover?user=${encodeURIComponent(currentUser.username)}&id=${id}` : '';
  const audio = document.getElementById('htmlAudio');
  audio.src = `/api/files/download?user=${encodeURIComponent(currentUser.username)}&path=${encodeURIComponent(path)}`;
  audio.play().catch(() => {});
}

// Admin Console Functions
async function loadAdminUsers() {
  const res = await fetch('/api/admin/users');
  if (!res.ok) return;
  const users = await res.json();
  document.getElementById('adminUsersBody').innerHTML = users.map(u => `
    <tr class="file-row">
      <td><strong>${escapeHtml(u.username)}</strong></td>
      <td>${escapeHtml(u.role)}</td>
      <td>${(u.used_bytes / 1e9).toFixed(2)} GB / ${(u.storage_limit_bytes / 1e9).toFixed(1)} GB</td>
      <td style="display:flex; gap:8px; align-items:center;">
        <input id="q_${u.username}" type="number" value="${Math.round(u.storage_limit_bytes / 1e9)}" style="width:80px; margin:0;" />
        <input id="p_${u.username}" type="password" placeholder="New passcode" style="width:140px; margin:0;" />
        <button class="btn btn-primary" onclick="adminSaveUser('${u.username}')">Save</button>
      </td>
    </tr>
  `).join('');
}

async function adminCreateUser() {
  const username = document.getElementById('admNewUser').value.trim();
  const passcode = document.getElementById('admNewPass').value;
  const gb = parseFloat(document.getElementById('admNewQuota').value) || 10;
  if (!username || !passcode) return showToast('Enter username and passcode');

  const res = await fetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create', username, passcode, storage_limit_bytes: gb * 1e9 })
  });
  if (res.ok) {
    document.getElementById('admNewUser').value = '';
    document.getElementById('admNewPass').value = '';
    loadAdminUsers();
  }
}

async function adminSaveUser(username) {
  const gb = parseFloat(document.getElementById(`q_${username}`).value);
  const passcode = document.getElementById(`p_${username}`).value;
  await fetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'update', username, passcode, storage_limit_bytes: gb * 1e9 })
  });
  showToast(`Updated ${username}`);
  loadAdminUsers();
}

function formatBytes(b) {
  if (!b) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(b) / Math.log(k));
  return parseFloat((b / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(str) {
  return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}