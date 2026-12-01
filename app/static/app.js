'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const o = { headers: {}, ...opts };
  if (o.body && !(o.body instanceof FormData)) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(o.body); }
  const r = await fetch(path, o);
  let data = null;
  try { data = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw new Error((data && data.detail) || r.statusText);
  return data;
}

function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast show ' + kind;
  clearTimeout(toast._t); toast._t = setTimeout(() => t.className = 'toast', kind === 'err' ? 6000 : 2500);
}

const fmtBytes = n => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
};
const fmtDur = s => {
  if (s == null) return '';
  s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
};
const fmtTime = t => t ? new Date(t * 1000).toLocaleString() : '';
const ago = t => {
  if (!t) return 'never'; const d = Date.now() / 1000 - t;
  if (d < 60) return 'just now'; if (d < 3600) return Math.floor(d / 60) + ' min ago';
  if (d < 86400) return Math.floor(d / 3600) + ' h ago'; return Math.floor(d / 86400) + ' d ago';
};

/* ------------------------------------------------------------------ state */
let SETTINGS = {}, STATUS = {};
const JOBS = new Map();
const openLogs = new Set();
const logCache = new Map();
let analysis = null;

/* per-browser preferences (localStorage) */
const LS = { prefs: 'dlpui.prefs', cid: 'dlpui.cid', delivered: 'dlpui.delivered' };
let CLIENT = JSON.parse(localStorage.getItem(LS.prefs) || '{}');
const saveClient = () => localStorage.setItem(LS.prefs, JSON.stringify(CLIENT));
const CLIENT_ID = localStorage.getItem(LS.cid) || (() => {
  const id = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(LS.cid, id); return id;
})();
const delivered = new Set(JSON.parse(localStorage.getItem(LS.delivered) || '[]'));
const saveDelivered = () => localStorage.setItem(LS.delivered, JSON.stringify([...delivered].slice(-1000)));
const activeSeen = new Set();   // jobs we saw queued/running in this page session
if (CLIENT.autosave === undefined) CLIENT.autosave = true;
if (CLIENT.askSave === undefined) CLIENT.askSave = true;   // always show a Save As dialog

/* ------------------------------------------------------------------ tabs */
function showTab(name) {
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach(s => s.classList.toggle('active', s.id === 'tab-' + name));
  if (name === 'library') loadLib(libPath);
  if (name === 'settings') loadSyslog();
  history.replaceState(null, '', '#' + name);
}
$$('.tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
document.addEventListener('click', e => { const g = e.target.closest('[data-goto]'); if (g) showTab(g.dataset.goto); });
$('#verchip').onclick = () => { showTab('settings'); $('#syslog-box').open = true; };

/* ------------------------------------------------------------------ segmented controls */
function segInit(id, onChange) {
  const el = $('#' + id);
  el.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    segSet(id, b.dataset.v); onChange && onChange(b.dataset.v);
  });
}
function segSet(id, v) { $$('#' + id + ' button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); }
function segGet(id) { const b = $('#' + id + ' button.on'); return b ? b.dataset.v : null; }

/* ------------------------------------------------------------------ download form */
const CHECKS = ['compat', 'playlist_folder', 'embed_metadata', 'embed_thumbnail', 'embed_chapters', 'write_thumbnail',
  'write_info_json', 'write_description', 'keep_original', 'subs', 'auto_subs', 'embed_subs', 'force_keyframes',
  'split_chapters', 'no_playlist', 'playlist_reverse', 'playlist_random', 'use_archive', 'verbose'];
const FIELDS = ['quality', 'container', 'audio_format', 'audio_quality', 'format', 'folder', 'template', 'sub_langs',
  'sub_format', 'sections', 'playlist_items', 'max_downloads', 'date_after', 'match_filter', 'rate_limit', 'extra_args'];
const SB_CATS = [['sponsor', 'Sponsor'], ['intro', 'Intro'], ['outro', 'Outro/credits'], ['selfpromo', 'Self-promo'],
  ['interaction', 'Like/subscribe reminders'], ['preview', 'Preview/recap'], ['filler', 'Filler/tangent'],
  ['music_offtopic', 'Non-music (in music videos)'], ['poi_highlight', 'Highlight (mark only)'], ['chapter', 'Chapters (mark only)']];
$('#sb-cats').innerHTML = SB_CATS.map(([v, l]) => `<label class="check"><input type="checkbox" value="${v}"> ${l}</label>`).join('');

function getOpts() {
  const o = { mode: segGet('mode'), sponsorblock: segGet('sponsorblock'), deliver: segGet('deliver') || 'server' };
  CHECKS.forEach(k => o[k] = $('#' + k).checked);
  FIELDS.forEach(k => { const v = $('#' + k).value.trim(); if (v !== '') o[k] = v; });
  o.folder = $('#folder').value.trim();
  o.sponsorblock_cats = $$('#sb-cats input:checked').map(i => i.value).join(',');
  return o;
}

function setOpts(o) {
  segSet('mode', o.mode || 'av'); segSet('sponsorblock', o.sponsorblock || 'off'); segSet('deliver', o.deliver || 'server');
  CHECKS.forEach(k => { if (k in o) $('#' + k).checked = !!o[k]; });
  FIELDS.forEach(k => { if (k in o) $('#' + k).value = o[k] ?? ''; });
  const cats = (o.sponsorblock_cats || '').split(',');
  $$('#sb-cats input').forEach(i => i.checked = cats.includes(i.value));
  updateModeVisibility(); updateDeliverUI(); downloadLabel();
}

function updateDeliverUI() {
  const d = segGet('deliver') || 'server';
  $('#server-folder-row').classList.toggle('hidden', d === 'client');
  const where = dirHandle ? `your folder “${dirHandle.name}”` : 'your browser’s download folder';
  $('#deliver-note').innerHTML = d === 'server' ? 'Saved on the server only.'
    : (d === 'client' ? 'Downloaded on the server, then sent to ' : 'Saved on the server and also sent to ') + esc(where) +
      (CLIENT.autosave ? ' automatically (keep this tab open).' : ' when you click Save.') +
      (d === 'client' ? ` The server copy is deleted once your browser has it (or after ${SETTINGS.client_retention_hours || 24} h if never collected).` : '') +
      ' <a href="#settings" data-goto="settings">Change…</a>';
}
segInit('deliver', () => { updateDeliverUI(); downloadLabel(); preview(); });
function downloadLabel(n = parseUrls().length) {
  const d = { server: 'to server', client: 'to my computer', both: 'to server + computer' }[segGet('deliver') || 'server'];
  $('#btn-download').textContent = (n > 1 ? `Download ${n} ` : 'Download ') + d;
}

// Precedence: browser defaults > server defaults
function resetForm() {
  const folder = CLIENT.folderOn ? (CLIENT.folder || '') : (SETTINGS.default_folder || '');
  setOpts({
    ...SETTINGS.form, ...(CLIENT.form || {}), deliver: CLIENT.deliver || (SETTINGS.form || {}).deliver || 'server',
    folder, template: SETTINGS.output_template || '',
    use_archive: SETTINGS.use_archive, verbose: SETTINGS.verbose, format: '', playlist_items: '', sections: '',
    extra_args: '', match_filter: '', max_downloads: '', date_after: '', rate_limit: '', no_playlist: false,
  });
  preview();
}

function updateModeVisibility() {
  const m = segGet('mode');
  $$('[data-show]').forEach(el => el.classList.toggle('hidden', !el.dataset.show.split(' ').includes(m)));
}
segInit('mode', () => { updateModeVisibility(); preview(); });
segInit('sponsorblock', () => preview());

let pvTimer;
function preview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    const urls = parseUrls();
    try {
      const r = await api('/api/preview', { method: 'POST', body: { url: urls[0] || 'URL', opts: getOpts() } });
      $('#cmd-preview').textContent = r.cmd; $('#cmd-preview').classList.remove('bad');
    } catch (e) { $('#cmd-preview').textContent = e.message; $('#cmd-preview').classList.add('bad'); }
  }, 250);
}
$('#tab-download').addEventListener('input', e => { if (e.target.id !== 'urls') preview(); });
$('#tab-download').addEventListener('change', e => { if (e.target.id !== 'urls') preview(); });

