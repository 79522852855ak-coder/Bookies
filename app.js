import { db, requestPersist } from './db.js';
import { parseBook } from './parsers.js';
import { FlowReader } from './reader.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// ---------- Настройки ----------
const DEFAULTS = {
  theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  fontSize: 20, font: 'serif', lineHeight: 1.5, margin: 22, mode: 'pages',
  justify: true, hyphens: true, indent: true, animate: true, tapForward: false,
  keepAwake: true, brightness: 100, warmth: 0, pdfZoom: 1,
};
let settings;
try { settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('settings') || '{}') }; } catch { settings = { ...DEFAULTS }; }
const saveSettings = () => { try { localStorage.setItem('settings', JSON.stringify(settings)); } catch {} };

const THEME_COLORS = { light: '#fbfaf7', sepia: '#f4ecd8', gray: '#4a4a47', dark: '#1c1d20', black: '#000000' };
function applyTheme() {
  document.documentElement.dataset.theme = settings.theme;
  document.querySelector('meta[name=theme-color]').content = THEME_COLORS[settings.theme] || '#fbfaf7';
  $$('.themes button').forEach((b) => b.classList.toggle('on', b.dataset.theme === settings.theme));
  $('#dim').style.opacity = String((100 - settings.brightness) / 100 * 0.85);
  $('#warm').style.opacity = String(settings.warmth / 100);
}

// ---------- Приложение ----------
const app = {
  settings,
  reader: null,
  book: null,
  toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(this._tt);
    this._tt = setTimeout(() => { t.hidden = true; }, ms);
  },
  onReaderMove(info) { updateReaderUi(info); schedulePosSave(); },
};
window.__app = app;

// ---------- Библиотека ----------
const PALETTE = [['#7b3f2b', '#c0703f'], ['#2f4858', '#4f7d8c'], ['#3d5a3a', '#6e8f5a'], ['#5a3d6b', '#8d6aa0'], ['#7a2e3b', '#b5525f'], ['#2e3d6b', '#5468a8'], ['#6b5a2e', '#a88e4f'], ['#334b49', '#5f8a7f']];
function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }
function coverHtml(b) {
  const fmt = `<span class="fmt">${esc(b.format === 'fb2zip' ? 'fb2' : b.format)}</span>`;
  if (b.cover) return `<div class="cover"><img src="${b.cover}" alt="" loading="lazy">${fmt}</div>`;
  const [a, c] = PALETTE[hash(b.title) % PALETTE.length];
  return `<div class="cover" style="background:linear-gradient(160deg,${a},${c})"><div class="gen-cover"><div class="ga">${esc(b.author || '')}</div><div class="gt">${esc(b.title)}</div><div class="rule"></div></div>${fmt}</div>`;
}
const pctText = (b) => (b.progress > 0 ? `${Math.max(1, Math.round(b.progress * 100))}%` : '');

let books = [];
async function renderLibrary() {
  books = (await db.allBooks()).sort((a, b) => (b.lastOpened || b.addedAt) - (a.lastOpened || a.addedAt));
  const q = ($('#libSearch').value || '').toLowerCase().trim();
  const list = q ? books.filter((b) => (b.title + ' ' + b.author).toLowerCase().includes(q)) : books;
  $('#empty').hidden = books.length > 0;
  $('#libTools').hidden = books.length < 7;
  const last = books.find((b) => b.lastOpened && b.progress < 0.995);
  const cont = $('#continue');
  if (last && !q) {
    cont.hidden = false;
    cont.innerHTML = `<button class="continue-card" data-id="${last.id}">${coverHtml(last)}<div class="meta"><div class="kicker">Продолжить чтение</div><div class="t">${esc(last.title)}</div><div class="a">${esc(last.author)}</div><div class="bar-p"><i style="width:${(last.progress * 100).toFixed(1)}%"></i></div></div></button>`;
  } else cont.hidden = true;
  $('#grid').innerHTML = list.map((b) => `
    <div class="book" data-id="${b.id}">
      ${coverHtml(b)}
      <button class="more" data-more="${b.id}" aria-label="Действия"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg></button>
      <div class="bt">${esc(b.title)}</div>
      <div class="ba">${esc(b.author || ' ')}</div>
      <div class="bp">${b.progress > 0 ? `<span class="track"><i style="width:${(b.progress * 100).toFixed(1)}%"></i></span><span>${pctText(b)}</span>` : '<span class="new-badge">Новая</span>'}</div>
    </div>`).join('');
}

