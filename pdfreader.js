// Читалка PDF на базе pdf.js (библиотека лежит в репозитории, работает без интернета)
const BASE = new URL('./', import.meta.url).href;
let libP = null;
function lib() {
  if (!libP) {
    libP = import('./pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
      return m;
    });
  }
  return libP;
}

export async function loadPdf(data) {
  const pdfjs = await lib();
  const task = pdfjs.getDocument({
    data, cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/cmaps/', cMapPacked: true, standardFontDataUrl: BASE, wasmUrl: BASE, isEvalSupported: false,
  });
  const doc = await task.promise;
  doc.__task = task;
  return doc;
}

function closeDoc(doc) {
  try { (doc.destroy ? doc.destroy() : doc.__task.destroy()); } catch { try { doc.__task.destroy(); } catch {} }
}

async function renderTo(page, canvas, scale) {
  const vp = page.getViewport({ scale });
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
}

export async function pdfMeta(u8) {
  const doc = await loadPdf(u8.slice());
  let info = {};
  try { info = (await doc.getMetadata()).info || {}; } catch {}
  let cover = null;
  try {
    const p = await doc.getPage(1);
    const vp = p.getViewport({ scale: 1 });
    const c = document.createElement('canvas');
    await renderTo(p, c, 320 / vp.width);
    cover = c.toDataURL('image/jpeg', 0.8);
  } catch {}
  const pages = doc.numPages;
  closeDoc(doc);
  return { title: info.Title || '', author: info.Author || '', cover, pages };
}