function parseUrls() { return $('#urls').value.split(/\s+/).map(s => s.trim()).filter(s => s && !s.startsWith('#')); }
$('#urls').addEventListener('input', () => {
  const ta = $('#urls'); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 320) + 'px';
  const n = parseUrls().length;
  $('#url-hint').textContent = n > 1 ? `${n} URLs — bulk mode` : '';
  downloadLabel(n);
  $('#btn-analyze').disabled = n !== 1;
  if (analysis && parseUrls()[0] !== analysis._url) clearAnalysis();
  preview();
});
$('#urls').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) startDownload(); });

$('#btn-download').onclick = startDownload;
async function startDownload() {
  const urls = parseUrls();
  if (!urls.length) { toast('Paste a URL first', 'err'); $('#urls').focus(); return; }
  const btn = $('#btn-download'); btn.disabled = true;
  try {
    const title = analysis && urls.length === 1 && analysis._url === urls[0] ? analysis.title : '';
    const r = await api('/api/jobs', { method: 'POST', body: { urls, opts: getOpts(), title, client_id: CLIENT_ID } });
    toast(`Queued ${r.ids.length} download${r.ids.length > 1 ? 's' : ''}`, 'ok');
    $('#urls').value = ''; $('#urls').dispatchEvent(new Event('input'));
    $('#format').value = ''; $('#playlist_items').value = '';
    clearAnalysis();
  } catch (e) { toast(e.message, 'err'); } finally { btn.disabled = false; }
}

function formDefaults(o) {
  const form = { ...o };
  ['format', 'playlist_items', 'sections', 'extra_args', 'folder', 'template', 'match_filter', 'max_downloads',
    'date_after', 'rate_limit', 'no_playlist', 'use_archive', 'verbose'].forEach(k => delete form[k]);
  if (form.mode === 'custom') form.mode = 'av';
  return form;
}
$('#btn-save-client-defaults').onclick = () => {
  const o = getOpts(), form = formDefaults(o);
  CLIENT.deliver = form.deliver; delete form.deliver;
  CLIENT.form = form; CLIENT.folderOn = true; CLIENT.folder = o.folder;
  saveClient(); fillClient(); toast('Saved as defaults for this browser', 'ok');
};
$('#btn-save-defaults').onclick = async () => {
  const o = getOpts(), form = formDefaults(o);
  try {
    SETTINGS = await api('/api/settings', { method: 'PUT', body: { form, default_folder: o.folder, output_template: o.template || SETTINGS.output_template } });
    fillSettings(); toast('Defaults saved', 'ok');
  } catch (e) { toast(e.message, 'err'); }
};
$('#btn-reset-form').onclick = resetForm;

/* ------------------------------------------------------------------ analyze */
function clearAnalysis() { analysis = null; $('#analysis').classList.add('hidden'); $('#analysis').innerHTML = ''; }

$('#btn-analyze').onclick = async () => {
  const url = parseUrls()[0]; if (!url) return;
  const box = $('#analysis');
  box.classList.remove('hidden');
  box.innerHTML = `<div class="row gap"><span class="spinner"></span> Asking yt-dlp about <code>${esc(url)}</code>…</div>`;
  $('#btn-analyze').disabled = true;
  try {
    analysis = await api('/api/analyze', { method: 'POST', body: { url, no_playlist: $('#no_playlist').checked } });
    analysis._url = url;
    renderAnalysis();
  } catch (e) {
    box.innerHTML = `<div class="err-text">Could not analyze: <pre class="log small">${esc(e.message)}</pre></div>`;
  } finally { $('#btn-analyze').disabled = false; }
};

function renderAnalysis() {
  const a = analysis, box = $('#analysis');
  const meta = [a.uploader || a.channel, a.duration && fmtDur(a.duration), a.upload_date && a.upload_date.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3'),
    a.view_count != null && a.view_count.toLocaleString() + ' views', a.extractor_key, a.live_status && a.live_status !== 'not_live' && a.live_status].filter(Boolean);
  let html = `<div class="ana-head">
    ${a.thumbnail ? `<img src="${esc(a.thumbnail)}" referrerpolicy="no-referrer" alt="">` : ''}
    <div><h3>${esc(a.title || a.id)}</h3><div class="muted">${meta.map(esc).join(' · ')}</div>
    ${a._type === 'playlist' ? `<div class="mt"><span class="pill">Playlist · ${a.entries.length} items</span></div>` : ''}
    <button class="x" id="ana-close" title="Close">&times;</button></div></div>`;
  if (a._type === 'playlist') {
    html += `<div class="row between mt"><div class="row gap"><button class="btn small" id="pl-all">Select all</button><button class="btn small" id="pl-none">None</button>
      <span id="pl-count" class="muted"></span></div><input type="search" id="pl-filter" placeholder="Filter titles…"></div>
      <div class="pl-list">${a.entries.map(e => `<label class="pl-item"><input type="checkbox" value="${e.index}" checked>
      <span class="idx">${e.index}</span><span class="t">${esc(e.title)}</span><span class="muted">${fmtDur(e.duration)}</span></label>`).join('')}</div>`;
  } else {
    html += `<div class="row between mt wrap gap"><div class="seg small" id="ff"><button data-v="rec" class="on">Recommended</button><button data-v="video">Video</button><button data-v="audio">Audio</button><button data-v="all">All (${a.formats.length})</button></div>
      <span class="muted small">Pick a video and/or audio row to build a custom format.</span></div>
      <div class="tbl-wrap"><table class="fmt"><thead><tr><th>V</th><th>A</th><th>ID</th><th>Ext</th><th>Resolution</th><th>FPS</th><th>Video codec</th><th>Audio codec</th><th>Bitrate</th><th>Size</th><th>Note</th></tr></thead><tbody id="fmt-body"></tbody></table></div>
      <div id="fmt-pick" class="mt muted"></div>`;
    const subs = [...(a.subtitles || [])], auto = a.auto_captions || [];
    if (subs.length || auto.length) {
      html += `<div class="mt small"><b>Subtitles:</b> ${subs.length ? subs.map(s => `<button class="chip small sub" data-l="${esc(s)}">${esc(s)}</button>`).join(' ') : '<span class="muted">none</span>'}
        ${auto.length ? `<span class="muted"> · ${auto.length} auto-caption languages</span>` : ''}</div>`;
    }
    if (a.chapters && a.chapters.length) html += `<div class="mt small"><b>Chapters:</b> <span class="muted">${a.chapters.map(c => esc(c.title)).join(' · ')}</span></div>`;
  }
  html += `<div class="ana-actions">
    <div class="row gap wrap">
      <button class="btn primary" id="ana-pc">⬇ Save to my computer</button>
      <button class="btn" id="ana-srv">Save to server</button>
      <span id="ana-status" class="muted"></span>
    </div>
    <div class="muted small mt">Uses the options below. <b>Save to my computer</b> downloads and merges on the server, sends the result to your browser, then deletes the server copy.
      <b>Save to server</b> keeps it in <code id="ana-dest"></code>.</div></div>`;
  box.innerHTML = html; box.onchange = null;
  $('#ana-dest').textContent = '/downloads/' + ($('#folder').value.trim() || '');
  $('#ana-pc').onclick = () => saveFromAnalysis('client');
  $('#ana-srv').onclick = () => saveFromAnalysis('server');
  $('#ana-close').onclick = clearAnalysis;
  if (a._type === 'playlist') {
    const sync = () => {
      const boxes = $$('.pl-item input', box), on = boxes.filter(b => b.checked).map(b => +b.value);
      $('#pl-count').textContent = `${on.length} of ${boxes.length} selected`;
      $('#playlist_items').value = on.length === boxes.length ? '' : compressRanges(on);
      $('#btn-download').textContent = on.length === boxes.length ? 'Download playlist' : `Download ${on.length} selected`;
      preview();
    };
    box.onchange = e => { if (e.target.closest('.pl-item')) sync(); };
    $('#pl-all').onclick = () => { $$('.pl-item input', box).forEach(b => b.checked = true); sync(); };
    $('#pl-none').onclick = () => { $$('.pl-item input', box).forEach(b => b.checked = false); sync(); };
    $('#pl-filter').oninput = e => { const q = e.target.value.toLowerCase(); $$('.pl-item', box).forEach(r => r.classList.toggle('hidden', !r.textContent.toLowerCase().includes(q))); };
    sync();
  } else {
    segInit('ff', renderFormats); renderFormats('rec');
    $$('.sub', box).forEach(b => b.onclick = () => { $('#subs').checked = true; $('#sub_langs').value = b.dataset.l; $('#more').open = true; preview(); toast('Subtitles: ' + b.dataset.l); });
  }
}