$('#grid').addEventListener('click', (e) => {
  const more = e.target.closest('[data-more]');
  if (more) { e.stopPropagation(); return showActions(more.dataset.more); }
  const card = e.target.closest('.book');
  if (card) openBook(card.dataset.id);
});
$('#grid').addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.book');
  if (card) { e.preventDefault(); showActions(card.dataset.id); }
});
$('#continue').addEventListener('click', (e) => { const c = e.target.closest('[data-id]'); if (c) openBook(c.dataset.id); });
$('#libSearch').addEventListener('input', renderLibrary);

let actionId = null;
function showActions(id) {
  const b = books.find((x) => x.id === id);
  if (!b) return;
  actionId = id;
  $('#actDelete').dataset.confirm = ''; $('#actDelete').textContent = 'Удалить книгу';
  const added = new Date(b.addedAt).toLocaleDateString('ru-RU');
  $('#bookInfo').innerHTML = `<div class="t">${esc(b.title)}</div><div class="a">${esc(b.author)}</div><div class="s">${esc((b.format || '').toUpperCase())} · ${(b.size / 1048576).toFixed(1)} МБ · добавлена ${added}${b.progress ? ' · прочитано ' + pctText(b) : ''}</div>`;
  openSheet('#actionSheet');
}
$('#actOpen').onclick = () => { const id = actionId; closeSheets(false); openBook(id, true); };
$('#actRestart').onclick = async () => {
  const b = await db.getBook(actionId);
  if (b) { b.pos = null; b.progress = 0; b.lastOpened = Date.now(); await db.putBook(b); }
  const id = actionId; closeSheets(false); openBook(id, true);
};
$('#actDelete').onclick = async () => {
  const b = books.find((x) => x.id === actionId);
  const btn = $('#actDelete');
  if (!b) return;
  if (btn.dataset.confirm !== actionId) { btn.dataset.confirm = actionId; btn.textContent = 'Точно удалить? Нажмите ещё раз'; return; }
  btn.dataset.confirm = ''; btn.textContent = 'Удалить книгу';
  await db.deleteBook(actionId);
  closeSheets(true);
  renderLibrary();
  app.toast('Книга удалена');
};

// ---------- Добавление книг ----------
const fileInput = $('#fileInput');
$('#addBtn').onclick = () => fileInput.click();
$('#addBtn2').onclick = () => fileInput.click();
fileInput.onchange = () => { addFiles([...fileInput.files]); fileInput.value = ''; };

function shrinkCover(src) {
  if (!src || src.startsWith('data:image/svg')) return Promise.resolve(src);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = Math.min(360, img.naturalWidth || 360);
      const h = Math.round(w * (img.naturalHeight / img.naturalWidth || 1.5));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      try { resolve(c.toDataURL('image/jpeg', 0.82)); } catch { resolve(src); }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function addFiles(files) {
  if (!files.length) return;
  requestPersist();
  let ok = 0, lastId = null;
  const existing = await db.allBooks();
  for (const f of files) {
    const key = f.name + '|' + f.size;
    const dup = existing.find((b) => b.srcKey === key);
    if (dup) { app.toast(`«${dup.title}» уже есть в библиотеке`); lastId = dup.id; continue; }
    app.toast(`Добавляю «${f.name}»…`, 60000);
    try {
      const parsed = await parseBook(f);
      const id = uid();
      const meta = { id, srcKey: key, size: f.size, fileName: f.name, addedAt: Date.now(), lastOpened: 0, progress: 0, pos: null, bookmarks: [], format: parsed.format, kind: parsed.kind };
      if (parsed.kind === 'pdf') {
        const { pdfMeta } = await import('./pdfreader.js');
        const m = await pdfMeta(parsed.u8);
        Object.assign(meta, { title: m.title.trim() || f.name.replace(/\.pdf$/i, ''), author: m.author, cover: m.cover, pages: m.pages });
        await db.putFile(id, new Blob([parsed.u8], { type: 'application/pdf' }));
      } else {
        Object.assign(meta, { title: parsed.title, author: parsed.author, cover: await shrinkCover(parsed.cover) });
        await db.putContent(id, { chapters: parsed.chapters, toc: parsed.toc, idMap: parsed.idMap, lens: parsed.lens, lang: parsed.lang, comic: !!parsed.comic });
      }
      await db.putBook(meta);
      existing.push(meta);
      ok++; lastId = id;
    } catch (e) {
      console.error(e);
      app.toast(`Не удалось открыть «${f.name}»: ${e.message || e}`, 6000);
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  await renderLibrary();
  if (ok) app.toast(ok === 1 ? 'Книга добавлена' : `Добавлено книг: ${ok}`);
  if (files.length === 1 && lastId && ok === 1) openBook(lastId);
}

// Перетаскивание файлов на компьютере
let dragN = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragN++; $('#dropZone').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('#dropZone').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); dragN = 0; $('#dropZone').hidden = true; if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]); });

