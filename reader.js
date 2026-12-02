// Читалка текстовых книг: постраничное листание (CSS-колонки) или прокрутка
export class FlowReader {
  constructor(app) {
    this.app = app;
    this.pagesEl = document.getElementById('pages');
    this.wrap = document.getElementById('pageWrap');
    this.flow = document.getElementById('flow');
    this.ch = 0; this.page = 0; this.pages = 1; this.step = 1;
    this.nodes = [];
    this._onScroll = () => { if (!this.paged && !this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this.emit(); }); };
    this.wrap.addEventListener('scroll', this._onScroll, { passive: true });
  }

  get s() { return this.app.settings; }
  // режим, в котором глава сейчас свёрстана (может отличаться от настроек до перерисовки)
  get paged() { return this._paged ?? this.s.mode !== 'scroll'; }

  destroy() {
    this.wrap.removeEventListener('scroll', this._onScroll);
    this.flow.innerHTML = '';
    this.flow.style.transform = '';
    if (window.CSS && CSS.highlights) CSS.highlights.delete('search');
  }

  async open(meta, content, pos) {
    this.meta = meta;
    this.c = content;
    this.prefix = [0];
    for (const l of content.lens) this.prefix.push(this.prefix[this.prefix.length - 1] + l);
    this.total = this.prefix[this.prefix.length - 1] || 1;
    this.flow.lang = (content.lang || 'ru').slice(0, 2);
    this.applyStyle();
    pos = pos || {};
    await this.render(pos.ch || 0, pos);
  }

  applyStyle() {
    const s = this.s;
    const fonts = { serif: "Georgia, 'Times New Roman', 'PT Serif', serif", sans: "system-ui, -apple-system, Roboto, 'Segoe UI', Arial, sans-serif", verdana: 'Verdana, Tahoma, Geneva, sans-serif', mono: 'ui-monospace, Menlo, Consolas, monospace' };
    const r = document.documentElement.style;
    r.setProperty('--fs', s.fontSize + 'px');
    r.setProperty('--lh', s.lineHeight);
    r.setProperty('--m', s.margin + 'px');
    r.setProperty('--font-read', fonts[s.font] || fonts.serif);
    r.setProperty('--align', s.justify ? 'justify' : 'left');
    r.setProperty('--hy', s.hyphens ? 'auto' : 'manual');
    r.setProperty('--ind', s.indent ? '1.5em' : '0');
    this.flow.classList.toggle('no-indent', !s.indent);
    this.pagesEl.classList.toggle('scroll', s.mode === 'scroll');
    this.flow.classList.toggle('comic', !!this.c?.comic);
  }

  async relayout() {
    if (!this.c) return;
    const off = this.currentOffset();
    this.applyStyle();
    // режим мог смениться — перерисуем главу (кнопка «следующая глава» есть только в прокрутке)
    await this.render(this.ch, { off });
  }

  async render(ch, target = {}) {
    const n = this.c.chapters.length;
    ch = Math.max(0, Math.min(n - 1, ch | 0));
    this.ch = ch;
    this._paged = this.s.mode !== 'scroll';
    this.flow.classList.remove('anim');
    this.flow.style.transform = '';
    let html = this.c.chapters[ch].html + '<div class="__end" style="height:0;font-size:0;line-height:0;margin:0;padding:0"></div>';
    if (!this.paged && ch < n - 1) html += '<button class="next-chapter" data-next>Следующая глава →</button>';
    this.flow.innerHTML = html;
    const imgs = [...this.flow.querySelectorAll('img')];
    if (imgs.length) {
      await Promise.race([
        Promise.all(imgs.map((i) => (i.decode ? i.decode().catch(() => {}) : null))),
        new Promise((r) => setTimeout(r, 2500)),
      ]);
    }
    this.collectNodes();
    this.layout();
    this.position(target);
    if (target.highlight) this.highlight(target.off, target.highlight);
  }

  collectNodes() {
    const w = document.createTreeWalker(this.flow, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let off = 0, n;
    const stop = this.flow.querySelector('.__end');
    while ((n = w.nextNode())) {
      if (stop && (stop.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      const len = n.nodeValue.length;
      if (n.nodeValue.trim()) nodes.push({ n, start: off, len });
      off += len;
    }
    this.nodes = nodes;
    this.textLen = off;
  }

  layout() {
    if (this.paged) {
      this.wrap.scrollTop = 0;
      const m = this.s.margin;
      const vw = this.pagesEl.clientWidth;
      // На широком экране — разворот из двух страниц, иначе строка не длиннее ~760px
      const spread = vw - 2 * m >= 980 && !this.c?.comic;
      const target = spread ? 1400 : 760;
      const side = Math.max(m, Math.round((vw - target) / 2));
      this.wrap.style.left = side + 'px';
      this.wrap.style.right = side + 'px';
      const w = this.wrap.clientWidth;
      const gap = spread ? Math.max(48, m * 2) : m * 2;
      const colW = spread ? (w - gap) / 2 : w;
      this.perPage = spread ? 2 : 1;
      this.colStep = colW + gap;
      this.step = w + gap;
      this.flow.style.width = w + 'px';
      this.flow.style.columns = `${colW}px auto`;
      this.flow.style.columnGap = gap + 'px';
      this.flow.style.transform = 'none';
      const end = this.flow.querySelector('.__end');
      this.pages = Math.max(1, end ? this.colOf(end.getBoundingClientRect()) + 1 : Math.ceil((this.flow.scrollWidth - 2) / this.step));
    } else {
      this.wrap.style.left = '';
      this.wrap.style.right = '';
      this.flow.style.width = '';
      this.flow.style.columns = '';
      this.flow.style.columnGap = '';
      this.flow.style.transform = '';
      this.pages = 1;
    }
  }

  colOf(rect) {
    const fl = this.flow.getBoundingClientRect().left;
    return Math.floor(Math.floor((rect.left - fl + 2) / this.colStep) / this.perPage);
  }

  rectOfOffset(off) {
    if (!this.nodes.length) return null;
    let lo = 0, hi = this.nodes.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.nodes[mid].start <= off) lo = mid; else hi = mid - 1; }
    for (let i = lo; i < this.nodes.length; i++) {
      const nd = this.nodes[i];
      const k = Math.max(0, Math.min(nd.len - 1, off - nd.start));
      const r = document.createRange();
      r.setStart(nd.n, k); r.setEnd(nd.n, Math.min(nd.len, k + 1));
      const rc = r.getClientRects()[0];
      if (rc && (rc.width || rc.height)) return rc;
      off = nd.start + nd.len;
    }
    return null;
  }

  pageOfOffset(off) {
    const r = this.rectOfOffset(off);
    return r ? Math.max(0, Math.min(this.pages - 1, this.colOf(r))) : 0;
  }

  // Смещение первого видимого символа — по нему точно восстанавливается место даже после смены шрифта
  currentOffset() {
    if (!this.nodes.length) return 0;
    let after;
    if (this.paged) {
      const page = this.page;
      after = (rc) => this.colOf(rc) >= page;
    } else {
      const top = this.wrap.getBoundingClientRect().top + 2;
      after = (rc) => rc.top >= top - 3;
    }
    const lastRect = (nd) => { const r = document.createRange(); r.selectNodeContents(nd.n); const rs = r.getClientRects(); return rs[rs.length - 1]; };
    let lo = 0, hi = this.nodes.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rc = lastRect(this.nodes[mid]);
      if (rc && after(rc)) { found = mid; hi = mid - 1; } else lo = mid + 1;
    }
    if (found < 0) return this.nodes[this.nodes.length - 1].start;
    const nd = this.nodes[found];
    let a = 0, b = nd.len - 1, res = nd.len - 1;
    const r = document.createRange();
    while (a <= b) {
      const m = (a + b) >> 1;
      r.setStart(nd.n, m); r.setEnd(nd.n, m + 1);
      const rc = r.getClientRects()[0];
      if (!rc || after(rc)) { res = m; b = m - 1; } else a = m + 1;
    }
    return nd.start + res;
  }

  position(t) {
    if (this.paged) {
      let p = 0;
      if (t.anchor) {
        const el = this.flow.querySelector('#' + CSS.escape(t.anchor));
        if (el) p = this.colOf(el.getBoundingClientRect());
      } else if (t.off != null) p = this.pageOfOffset(t.off);
      else if (t.last) p = this.pages - 1;
      else if (t.frac != null) p = Math.round(t.frac * this.pages);
      this.setPage(p, false);
    } else {
      let y = 0;
      const ft = this.flow.getBoundingClientRect().top;
      if (t.anchor) {
        const el = this.flow.querySelector('#' + CSS.escape(t.anchor));
        if (el) y = el.getBoundingClientRect().top - ft;
      } else if (t.off != null) { const r = this.rectOfOffset(t.off); if (r) y = r.top - ft; }
      else if (t.last) y = this.flow.scrollHeight;
      else if (t.frac != null) y = t.frac * this.flow.scrollHeight;
      this.wrap.scrollTop = Math.max(0, y - 4);
      this.emit();
    }
  }

  setPage(p, anim) {
    this.page = Math.max(0, Math.min(this.pages - 1, p | 0));
    this.flow.classList.toggle('anim', !!anim && this.s.animate);
    this.flow.style.transform = `translateX(${-this.page * this.step}px)`;
    this.emit();
  }

  emit() { this.app.onReaderMove(this.info()); }

  info() {
    let frac;
    if (this.paged) frac = (this.page + 1) / this.pages;
    else {
      const h = this.wrap.scrollHeight - this.wrap.clientHeight;
      frac = h > 0 ? this.wrap.scrollTop / h : 1;
    }
    const pct = Math.min(1, (this.prefix[this.ch] + frac * this.c.lens[this.ch]) / this.total);
    return { ch: this.ch, page: this.page, pages: this.pages, paged: this.paged, percent: pct, chTitle: this.c.chapters[this.ch].title, chapters: this.c.chapters.length };
  }

  position_() {
    const info = this.info();
    return { ch: this.ch, off: this.currentOffset(), frac: this.paged ? this.page / this.pages : (this.wrap.scrollTop / Math.max(1, this.flow.scrollHeight)), percent: info.percent };
  }

  async next() {
    if (this.paged) {
      if (this.page < this.pages - 1) return this.setPage(this.page + 1, true);
      if (this.ch < this.c.chapters.length - 1) return this.render(this.ch + 1, { frac: 0 });
      this.app.toast('Это конец книги');
    } else {
      const w = this.wrap;
      if (w.scrollTop + w.clientHeight < w.scrollHeight - 4) w.scrollBy({ top: w.clientHeight - parseFloat(getComputedStyle(this.flow).lineHeight) * 1.5, behavior: this.s.animate ? 'smooth' : 'auto' });
      else if (this.ch < this.c.chapters.length - 1) return this.render(this.ch + 1, { frac: 0 });
      else this.app.toast('Это конец книги');
    }
  }

  async prev() {
    if (this.paged) {
      if (this.page > 0) return this.setPage(this.page - 1, true);
      if (this.ch > 0) return this.render(this.ch - 1, { last: true });
    } else {
      const w = this.wrap;
      if (w.scrollTop > 2) w.scrollBy({ top: -(w.clientHeight - parseFloat(getComputedStyle(this.flow).lineHeight) * 1.5), behavior: this.s.animate ? 'smooth' : 'auto' });
      else if (this.ch > 0) return this.render(this.ch - 1, { last: true });
    }
  }

  goTo(t) { return this.render(t.ch ?? this.ch, t); }

  goPercent(p) {
    const target = p * this.total;
    let ch = 0;
    while (ch < this.c.lens.length - 1 && this.prefix[ch + 1] <= target) ch++;
    const frac = Math.max(0, Math.min(0.999, (target - this.prefix[ch]) / this.c.lens[ch]));
    if (ch === this.ch && this.paged) return this.setPage(Math.floor(frac * this.pages), false);
    return this.render(ch, { frac });
  }

  chapterAt(p) {
    const target = p * this.total;
    let ch = 0;
    while (ch < this.c.lens.length - 1 && this.prefix[ch + 1] <= target) ch++;
    return this.c.chapters[ch].title;
  }

  highlight(off, len) {
    if (!(window.CSS && CSS.highlights && window.Highlight)) return;
    try {
      const find = (o) => { for (const nd of this.nodes) if (o >= nd.start && o <= nd.start + nd.len) return [nd.n, o - nd.start]; return null; };
      const a = find(off), b = find(off + len);
      if (!a || !b) return;
      const r = new Range(); r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]);
      CSS.highlights.set('search', new Highlight(r));
      clearTimeout(this._hl);
      this._hl = setTimeout(() => CSS.highlights.delete('search'), 6000);
    } catch {}
  }

  textAt(off, n = 90) {
    const parts = [];
    let need = n;
    for (const nd of this.nodes) {
      if (nd.start + nd.len <= off) continue;
      const s = nd.n.nodeValue.slice(Math.max(0, off - nd.start));
      parts.push(s); need -= s.length;
      if (need <= 0) break;
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, n);
  }

  chapterText(i) {
    this._texts = this._texts || [];
    if (this._texts[i] == null) {
      const d = document.createElement('div');
      d.innerHTML = this.c.chapters[i].html;
      this._texts[i] = d.textContent;
    }
    return this._texts[i];
  }

  async search(q, onProgress) {
    const res = [];
    const ql = q.toLowerCase();
    for (let i = 0; i < this.c.chapters.length && res.length < 300; i++) {
      const t = this.chapterText(i);
      const tl = t.toLowerCase();
      let k = tl.indexOf(ql);
      while (k >= 0 && res.length < 300) {
        const a = Math.max(0, k - 40);
        res.push({ ch: i, off: k, len: q.length, before: (a > 0 ? '…' : '') + t.slice(a, k).replace(/\s+/g, ' '), match: t.slice(k, k + q.length), after: t.slice(k + q.length, k + q.length + 60).replace(/\s+/g, ' ') + '…', chTitle: this.c.chapters[i].title });
        k = tl.indexOf(ql, k + q.length);
      }
      if (i % 20 === 19) { onProgress && onProgress(res); await new Promise((r) => setTimeout(r)); }
    }
    return res;
  }

  isNoteChapter(ch) { return !!this.c.chapters[ch]?.notes; }

  noteHtml(id) {
    const ch = this.c.idMap[id];
    if (ch == null) return null;
    const d = document.createElement('div');
    d.innerHTML = this.c.chapters[ch].html;
    let el = d.querySelector('#' + CSS.escape(id));
    if (!el) return null;
    if (!el.textContent.trim() || el.tagName === 'A' || el.tagName === 'SPAN') el = el.closest('p,li,aside,section,div,dd,blockquote') || el.parentElement || el;
    if (!el.textContent.trim() && el.nextElementSibling) el = el.nextElementSibling;
    const c = el.cloneNode(true);
    c.querySelectorAll('img').forEach((i) => i.remove());
    const html = c.tagName === 'SECTION' || c.tagName === 'ASIDE' || c.tagName === 'DIV' ? c.innerHTML : c.outerHTML;
    return { ch, html, aside: el.tagName === 'ASIDE' || !!el.closest('[data-note]') };
  }
}