const forceDeliver = new Set();
async function saveFromAnalysis(deliver) {
  const a = analysis; if (!a) return;
  const btns = ['#ana-pc', '#ana-srv'].map(x => $(x)); btns.forEach(b => b.disabled = true);
  try {
    const r = await api('/api/jobs', { method: 'POST', body: { urls: [a._url], opts: { ...getOpts(), deliver }, title: a.title, client_id: CLIENT_ID } });
    a._jobId = r.ids[0]; a._deliver = deliver;
    activeSeen.add(a._jobId);
    if (deliver === 'client') forceDeliver.add(a._jobId);
    anaStatus(JOBS.get(a._jobId) || { status: 'queued' });
  } catch (e) { toast(e.message, 'err'); }
  btns.forEach(b => b.disabled = false);
}
function anaStatus(j) {
  const el = $('#ana-status'); if (!el || !analysis || analysis._jobId !== j.id && j.id) return;
  const pc = analysis._deliver === 'client';
  let t = '';
  if (j.status === 'queued') t = '<span class="spinner"></span> Waiting in queue…';
  else if (j.status === 'running') t = `<span class="spinner"></span> ${pc ? 'Preparing on server' : 'Downloading'}… ${j.stage && j.stage !== 'download' ? esc(j.stage) : (j.percent || 0).toFixed(1) + '%'}${j.items ? ` (item ${j.item || '?'}/${j.items})` : ''}`;
  else if (j.status === 'done' && pc) {
    if (!j.files.length) t = '✓ Saved to your computer. Server copy deleted.';
    else if (!delivered.has(j.id)) t = linkMode()
      ? `✓ Ready. <a class="btn small primary" id="ana-savelink" href="${jobFileUrl(j)}">Save to my computer…</a>`
      : `✓ Ready. <button class="btn small primary" id="ana-saveas">${CLIENT.askSave && FSA_SAVE ? 'Save as…' : 'Save to my computer'}</button>`;
    else t = '✓ Sent to your browser.' + (CLIENT.askSave && !FSA_SAVE ? ' <span class="warn-text">No Save As dialog? See the note in Settings → This browser.</span>' : '');
  }
  else if (j.status === 'done') t = `✓ Saved to server (${j.files.length} file${j.files.length === 1 ? '' : 's'})`;
  else if (j.status === 'error') t = `<span class="err-text">Failed: ${esc(j.error)}</span>`;
  else t = esc(j.status);
  el.innerHTML = t;
  $('#ana-saveas')?.addEventListener('click', () => deliverJob(JOBS.get(j.id) || j, true));
  $('#ana-savelink')?.addEventListener('click', () => markDelivered(j.id));
}

function compressRanges(nums) {
  const out = []; let s = null, p = null;
  for (const n of nums.sort((a, b) => a - b)) {
    if (s === null) { s = p = n; continue; }
    if (n === p + 1) { p = n; continue; }
    out.push(s === p ? s : `${s}-${p}`); s = p = n;
  }
  if (s !== null) out.push(s === p ? s : `${s}-${p}`);
  return out.join(',');
}