// ---------- Открытие книги ----------
let currentMeta = null;
async function openBook(id, replaceHistory) {
  const meta = await db.getBook(id);
  if (!meta) return;
  currentMeta = meta;
  showView('reader');
  if (replaceHistory) history.replaceState({ reader: 1 }, ''); else history.pushState({ reader: 1 }, '');
  $('#reader').classList.remove('ui');
  $('#loading').hidden = false;
  $('#loadingText').textContent = 'Открываю книгу…';
  $('#barTitle').textContent = meta.title;
  $('#barAuthor').textContent = meta.author || '';
  const isPdf = meta.kind === 'pdf';
  $('#pages').hidden = isPdf;
  $('#pdfview').hidden = !isPdf;
  $$('[data-flow]').forEach((e) => { e.hidden = isPdf; });
  $$('[data-pdf]').forEach((e) => { e.hidden = !isPdf; });
  try {
    if (isPdf) {
      const { PdfReader } = await import('./pdfreader.js');
      app.reader = new PdfReader(app);
      await app.reader.open(meta, await db.getFile(id), meta.pos);
    } else {
      app.reader = new FlowReader(app);
      app.content = await db.getContent(id);
      await new Promise((r) => requestAnimationFrame(r));
      await app.reader.open(meta, app.content, meta.pos);
    }
    $('#runHead').textContent = meta.title;
    meta.lastOpened = Date.now();
    await db.putBook(meta);
    wakeLock();
  } catch (e) {
    console.error(e);
    app.toast('Ошибка открытия: ' + (e.message || e), 5000);
    closeReader();
  } finally {
    $('#loading').hidden = true;
  }
}

function closeReader() {
  savePosNow();
  if (app.reader) app.reader.destroy();
  app.reader = null; app.content = null; currentMeta = null;
  releaseWake();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  showView('library');
  renderLibrary();
}

function showView(v) {
  $$('.view').forEach((e) => e.classList.toggle('active', e.id === v));
}

// ---------- Сохранение позиции ----------
let posTimer = null;
function schedulePosSave() { clearTimeout(posTimer); posTimer = setTimeout(savePosNow, 300); }
function savePosNow() {
  clearTimeout(posTimer);
  if (!app.reader || !currentMeta) return;
  try {
    const pos = app.reader.position_();
    currentMeta.pos = pos;
    currentMeta.progress = pos.percent;
    currentMeta.lastOpened = Date.now();
    db.putBook(currentMeta);
  } catch (e) { console.warn(e); }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePosNow();
  else if (app.reader) wakeLock();
});
window.addEventListener('pagehide', savePosNow);

// ---------- Интерфейс читалки ----------
let lastInfo = null;
function updateReaderUi(info) {
  lastInfo = info;
  const pct = Math.round(info.percent * 1000) / 10;
  if (info.pdf) {
    $('#chapterLine').textContent = `Страница ${info.page + 1} из ${info.pages}`;
    $('#progressLabel').textContent = `Прочитано ${pct.toFixed(pct < 10 ? 1 : 0)}%`;
  } else {
    $('#footLeft').textContent = info.chTitle || '';
    $('#footRight').textContent = info.paged ? `${info.page + 1} / ${info.pages} · ${Math.floor(info.percent * 100)}%` : `${Math.floor(info.percent * 100)}%`;
    $('#chapterLine').textContent = info.chTitle || '';
    const left = info.pages - info.page - 1;
    $('#progressLabel').textContent = info.paged
      ? `Стр. ${info.page + 1} из ${info.pages} в главе${left > 0 ? ` · осталось ${left}` : ''} · прочитано ${pct.toFixed(pct < 10 ? 1 : 0)}%`
      : `Глава ${info.ch + 1} из ${info.chapters} · прочитано ${pct.toFixed(pct < 10 ? 1 : 0)}%`;
  }
  if (!sliderDrag) $('#progress').value = Math.round(info.percent * 1000);
  updateBookmarkBtn();
}

