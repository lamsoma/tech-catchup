(() => {
  'use strict';

  const TABS = {
    feed:  { file: 'data/feeds.json',  dateKey: (i) => i.fetched_at || i.published },
    stock: { file: 'data/stocks.json', dateKey: (i) => i.added_at },
    books: { file: 'data/books.json',  dateKey: (i) => i.updated_at || i.added_at },
  };
  const CATEGORY_CLASS = {
    'AI情勢・トレンド': 'cat-trend',
    'エージェント・開発': 'cat-agent',
    'AISF・ガバナンス': 'cat-aisf',
    'ローカルLLM': 'cat-local',
  };
  const isMust = (i) => i.priority_flag === 'MUST_WATCH';
  const isPaper = (i) => i.source_type === 'paper' || i.source === 'arXiv';
  const READ_KEY = 'tcd.read.v1';
  const PREF_KEY = 'tcd.prefs.v1';
  const MAX_TAG_CHIPS = 30;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const loadLS = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const prefs = Object.assign({ readFilter: 'unread', period: '7' }, loadLS(PREF_KEY, {}));
  const read = loadLS(READ_KEY, {});
  const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  const saveRead = () => localStorage.setItem(READ_KEY, JSON.stringify(read));
  // 「もっと読む」で表示に加えた持ち越し記事の id（追加順）
  const EXTRA_KEY = 'tcd.extra.v1';
  const MORE_STEP = 5;
  let revealed = loadLS(EXTRA_KEY, []);
  const saveRevealed = () => localStorage.setItem(EXTRA_KEY, JSON.stringify(revealed));

  const state = {
    tab: tabFromHash() || 'feed',
    q: '',
    tags: new Set(),
    source: 'all',
    category: 'all',
    data: { feed: [], stock: [], books: [] },
    errors: {},
    feedBase: [],  // feeds.json（その日の掲載分）
    backlog: [],   // backlog.json（評価済みで枠に入らなかった候補）
  };

  // ------------------------------------------------------------ helpers
  /** 安全な DOM 生成（innerHTML を使わない） */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false || c === '') continue;
      el.append(c instanceof Node ? c : String(c));
    }
    return el;
  }

  function tabFromHash() {
    const t = location.hash.replace('#', '');
    return t in TABS ? t : null;
  }

  function safeUrl(u) {
    try {
      const url = new URL(u);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch { return null; }
  }

  const isRead = (id) => Object.prototype.hasOwnProperty.call(read, id);
  function setRead(id, value) {
    if (value) read[id] = Date.now(); else delete read[id];
  }

  function fmtDate(s, withTime = false) {
    const d = new Date(s);
    if (!s || isNaN(d)) return '';
    const opt = { year: 'numeric', month: '2-digit', day: '2-digit' };
    if (withTime) Object.assign(opt, { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleString('ja-JP', opt);
  }

  function tagHue(tag) {
    let x = 0;
    for (const ch of tag.toLowerCase()) x = (x * 31 + ch.codePointAt(0)) >>> 0;
    return x % 360;
  }

  const textCache = new WeakMap();
  function searchText(item) {
    if (!textCache.has(item)) {
      textCache.set(item, [
        item.title, item.summary, item.relevance, item.impact, item.category, item.note, item.memo,
        item.book, item.chapter, item.book_title,
        item.source, item.url, (item.tags || []).join(' '), (item.learnings || []).join(' '),
        (item.authors || []).join(' '),
        ...(item.chapters || []).flatMap((c) => [c.chapter_title, c.content, c.memo]),
      ].filter(Boolean).join('\n').toLowerCase());
    }
    return textCache.get(item);
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  function detectRepo() {
    const cfg = (window.DASHBOARD_CONFIG || {}).repo;
    if (cfg) return cfg;
    const host = location.hostname;
    if (!host.endsWith('.github.io')) return null;
    const owner = host.split('.')[0];
    const first = location.pathname.split('/').filter(Boolean)[0];
    return `${owner}/${first || host}`;
  }

  // ------------------------------------------------------------ filtering
  function filterItems(tab, { ignoreTags = false } = {}) {
    const terms = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    let since = null;
    if (tab === 'feed' && prefs.period !== 'all') {
      if (prefs.period === '1') { const d = new Date(); d.setHours(0, 0, 0, 0); since = d.getTime(); }
      else since = Date.now() - Number(prefs.period) * 864e5;
    }
    const items = state.data[tab].filter((it) => {
      if (prefs.readFilter === 'unread' && isRead(it.id)) return false;
      if (prefs.readFilter === 'read' && !isRead(it.id)) return false;
      if (tab === 'feed' && state.source !== 'all' && it.source !== state.source) return false;
      if (tab === 'feed' && state.category !== 'all' && it.category !== state.category) return false;
      if (since && !it.extra && !(Date.parse(TABS[tab].dateKey(it)) >= since)) return false;
      if (terms.length) {
        const s = searchText(it);
        if (!terms.every((t) => s.includes(t))) return false;
      }
      if (!ignoreTags && state.tags.size) {
        const tags = new Set(it.tags || []);
        for (const t of state.tags) if (!tags.has(t)) return false;
      }
      return true;
    });
    const key = TABS[tab].dateKey;
    // 「もっと読む」で追加した記事は末尾に追加順 → 通常分は新しい取得日順 → 重点ウォッチ → スコア → 公開日
    return items.sort((a, b) =>
      (!!a.extra - !!b.extra) || (a.extraOrder ?? 0) - (b.extraOrder ?? 0)
      || (key(b) || '').localeCompare(key(a) || '')
      || (isMust(b) - isMust(a))
      || ((b.relevance_score || 0) - (a.relevance_score || 0))
      || (b.published || '').localeCompare(a.published || ''));
  }

  // ------------------------------------------------------------ rendering
  function render() {
    renderTabs();
    renderToolbar();
    const items = filterItems(state.tab);
    renderTagbar(items);
    renderCards(items);
  }

  function renderTabs() {
    for (const btn of $$('.tab')) {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === state.tab));
    }
    updateCounts();
  }

  function updateCounts() {
    for (const tab of Object.keys(TABS)) {
      const n = state.data[tab].filter((i) => !isRead(i.id)).length;
      $(`[data-count="${tab}"]`).textContent = n ? String(n) : '';
    }
  }

  function renderToolbar() {
    for (const el of $$('[data-only]')) el.hidden = el.dataset.only !== state.tab;
    for (const b of $$('#read-filter button')) {
      b.setAttribute('aria-pressed', String(b.dataset.value === prefs.readFilter));
    }
    $('#period').value = prefs.period;

    const catCounts = {};
    for (const i of state.data.feed) if (i.category) catCounts[i.category] = (catCounts[i.category] || 0) + 1;
    for (const b of $$('#category button')) {
      const v = b.dataset.value;
      b.setAttribute('aria-pressed', String(v === state.category));
      b.className = v === 'all' ? '' : CATEGORY_CLASS[v] || '';
      b.title = v === 'all' ? '' : `${catCounts[v] || 0} 件`;
    }

    const sel = $('#source');
    const sources = [...new Set(state.data.feed.map((i) => i.source).filter(Boolean))].sort();
    sel.replaceChildren(h('option', { value: 'all' }, 'すべてのソース'), ...sources.map((s) => h('option', { value: s }, s)));
    if (state.source !== 'all' && !sources.includes(state.source)) state.source = 'all';
    sel.value = state.source;
  }

  function tagChip(tag, { count, active, onclick } = {}) {
    return h('button', {
      class: 'tag' + (active ? ' active' : ''),
      style: `--h:${tagHue(tag)}`,
      type: 'button',
      title: active ? 'タグフィルタを解除' : 'このタグで絞り込み',
      onclick,
    }, '#' + tag, count != null ? h('span', { class: 'n' }, count) : null);
  }

  function toggleTag(tag) {
    if (state.tags.has(tag)) state.tags.delete(tag); else state.tags.add(tag);
    render();
  }

  function renderTagbar(items) {
    const counts = new Map();
    for (const it of items) for (const t of it.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    for (const t of state.tags) if (!counts.has(t)) counts.set(t, 0);
    const sorted = [...counts.entries()]
      .sort((a, b) => (state.tags.has(b[0]) - state.tags.has(a[0])) || b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, Math.max(MAX_TAG_CHIPS, state.tags.size));
    const chips = sorted.map(([t, n]) => tagChip(t, { count: n, active: state.tags.has(t), onclick: () => toggleTag(t) }));
    if (state.tags.size) {
      chips.push(h('button', { class: 'tag clear', type: 'button', onclick: () => { state.tags.clear(); render(); } }, '× クリア'));
    }
    $('#tagbar').replaceChildren(...chips);
  }

  function renderCards(items) {
    const total = state.data[state.tab].length;
    const info = [`${items.length} 件表示`, `全 ${total} 件`];
    if (state.tags.size) info.push(`タグ: ${[...state.tags].join(' AND ')}`);
    $('#result-info').textContent = info.join(' ・ ');
    $('#mark-all').disabled = !items.some((i) => !isRead(i.id));

    const container = $('#cards');
    if (state.errors[state.tab]) {
      container.replaceChildren(emptyState('データを読み込めませんでした', state.errors[state.tab]));
      return;
    }
    const more = state.tab === 'feed' ? moreButton() : null;
    if (!items.length) {
      container.replaceChildren(emptyState(...emptyMessage(total)), more);
      return;
    }
    container.replaceChildren(...items.map((it) => renderCard(state.tab, it)), more);
  }

  // ------------------------------------------------------------ もっと読む（持ち越し候補の追加表示）
  function rebuildFeed() {
    const byId = new Map(state.backlog.map((b) => [b.id, b]));
    const extras = revealed.map((id, i) => byId.get(id) && { ...byId.get(id), extraOrder: i }).filter(Boolean);
    state.data.feed = [...state.feedBase, ...extras];
  }

  /** まだ表示していない未読の候補（現在のカテゴリ・ソースの絞り込みに合うもの）を優先度順に */
  function moreCandidates() {
    const shown = new Set(revealed);
    return state.backlog
      .filter((b) => !shown.has(b.id) && !isRead(b.id))
      .filter((b) => state.category === 'all' || b.category === state.category)
      .filter((b) => state.source === 'all' || b.source === state.source)
      .sort((a, b) => (isPaper(a) - isPaper(b))  // 論文は後回し（ニュース・技術記事を優先）
        || (isMust(b) - isMust(a))
        || ((b.relevance_score || 0) - (a.relevance_score || 0))
        || (b.published || '').localeCompare(a.published || ''));
  }

  function moreButton() {
    const n = moreCandidates().length;
    if (!n) {
      return state.backlog.length ? h('p', { class: 'more-info' }, '追加できる候補はありません（毎朝の取得で補充されます）') : null;
    }
    return h('div', { class: 'more' },
      h('button', { class: 'btn more-btn', type: 'button', onclick: revealMore },
        `＋ もっと読む（${Math.min(MORE_STEP, n)} 件追加）`),
      h('span', { class: 'more-info' }, `評価済みの候補があと ${n} 件あります`));
  }

  function revealMore() {
    const next = moreCandidates().slice(0, MORE_STEP).map((b) => b.id);
    revealed = [...revealed, ...next];
    saveRevealed();
    rebuildFeed();
    render();
  }

  function emptyMessage(total) {
    if (total) return ['該当するアイテムがありません', 'フィルタ（未読/期間/タグ/検索）を変更してみてください。'];
    return {
      feed: ['まだフィードがありません', 'Actions の「Daily Fetch」を手動実行するか、毎朝 7:00 JST の自動実行を待ってください。'],
      stock: ['ストックはまだありません', 'Issue に URL を書いて stock ラベルを付けると、要約付きでここに追加されます。'],
      books: ['読書メモはまだありません', 'Issue タイトルに「『書籍名』 - 第X章: 章タイトル」、本文に箇条書きの学びを書き、book ラベルを付けてください。'],
    }[state.tab];
  }

  function emptyState(title, detail) {
    return h('div', { class: 'empty' }, h('strong', {}, title), detail);
  }

  const slug = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  function renderCard(tab, it) {
    if (tab === 'books' && it.chapters) return renderBookCard(it);
    const url = safeUrl(it.url);
    const card = h('article', { class: 'card' + (isRead(it.id) ? ' is-read' : '') + (isMust(it) ? ' must-watch' : ''), 'data-id': it.id });
    const markOnOpen = () => { if (!isRead(it.id)) toggleRead(it, card, true); };

    // meta
    let meta;
    if (tab === 'feed') {
      if (isMust(it) || it.extra) {
        card.append(h('div', { class: 'card-flags' },
          isMust(it) ? h('span', { class: 'must-badge' }, '🔴 重点ウォッチ') : null,
          it.extra ? h('span', { class: 'extra-badge', title: '「もっと読む」で追加した候補' }, '＋ 追加分') : null));
      }
      meta = [
        h('span', { class: `badge src-${slug(it.source)}` }, it.source),
        it.category ? h('span', { class: `badge cat ${CATEGORY_CLASS[it.category] || ''}` }, it.category) : null,
        it.relevance_score ? h('span', { class: 'score', title: `relevance_score: ${it.relevance_score}/5` },
          '★'.repeat(it.relevance_score)) : null,
        fmtDate(it.published || it.fetched_at),
      ].filter(Boolean);
    } else if (tab === 'stock') {
      meta = [h('span', { class: 'badge' }, hostOf(it.url) || 'link'), fmtDate(it.added_at)];
    } else {
      meta = [h('span', { class: 'badge' }, '📖 BOOK'), fmtDate(it.added_at)];
    }
    card.append(h('div', { class: 'meta' }, ...meta.map((m) => (m instanceof Node ? m : h('span', {}, m))), h('span', { class: 'unread-dot', title: '未読' })));

    // title
    if (tab === 'books') {
      card.append(h('h3', {}, it.book || it.title, it.chapter ? h('span', { class: 'chapter' }, it.chapter) : null));
    } else {
      card.append(h('h3', {}, url
        ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', onclick: markOnOpen, onauxclick: markOnOpen }, it.title || url)
        : it.title));
    }
    if (it.authors && it.authors.length) card.append(h('p', { class: 'authors' }, it.authors.join(', ')));

    // body
    const summary = (it.summary || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (summary.length) card.append(h('ul', { class: 'summary' }, summary.map((s) => h('li', {}, s))));
    if (it.impact) card.append(h('p', { class: 'relevance' }, h('span', { class: 'label' }, '💡 業務への示唆'), it.impact));
    else if (it.relevance) card.append(h('p', { class: 'relevance' }, h('span', { class: 'label' }, '💡 実務との接点'), it.relevance));
    if (it.note) card.append(h('p', { class: 'note' }, h('span', { class: 'label' }, '📝 メモ'), it.note));
    if (it.learnings && it.learnings.length) {
      card.append(h('ul', { class: 'learnings' }, it.learnings.map((l) => h('li', {}, l))));
    }
    if (it.memo) card.append(h('p', { class: 'note' }, h('span', { class: 'label' }, '📝 メモ'), it.memo));

    if (it.tags && it.tags.length) {
      card.append(h('div', { class: 'tags' }, it.tags.map((t) => tagChip(t, { active: state.tags.has(t), onclick: () => toggleTag(t) }))));
    }

    // footer
    const toggle = h('button', { class: 'read-toggle', type: 'button' });
    toggle.addEventListener('click', () => toggleRead(it, card, !isRead(it.id)));
    const issueUrl = safeUrl(it.issue_url);
    card.append(h('div', { class: 'card-footer' },
      issueUrl ? h('a', { href: issueUrl, target: '_blank', rel: 'noopener' }, `Issue #${it.issue_number}`) : null,
      h('span', { class: 'spacer' }),
      toggle));
    syncCard(card, it);
    return card;
  }

  /** 読書メモ: 1冊 = 1カード、章は折りたたみで並べる */
  function renderBookCard(b) {
    const card = h('article', { class: 'card book' + (isRead(b.id) ? ' is-read' : ''), 'data-id': b.id });
    card.append(h('div', { class: 'meta' },
      h('span', { class: 'badge' }, '📖 BOOK'),
      h('span', {}, `${b.chapters.length} 章`),
      h('span', {}, `更新 ${fmtDate(b.updated_at)}`),
      h('span', { class: 'unread-dot', title: '未読（新しい章あり）' })));
    card.append(h('h3', {}, b.book_title));

    const chapters = b.chapters.map((c, idx) => {
      const lines = (c.content || '').split('\n')
        .map((l) => l.replace(/^\s*(?:[-*+・•]\s*|\d+[.)．]\s+)/, '').trim()).filter(Boolean);
      const issueUrl = safeUrl(c.issue_url);
      return h('details', { class: 'chapter-item', open: b.chapters.length === 1 || idx === b.chapters.length - 1 },
        h('summary', {}, h('span', { class: 'chapter-title' }, c.chapter_title),
          h('span', { class: 'chapter-meta' }, `${lines.length} 件 ・ ${fmtDate(c.created_at)}`)),
        lines.length ? h('ul', { class: 'learnings' }, lines.map((l) => h('li', {}, l))) : null,
        c.memo ? h('p', { class: 'note' }, h('span', { class: 'label' }, '📝 メモ'), c.memo) : null,
        issueUrl ? h('a', { class: 'chapter-issue', href: issueUrl, target: '_blank', rel: 'noopener' }, `Issue #${c.issue_number}`) : null);
    });
    card.append(h('div', { class: 'chapters' }, chapters));

    if (b.tags && b.tags.length) {
      card.append(h('div', { class: 'tags' }, b.tags.map((t) => tagChip(t, { active: state.tags.has(t), onclick: () => toggleTag(t) }))));
    }
    const toggle = h('button', { class: 'read-toggle', type: 'button' });
    toggle.addEventListener('click', () => toggleRead(b, card, !isRead(b.id)));
    card.append(h('div', { class: 'card-footer' }, h('span', { class: 'spacer' }), toggle));
    syncCard(card, b);
    return card;
  }

  function syncCard(card, it) {
    const r = isRead(it.id);
    card.classList.toggle('is-read', r);
    $('.read-toggle', card).textContent = r ? '↺ 未読に戻す' : '✓ 既読にする';
  }

  /** カードはその場で更新し、フィルタの再適用は次の操作時に行う（クリック直後に消えないように） */
  function toggleRead(it, card, value) {
    setRead(it.id, value);
    saveRead();
    syncCard(card, it);
    updateCounts();
  }

  // ------------------------------------------------------------ events
  function setTab(tab) {
    if (!(tab in TABS) || tab === state.tab) return;
    state.tab = tab;
    state.tags.clear();
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    render();
  }

  function bindEvents() {
    for (const btn of $$('.tab')) btn.addEventListener('click', () => setTab(btn.dataset.tab));
    window.addEventListener('hashchange', () => setTab(tabFromHash() || 'feed'));

    let timer;
    $('#q').addEventListener('input', (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => { state.q = e.target.value; render(); }, 150);
    });
    for (const b of $$('#read-filter button')) {
      b.addEventListener('click', () => { prefs.readFilter = b.dataset.value; savePrefs(); render(); });
    }
    $('#period').addEventListener('change', (e) => { prefs.period = e.target.value; savePrefs(); render(); });
    $('#source').addEventListener('change', (e) => { state.source = e.target.value; render(); });
    for (const b of $$('#category button')) {
      b.addEventListener('click', () => { state.category = b.dataset.value; render(); });
    }
    $('#mark-all').addEventListener('click', () => {
      const targets = filterItems(state.tab).filter((i) => !isRead(i.id));
      if (!targets.length || !confirm(`表示中の ${targets.length} 件を既読にしますか？`)) return;
      targets.forEach((i) => setRead(i.id, true));
      saveRead();
      render();
    });

    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
      if (e.key === '/' && !typing) { e.preventDefault(); $('#q').focus(); }
      else if (e.key === 'Escape' && document.activeElement === $('#q')) {
        $('#q').value = ''; state.q = ''; $('#q').blur(); render();
      }
    });
  }

  // ------------------------------------------------------------ init
  async function loadData() {
    await Promise.all([...Object.entries(TABS).map(async ([tab, cfg]) => {
      try {
        const res = await fetch(`${cfg.file}?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`${cfg.file}: HTTP ${res.status}`);
        const json = await res.json();
        let items = Array.isArray(json) ? json.filter((i) => i && i.id) : [];
        // 書籍は章が増える・更新されるたびに未読へ戻るよう、章数と更新日を既読キーに含める
        if (tab === 'books') {
          items = items.map((b) => (b.chapters ? { ...b, id: `${b.id}@${b.chapters.length}@${b.updated_at}` } : b));
        }
        state.data[tab] = items;
      } catch (err) {
        state.errors[tab] = String(err.message || err);
      }
    }), loadBacklog()]);
    state.feedBase = state.data.feed;
    const feedUrls = new Set(state.feedBase.map((i) => i.url));
    state.backlog = state.backlog.filter((b) => !feedUrls.has(b.url));  // 翌日以降に掲載された分は除く
    // 候補から消えた（掲載済み・期限切れ）記事は追加済みリストからも外す
    const ids = new Set(state.backlog.map((b) => b.id));
    revealed = revealed.filter((id) => ids.has(id));
    saveRevealed();
    rebuildFeed();
  }

  async function loadBacklog() {
    try {
      const res = await fetch(`data/backlog.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      state.backlog = (Array.isArray(json) ? json : [])
        .filter((b) => b && b.item && b.item.url && b.triage)
        .map((b) => ({ ...b.item, ...b.triage, id: b.item.id || `b:${b.item.url}`, fetched_at: b.evaluated_at, extra: true }));
    } catch { /* 候補が無くても本体の表示には影響させない */ }
  }

  function renderHeader() {
    const latest = state.data.feed.map((i) => i.fetched_at).filter(Boolean).sort().pop();
    $('#updated').textContent = latest ? `最終取得: ${fmtDate(latest, true)}` : 'フィード未取得';
    const repo = detectRepo();
    if (repo) {
      $('#add-stock').href = `https://github.com/${repo}/issues/new?template=stock.yml`;
      $('#add-book').href = `https://github.com/${repo}/issues/new?template=book.yml`;
      $('#header-actions').hidden = false;
    }
  }

  async function init() {
    bindEvents();
    if (!tabFromHash()) history.replaceState(null, '', '#' + state.tab);
    await loadData();
    renderHeader();
    render();
  }

  init();
})();