let pickV = null, pickA = null;
function renderFormats(filter) {
  const fs = analysis.formats;
  const isV = f => f.vcodec && f.vcodec !== 'none', isA = f => f.acodec && f.acodec !== 'none';
  let list = fs.filter(f => !/^(mhtml)$/.test(f.ext) && f.protocol !== 'mhtml');
  if (filter === 'video') list = list.filter(isV);
  else if (filter === 'audio') list = list.filter(f => isA(f) && !isV(f));
  else if (filter === 'rec') {
    // best per resolution for video-only + every audio-only stream
    const seen = new Map();
    list.filter(f => isV(f) && !isA(f)).forEach(f => { const k = (f.height || 0) + '|' + (f.vcodec || '').split('.')[0]; const c = seen.get(k); if (!c || (f.tbr || 0) > (c.tbr || 0)) seen.set(k, f); });
    list = [...seen.values(), ...list.filter(f => isA(f) && !isV(f)), ...list.filter(f => isA(f) && isV(f))];
  } else list = fs;
  list.sort((a, b) => (isV(b) - isV(a)) || ((b.height || 0) - (a.height || 0)) || ((b.tbr || b.abr || 0) - (a.tbr || a.abr || 0)));
  $('#fmt-body').innerHTML = list.map(f => {
    const size = f.filesize || f.filesize_approx;
    return `<tr data-id="${esc(f.format_id)}" class="${pickV === f.format_id || pickA === f.format_id ? 'sel' : ''}">
      <td>${isV(f) ? `<input type="radio" name="pv" value="${esc(f.format_id)}" ${pickV === f.format_id ? 'checked' : ''}>` : ''}</td>
      <td>${isA(f) && !isV(f) ? `<input type="radio" name="pa" value="${esc(f.format_id)}" ${pickA === f.format_id ? 'checked' : ''}>` : ''}</td>
      <td><code>${esc(f.format_id)}</code></td><td>${esc(f.ext)}</td>
      <td>${esc(isV(f) ? (f.resolution || (f.height ? f.height + 'p' : '')) : 'audio')}${f.dynamic_range && f.dynamic_range !== 'SDR' ? ' <span class="pill">' + esc(f.dynamic_range) + '</span>' : ''}</td>
      <td>${f.fps ? Math.round(f.fps) : ''}</td><td>${isV(f) ? esc(f.vcodec) : ''}</td><td>${isA(f) ? esc(f.acodec) : ''}</td>
      <td>${f.tbr ? Math.round(f.tbr) + 'k' : f.abr ? Math.round(f.abr) + 'k' : ''}</td>
      <td>${size ? (f.filesize ? '' : '~') + fmtBytes(size) : ''}</td>
      <td class="muted">${esc([f.format_note, f.language, f.protocol !== 'https' ? f.protocol : ''].filter(Boolean).join(', '))}</td></tr>`;
  }).join('');
  $$('#fmt-body input').forEach(i => i.onchange = () => {
    if (i.name === 'pv') pickV = i.value; else pickA = i.value; applyPick(); renderFormats(segGet('ff'));
  });
  $$('#fmt-body tr').forEach(tr => tr.ondblclick = () => { const r = $('input', tr); if (r) { r.checked = true; r.onchange(); } });
}
function applyPick() {
  const fmt = [pickV, pickA].filter(Boolean).join('+');
  if (!fmt) return;
  segSet('mode', 'custom');
  $('#format').value = fmt; updateModeVisibility(); preview();
  $('#fmt-pick').innerHTML = `Selected format: <code>${esc(fmt)}</code> <button class="btn small ghost" id="pick-clear">clear</button>`;
  $('#pick-clear').onclick = () => { pickV = pickA = null; $('#format').value = ''; segSet('mode', SETTINGS.form.mode || 'av'); updateModeVisibility(); renderFormats(segGet('ff')); $('#fmt-pick').innerHTML = ''; preview(); };
}

/* ------------------------------------------------------------------ jobs */
const STATUS_LABEL = { queued: 'Queued', running: 'Downloading', done: 'Done', error: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted' };

function jobSummary(j) {
  const bits = [];
  if (j.status === 'running') {
    if (j.items) bits.push(`item ${j.item || '?'} / ${j.items}`);
    if (j.stage && j.stage !== 'download') bits.push(j.stage);
    else { if (j.size) bits.push(j.size); if (j.speed) bits.push(j.speed); if (j.eta && j.eta !== 'Unknown') bits.push('ETA ' + j.eta); }
  } else if (j.status === 'done') {
    bits.push(`${j.files.length} file${j.files.length === 1 ? '' : 's'}`);
    if (j.started && j.finished) bits.push(fmtDur(j.finished - j.started));
  }
  return bits.join(' · ');
}

function jobHead(j) {
  const o = j.opts || {};
  const kind = { av: 'Video', audio: 'Audio' + (o.audio_format && o.audio_format !== 'best' ? ' · ' + o.audio_format.toUpperCase() : ''), video: 'Video only', custom: 'Format ' + (o.format || '') }[o.mode] || '';
  const q = o.mode !== 'audio' && o.quality && o.quality !== 'best' ? ' ≤' + o.quality + 'p' : '';
  const pct = j.status === 'done' ? 100 : (j.percent || 0);
  return `<div class="jrow">
    <div class="jmain">
      <div class="jtitle">${esc(j.title || j.item_title || j.url)}</div>
      <div class="jsub muted"><a href="${esc(j.url)}" target="_blank" rel="noreferrer">${esc(j.url)}</a></div>
      <div class="jsub"><span class="badge s-${j.status}">${STATUS_LABEL[j.status] || j.status}</span>
        <span class="muted">${esc(kind + q)} → ${esc(destLabel(j))}</span>
        <span class="muted">${esc(jobSummary(j))}</span>
        ${j.status === 'running' && j.items && j.item_title ? `<span class="muted ellip">“${esc(j.item_title)}”</span>` : ''}</div>
      ${j.error ? `<div class="err-text small">${esc(j.error)}</div>` : ''}
      ${j.warning ? `<div class="warn-text small">${esc(j.warning)}</div>` : ''}
    </div>
    <div class="jact">
      ${j.status === 'running' || j.status === 'queued' ? `<button class="btn small" data-act="cancel">Cancel</button>` : `<button class="btn small" data-act="retry">${j.status === 'done' ? 'Run again' : 'Retry'}</button><button class="btn small ghost" data-act="remove" title="Remove from list">✕</button>`}
      <button class="btn small ${openLogs.has(j.id) ? 'on' : ''}" data-act="log">Log</button>
    </div></div>
    ${j.status === 'running' || j.status === 'queued' ? `<div class="bar ${j.status === 'queued' ? 'idle' : ''}${j.stage && j.stage !== 'download' ? ' pp' : ''}"><i style="width:${pct}%"></i><span>${j.status === 'queued' ? 'waiting' : pct.toFixed(1) + '%'}</span></div>` : ''}
    ${j.files && j.files.length ? `<div class="files">${j.files.slice(0, 50).map(f => `<div class="file"><span class="ellip" title="${esc(f)}">${esc(f.split('/').pop())}</span>
      <a class="btn small" href="/api/files/download?path=${encodeURIComponent(f)}">Save to computer</a>
      <a class="btn small ghost" target="_blank" href="/api/files/download?inline=1&path=${encodeURIComponent(f)}">Open</a></div>`).join('')}
      ${j.files.length > 50 ? `<div class="muted small">…and ${j.files.length - 50} more (see Library)</div>` : ''}
      ${j.files.length > 1 ? `<div><a class="btn small" href="/api/jobs/${j.id}/zip">Save all as .zip</a></div>` : ''}</div>` : ''}`;
}
function destLabel(j) {
  const server = '/downloads/' + (j.folder || (j.opts || {}).folder || '');
  const mine = j.client_id === CLIENT_ID;
  if (j.deliver === 'client') return mine ? 'this computer' : 'another browser';
  if (j.deliver === 'both') return server + (mine ? ' + this computer' : ' + another browser');
  return server;
}

function jobCard(j, withLog) {
  const el = document.createElement('div');
  el.className = 'job card'; el.dataset.id = j.id;
  el.innerHTML = `<div class="jhead"></div>`;
  if (withLog) el.insertAdjacentHTML('beforeend', `<div class="jlog hidden"><div class="row between small"><code class="cmdline"></code>
    <div class="row gap"><label class="check"><input type="checkbox" class="follow" checked> follow</label><button class="btn small ghost" data-act="copy">Copy log</button></div></div><pre class="log"></pre></div>`);
  return el;
}

function matchesFilter(j) {
  const f = segGet('qfilter') || 'all';
  if (f === 'active') return j.status === 'running' || j.status === 'queued';
  if (f === 'done') return j.status === 'done';
  if (f === 'failed') return ['error', 'interrupted', 'cancelled'].includes(j.status);
  return true;
}

function sortedJobs() {
  const rank = { running: 0, queued: 1 };
  return [...JOBS.values()].sort((a, b) => ((rank[a.status] ?? 2) - (rank[b.status] ?? 2)) || (b.created - a.created));
}

function renderQueue() {
  const list = $('#joblist');
  const want = sortedJobs().filter(matchesFilter);
  const existing = new Map($$('.job', list).map(el => [el.dataset.id, el]));
  want.forEach((j, i) => {
    let el = existing.get(j.id);
    if (!el) { el = jobCard(j, true); }
    existing.delete(j.id);
    updateCard(el, j);
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
  });
  existing.forEach(el => el.remove());
  if (!want.length) list.innerHTML = `<div class="empty muted">Nothing here yet.</div>`;
  else $('.empty', list)?.remove();
  renderRecent();
  const act = [...JOBS.values()].filter(j => j.status === 'running' || j.status === 'queued').length;
  $('#qcount').textContent = act; $('#qcount').classList.toggle('hidden', !act);
}

function renderRecent() {
  const r = $('#recent');
  const list = sortedJobs().slice(0, 6);
  r.innerHTML = list.length ? '' : `<div class="empty muted">Your downloads will show up here.</div>`;
  list.forEach(j => { const el = jobCard(j, false); updateCard(el, j); el.classList.add('compact'); r.appendChild(el); });
}

function updateCard(el, j) {
  $('.jhead', el).innerHTML = jobHead(j);
  const lg = $('.jlog', el);
  if (lg) { lg.classList.toggle('hidden', !openLogs.has(j.id)); $('.cmdline', lg).textContent = j.cmd || ''; }
}

let renderPending = false;
function scheduleRender() { if (renderPending) return; renderPending = true; requestAnimationFrame(() => { renderPending = false; renderQueue(); }); }

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const card = b.closest('.job'); if (!card) return;
  const id = card.dataset.id, act = b.dataset.act;
  try {
    if (act === 'cancel') await api(`/api/jobs/${id}/cancel`, { method: 'POST' });
    else if (act === 'retry') await api(`/api/jobs/${id}/retry`, { method: 'POST' });
    else if (act === 'remove') { await api(`/api/jobs/${id}`, { method: 'DELETE' }); }
    else if (act === 'log') {
      if (!card.closest('#joblist')) { openLogs.add(id); segSet('qfilter', 'all'); showTab('queue'); renderQueue(); await loadLog(id); $(`#joblist .job[data-id="${id}"]`)?.scrollIntoView({ block: 'center' }); return; }
      if (openLogs.has(id)) openLogs.delete(id); else { openLogs.add(id); await loadLog(id); }
      const j = JOBS.get(id); if (j) updateCard(card, j);
    } else if (act === 'copy') {
      await navigator.clipboard.writeText((logCache.get(id) || []).join('\n')); toast('Log copied');
    }
  } catch (err) { toast(err.message, 'err'); }
});