let sliderDrag = false;
$('#progress').addEventListener('input', (e) => {
  sliderDrag = true;
  const p = e.target.value / 1000;
  if (app.reader) $('#chapterLine').textContent = '→ ' + app.reader.chapterAt(p) + ` (${Math.round(p * 100)}%)`;
});
$('#progress').addEventListener('change', async (e) => {
  sliderDrag = false;
  if (app.reader) await app.reader.goPercent(Math.min(0.9995, e.target.value / 1000));
});
$('#prevChBtn').onclick = () => {
  const r = app.reader; if (!r) return;
  if (lastInfo?.pdf) return r.scrollToPage(r.page - 10, false);
  r.goTo({ ch: Math.max(0, r.ch - (r.page === 0 || !r.paged ? 1 : 0)), frac: 0 });
};
$('#nextChBtn').onclick = () => {
  const r = app.reader; if (!r) return;
  if (lastInfo?.pdf) return r.scrollToPage(r.page + 10, false);
  if (r.ch < r.c.chapters.length - 1) r.goTo({ ch: r.ch + 1, frac: 0 });
};

const toggleUi = (on) => $('#reader').classList.toggle('ui', on);
$('#backBtn').onclick = () => history.back();

// Нажатия и свайпы
function bindTaps(el) {
  let sx = 0, sy = 0, st = 0, down = false;
  el.addEventListener('pointerdown', (e) => { if (e.button && e.button !== 0) return; down = true; sx = e.clientX; sy = e.clientY; st = Date.now(); });
  el.addEventListener('pointercancel', () => { down = false; });
  el.addEventListener('pointerup', (e) => {
    if (!down) return;
    down = false;
    const dx = e.clientX - sx, dy = e.clientY - sy, dt = Date.now() - st;
    const r = app.reader; if (!r) return;
    const sel = window.getSelection && String(window.getSelection());
    if (sel && sel.trim()) return;
    const paged = lastInfo?.paged;
    if (paged && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 900) {
      hideNote();
      if ($('#reader').classList.contains('ui')) toggleUi(false);
      return dx < 0 ? r.next() : r.prev();
    }
    if (Math.abs(dx) > 12 || Math.abs(dy) > 12 || dt > 700) return;
    const a = e.target.closest && e.target.closest('a[href]');
    if (a) return handleLink(a, e);
    if (e.target.closest && e.target.closest('[data-next]')) return r.next();
    if (!$('#notePop').hidden) return hideNote();
    if ($('#reader').classList.contains('ui')) return toggleUi(false);
    const x = e.clientX / window.innerWidth;
    if (x < 0.3) return settings.tapForward ? r.next() : r.prev();
    if (x > 0.7) return r.next();
    toggleUi(true);
  });
  el.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (a && a.getAttribute('href').startsWith('#')) e.preventDefault();
  });
}
bindTaps($('#pages'));
bindTaps($('#pdfview'));

// Сноски и внутренние ссылки
let noteTarget = null;
function handleLink(a, e) {
  const href = a.getAttribute('href');
  if (!href.startsWith('#')) return; // внешняя ссылка откроется сама
  e.preventDefault && e.preventDefault();
  const id = href.slice(1);
  const r = app.reader;
  const ch = r.c.idMap[id];
  if (ch == null) return;
  const text = a.textContent.trim();
  const looksNote = a.hasAttribute('data-note') || r.isNoteChapter(ch) || /^[[(]?\*{0,3}\d{0,4}[\])]?$/.test(text) || text.length <= 3;
  const note = looksNote ? r.noteHtml(id) : null;
  if (note && note.html.replace(/<[^>]+>/g, '').trim()) {
    noteTarget = { ch, anchor: id };
    $('#noteBody').innerHTML = note.html;
    $('#notePop').hidden = false;
  } else r.goTo({ ch, anchor: id });
}
function hideNote() { $('#notePop').hidden = true; }
$('#noteGo').onclick = () => { hideNote(); if (noteTarget) app.reader.goTo(noteTarget); };