export class PdfReader {
  constructor(app) {
    this.app = app;
    this.view = document.getElementById('pdfview');
    this.page = 0;
    this.rendered = new Map();
    this._onScroll = () => { if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this.emit(); }); };
  }
  get zoom() { return this.app.settings.pdfZoom || 1; }

  async open(meta, blob, pos) {
    const data = new Uint8Array(await blob.arrayBuffer());
    this.doc = await loadPdf(data);
    this.n = this.doc.numPages;
    const p1 = await this.doc.getPage(1);
    const vp = p1.getViewport({ scale: 1 });
    this.aspect = new Array(this.n).fill(vp.height / vp.width);
    this.view.innerHTML = '';
    this.divs = [];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < this.n; i++) {
      const d = document.createElement('div');
      d.className = 'pdfpage';
      d.dataset.i = i;
      d.innerHTML = `<div class="pn">${i + 1}</div>`;
      frag.appendChild(d);
      this.divs.push(d);
    }
    this.view.appendChild(frag);
    this.foot = document.createElement('div');
    this.foot.className = 'pdf-foot';
    this.view.appendChild(this.foot);
    this.sizeAll();
    this.io = new IntersectionObserver((ents) => {
      for (const e of ents) {
        const i = +e.target.dataset.i;
        if (e.isIntersecting) this.renderPage(i); else this.release(i);
      }
    }, { root: this.view, rootMargin: '120% 0px' });
    this.divs.forEach((d) => this.io.observe(d));
    this.view.addEventListener('scroll', this._onScroll, { passive: true });
    this.restore(pos || {});
  }

  baseWidth() { return Math.min(this.view.clientWidth - 12, 980); }

  sizeAll() {
    const w = Math.round(this.baseWidth() * this.zoom);
    this.divs.forEach((d, i) => { d.style.width = w + 'px'; d.style.height = Math.round(w * this.aspect[i]) + 'px'; });
  }

  async renderPage(i) {
    if (this.rendered.has(i)) return;
    this.rendered.set(i, null);
    try {
      const page = await this.doc.getPage(i + 1);
      const vp1 = page.getViewport({ scale: 1 });
      const asp = vp1.height / vp1.width;
      if (Math.abs(asp - this.aspect[i]) > 0.01) {
        const before = this.view.scrollTop;
        const top = this.divs[i].offsetTop;
        const oldH = this.divs[i].offsetHeight;
        this.aspect[i] = asp;
        const w = Math.round(this.baseWidth() * this.zoom);
        this.divs[i].style.height = Math.round(w * asp) + 'px';
        if (top < before) this.view.scrollTop = before + (this.divs[i].offsetHeight - oldH);
      }
      if (!this.rendered.has(i)) return;
      const c = document.createElement('canvas');
      const cssW = this.divs[i].clientWidth;
      const scale = (cssW * Math.min(window.devicePixelRatio || 1, 2.5)) / vp1.width;
      await renderTo(page, c, scale);
      if (!this.rendered.has(i)) return;
      this.divs[i].innerHTML = '';
      this.divs[i].appendChild(c);
      this.rendered.set(i, c);
    } catch (e) {
      this.rendered.delete(i);
    }
  }

  release(i) {
    if (!this.rendered.has(i)) return;
    const c = this.rendered.get(i);
    this.rendered.delete(i);
    if (c) { c.width = 0; c.height = 0; }
    this.divs[i].innerHTML = `<div class="pn">${i + 1}</div>`;
  }

  rerenderAll() {
    for (const i of [...this.rendered.keys()]) this.release(i);
    this.io.disconnect();
    this.divs.forEach((d) => this.io.observe(d));
  }

  currentPage() {
    const y = this.view.scrollTop + this.view.clientHeight * 0.3;
    let lo = 0, hi = this.n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.divs[m].offsetTop <= y) lo = m; else hi = m - 1; }
    return lo;
  }

  emit() {
    this.page = this.currentPage();
    this.foot.textContent = `${this.page + 1} / ${this.n}`;
    this.app.onReaderMove(this.info());
  }

  info() { return { page: this.page, pages: this.n, ch: this.page, percent: this.n ? (this.page + 1) / this.n : 0, chTitle: `Страница ${this.page + 1}`, pdf: true }; }

  position_() {
    const p = this.currentPage();
    const d = this.divs[p];
    return { page: p, frac: (this.view.scrollTop - d.offsetTop) / Math.max(1, d.offsetHeight), percent: (p + 1) / this.n };
  }

  restore(pos) {
    const p = Math.max(0, Math.min(this.n - 1, pos.page || 0));
    const d = this.divs[p];
    this.view.scrollTop = d.offsetTop + (pos.frac || 0) * d.offsetHeight - (pos.frac ? 0 : 8);
    this.emit();
  }

  relayout() {
    if (!this.doc) return;
    const pos = this.position_();
    this.sizeAll();
    this.rerenderAll();
    this.restore(pos);
  }

  scrollToPage(p, smooth) {
    p = Math.max(0, Math.min(this.n - 1, p));
    this.view.scrollTo({ top: this.divs[p].offsetTop - 8, behavior: smooth && this.app.settings.animate ? 'smooth' : 'auto' });
    setTimeout(() => this.emit(), smooth ? 400 : 0);
  }

  next() {
    const p = this.currentPage(), d = this.divs[p];
    const bottom = d.offsetTop + d.offsetHeight;
    if (bottom > this.view.scrollTop + this.view.clientHeight + 20) this.view.scrollBy({ top: this.view.clientHeight * 0.9, behavior: this.app.settings.animate ? 'smooth' : 'auto' });
    else if (p < this.n - 1) this.scrollToPage(p + 1, true);
    else this.app.toast('Это последняя страница');
  }

  prev() {
    const p = this.currentPage(), d = this.divs[p];
    if (this.view.scrollTop > d.offsetTop + 10) this.view.scrollBy({ top: -this.view.clientHeight * 0.9, behavior: this.app.settings.animate ? 'smooth' : 'auto' });
    else if (p > 0) this.scrollToPage(p - 1, true);
  }

  goPercent(x) { this.scrollToPage(Math.min(this.n - 1, Math.floor(x * this.n)), false); }
  chapterAt(x) { return `Страница ${Math.min(this.n, Math.floor(x * this.n) + 1)}`; }
  goTo(t) { this.scrollToPage(t.page ?? t.ch ?? 0, false); }

  async toc() {
    let outline = null;
    try { outline = await this.doc.getOutline(); } catch {}
    const out = [];
    const walk = async (items, depth) => {
      for (const it of items || []) {
        let page = null;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
          if (Array.isArray(dest)) page = typeof dest[0] === 'number' ? dest[0] : await this.doc.getPageIndex(dest[0]);
        } catch {}
        if (page != null) out.push({ title: it.title, ch: page, page, depth });
        if (depth < 3) await walk(it.items, depth + 1);
      }
    };
    await walk(outline, 0);
    return out;
  }

  async search(q, onProgress) {
    this.texts = this.texts || [];
    const res = [];
    const ql = q.toLowerCase();
    for (let i = 0; i < this.n && res.length < 300; i++) {
      if (this.texts[i] == null) {
        try { const tc = await (await this.doc.getPage(i + 1)).getTextContent(); this.texts[i] = tc.items.map((x) => x.str + (x.hasEOL ? ' ' : '')).join(''); } catch { this.texts[i] = ''; }
      }
      const t = this.texts[i], tl = t.toLowerCase();
      let k = tl.indexOf(ql);
      while (k >= 0 && res.length < 300) {
        const a = Math.max(0, k - 40);
        res.push({ page: i, ch: i, before: (a ? '…' : '') + t.slice(a, k), match: t.slice(k, k + q.length), after: t.slice(k + q.length, k + q.length + 60) + '…', chTitle: `Страница ${i + 1}` });
        k = tl.indexOf(ql, k + q.length);
      }
      if (i % 10 === 9) onProgress && onProgress(res, i + 1, this.n);
    }
    return res;
  }

  destroy() {
    this.view.removeEventListener('scroll', this._onScroll);
    if (this.io) this.io.disconnect();
    for (const i of [...this.rendered.keys()]) this.release(i);
    this.view.innerHTML = '';
    if (this.doc) closeDoc(this.doc);
  }
}