async function loadLog(id) {
  const r = await api(`/api/jobs/${id}/log`);
  logCache.set(id, r.lines);
  const pre = $(`#joblist .job[data-id="${id}"] pre.log`);
  if (pre) { pre.textContent = (r.truncated ? '…(earlier output truncated)\n' : '') + r.lines.join('\n'); pre.scrollTop = pre.scrollHeight; }
}

function appendLog(id, lines) {
  if (!logCache.has(id)) return;
  logCache.get(id).push(...lines);
  if (!openLogs.has(id)) return;
  const card = $(`#joblist .job[data-id="${id}"]`); if (!card) return;
  const pre = $('pre.log', card);
  pre.textContent += (pre.textContent ? '\n' : '') + lines.join('\n');
  if ($('.follow', card).checked) pre.scrollTop = pre.scrollHeight;
}

segInit('qfilter', renderQueue);
$$('[data-clear]').forEach(b => b.onclick = async () => { await api('/api/jobs/clear', { method: 'POST', body: { which: b.dataset.clear } }); });
$('#btn-retry-failed').onclick = async () => {
  const failed = [...JOBS.values()].filter(j => ['error', 'interrupted'].includes(j.status));
  for (const j of failed) await api(`/api/jobs/${j.id}/retry`, { method: 'POST' }).catch(() => { });
  toast(`Retrying ${failed.length}`);
};

/* ------------------------------------------------------------------ events */
let es;
function connect() {
  es = new EventSource('/api/events');
  es.onopen = () => loadJobs();
  es.onmessage = m => {
    const ev = JSON.parse(m.data);
    if (ev.type === 'job') { JOBS.set(ev.job.id, ev.job); scheduleRender(); onJobEvent(ev.job); }
    else if (ev.type === 'job_removed') { JOBS.delete(ev.id); openLogs.delete(ev.id); logCache.delete(ev.id); scheduleRender(); }
    else if (ev.type === 'log') appendLog(ev.id, ev.lines);
    else if (ev.type === 'status') { STATUS = ev.status; renderStatus(); }
    else if (ev.type === 'syslog') { const p = $('#syslog'); p.textContent += (p.textContent ? '\n' : '') + ev.lines.join('\n'); p.scrollTop = p.scrollHeight; }
  };
  es.onerror = () => { $('#verchip').classList.add('offline'); };
}
async function loadJobs() {
  $('#verchip').classList.remove('offline');
  const list = await api('/api/jobs');
  JOBS.clear(); list.forEach(j => JOBS.set(j.id, j));
  list.forEach(j => { if (j.status === 'running' || j.status === 'queued') activeSeen.add(j.id); });
  renderQueue(); renderBanner();
  for (const id of openLogs) loadLog(id).catch(() => { });
}

function renderStatus() {
  const v = STATUS.versions || {};
  const chip = $('#verchip');
  chip.innerHTML = STATUS.updating ? `<span class="spinner"></span> updating yt-dlp…` : `yt-dlp ${esc(v.yt_dlp || '?')}`;
  chip.title = (STATUS.last_update_result || '') + (STATUS.last_update_check ? ` (checked ${ago(STATUS.last_update_check)})` : '');
  $('#versions').innerHTML = `<div>yt-dlp</div><div><b>${esc(v.yt_dlp)}</b></div><div>ffmpeg</div><div>${esc(v.ffmpeg)}</div><div>deno</div><div>${esc(v.deno)}</div>
    <div>Last check</div><div>${esc(ago(STATUS.last_update_check))}</div>`;
  $('#upd-result').textContent = STATUS.updating ? 'Updating… (waits for running downloads to finish)' : (STATUS.last_update_result || '');
  $('#btn-update').disabled = !!STATUS.updating;
  $('#cookie-state').innerHTML = STATUS.cookies ? '<span class="badge s-done">cookies.txt loaded</span>' : 'No cookies uploaded';
  $('#archive-state').textContent = `${STATUS.archive_entries || 0} entries recorded`;
  if (STATUS.disk && STATUS.disk.total) $('#disk').textContent = `${fmtBytes(STATUS.disk.free)} free of ${fmtBytes(STATUS.disk.total)}`;
}