// Клавиатура и колесо мыши
document.addEventListener('keydown', (e) => {
  if (!app.reader || e.target.matches('input')) return;
  if (['ArrowRight', 'PageDown', ' '].includes(e.key) || (e.key === 'ArrowDown' && lastInfo?.paged)) { e.preventDefault(); app.reader.next(); }
  else if (['ArrowLeft', 'PageUp'].includes(e.key) || (e.key === 'ArrowUp' && lastInfo?.paged)) { e.preventDefault(); app.reader.prev(); }
  else if (e.key === 'Escape') { if (openSheetEl) history.back(); else toggleUi(false); }
});
let wheelLock = 0;
$('#pages').addEventListener('wheel', (e) => {
  if (!lastInfo?.paged) return;
  e.preventDefault();
  if (Date.now() < wheelLock || Math.abs(e.deltaY) + Math.abs(e.deltaX) < 8) return;
  wheelLock = Date.now() + 350;
  (e.deltaY + e.deltaX > 0) ? app.reader.next() : app.reader.prev();
}, { passive: false });

// Поворот экрана / изменение размера
let rz;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => app.reader && app.reader.relayout(), 250); });

// ---------- Листы (панели) с поддержкой кнопки «Назад» на Android ----------
let openSheetEl = null;
let ignorePop = 0;
function openSheet(sel) {
  const had = !!openSheetEl;
  if (had) openSheetEl.classList.remove('open');
  openSheetEl = $(sel);
  openSheetEl.classList.add('open');
  $('#scrim').classList.add('on');
  if (!had) history.pushState({ sheet: 1 }, '');
}
// silent=true — закрыть и убрать запись из истории; false — только закрыть (запись переиспользуется)
function closeSheets(silent) {
  if (!openSheetEl) return;
  openSheetEl.classList.remove('open');
  $('#scrim').classList.remove('on');
  openSheetEl = null;
  if (silent) { ignorePop++; history.back(); }
}
$('#scrim').onclick = () => history.back();
$$('[data-close]').forEach((b) => { b.onclick = () => history.back(); });
window.addEventListener('popstate', () => {
  if (ignorePop > 0) { ignorePop--; return; }
  if (openSheetEl) { closeSheets(false); return; }
  if ($('#reader').classList.contains('active')) closeReader();
});

