// Разбор форматов книг в единый вид:
// { title, author, cover, lang, chapters:[{title, html}], toc:[{title, ch, anchor, depth}] }
import { openZip, isZip, decodeText, mimeFromName, toDataURL } from './zip.js';

export const SUPPORTED = ['epub', 'fb2', 'fb2.zip', 'pdf', 'txt', 'mobi', 'azw', 'azw3', 'prc', 'docx', 'html', 'htm', 'xhtml', 'rtf', 'cbz', 'md'];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const baseName = (n) => n.replace(/\.(fb2\.zip|[^.]+)$/i, '').replace(/[_]+/g, ' ').trim();

function parseXml(s) {
  let d = new DOMParser().parseFromString(s, 'application/xml');
  if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(s, 'text/html');
  return d;
}
function all(root, name) {
  if (!root) return [];
  let r = root.getElementsByTagNameNS ? [...root.getElementsByTagNameNS('*', name)] : [];
  if (!r.length) r = [...root.getElementsByTagName(name)];
  return r;
}
const first = (root, name) => all(root, name)[0] || null;
const lname = (el) => (el.localName || el.nodeName || '').toLowerCase().split(':').pop();
const kids = (el, name) => el ? [...el.children].filter((c) => !name || lname(c) === name) : [];
const txt = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
function attrEnd(el, suffix) {
  if (!el || !el.attributes) return null;
  for (const a of el.attributes) if (a.name.toLowerCase().endsWith(suffix)) return a.value;
  return null;
}

function resolvePath(base, rel) {
  if (!rel) return '';
  if (/^[a-z]+:/i.test(rel)) return rel;
  try { rel = decodeURIComponent(rel); } catch {}
  const parts = rel.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const p of rel.replace(/^\//, '').split('/')) {
    if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

// ---------- Очистка HTML (безопасность + единый стиль) ----------
const ALLOWED = new Set('p div span br hr h1 h2 h3 h4 h5 h6 em i strong b u s strike sub sup small big blockquote pre code ul ol li dl dt dd table thead tbody tfoot tr td th caption img a figure figcaption section article aside header footer cite q abbr del ins mark dfn kbd samp var tt'.split(' '));
const DROP = new Set('script style link meta iframe object embed form input button select textarea audio video canvas noscript head title template math'.split(' '));

function clean(srcRoot, o = {}) {
  const doc = document.implementation.createHTMLDocument('');
  const out = doc.createElement('div');
  const mkImg = (src, parent) => {
    const s = o.src ? o.src(src) : src;
    if (!s) return;
    const im = doc.createElement('img');
    im.setAttribute('src', s);
    im.setAttribute('alt', '');
    parent.appendChild(im);
  };
  const walk = (node, parent) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { parent.appendChild(doc.createTextNode(c.nodeValue)); continue; }
      if (c.nodeType !== 1) continue;
      let tag = lname(c);
      if (tag === 'pagebreak') { const hr = doc.createElement('hr'); hr.className = '__pb'; parent.appendChild(hr); continue; }
      if (DROP.has(tag)) continue;
      if (tag === 'svg') { const im = first(c, 'image'); if (im) mkImg(attrEnd(im, 'href'), parent); continue; }
      if (tag === 'image') { mkImg(attrEnd(c, 'href'), parent); continue; }
      if (tag === 'img') {
        const id = c.getAttribute('id');
        const rec = c.getAttribute('recindex');
        mkImg(rec ? 'recindex:' + rec : c.getAttribute('src'), parent);
        if (id && o.id && parent.lastChild) parent.lastChild.id = o.id(id);
        continue;
      }
      if (tag === 'font') tag = 'span';
      if (tag === 'center') tag = 'div';
      if (tag === 'nav' || tag === 'main' || tag === 'body' || tag === 'html') tag = 'div';
      if (!ALLOWED.has(tag)) { walk(c, parent); continue; }
      const el = doc.createElement(tag);
      for (const a of c.attributes) {
        const n = a.name.toLowerCase();
        if (n === 'id' || n === 'name' && tag === 'a') { if (o.id) el.id = o.id(a.value); else el.id = a.value; }
        else if (n === 'href' && tag === 'a') { const h = o.href ? o.href(a.value) : null; if (h) el.setAttribute('href', h); }
        else if (n === 'filepos' && tag === 'a') { el.setAttribute('href', '#fp' + parseInt(a.value, 10)); }
        else if (n === 'colspan' || n === 'rowspan' || n === 'alt') el.setAttribute(n, a.value);
        else if (n === 'epub:type' || n === 'type' || n === 'role') {
          if (/noteref|footnote|endnote|rearnote|note/.test(a.value)) el.setAttribute('data-note', a.value);
        } else if (n === 'class' && a.value.includes('__pb')) el.className = '__pb';
      }
      if (tag === 'a' && el.getAttribute('href') && /^https?:/.test(el.getAttribute('href'))) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener'); }
      walk(c, el);
      parent.appendChild(el);
    }
  };
  walk(srcRoot, out);
  return out;
}