/* ------------------------------------------------------------------ settings */
const S_KEYS = ['client_retention_hours', 'default_folder', 'output_template', 'playlist_prefix', 'concurrency', 'rate_limit', 'proxy', 'default_extra_args', 'update_interval_hours', 'update_channel'];
const S_CHECKS = ['restrict_filenames', 'use_archive', 'verbose', 'auto_update', 'use_cookies'];
function fillSettings() {
  S_KEYS.forEach(k => $('#s-' + k).value = SETTINGS[k] ?? '');
  S_CHECKS.forEach(k => $('#s-' + k).checked = !!SETTINGS[k]);
}
$('#btn-save-settings').onclick = async () => {
  const body = {};
  S_KEYS.forEach(k => body[k] = $('#s-' + k).value.trim());
  S_CHECKS.forEach(k => body[k] = $('#s-' + k).checked);
  body.concurrency = +body.concurrency || 2; body.client_retention_hours = +body.client_retention_hours || 24; body.update_interval_hours = +body.update_interval_hours || 6;
  try { SETTINGS = await api('/api/settings', { method: 'PUT', body }); fillSettings(); toast('Settings saved', 'ok'); }
  catch (e) { toast(e.message, 'err'); }
};
$('#btn-update').onclick = async () => { await api('/api/update', { method: 'POST' }); toast('Checking for updates…'); };
$('#btn-cookie-up').onclick = () => $('#cookie-file').click();
$('#cookie-file').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const fd = new FormData(); fd.append('file', f);
  try { await api('/api/cookies', { method: 'POST', body: fd }); toast('Cookies uploaded', 'ok'); } catch (err) { toast(err.message, 'err'); }
  e.target.value = '';
};
$('#btn-cookie-del').onclick = async () => { if (confirm('Remove the uploaded cookies file?')) await api('/api/cookies', { method: 'DELETE' }); };
$('#btn-archive-clear').onclick = async () => { if (confirm('Forget every download in the archive? Items will be downloadable again.')) await api('/api/archive', { method: 'DELETE' }); };
async function loadSyslog() { const r = await api('/api/syslog'); const p = $('#syslog'); p.textContent = r.lines.join('\n'); p.scrollTop = p.scrollHeight; }

/* ------------------------------------------------------------------ folder picker */
let fpPath = '', fpCb = null;
function pickFolder(start, cb) { fpCb = cb; $('#dlg-folder').showModal(); fpLoad(start || ''); }
async function fpLoad(p) {
  try {
    const r = await api('/api/dirs?path=' + encodeURIComponent(p));
    fpPath = r.path;
    $('#fp-crumbs').innerHTML = crumbs(fpPath);
    $('#fp-list').innerHTML = (fpPath ? `<div class="fp-item" data-p="${esc(fpPath.split('/').slice(0, -1).join('/'))}">⬑ ..</div>` : '') +
      (r.dirs.map(d => `<div class="fp-item" data-p="${esc((fpPath ? fpPath + '/' : '') + d)}">📁 ${esc(d)}</div>`).join('') || '<div class="muted">No sub-folders</div>');
  } catch (e) { toast(e.message, 'err'); if (p) fpLoad(''); }
}
function crumbs(p) {
  const parts = p ? p.split('/') : [];
  return `<a data-p="">/downloads</a>` + parts.map((x, i) => ` / <a data-p="${esc(parts.slice(0, i + 1).join('/'))}">${esc(x)}</a>`).join('');
}
$('#dlg-folder').addEventListener('click', e => { const t = e.target.closest('[data-p]'); if (t) fpLoad(t.dataset.p); });
$('#fp-mk').onclick = async () => {
  const n = $('#fp-new').value.trim(); if (!n) return;
  try { const r = await api('/api/dirs', { method: 'POST', body: { path: (fpPath ? fpPath + '/' : '') + n } }); $('#fp-new').value = ''; fpLoad(r.path); } catch (e) { toast(e.message, 'err'); }
};
$('#fp-ok').onclick = () => { $('#dlg-folder').close(); fpCb && fpCb(fpPath); };
$$('[data-close]').forEach(b => b.onclick = () => b.closest('dialog').close());
$('#btn-folder').onclick = () => pickFolder($('#folder').value, p => { $('#folder').value = p; preview(); });
$('#btn-s-folder').onclick = () => pickFolder($('#s-default_folder').value, p => $('#s-default_folder').value = p);

/* ------------------------------------------------------------------ library */
let libPath = '', libEntries = [];
async function loadLib(p) {
  try {
    const r = await api('/api/files?path=' + encodeURIComponent(p));
    libPath = r.path; libEntries = r.entries;
    $('#crumbs').innerHTML = crumbs(libPath); renderLib();
  } catch (e) { toast(e.message, 'err'); if (p) loadLib(''); }
}
function renderLib() {
  const q = $('#lib-filter').value.toLowerCase();
  const list = libEntries.filter(e => !q || e.name.toLowerCase().includes(q));
  $('#lib').innerHTML = (libPath ? `<div class="lib-row dir" data-p="${esc(libPath.split('/').slice(0, -1).join('/'))}"><span>⬑ ..</span></div>` : '') +
    (list.map(e => e.dir
      ? `<div class="lib-row dir" data-p="${esc(e.path)}"><span>📁 ${esc(e.name)}</span><span></span><span class="muted">${fmtTime(e.mtime)}</span><span><button class="btn small ghost" data-del="${esc(e.path)}" title="Delete empty folder">✕</button></span></div>`
      : `<div class="lib-row"><span class="ellip" title="${esc(e.name)}">${esc(e.name)}</span><span class="muted">${fmtBytes(e.size)}</span><span class="muted">${fmtTime(e.mtime)}</span>
        <span class="row gap"><a class="btn small" href="/api/files/download?path=${encodeURIComponent(e.path)}">Save</a><a class="btn small ghost" target="_blank" href="/api/files/download?inline=1&path=${encodeURIComponent(e.path)}">Open</a><button class="btn small ghost" data-del="${esc(e.path)}" title="Delete">✕</button></span></div>`).join('')
      || '<div class="empty muted">Empty folder</div>');
}
$('#lib').addEventListener('click', async e => {
  const d = e.target.closest('[data-del]');
  if (d) {
    e.stopPropagation();
    if (!confirm('Delete ' + d.dataset.del + '?')) return;
    try { await api('/api/files?path=' + encodeURIComponent(d.dataset.del), { method: 'DELETE' }); loadLib(libPath); } catch (err) { toast(err.message, 'err'); }
    return;
  }
  const r = e.target.closest('[data-p]'); if (r) loadLib(r.dataset.p);
});
$('#crumbs').addEventListener('click', e => { const t = e.target.closest('[data-p]'); if (t) loadLib(t.dataset.p); });
$('#lib-filter').oninput = renderLib;
$('#btn-lib-refresh').onclick = () => loadLib(libPath);