// ---------- Оглавление и закладки ----------
$('#tocBtn').onclick = async () => {
  const r = app.reader;
  if (!r) return;
  let toc;
  if (lastInfo?.pdf) {
    toc = r._toc || (r._toc = await r.toc());
    if (!toc.length) { toc = []; for (let i = 0; i < r.n; i += Math.max(1, Math.round(r.n / 50))) toc.push({ title: `Страница ${i + 1}`, ch: i, page: i, depth: 0 }); }
  } else toc = r.c.toc;
  const cur = lastInfo?.ch ?? 0;
  let curIdx = 0;
  toc.forEach((t, i) => { if (t.ch <= cur) curIdx = i; });
  $('#tocList').innerHTML = toc.map((t, i) => `<li class="d${Math.min(t.depth || 0, 3)}${i === curIdx ? ' cur' : ''}"><button data-i="${i}">${esc(t.title)}</button></li>`).join('');
  $('#tocList').onclick = (e) => {
    const b = e.target.closest('[data-i]'); if (!b) return;
    const t = toc[+b.dataset.i];
    history.back();
    toggleUi(false);
    r.goTo(lastInfo?.pdf ? { page: t.page } : { ch: t.ch, anchor: t.anchor });
  };
  switchTab('toc');
  openSheet('#tocPanel');
  setTimeout(() => $('#tocList .cur')?.scrollIntoView({ block: 'center' }), 260);
};
$$('#tocPanel .tab').forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });
function switchTab(tab) {
  $$('#tocPanel .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('#tocList').hidden = tab !== 'toc';
  $('#marksList').hidden = tab !== 'marks';
  if (tab === 'marks') renderMarks();
}
function renderMarks() {
  const marks = currentMeta?.bookmarks || [];
  if (!marks.length) { $('#marksList').innerHTML = '<li class="muted">Закладок пока нет. Нажмите значок закладки вверху экрана, чтобы отметить страницу.</li>'; return; }
  $('#marksList').innerHTML = marks.map((m, i) => `<li><button data-i="${i}"><div class="mk-t">${esc(m.text || m.title)}</div><div class="mk-s">${esc(m.title)} · ${Math.round(m.percent * 100)}% · ${new Date(m.at).toLocaleDateString('ru-RU')}</div></button><button class="del" data-del="${i}" aria-label="Удалить"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></li>`).join('');
  $('#marksList').onclick = (e) => {
    const d = e.target.closest('[data-del]');
    if (d) { currentMeta.bookmarks.splice(+d.dataset.del, 1); db.putBook(currentMeta); renderMarks(); updateBookmarkBtn(); return; }
    const b = e.target.closest('[data-i]'); if (!b) return;
    const m = marks[+b.dataset.i];
    history.back(); toggleUi(false);
    app.reader.goTo(m.page != null && lastInfo?.pdf ? { page: m.page } : { ch: m.ch, off: m.off });
  };
}
function markOnPage() {
  const r = app.reader; if (!r || !currentMeta) return -1;
  const marks = currentMeta.bookmarks || [];
  if (lastInfo?.pdf) return marks.findIndex((m) => m.page === r.page);
  if (!r.paged) return -1;
  return marks.findIndex((m) => m.ch === r.ch && r.pageOfOffset(m.off) === r.page);
}
function updateBookmarkBtn() { $('#bookmarkBtn').classList.toggle('on', markOnPage() >= 0); }
$('#bookmarkBtn').onclick = () => {
  const r = app.reader; if (!r) return;
  currentMeta.bookmarks = currentMeta.bookmarks || [];
  const i = markOnPage();
  if (i >= 0) { currentMeta.bookmarks.splice(i, 1); app.toast('Закладка удалена'); }
  else {
    const p = r.position_();
    const m = lastInfo?.pdf
      ? { page: r.page, title: `Страница ${r.page + 1}`, text: '', percent: p.percent, at: Date.now() }
      : { ch: r.ch, off: p.off, title: lastInfo.chTitle, text: r.textAt(p.off), percent: p.percent, at: Date.now() };
    currentMeta.bookmarks.push(m);
    currentMeta.bookmarks.sort((a, b) => a.percent - b.percent);
    app.toast('Закладка добавлена');
  }
  db.putBook(currentMeta);
  updateBookmarkBtn();
};

// ---------- Поиск ----------
$('#searchBtn').onclick = () => { openSheet('#searchPanel'); setTimeout(() => $('#searchInput').focus(), 250); };
let searchSeq = 0;
$('#searchInput').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  if (q.length < 2 || !app.reader) return;
  e.target.blur();
  const seq = ++searchSeq;
  $('#searchStatus').textContent = 'Ищу…';
  $('#searchResults').innerHTML = '';
  const show = (res, done, total) => {
    if (seq !== searchSeq) return;
    $('#searchStatus').textContent = (total ? `Просмотрено ${done} из ${total} стр. · ` : '') + `Найдено: ${res.length}${res.length >= 300 ? '+' : ''}`;
    $('#searchResults').innerHTML = res.map((x, i) => `<li><button data-i="${i}"><div class="sr-ch">${esc(x.chTitle)}</div>${esc(x.before)}<mark>${esc(x.match)}</mark>${esc(x.after)}</button></li>`).join('');
    $('#searchResults').onclick = (ev) => {
      const b = ev.target.closest('[data-i]'); if (!b) return;
      const x = res[+b.dataset.i];
      history.back(); toggleUi(false);
      app.reader.goTo(lastInfo?.pdf ? { page: x.page } : { ch: x.ch, off: x.off, highlight: x.len });
    };
  };
  const res = await app.reader.search(q, show);
  show(res);
  if (!res.length && seq === searchSeq) $('#searchStatus').textContent = 'Ничего не найдено';
});