// Разбиение одного длинного HTML на главы по разрывам страниц или заголовкам
function splitHtml(container, fallbackTitle) {
  let root = container;
  while (root.children.length === 1 && /^(div|section|article)$/i.test(root.firstElementChild.tagName) && !root.querySelector(':scope > hr.__pb')) root = root.firstElementChild;
  const nodes = [...root.childNodes];
  const hasPb = root.querySelectorAll(':scope > hr.__pb').length > 0;
  let level = null;
  if (!hasPb) {
    for (const h of ['h1', 'h2', 'h3']) {
      const n = nodes.filter((x) => x.nodeType === 1 && (x.tagName.toLowerCase() === h || (x.firstElementChild && x.firstElementChild.tagName.toLowerCase() === h && x.textContent.trim().length < 200))).length;
      if (n >= 2) { level = h; break; }
    }
  }
  const chapters = [];
  let cur = document.createElement('div');
  const push = () => {
    if (cur.textContent.trim() || cur.querySelector('img')) {
      const h = cur.querySelector('h1,h2,h3,h4');
      chapters.push({ title: h ? txt(h).slice(0, 120) : '', html: cur.innerHTML });
    }
    cur = document.createElement('div');
  };
  for (const n of nodes) {
    if (n.nodeType === 1 && hasPb && n.matches('hr.__pb')) { push(); continue; }
    if (n.nodeType === 1 && level && (n.tagName.toLowerCase() === level || (n.firstElementChild && n.firstElementChild.tagName.toLowerCase() === level && n.textContent.trim().length < 200))) push();
    cur.appendChild(n.nodeType === 1 ? n.cloneNode(true) : n.cloneNode(true));
  }
  push();
  if (!chapters.length) chapters.push({ title: fallbackTitle || 'Текст', html: container.innerHTML });
  return chapters;
}

// Очень длинные главы режем на части — чтобы чтение не тормозило на телефоне
const MAX_CH = 120000;
function splitLarge(book) {
  const out = [];
  const map = [];
  book.chapters.forEach((ch, i) => {
    map[i] = out.length;
    if (ch.html.length <= MAX_CH) { out.push(ch); return; }
    const d = document.createElement('div');
    d.innerHTML = ch.html;
    let root = d;
    while (root.children.length === 1 && root.firstElementChild.children.length > 1) root = root.firstElementChild;
    let part = [], size = 0, n = 0;
    const flush = () => {
      if (!part.length) return;
      out.push({ title: n === 0 ? ch.title : `${ch.title || 'Глава'} (продолжение${n > 1 ? ' ' + n : ''})`, html: part.join(''), cont: n > 0 });
      part = []; size = 0; n++;
    };
    for (const node of root.childNodes) {
      const h = node.nodeType === 1 ? node.outerHTML : esc(node.textContent);
      part.push(h); size += h.length;
      if (size > MAX_CH * 0.7) flush();
    }
    flush();
  });
  book.chapters = out;
  book.toc = (book.toc || []).map((t) => ({ ...t, ch: map[t.ch] ?? t.ch }));
}

function finalize(book, fileName) {
  book.title = (book.title || '').trim() || baseName(fileName);
  book.author = (book.author || '').trim();
  book.chapters = book.chapters.filter((c) => c && c.html != null);
  if (!book.chapters.length) throw new Error('В файле не найден текст');
  splitLarge(book);
  const idMap = {};
  const lens = [];
  const tmp = document.createElement('div');
  book.chapters.forEach((c, i) => {
    tmp.innerHTML = c.html;
    tmp.querySelectorAll('[id]').forEach((e) => { if (!(e.id in idMap)) idMap[e.id] = i; });
    lens.push(Math.max(1, tmp.textContent.length + tmp.querySelectorAll('img').length * 600));
    if (!c.title) { const h = tmp.querySelector('h1,h2,h3,h4'); c.title = h ? txt(h).slice(0, 120) : ''; }
  });
  book.chapters.forEach((c, i) => { if (!c.title) c.title = `Раздел ${i + 1}`; });
  book.toc = (book.toc || []).map((t) => (t.anchor && idMap[t.anchor] !== undefined ? { ...t, ch: idMap[t.anchor] } : t)).filter((t) => t.ch >= 0 && t.ch < book.chapters.length && t.title);
  if (book.toc.length < 2) book.toc = book.chapters.map((c, i) => ({ title: c.title, ch: i, depth: 0 })).filter((t, i) => !book.chapters[i].cont);
  book.idMap = idMap;
  book.lens = lens;
  return book;
}