/* ------------------------------------------------------------------ options explorer */
let OX = null; const oxSel = new Map();
$('#btn-explore').onclick = async () => {
  $('#dlg-opts').showModal();
  if (!OX) {
    $('#ox-groups').innerHTML = '<div class="row gap"><span class="spinner"></span> Reading yt-dlp --help…</div>';
    try { OX = await api('/api/options'); } catch (e) { $('#ox-groups').textContent = e.message; return; }
  }
  $('#ox-ver').textContent = 'from yt-dlp ' + ((STATUS.versions || {}).yt_dlp || '');
  renderOx();
};
function renderOx() {
  const q = $('#ox-search').value.toLowerCase().trim();
  $('#ox-groups').innerHTML = OX.map((g, gi) => {
    const opts = g.options.map((o, oi) => ({ o, oi })).filter(({ o }) => !q || (o.flags.join(' ') + ' ' + o.desc + ' ' + o.metavar).toLowerCase().includes(q));
    if (!opts.length) return '';
    return `<details ${q ? 'open' : ''}><summary>${esc(g.name)} <span class="muted small">(${opts.length})</span></summary>
      ${g.desc ? `<p class="muted small">${esc(g.desc)}</p>` : ''}
      ${opts.map(({ o, oi }) => {
        const key = gi + ':' + oi, sel = oxSel.get(key);
        return `<div class="ox ${sel ? 'on' : ''}" data-k="${key}"><label class="check"><input type="checkbox" ${sel ? 'checked' : ''}>
          <code>${esc(o.flags.join(', '))}</code></label>
          ${o.metavar ? `<input type="text" class="ox-val" placeholder="${esc(o.metavar)}" value="${esc(sel ? sel.val : '')}" spellcheck="false">` : '<span></span>'}
          <div class="muted small ox-desc">${esc(o.desc)}</div></div>`;
      }).join('')}</details>`;
  }).join('') || '<div class="muted">No options match.</div>';
  renderOxArgs();
}
function oxArgs() {
  const q = v => /^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
  return [...oxSel.values()].map(s => s.o.metavar ? `${s.o.flag} ${q(s.val || '')}` : s.o.flag).join(' ');
}
function renderOxArgs() { $('#ox-args').textContent = oxArgs() || '(nothing selected)'; }
$('#ox-search').oninput = renderOx;
$('#ox-groups').addEventListener('input', e => {
  const row = e.target.closest('.ox'); if (!row) return;
  const [gi, oi] = row.dataset.k.split(':').map(Number), o = OX[gi].options[oi];
  const cb = $('input[type=checkbox]', row), val = $('.ox-val', row);
  if (e.target === val && val.value && !cb.checked) cb.checked = true;
  if (cb.checked) oxSel.set(row.dataset.k, { o, val: val ? val.value : '' }); else oxSel.delete(row.dataset.k);
  row.classList.toggle('on', cb.checked);
  renderOxArgs();
});
$('#ox-clear').onclick = () => { oxSel.clear(); renderOx(); };
$('#ox-apply').onclick = () => {
  const a = oxArgs(); if (!a) return;
  const cur = $('#extra_args').value.trim();
  $('#extra_args').value = (cur ? cur + ' ' : '') + a;
  $('#more').open = true; oxSel.clear(); $('#dlg-opts').close(); preview(); toast('Added to extra arguments');
};

/* ------------------------------------------------------------------ deliver to this computer */
const wantsMe = j => j.client_id === CLIENT_ID && (j.deliver === 'client' || j.deliver === 'both');
const FSA = 'showDirectoryPicker' in window && window.isSecureContext;
let dirHandle = null;

function idb(mode, fn) {
  return new Promise((res, rej) => {
    const r = indexedDB.open('dlpui', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction('kv', mode), st = tx.objectStore('kv'), q = fn(st);
      tx.oncomplete = () => res(q && q.result); tx.onerror = () => rej(tx.error);
    };
  });
}
async function loadDirHandle() { if (FSA) try { dirHandle = (await idb('readonly', st => st.get('dir'))) || null; } catch { dirHandle = null; } }
async function dirPermission(ask) {
  if (!dirHandle) return false;
  const o = { mode: 'readwrite' };
  if (await dirHandle.queryPermission(o) === 'granted') return true;
  return ask ? (await dirHandle.requestPermission(o)) === 'granted' : false;
}

function onJobEvent(j) {
  if (analysis && analysis._jobId === j.id) anaStatus(j);
  if (j.status === 'running' || j.status === 'queued') { activeSeen.add(j.id); if (delivered.delete(j.id)) saveDelivered(); return; }
  if (j.status !== 'done' || !wantsMe(j) || !j.files.length || delivered.has(j.id)) { renderBanner(); return; }
  if ((CLIENT.autosave || forceDeliver.has(j.id)) && activeSeen.has(j.id)) deliverJob(j, false); else renderBanner();
}

function relInJob(j, f) { const base = j.folder ? j.folder + '/' : ''; return f.startsWith(base) ? f.slice(base.length) : f.split('/').pop(); }

const FSA_SAVE = 'showSaveFilePicker' in window && window.isSecureContext;
const safeName = t => String(t || 'download').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);

// Real "Save As" dialog (Chrome/Edge over HTTPS/localhost). Must be called straight from a click.
async function saveAsPicker(j) {
  const multi = j.files.length > 1;
  const name = multi ? safeName(j.title || j.id) + '.zip' : j.files[0].split('/').pop();
  let fh;
  try { fh = await window.showSaveFilePicker({ suggestedName: name, id: 'dlpui-save' }); }
  catch (e) {
    if (e.name === 'AbortError') { toast('Save cancelled. Click “Save as…” to try again.'); refreshDeliverUI(j); return; }
    throw e;
  }
  toast(`Saving ${fh.name}…`);
  const r = await fetch(multi ? `/api/jobs/${j.id}/zip` : '/api/files/download?path=' + encodeURIComponent(j.files[0]));
  if (!r.ok) throw new Error(r.statusText);
  await r.body.pipeTo(await fh.createWritable());
  delivered.add(j.id); saveDelivered(); forceDeliver.delete(j.id);
  toast(`Saved ${fh.name}`, 'ok');
}

function refreshDeliverUI(j) {
  renderBanner();
  if (analysis && analysis._jobId === j.id) anaStatus(JOBS.get(j.id) || j);
}

// The URL a job's result is fetched from: the single file, or a .zip of all files.
const jobFileUrl = j => j.files.length === 1 ? '/api/files/download?path=' + encodeURIComponent(j.files[0]) : `/api/jobs/${j.id}/zip`;
// "Always ask" without the page-controlled picker: let the user click a real link, so the browser
// handles it like any normal download and shows its Save As dialog.
const linkMode = () => CLIENT.askSave && !FSA_SAVE;
function markDelivered(id) {
  delivered.add(id); saveDelivered(); forceDeliver.delete(id); activeSeen.delete(id);
  setTimeout(() => { const j = JOBS.get(id); if (j) refreshDeliverUI(j); }, 50);
}

async function deliverJob(j, gesture) {
  if (linkMode()) { refreshDeliverUI(j); return; }   // never auto-download; wait for a real click
  if (CLIENT.askSave && FSA_SAVE) {
    // the dialog needs a fresh click, so finished jobs wait for "Save as…"
    if (!gesture) { refreshDeliverUI(j); return; }
    activeSeen.delete(j.id);
    try { await saveAsPicker(j); } catch (e) { toast('Could not save to this computer: ' + e.message, 'err'); }
    refreshDeliverUI(j); return;
  }
  activeSeen.delete(j.id);
  try {
    if (!CLIENT.askSave && dirHandle && await dirPermission(gesture)) {
      for (const f of j.files) {
        const parts = relInJob(j, f).split('/'), name = parts.pop();
        let d = dirHandle;
        for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
        toast(`Saving ${name} to ${dirHandle.name}…`);
        const r = await fetch('/api/files/download?path=' + encodeURIComponent(f));
        if (!r.ok) throw new Error(`${name}: ${r.statusText}`);
        const fh = await d.getFileHandle(name, { create: true });
        await r.body.pipeTo(await fh.createWritable());
      }
      toast(`Saved ${j.files.length} file${j.files.length > 1 ? 's' : ''} to ${dirHandle.name}`, 'ok');
    } else {
      if (!CLIENT.askSave && dirHandle && !gesture && !forceDeliver.has(j.id)) { renderBanner(); return; }  // need a click to re-grant folder access
      const a = document.createElement('a');
      a.href = j.files.length === 1 ? '/api/files/download?path=' + encodeURIComponent(j.files[0]) : `/api/jobs/${j.id}/zip`;
      document.body.appendChild(a); a.click(); a.remove();
      toast(j.files.length === 1 ? 'Sending file to your browser…' : `Sending ${j.files.length} files as a .zip…`, 'ok');
    }
    delivered.add(j.id); saveDelivered(); forceDeliver.delete(j.id);
  } catch (e) { toast('Could not save to this computer: ' + e.message, 'err'); }
  refreshDeliverUI(j);
}