// ---------- Настройки ----------
function syncSettingsUi() {
  $('#fontSizeVal').textContent = settings.fontSize;
  $('#zoomVal').textContent = Math.round(settings.pdfZoom * 100) + '%';
  $$('#fonts button').forEach((b) => b.classList.toggle('on', b.dataset.font === settings.font));
  $$('#lineHeights button').forEach((b) => b.classList.toggle('on', +b.dataset.lh === +settings.lineHeight));
  $$('#margins button').forEach((b) => b.classList.toggle('on', +b.dataset.m === +settings.margin));
  $$('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === settings.mode));
  ['justify', 'hyphens', 'indent', 'animate', 'tapForward', 'keepAwake'].forEach((k) => { $('#' + k).checked = !!settings[k]; });
  $('#brightness').value = settings.brightness;
  $('#warmth').value = settings.warmth;
  applyTheme();
}
let relayoutT;
function changed(relayout = true) {
  saveSettings();
  syncSettingsUi();
  if (relayout && app.reader) { clearTimeout(relayoutT); relayoutT = setTimeout(() => app.reader.relayout(), 120); }
}
$('#settingsBtn').onclick = () => { syncSettingsUi(); toggleUi(false); openSheet('#settingsPanel'); };
$('#themeQuickBtn').addEventListener('click', () => toggleUi(false));
$('#themeQuickBtn').onclick = () => { syncSettingsUi(); openSheet('#themeSheet'); };
$('#libSettingsBtn').onclick = () => { syncSettingsUi(); openSheet('#themeSheet'); };
$('#fontMinus').onclick = () => { settings.fontSize = Math.max(12, settings.fontSize - 1); changed(); };
$('#fontPlus').onclick = () => { settings.fontSize = Math.min(44, settings.fontSize + 1); changed(); };
$('#zoomMinus').onclick = () => { settings.pdfZoom = Math.max(0.5, Math.round((settings.pdfZoom - 0.25) * 100) / 100); changed(); };
$('#zoomPlus').onclick = () => { settings.pdfZoom = Math.min(4, Math.round((settings.pdfZoom + 0.25) * 100) / 100); changed(); };
$$('.themes button').forEach((b) => { b.onclick = () => { settings.theme = b.dataset.theme; changed(false); }; });
$$('#fonts button').forEach((b) => { b.onclick = () => { settings.font = b.dataset.font; changed(); }; });
$$('#lineHeights button').forEach((b) => { b.onclick = () => { settings.lineHeight = +b.dataset.lh; changed(); }; });
$$('#margins button').forEach((b) => { b.onclick = () => { settings.margin = +b.dataset.m; changed(); }; });
$$('#modes button').forEach((b) => { b.onclick = () => { settings.mode = b.dataset.mode; changed(); }; });
['justify', 'hyphens', 'indent'].forEach((k) => { $('#' + k).onchange = (e) => { settings[k] = e.target.checked; changed(); }; });
['animate', 'tapForward'].forEach((k) => { $('#' + k).onchange = (e) => { settings[k] = e.target.checked; changed(false); }; });
$('#keepAwake').onchange = (e) => { settings.keepAwake = e.target.checked; changed(false); settings.keepAwake ? wakeLock() : releaseWake(); };
$('#brightness').oninput = (e) => { settings.brightness = +e.target.value; changed(false); };
$('#warmth').oninput = (e) => { settings.warmth = +e.target.value; changed(false); };

$('#fullBtn').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => app.toast('Полноэкранный режим недоступен'));
  else app.toast('Добавьте приложение на главный экран — оно откроется на весь экран');
  toggleUi(false);
};

// ---------- Экран не гаснет ----------
let wl = null;
async function wakeLock() {
  if (!settings.keepAwake || !('wakeLock' in navigator) || !app.reader) return;
  try { wl = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWake() { try { wl && wl.release(); } catch {} wl = null; }

// ---------- Файлы, переданные через «Поделиться» / «Открыть с помощью» ----------
async function importShared() {
  const url = new URL(location.href);
  if (url.searchParams.has('shared') && 'caches' in window) {
    history.replaceState(null, '', url.pathname);
    try {
      const cache = await caches.open('share-inbox');
      const reqs = await cache.keys();
      const files = [];
      for (const r of reqs) {
        const res = await cache.match(r);
        const name = decodeURIComponent(res.headers.get('x-name') || 'book');
        files.push(new File([await res.blob()], name));
        await cache.delete(r);
      }
      if (files.length) addFiles(files);
    } catch (e) { console.error(e); }
  }
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (p) => {
      if (!p.files?.length) return;
      const files = [];
      for (const h of p.files) files.push(await h.getFile());
      addFiles(files);
    });
  }
}

// ---------- Запуск ----------
if (history.state) history.replaceState(null, '');
syncSettingsUi();
renderLibrary();
importShared();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