// ---------- EPUB ----------
async function parseEpub(zip) {
  const cont = await zip.text('META-INF/container.xml');
  let opfPath = cont && first(parseXml(cont), 'rootfile')?.getAttribute('full-path');
  if (!opfPath || !zip.has(opfPath)) opfPath = zip.names.find((n) => n.toLowerCase().endsWith('.opf'));
  if (!opfPath) throw new Error('EPUB повреждён: не найден OPF');
  const opf = parseXml(await zip.text(opfPath));
  const md = first(opf, 'metadata') || opf;
  const book = {
    title: txt(first(md, 'title')),
    author: all(md, 'creator').map(txt).filter(Boolean).slice(0, 3).join(', '),
    lang: txt(first(md, 'language')) || 'ru',
    chapters: [], toc: [],
  };
  const items = {};
  for (const it of all(opf, 'item')) {
    items[it.getAttribute('id')] = { href: resolvePath(opfPath, it.getAttribute('href')), type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' };
  }
  const spineEl = first(opf, 'spine');
  const spine = all(opf, 'itemref').map((r) => items[r.getAttribute('idref')]).filter((x) => x && /html|xml/.test(x.type) && !/ncx/.test(x.type));

  const imgCache = new Map();
  const loadImg = async (path) => {
    if (imgCache.has(path)) return imgCache.get(path);
    const d = await zip.read(path);
    const url = d ? toDataURL(d, mimeFromName(path, d)) : null;
    imgCache.set(path, url);
    return url;
  };

  // Обложка
  let coverItem = Object.values(items).find((i) => i.props.includes('cover-image'));
  if (!coverItem) {
    const m = all(md, 'meta').find((x) => x.getAttribute('name') === 'cover');
    if (m) coverItem = items[m.getAttribute('content')] || Object.values(items).find((i) => i.href.endsWith(m.getAttribute('content')));
  }
  if (!coverItem) coverItem = Object.entries(items).find(([id, i]) => /image/.test(i.type) && /cover/i.test(id + i.href))?.[1];
  if (coverItem && /image/.test(coverItem.type)) book.cover = await loadImg(coverItem.href);

  const chIndex = new Map(spine.map((s, i) => [s.href, i]));
  const mapLink = (fromPath) => (href) => {
    if (/^(https?|mailto):/i.test(href)) return href;
    if (/^javascript:/i.test(href)) return null;
    const [p, frag] = href.split('#');
    const path = p ? resolvePath(fromPath, p) : fromPath;
    const j = chIndex.get(path);
    if (j === undefined) return null;
    return frag ? `#c${j}_${frag}` : `#c${j}`;
  };

  for (let i = 0; i < spine.length; i++) {
    const s = spine[i];
    const src = await zip.text(s.href);
    if (src == null) continue;
    let doc = new DOMParser().parseFromString(src, 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(src, 'text/html');
    const body = first(doc, 'body') || doc.documentElement;
    const imgs = new Map();
    for (const el of [...all(body, 'img'), ...all(body, 'image')]) {
      const raw = el.getAttribute('src') || attrEnd(el, 'href');
      if (raw && !raw.startsWith('data:')) imgs.set(raw, await loadImg(resolvePath(s.href, raw)));
    }
    const out = clean(body, {
      id: (id) => `c${i}_${id}`,
      href: mapLink(s.href),
      src: (v) => (v && v.startsWith('data:') ? v : imgs.get(v) || null),
    });
    const anchor = document.createElement('span');
    anchor.id = `c${i}`;
    out.prepend(anchor);
    book.chapters.push({ title: '', html: out.innerHTML, path: s.href });
  }

  // Оглавление: EPUB3 nav или EPUB2 NCX
  const tocEntry = (href, base, title, depth) => {
    if (!href || !title) return;
    const [p, frag] = href.split('#');
    const path = p ? resolvePath(base, p) : base;
    const ch = chIndex.get(path);
    if (ch === undefined) return;
    book.toc.push({ title: title.slice(0, 150), ch, anchor: frag ? `c${ch}_${frag}` : null, depth });
  };
  const navItem = Object.values(items).find((i) => i.props.split(/\s+/).includes('nav'));
  if (navItem) {
    const nd = parseXml((await zip.text(navItem.href)) || '');
    const navs = all(nd, 'nav');
    const nav = navs.find((n) => /toc/.test(attrEnd(n, 'type') || '')) || navs[0];
    const walk = (ol, depth) => {
      for (const li of kids(ol, 'li')) {
        const a = kids(li, 'a')[0] || kids(li, 'span')[0];
        if (a) tocEntry(a.getAttribute('href'), navItem.href, txt(a), depth);
        const sub = kids(li, 'ol')[0] || kids(li, 'ul')[0];
        if (sub) walk(sub, depth + 1);
      }
    };
    const ol = nav && (first(nav, 'ol') || first(nav, 'ul'));
    if (ol) walk(ol, 0);
  }
  if (book.toc.length < 2) {
    book.toc = [];
    const ncxItem = items[spineEl?.getAttribute('toc')] || Object.values(items).find((i) => /ncx/.test(i.type));
    if (ncxItem) {
      const nd = parseXml((await zip.text(ncxItem.href)) || '');
      const walk = (el, depth) => {
        for (const np of kids(el, 'navpoint')) {
          tocEntry(first(np, 'content')?.getAttribute('src'), ncxItem.href, txt(first(np, 'text')), depth);
          walk(np, depth + 1);
        }
      };
      const nm = first(nd, 'navMap');
      if (nm) walk(nm, 0);
    }
  }
  // Названия глав из оглавления
  for (const t of book.toc) if (book.chapters[t.ch] && !book.chapters[t.ch].title) book.chapters[t.ch].title = t.title;
  book.chapters.forEach((c) => delete c.path);
  return book;
}

// ---------- FB2 ----------
function parseFb2(u8) {
  const doc = parseXml(decodeText(u8));
  const ti = first(doc, 'title-info') || doc;
  const book = { title: txt(first(ti, 'book-title')), lang: txt(first(ti, 'lang')) || 'ru', chapters: [], toc: [] };
  book.author = kids(ti, 'author').map((a) => {
    const n = ['first-name', 'middle-name', 'last-name'].map((k) => txt(kids(a, k)[0])).filter(Boolean).join(' ');
    return n || txt(kids(a, 'nickname')[0]);
  }).filter(Boolean).slice(0, 3).join(', ');

  const bin = {};
  for (const b of all(doc, 'binary')) {
    bin[b.getAttribute('id')] = `data:${b.getAttribute('content-type') || 'image/jpeg'};base64,${b.textContent.replace(/\s+/g, '')}`;
  }
  const img = (el) => { const h = (attrEnd(el, 'href') || '').replace(/^#/, ''); return bin[h] || null; };
  const cp = first(ti, 'coverpage');
  if (cp) { const im = first(cp, 'image'); if (im) book.cover = img(im); }

  let secN = 0;
  const conv = (node, depth, ch, tocOn) => {
    let h = '';
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { h += esc(c.nodeValue); continue; }
      if (c.nodeType !== 1) continue;
      const t = lname(c);
      const idAttr = c.getAttribute('id') ? ` id="b_${esc(c.getAttribute('id'))}"` : '';
      const inner = () => conv(c, depth, ch, tocOn);
      switch (t) {
        case 'section': {
          const sid = c.getAttribute('id') ? 'b_' + c.getAttribute('id') : `s${secN++}`;
          const tt = kids(c, 'title')[0];
          if (tocOn && tt && depth < 4) book.toc.push({ title: txt(tt).slice(0, 150), ch, anchor: sid, depth: depth - 1 });
          h += `<section id="${esc(sid)}">${conv(c, depth + 1, ch, tocOn)}</section>`;
          break;
        }
        case 'title': {
          const lv = Math.min(depth + 1, 6);
          h += `<h${lv} class="title"${idAttr}>${kids(c).map((p) => conv(p, depth, ch, tocOn)).filter((s) => s.trim()).join('<br>') || inner()}</h${lv}>`;
          break;
        }
        case 'p': h += `<p${idAttr}>${inner()}</p>`; break;
        case 'subtitle': h += `<h6 class="subtitle"${idAttr}>${inner()}</h6>`; break;
        case 'empty-line': h += '<p class="empty"></p>'; break;
        case 'emphasis': h += `<em>${inner()}</em>`; break;
        case 'strong': h += `<strong>${inner()}</strong>`; break;
        case 'strikethrough': h += `<s>${inner()}</s>`; break;
        case 'sub': case 'sup': case 'code': h += `<${t}>${inner()}</${t}>`; break;
        case 'epigraph': h += `<blockquote class="epigraph"${idAttr}>${inner()}</blockquote>`; break;
        case 'cite': h += `<blockquote class="cite"${idAttr}>${inner()}</blockquote>`; break;
        case 'annotation': h += `<div class="annotation">${inner()}</div>`; break;
        case 'text-author': h += `<p class="text-author">${inner()}</p>`; break;
        case 'poem': h += `<div class="poem"${idAttr}>${inner()}</div>`; break;
        case 'stanza': h += `<div class="stanza">${inner()}</div>`; break;
        case 'v': h += `<p class="v">${inner()}</p>`; break;
        case 'date': h += `<p class="date">${inner()}</p>`; break;
        case 'image': { const s = img(c); if (s) h += `<img src="${s}" alt=""${idAttr}>`; break; }
        case 'a': {
          const href = attrEnd(c, 'href') || '';
          const isNote = (c.getAttribute('type') || '') === 'note';
          if (href.startsWith('#')) h += `<a href="#b_${esc(href.slice(1))}"${isNote ? ' data-note="note"' : ''}>${inner()}</a>`;
          else if (/^https?:/.test(href)) h += `<a href="${esc(href)}" target="_blank" rel="noopener">${inner()}</a>`;
          else h += inner();
          break;
        }
        case 'table': case 'tr': case 'td': case 'th': h += `<${t}>${inner()}</${t}>`; break;
        default: h += inner();
      }
    }
    return h;
  };

  const bodies = kids(first(doc, 'FictionBook') || doc.documentElement, 'body');
  const allBodies = bodies.length ? bodies : all(doc, 'body');
  const main = allBodies.find((b) => !b.getAttribute('name')) || allBodies[0];
  if (!main) throw new Error('FB2 повреждён: нет текста');

  // Аннотация — первой «главой»
  const ann = first(ti, 'annotation');
  let intro = '';
  for (const c of kids(main)) if (lname(c) !== 'section') intro += conv({ childNodes: [c] }, 1, 0, false);
  let secs = kids(main, 'section');
  // Если весь текст в одной секции с подсекциями — разворачиваем на уровень ниже
  while (secs.length === 1 && kids(secs[0], 'section').length > 1) {
    for (const c of kids(secs[0])) if (lname(c) !== 'section') intro += conv({ childNodes: [c] }, 1, 0, false);
    secs = kids(secs[0], 'section');
  }
  if (ann && !intro.trim()) intro = `<h2 class="title">Аннотация</h2>${conv(ann, 1, 0, false)}`;
  const introText = intro.replace(/<[^>]+>/g, '').trim();
  let prefix = '';
  if (introText.length > 400 || (intro.includes('<img') && secs.length)) book.chapters.push({ title: 'Начало', html: intro });
  else prefix = intro; // короткий титул приклеиваем к первой главе
  if (!secs.length) {
    book.chapters.push({ title: book.title, html: conv(main, 1, book.chapters.length, false) });
  }
  for (const s of secs) {
    const ch = book.chapters.length;
    const tt = kids(s, 'title')[0];
    book.chapters.push({ title: txt(tt).slice(0, 120), html: prefix + conv({ childNodes: [s] }, 1, ch, true) });
    prefix = '';
  }
  if (prefix && book.chapters.length) book.chapters[0].html = prefix + book.chapters[0].html;
  for (const b of allBodies) {
    if (b === main) continue;
    const name = b.getAttribute('name') || '';
    const tt = kids(b, 'title')[0];
    book.chapters.push({ title: txt(tt) || (/comment/i.test(name) ? 'Комментарии' : 'Примечания'), html: conv(b, 1, book.chapters.length, false), notes: true });
  }
  return book;
}

// ---------- TXT / MD ----------
const HEAD_RE = /^\s*(?:(?:глава|часть|книга|том|пролог|эпилог|предисловие|послесловие|введение|заключение|интерлюдия|chapter|part|book|prologue|epilogue|introduction|preface)(?=[\s.:,\d]|$).{0,90}|[IVXLCDM]{1,7}\.?|\*\s*\*\s*\*|#{1,3}\s+.{1,90})\s*$/i;

function textToBook(text, name) {
  text = text.replace(/\r\n?/g, '\n').replace(/ /g, ' ');
  const lines = text.split('\n');
  const blank = lines.filter((l) => !l.trim()).length;
  const nonBlank = lines.length - blank || 1;
  const avg = lines.reduce((a, l) => a + l.length, 0) / nonBlank;
  const merge = blank > nonBlank * 0.15 && avg < 90; // текст с жёсткими переносами строк
  const paras = [];
  let buf = [];
  const flush = () => { if (buf.length) { paras.push(buf.join(' ')); buf = []; } };
  for (const l of lines) {
    const t = l.trim();
    if (!t) { flush(); paras.push(''); continue; }
    if (merge && !HEAD_RE.test(t)) buf.push(t); else { flush(); paras.push(t); }
  }
  flush();
  const chapters = [];
  let cur = { title: '', parts: [] };
  const isHead = (p, i) => p && p.length < 100 && HEAD_RE.test(p) && (i === 0 || paras[i - 1] === '' || !merge);
  const heads = paras.filter((p, i) => isHead(p, i) && !/^\*/.test(p)).length;
  let size = 0;
  paras.forEach((p, i) => {
    if (!p) return;
    const head = heads >= 2 && isHead(p, i) && !/^\*/.test(p);
    if (head || (heads < 2 && size > 25000)) {
      if (cur.parts.length) chapters.push(cur);
      cur = { title: head ? p.replace(/^#+\s*/, '') : '', parts: [] };
      size = 0;
    }
    const clean = esc(p.replace(/^#+\s*/, ''));
    cur.parts.push(head ? `<h2>${clean}</h2>` : /^\*\s*\*\s*\*$/.test(p) ? '<p class="sep">* * *</p>' : `<p>${clean}</p>`);
    size += p.length;
  });
  if (cur.parts.length) chapters.push(cur);
  return {
    title: baseName(name), author: '', lang: /[а-яё]/i.test(text.slice(0, 2000)) ? 'ru' : 'en',
    chapters: chapters.map((c, i) => ({ title: c.title || (heads < 2 ? `Часть ${i + 1}` : i === 0 ? 'Начало' : ''), html: c.parts.join('\n') })),
    toc: [],
  };
}

// ---------- HTML ----------
function parseHtml(u8, name) {
  const doc = new DOMParser().parseFromString(decodeText(u8), 'text/html');
  const out = clean(doc.body, { href: (h) => (h.startsWith('#') ? h : /^https?:/.test(h) ? h : null), src: (s) => (s && s.startsWith('data:') ? s : null) });
  return { title: txt(doc.querySelector('title')) || baseName(name), author: doc.querySelector('meta[name=author]')?.content || '', lang: doc.documentElement.lang || 'ru', chapters: splitHtml(out, baseName(name)), toc: [] };
}

// ---------- DOCX ----------
async function parseDocx(zip, name) {
  const xml = parseXml(await zip.text('word/document.xml'));
  const rels = {};
  const relsXml = await zip.text('word/_rels/document.xml.rels');
  if (relsXml) for (const r of all(parseXml(relsXml), 'Relationship')) rels[r.getAttribute('Id')] = r.getAttribute('Target');
  const styleName = {};
  const stylesXml = await zip.text('word/styles.xml');
  if (stylesXml) for (const s of all(parseXml(stylesXml), 'style')) styleName[attrEnd(s, 'styleid')] = attrEnd(first(s, 'name'), 'val') || '';
  const headLevel = (p) => {
    const ps = first(p, 'pStyle');
    if (!ps) { const ol = first(p, 'outlineLvl'); return ol ? +attrEnd(ol, 'val') + 1 : 0; }
    const id = attrEnd(ps, 'val') || '';
    const n = (styleName[id] || id).toLowerCase();
    if (/^title$|^название$|заглавие/.test(n)) return 1;
    const m = n.match(/(?:heading|заголовок)\s*(\d)/);
    return m ? +m[1] : 0;
  };
  const imgCache = {};
  const runs = async (el) => {
    let h = '';
    for (const c of el.children) {
      const t = lname(c);
      if (t === 'r') {
        const pr = kids(c, 'rPr')[0];
        const b = pr && kids(pr, 'b').some((x) => attrEnd(x, 'val') !== '0' && attrEnd(x, 'val') !== 'false');
        const it = pr && kids(pr, 'i').some((x) => attrEnd(x, 'val') !== '0' && attrEnd(x, 'val') !== 'false');
        let s = '';
        for (const r of c.children) {
          const rt = lname(r);
          if (rt === 't') s += esc(r.textContent);
          else if (rt === 'tab') s += ' ';
          else if (rt === 'br' || rt === 'cr') s += '<br>';
          else if (rt === 'drawing' || rt === 'pict') {
            const blip = first(r, 'blip') || first(r, 'imagedata');
            const rid = blip && (attrEnd(blip, 'embed') || attrEnd(blip, ':id'));
            if (rid && rels[rid]) {
              const p = resolvePath('word/x', rels[rid]);
              if (!(p in imgCache)) { const d = await zip.read(p); imgCache[p] = d ? toDataURL(d, mimeFromName(p, d)) : null; }
              if (imgCache[p]) s += `<img src="${imgCache[p]}" alt="">`;
            }
          }
        }
        if (b) s = `<strong>${s}</strong>`;
        if (it) s = `<em>${s}</em>`;
        h += s;
      } else if (t === 'hyperlink' || t === 'ins' || t === 'smarttag' || t === 'sdt' || t === 'sdtcontent' || t === 'fldsimple') h += await runs(c);
    }
    return h;
  };
  const blocks = [];
  const walkBody = async (el) => {
    for (const c of el.children) {
      const t = lname(c);
      if (t === 'p') blocks.push({ lv: headLevel(c), html: await runs(c) });
      else if (t === 'tbl') {
        let h = '<table>';
        for (const tr of kids(c, 'tr')) {
          h += '<tr>';
          for (const tc of kids(tr, 'tc')) { let cell = ''; for (const p of kids(tc, 'p')) cell += `<p>${await runs(p)}</p>`; h += `<td>${cell}</td>`; }
          h += '</tr>';
        }
        blocks.push({ lv: 0, html: h + '</table>', raw: true });
      } else if (t === 'sdt' || t === 'sdtcontent') await walkBody(c);
    }
  };
  await walkBody(first(xml, 'body'));
  const levels = blocks.map((b) => b.lv).filter(Boolean);
  const splitLv = levels.length ? Math.min(...levels) : 0;
  const chapters = [];
  let cur = null;
  for (const b of blocks) {
    if (b.lv && b.lv === splitLv) { cur = { title: b.html.replace(/<[^>]+>/g, '').trim(), parts: [] }; chapters.push(cur); }
    if (!cur) { cur = { title: '', parts: [] }; chapters.push(cur); }
    if (b.raw) cur.parts.push(b.html);
    else if (b.lv) cur.parts.push(`<h${Math.min(b.lv + 1, 6)}>${b.html}</h${Math.min(b.lv + 1, 6)}>`);
    else cur.parts.push(b.html.trim() ? `<p>${b.html}</p>` : '');
  }
  const core = await zip.text('docProps/core.xml');
  const cx = core ? parseXml(core) : null;
  return { title: txt(first(cx, 'title')) || baseName(name), author: txt(first(cx, 'creator')), lang: 'ru', chapters: chapters.map((c) => ({ title: c.title, html: c.parts.join('\n') })), toc: [] };
}

// ---------- RTF ----------
function parseRtf(u8, name) {
  const s = new TextDecoder('latin1').decode(u8);
  const cpm = s.match(/\\ansicpg(\d+)/);
  let dec;
  try { dec = new TextDecoder(cpm ? 'windows-' + cpm[1] : 'windows-1251'); } catch { dec = new TextDecoder('windows-1251'); }
  let out = '';
  const stack = [];
  let skip = false, uc = 1, pendingSkip = 0;
  let bytes = [];
  const flushBytes = () => { if (bytes.length) { out += dec.decode(new Uint8Array(bytes)); bytes = []; } };
  const SKIP_DEST = /^(fonttbl|colortbl|stylesheet|info|pict|header|footer|headerl|headerr|footerl|footerr|object|themedata|colorschememapping|latentstyles|datastore|xmlnstbl|listtable|listoverridetable|rsidtbl|generator|filetbl|revtbl|fldinst|bkmkstart|bkmkend)$/;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{') { stack.push({ skip, uc }); continue; }
    if (c === '}') { flushBytes(); const st = stack.pop(); if (st) { skip = st.skip; uc = st.uc; } continue; }
    if (c === '\\') {
      const n = s[i + 1];
      if (n === "'") { const hx = parseInt(s.substr(i + 2, 2), 16); i += 3; if (pendingSkip) { pendingSkip--; continue; } if (!skip) bytes.push(hx); continue; }
      if (n === '*') { skip = true; i++; continue; }
      if (n === '\\' || n === '{' || n === '}') { flushBytes(); if (!skip) out += n; i++; continue; }
      if (n === '~') { if (!skip) out += ' '; i++; continue; }
      if (n === '\n' || n === '\r') { flushBytes(); if (!skip) out += '\n'; i++; continue; }
      const m = /^([a-z]+)(-?\d+)? ?/i.exec(s.slice(i + 1, i + 40));
      if (!m) { i++; continue; }
      i += m[0].length;
      const w = m[1], arg = m[2] !== undefined ? +m[2] : null;
      flushBytes();
      if (SKIP_DEST.test(w)) skip = true;
      else if (w === 'par' || w === 'sect' || w === 'page') { if (!skip) out += '\n\n'; }
      else if (w === 'line') { if (!skip) out += '\n'; }
      else if (w === 'tab') { if (!skip) out += ' '; }
      else if (w === 'uc') uc = arg ?? 1;
      else if (w === 'u') { if (!skip) out += String.fromCharCode(arg < 0 ? arg + 65536 : arg); pendingSkip = uc; }
      else if (w === 'emdash') { if (!skip) out += '—'; } else if (w === 'endash') { if (!skip) out += '–'; }
      else if (w === 'lquote' || w === 'rquote') { if (!skip) out += '’'; }
      else if (w === 'ldblquote') { if (!skip) out += '«'; } else if (w === 'rdblquote') { if (!skip) out += '»'; }
      continue;
    }
    if (c === '\r' || c === '\n') continue;
    if (pendingSkip) { pendingSkip--; continue; }
    if (!skip) { flushBytes(); out += c; }
  }
  flushBytes();
  return textToBook(out.replace(/\n{3,}/g, '\n\n'), name);
}

// ---------- MOBI / AZW3 / PRC ----------
function palmdoc(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i++];
    if (c >= 1 && c <= 8) { for (let k = 0; k < c && i < data.length; k++) out.push(data[i++]); }
    else if (c < 0x80) out.push(c);
    else if (c >= 0xc0) { out.push(32, c ^ 0x80); }
    else {
      const c2 = data[i++];
      const v = (c << 8) | c2;
      const dist = (v >> 3) & 0x7ff;
      const len = (v & 7) + 3;
      const start = out.length - dist;
      for (let k = 0; k < len; k++) out.push(out[start + k]);
    }
  }
  return out;
}
function parseMobi(u8, name) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const nrec = dv.getUint16(76);
  const off = [];
  for (let i = 0; i < nrec; i++) off.push(dv.getUint32(78 + i * 8));
  off.push(u8.length);
  const rec = (i) => u8.subarray(off[i], off[i + 1]);
  const r0 = rec(0);
  const d0 = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const comp = d0.getUint16(0);
  const textRecs = d0.getUint16(8);
  if (d0.getUint16(12) !== 0) throw new Error('Книга защищена DRM — такие файлы открыть нельзя');
  if (comp === 17480) throw new Error('Этот MOBI сжат методом HUFF/CDIC, он не поддерживается. Сконвертируйте его в EPUB (например, в Calibre)');
  let enc = 'windows-1252', title = '', author = '', firstImg = -1, extraFlags = 0, coverOff = -1;
  const ident = new TextDecoder('latin1').decode(r0.subarray(16, 20));
  if (ident === 'MOBI') {
    const hl = d0.getUint32(20);
    if (d0.getUint32(28) === 65001) enc = 'utf-8';
    const tOff = d0.getUint32(84), tLen = d0.getUint32(88);
    title = new TextDecoder(enc).decode(r0.subarray(tOff, tOff + tLen));
    firstImg = d0.getUint32(108);
    if (hl >= 0xe4) extraFlags = d0.getUint16(0xf2);
    if (d0.getUint32(128) & 0x40) {
      let p = 16 + hl;
      if (new TextDecoder('latin1').decode(r0.subarray(p, p + 4)) === 'EXTH') {
        const cnt = d0.getUint32(p + 8);
        p += 12;
        for (let k = 0; k < cnt && p < r0.length; k++) {
          const type = d0.getUint32(p), len = d0.getUint32(p + 4);
          const data = r0.subarray(p + 8, p + len);
          if (type === 100) author = author ? author + ', ' + new TextDecoder(enc).decode(data) : new TextDecoder(enc).decode(data);
          if (type === 503) title = new TextDecoder(enc).decode(data);
          if (type === 201 && data.length >= 4) coverOff = new DataView(data.buffer, data.byteOffset).getUint32(0);
          p += len;
        }
      }
    }
  } else title = new TextDecoder('latin1').decode(u8.subarray(0, 32)).replace(/\0.*$/, '');

  const trailing = (d) => {
    let num = 0, flags = extraFlags >> 1;
    while (flags) {
      if (flags & 1) {
        let size = d.length - num, bit = 0, res = 0;
        while (size > 0) { const v = d[size - 1]; res |= (v & 0x7f) << bit; bit += 7; size--; if ((v & 0x80) || bit >= 28) break; }
        num += res;
      }
      flags >>= 1;
    }
    if (extraFlags & 1) num += (d[d.length - num - 1] & 3) + 1;
    return num;
  };
  const parts = [];
  let total = 0;
  for (let i = 1; i <= textRecs && i < nrec; i++) {
    let d = rec(i);
    d = d.subarray(0, d.length - trailing(d));
    const o = comp === 2 ? Uint8Array.from(palmdoc(d)) : d;
    parts.push(o); total += o.length;
  }
  const all8 = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { all8.set(p, pos); pos += p.length; }
  let html = new TextDecoder(enc).decode(all8);

  const imgUrl = (idx) => {
    const i = firstImg + idx;
    if (firstImg < 0 || i >= nrec) return null;
    const d = rec(i);
    const mime = mimeFromName('', d);
    return mime.startsWith('image') ? toDataURL(d, mime) : null;
  };
  // Якоря filepos для внутренних ссылок
  const fps = new Set([...html.matchAll(/filepos=["']?(\d+)/gi)].map((m) => +m[1]));
  if (fps.size && enc === 'windows-1252' || fps.size && enc === 'utf-8') {
    // filepos — смещение в байтах; вставляем якоря по байтовым позициям
    const sorted = [...fps].sort((a, b) => b - a);
    let bytes = all8;
    const te = new TextEncoder();
    const chunks = [];
    let end = bytes.length;
    for (const fp of sorted) {
      if (fp >= end) continue;
      chunks.push(bytes.subarray(fp, end));
      chunks.push(te.encode(`<a id="fp${fp}"></a>`));
      end = fp;
    }
    chunks.push(bytes.subarray(0, end));
    chunks.reverse();
    const len = chunks.reduce((a, c) => a + c.length, 0);
    const merged = new Uint8Array(len);
    let q = 0;
    for (const c of chunks) { merged.set(c, q); q += c.length; }
    html = new TextDecoder(enc).decode(merged);
  }
  html = html.replace(/<mbp:pagebreak\s*\/?>/gi, '<hr class="__pb">');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = clean(doc.body, {
    href: (h) => (h.startsWith('#') ? h : /^https?:/.test(h) ? h : null),
    src: (s) => { if (s && s.startsWith('recindex:')) return imgUrl(parseInt(s.slice(9), 10) - 1); return s && s.startsWith('data:') ? s : null; },
  });
  return {
    title: title || baseName(name), author, lang: 'ru',
    cover: coverOff >= 0 ? imgUrl(coverOff) : null,
    chapters: splitHtml(out, title), toc: [],
  };
}

// ---------- CBZ (комиксы) ----------
async function parseCbz(zip, name) {
  const imgs = zip.names.filter((n) => /\.(jpe?g|png|gif|webp)$/i.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!imgs.length) throw new Error('В архиве нет изображений');
  const chapters = [];
  for (let i = 0; i < imgs.length; i++) {
    const d = await zip.read(imgs[i]);
    chapters.push({ title: `Стр. ${i + 1}`, html: `<div class="comic"><img src="${toDataURL(d, mimeFromName(imgs[i], d))}" alt=""></div>` });
  }
  return { title: baseName(name), author: '', cover: chapters[0].html.match(/src="([^"]+)"/)[1], chapters, toc: [], comic: true };
}

// ---------- Точка входа ----------
export function detectFormat(name, u8) {
  const n = name.toLowerCase();
  if (n.endsWith('.fb2.zip') || n.endsWith('.fbz')) return 'fb2zip';
  const ext = n.split('.').pop();
  if (u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46) return 'pdf';
  const head = new TextDecoder('latin1').decode(u8.subarray(0, 100));
  if (head.slice(60, 68) === 'BOOKMOBI' || head.slice(60, 68) === 'TEXtREAd') return 'mobi';
  if (head.startsWith('{\\rtf')) return 'rtf';
  if (isZip(u8)) {
    if (ext === 'docx') return 'docx';
    if (ext === 'cbz') return 'cbz';
    if (ext === 'epub') return 'epub';
    return 'zip';
  }
  if (['djvu', 'djv'].includes(ext)) return 'djvu';
  if (ext === 'doc') return 'doc';
  if (ext === 'fb2' || /<FictionBook/i.test(new TextDecoder('latin1').decode(u8.subarray(0, 600)))) return 'fb2';
  if (['html', 'htm', 'xhtml'].includes(ext)) return 'html';
  return 'txt';
}

export async function parseBook(file) {
  const u8 = new Uint8Array(await file.arrayBuffer());
  const name = file.name;
  let fmt = detectFormat(name, u8);
  let book;
  if (fmt === 'pdf') return { kind: 'pdf', format: 'pdf', u8 };
  if (fmt === 'djvu') throw new Error('DJVU пока не поддерживается. Сконвертируйте его в PDF');
  if (fmt === 'doc') throw new Error('Старый формат .doc не поддерживается. Пересохраните файл как DOCX или RTF');
  if (fmt === 'zip' || fmt === 'fb2zip') {
    const zip = await openZip(u8);
    if (zip.has('META-INF/container.xml') || zip.names.some((n) => n.endsWith('.opf'))) fmt = 'epub';
    else if (zip.has('word/document.xml')) fmt = 'docx';
    else {
      const inner = zip.names.find((n) => /\.(fb2|epub|txt|html?|rtf|mobi)$/i.test(n));
      if (inner) return parseBook(new File([await zip.read(inner)], inner));
      if (zip.names.some((n) => /\.(jpe?g|png|webp)$/i.test(n))) fmt = 'cbz';
      else throw new Error('В архиве не найдено книги');
    }
  }
  switch (fmt) {
    case 'epub': book = await parseEpub(await openZip(u8)); break;
    case 'docx': book = await parseDocx(await openZip(u8), name); break;
    case 'cbz': book = await parseCbz(await openZip(u8), name); break;
    case 'fb2': book = parseFb2(u8); break;
    case 'mobi': book = parseMobi(u8, name); break;
    case 'rtf': book = parseRtf(u8, name); break;
    case 'html': book = parseHtml(u8, name); break;
    default: book = textToBook(decodeText(u8), name);
  }
  book.kind = 'flow';
  book.format = fmt === 'txt' && /\.md$/i.test(name) ? 'md' : fmt;
  return finalize(book, name);
}