function renderBanner() {
  const pending = [...JOBS.values()].filter(j => j.status === 'done' && wantsMe(j) && j.files.length && !delivered.has(j.id));
  const b = $('#deliver-banner');
  b.classList.toggle('hidden', !pending.length);
  if (!pending.length) return;
  b.innerHTML = `<div class="row between wrap gap"><div><b>${pending.length} download${pending.length > 1 ? 's' : ''} ready to save to this computer</b>
    <div class="muted small ellip">${pending.slice(0, 3).map(j => esc(j.title || j.url)).join(' · ')}${pending.length > 3 ? ' …' : ''}</div></div>
    <div class="row gap">${pending.length === 1 || !(CLIENT.askSave && FSA_SAVE) ? `<button class="btn primary" id="bn-save">${CLIENT.askSave && FSA_SAVE ? 'Save as…' : 'Save' + (pending.length > 1 ? ' all' : '')}</button>` : ''}<button class="btn ghost" id="bn-dismiss">Dismiss</button></div></div>
    ${pending.length > 1 && CLIENT.askSave && FSA_SAVE ? `<div class="mt">${pending.map(j => `<div class="file"><span class="ellip">${esc(j.title || j.url)}</span><button class="btn small primary" data-saveas="${j.id}">Save as…</button></div>`).join('')}</div>` : ''}`;
  if (linkMode()) {
    b.innerHTML = `<div class="row between wrap gap"><b>${pending.length} download${pending.length > 1 ? 's' : ''} ready to save to this computer</b>
      <button class="btn ghost" id="bn-dismiss">Dismiss</button></div>
      <div class="mt">${pending.map(j => `<div class="file"><span class="ellip">${esc(j.title || j.url)}</span>
        <a class="btn small primary" data-savelink="${j.id}" href="${jobFileUrl(j)}">Save to my computer…</a></div>`).join('')}</div>`;
    $$('[data-savelink]', b).forEach(x => x.addEventListener('click', () => markDelivered(x.dataset.savelink)));
  }
  $('#bn-save')?.addEventListener('click', async () => { for (const j of pending) await deliverJob(j, true); });
  $$('[data-saveas]', b).forEach(x => x.onclick = () => deliverJob(JOBS.get(x.dataset.saveas), true));
  $('#bn-dismiss').onclick = () => { pending.forEach(j => delivered.add(j.id)); saveDelivered(); renderBanner(); };
}

/* browser settings */
function fillClient() {
  segSet('c-deliver', CLIENT.deliver || '');
  $('#c-folder-on').checked = !!CLIENT.folderOn; $('#c-folder').value = CLIENT.folder || '';
  $('#c-autosave').checked = !!CLIENT.autosave;
  $('#c-asksave').checked = !!CLIENT.askSave;
  $('#c-ask-state').innerHTML = FSA_SAVE
    ? 'This browser supports a real Save As dialog. When a download is ready, click <b>Save as…</b> to choose where it goes. Browsers only allow the dialog right after a click.'
    : `<span class="warn-text">This page can’t open a Save As dialog itself</span>${window.isSecureContext ? ' (this browser doesn’t support it; Chrome and Edge do)' : ' because it’s served over plain HTTP. Chrome/Edge only allow it on HTTPS'}. So your browser decides. To be asked every time:<br>
      • <b>Chrome / Edge:</b> Settings → Downloads → turn on “Ask where to save each file before downloading”<br>
      • <b>Firefox:</b> Settings → Files and Applications → “Always ask you where to save files”<br>
      • <b>Safari:</b> Settings → General → File download location → “Ask for each download”`;
  $('#c-form-state').textContent = CLIENT.form ? 'This browser has its own download-option defaults.' : 'Using the server’s download-option defaults.';
  $('#btn-c-dir').disabled = !FSA; $('#btn-c-dir-forget').classList.toggle('hidden', !dirHandle);
  $('#c-dir-state').innerHTML = !FSA
    ? `Picking a folder needs Chrome or Edge on HTTPS (or localhost)${window.isSecureContext ? '' : ' — this page is plain HTTP'}. Files go to your browser’s download folder instead; turn on “Ask where to save each file” in the browser to choose each time.`
    : dirHandle ? `Files are written straight into <b>${esc(dirHandle.name)}</b> on this computer.` : 'No folder chosen: files go to your browser’s download folder.';
  updateDeliverUI();
}
segInit('c-deliver');
$('#btn-c-folder').onclick = () => pickFolder($('#c-folder').value, p => { $('#c-folder').value = p; $('#c-folder-on').checked = true; });
$('#btn-c-dir').onclick = async () => {
  try { dirHandle = await window.showDirectoryPicker({ id: 'dlpui', mode: 'readwrite' }); await idb('readwrite', st => st.put(dirHandle, 'dir')); fillClient(); }
  catch (e) { if (e.name !== 'AbortError') toast(e.message, 'err'); }
};
$('#btn-c-dir-forget').onclick = async () => { dirHandle = null; await idb('readwrite', st => st.delete('dir')).catch(() => { }); fillClient(); };
$('#btn-c-form-clear').onclick = () => { delete CLIENT.form; saveClient(); fillClient(); resetForm(); toast('Browser option defaults cleared'); };
$('#btn-save-client').onclick = async () => {
  CLIENT.deliver = segGet('c-deliver') || ''; CLIENT.folderOn = $('#c-folder-on').checked;
  CLIENT.folder = $('#c-folder').value.trim(); CLIENT.autosave = $('#c-autosave').checked; CLIENT.askSave = $('#c-asksave').checked;
  saveClient();
  const h = +$('#s-client_retention_hours').value;
  if (h && h !== SETTINGS.client_retention_hours) SETTINGS = await api('/api/settings', { method: 'PUT', body: { client_retention_hours: h } });
  fillClient(); resetForm(); toast('Browser settings saved', 'ok');
};

/* ------------------------------------------------------------------ boot */
(async function boot() {
  try {
    [SETTINGS, STATUS] = await Promise.all([api('/api/settings'), api('/api/status')]);
  } catch (e) { toast('Cannot reach server: ' + e.message, 'err'); return; }
  await loadDirHandle();
  fillSettings(); fillClient(); resetForm(); renderStatus(); connect();
  const tab = location.hash.slice(1);
  if (['download', 'queue', 'library', 'settings'].includes(tab)) showTab(tab);
  $('#btn-analyze').disabled = true;
  $('#urls').focus();
})();
