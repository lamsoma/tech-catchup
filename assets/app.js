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
    likedOnly: false,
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
        ...(item.chapters || []).flatMap((c) => [c.chapter_title, c.content, c.memo, c.thought]),
      ].filter(Boolean).join('\n').toLowerCase());
    }
    return textCache.get(item);
  }

  /** 検索用: その記事・本・章に書いた自分の考え */
  function notesText(it) {
    if (it.chapters) {
      return [noteOf(`book:${it.baseId}`), ...it.chapters.map((c) => noteOf(`chapter:${c.id}`) || c.thought || '')].join('\n');
    }
    return noteOf(`item:${it.id}`);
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

  // ------------------------------------------------------------ いいね・自分の考え（GitHub の data/user.json に同期）
  // 書き込みには、この端末で登録した GitHub の fine-grained token（このリポジトリの Contents: Read and write）を使う。
  // トークンはこの端末の localStorage にだけ保存し、ページやリポジトリには含めない。
  const TOKEN_KEY = 'tcd.gh.token.v1';
  const REPO_KEY = 'tcd.gh.repo.v1';
  const USER_CACHE_KEY = 'tcd.user.v1';
  const DIRTY_KEY = 'tcd.user.dirty.v1';
  const USER_PATH = 'data/user.json';
  const normalizeUser = (d) => ({
    likes: (d && d.likes && typeof d.likes === 'object') ? d.likes : {},
    notes: (d && d.notes && typeof d.notes === 'object') ? d.notes : {},
  });
  const sync = {
    data: normalizeUser(loadLS(USER_CACHE_KEY, {})),
    sha: null,
    dirty: new Map(loadLS(DIRTY_KEY, [])),  // "likes\tid" / "notes\tkey" → 変更後の値（null は削除）。保存できるまで保持
    timer: null,
  };
  const token = () => localStorage.getItem(TOKEN_KEY) || '';
  const repoName = () => localStorage.getItem(REPO_KEY) || detectRepo() || '';
  const canSync = () => Boolean(token() && repoName());

  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob((b64 || '').replace(/\s/g, '')), (c) => c.charCodeAt(0)));

  function ghContents(method, body) {
    return fetch(`https://api.github.com/repos/${repoName()}/contents/${USER_PATH}`, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  function apiError(res) {
    const hint = { 401: 'トークンが無効か期限切れです', 403: 'トークンにこのリポジトリへの書き込み権限がありません', 404: 'リポジトリが見つからないか、トークンにアクセス権がありません' }[res.status];
    return new Error(`GitHub API ${res.status}${hint ? `（${hint}）` : ''}`);
  }

  async function fetchRemoteUser() {
    const res = await ghContents('GET');
    if (res.status === 404) return { data: normalizeUser({}), sha: null };
    if (!res.ok) throw apiError(res);
    const json = await res.json();
    return { data: normalizeUser(JSON.parse(b64decode(json.content) || '{}')), sha: json.sha };
  }

  /** 未保存の変更をリモートの内容に重ねる（他の端末の変更を消さないように） */
  function applyDirty(base) {
    const d = normalizeUser(JSON.parse(JSON.stringify(base)));
    for (const [k, v] of sync.dirty) {
      const [kind, id] = k.split('\t');
      if (v == null) delete d[kind][id]; else d[kind][id] = v;
    }
    return d;
  }

  function cacheUser() {
    localStorage.setItem(USER_CACHE_KEY, JSON.stringify(sync.data));
    localStorage.setItem(DIRTY_KEY, JSON.stringify([...sync.dirty]));
  }

  function setSync(status, detail = '') {
    const el = $('#sync-status');
    if (!el) return;
    const text = {
      loading: '同期中…', saving: '保存中…', saved: '✓ 同期済み',
      error: '⚠ 同期エラー', offline: '⚙ 同期を設定',
    }[status] || '';
    el.textContent = text;
    el.dataset.status = status;
    el.title = detail || (status === 'offline' ? 'いいね・自分の考えを保存するには同期の設定が必要です' : text);
  }

  async function loadUser() {
    if (canSync()) {
      setSync('loading');
      try {
        const remote = await fetchRemoteUser();
        sync.sha = remote.sha;
        sync.data = applyDirty(remote.data);
        cacheUser();
        if (sync.dirty.size) scheduleSave(0); else setSync('saved');
      } catch (e) {
        setSync('error', String(e.message || e));
      }
    } else {
      // 未設定の端末: 公開中の user.json を読み取り専用で表示（デプロイ時点の内容）
      try {
        const res = await fetch(`${USER_PATH}?t=${Date.now()}`, { cache: 'no-store' });
        if (res.ok) { sync.data = applyDirty(await res.json()); cacheUser(); }
      } catch { /* 無くても表示は続ける */ }
      setSync('offline');
    }
    profileCache = null;
  }

  function updateUser(kind, id, value) {
    sync.dirty.set(`${kind}\t${id}`, value);
    if (value == null) delete sync.data[kind][id]; else sync.data[kind][id] = value;
    profileCache = null;
    cacheUser();
    scheduleSave();
  }

  function scheduleSave(delay = 1200) {
    clearTimeout(sync.timer);
    setSync('saving');
    sync.timer = setTimeout(() => saveUser(), delay);
  }

  async function saveUser(retry = true) {
    if (!sync.dirty.size) { setSync('saved'); return; }
    const sent = new Map(sync.dirty);
    try {
      const res = await ghContents('PUT', {
        message: 'chore(user): いいね・自分の考えを更新',
        content: b64encode(JSON.stringify(sync.data, null, 2) + '\n'),
        ...(sync.sha ? { sha: sync.sha } : {}),
      });
      if ((res.status === 409 || res.status === 422) && retry) {
        // 他の端末が先に保存していた: 最新を取り直して未保存の変更を重ね、もう一度保存
        const remote = await fetchRemoteUser();
        sync.sha = remote.sha;
        sync.data = applyDirty(remote.data);
        cacheUser();
        render();
        return saveUser(false);
      }
      if (!res.ok) throw apiError(res);
      sync.sha = (await res.json()).content.sha;
      for (const [k, v] of sent) if (sync.dirty.get(k) === v) sync.dirty.delete(k);
      cacheUser();
      if (sync.dirty.size) scheduleSave(); else setSync('saved');
    } catch (e) {
      setSync('error', `${e.message || e}（未保存の変更はこの端末に残っています。次回の読み込み時に再送します）`);
    }
  }

  // ---- いいね
  const isLiked = (id) => Object.prototype.hasOwnProperty.call(sync.data.likes, id);

  function requireSync(reason) {
    if (canSync()) return true;
    openSettings(reason);
    return false;
  }

  function toggleLike(it, tab, btn) {
    if (!requireSync('いいねを保存するには、この端末で一度だけ同期を設定してください。')) return;
    const liked = !isLiked(it.id);
    updateUser('likes', it.id, liked ? {
      tab, url: it.url, title: it.title, source: it.source || hostOf(it.url), category: it.category || null,
      tags: it.tags || [], summary: it.summary || '', impact: it.impact || it.relevance || '',
      liked_at: new Date().toISOString(),
    } : null);
    syncLike(btn, it);
  }

  function syncLike(btn, it) {
    const liked = isLiked(it.id);
    btn.textContent = liked ? '♥ いいね' : '♡ いいね';
    btn.setAttribute('aria-pressed', String(liked));
    btn.classList.toggle('liked', liked);
  }

  // ---- レコメンド（いいねした記事のタグ・カテゴリ・ソースとの近さ）
  let profileCache = null;
  function likeProfile() {
    if (profileCache) return profileCache;
    const p = { n: 0, tags: new Map(), cats: new Map(), sources: new Map() };
    const inc = (m, k) => { if (k) m.set(k, (m.get(k) || 0) + 1); };
    for (const l of Object.values(sync.data.likes)) {
      p.n += 1;
      for (const t of l.tags || []) inc(p.tags, String(t).toLowerCase());
      inc(p.cats, l.category);
      inc(p.sources, l.source);
    }
    return (profileCache = p);
  }

  function affinity(it) {
    const p = likeProfile();
    if (!p.n) return 0;
    const tagScore = (it.tags || []).reduce((s, t) => s + (p.tags.get(String(t).toLowerCase()) || 0), 0) / p.n;
    return Math.min(1, tagScore) * 0.6 + ((p.cats.get(it.category) || 0) / p.n) * 0.3 + ((p.sources.get(it.source) || 0) / p.n) * 0.1;
  }
  const RECOMMEND_MIN = 0.45;
  const isRecommended = (it) => likeProfile().n >= 2 && !isLiked(it.id) && affinity(it) >= RECOMMEND_MIN;

  // ---- 自分の考え
  const noteOf = (key) => (sync.data.notes[key] || {}).text || '';

  /** 表示と編集を切り替えられる「自分の考え」欄。fallback は Issue から取り込んだ考え（アプリで編集すると上書き） */
  function thoughtBlock(key, meta, { fallback = '', label = '💭 自分の考え', cta = '💭 考えを書く', placeholder = '' } = {}) {
    const wrap = h('div', { class: 'thought' });
    const draw = () => {
      const text = noteOf(key) || fallback;
      wrap.classList.toggle('has-text', Boolean(text));
      wrap.replaceChildren(...[
        text ? h('div', { class: 'thought-text' }, h('span', { class: 'label' }, label), text) : null,
        h('button', { class: 'thought-edit', type: 'button', onclick: edit }, text ? '✎ 考えを編集' : cta),
      ].filter(Boolean));  // replaceChildren は null を "null" という文字列として挿入するため除外する
    };
    const edit = () => {
      if (!requireSync('自分の考えを保存するには、この端末で一度だけ同期を設定してください。')) return;
      const ta = h('textarea', { class: 'thought-input', rows: '4', placeholder: placeholder || 'どう考えたか・どう活かすか' });
      ta.value = noteOf(key) || fallback;
      const save = () => {
        const text = ta.value.trim();
        updateUser('notes', key, text ? { text, updated_at: new Date().toISOString(), ...meta } : null);
        draw();
      };
      wrap.classList.add('editing');
      wrap.replaceChildren(h('span', { class: 'label' }, label), ta, h('div', { class: 'thought-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => { wrap.classList.remove('editing'); draw(); } }, 'キャンセル'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => { wrap.classList.remove('editing'); save(); } }, '保存')));
      ta.focus();
    };
    draw();
    return wrap;
  }

  // ---- 同期の設定画面
  function openSettings(reason = '') {
    $('#settings-reason').textContent = reason;
    $('#settings-reason').hidden = !reason;
    $('#set-repo').value = repoName();
    $('#set-token').value = '';
    $('#set-token').placeholder = token() ? '登録済み（変更する場合のみ入力）' : 'github_pat_...';
    $('#set-status').textContent = canSync() ? `接続先: ${repoName()}` : '';
    $('#set-clear').hidden = !token();
    $('#settings').showModal();
  }

  async function saveSettings() {
    const repo = $('#set-repo').value.trim();
    const tok = $('#set-token').value.trim();
    const status = $('#set-status');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { status.textContent = 'リポジトリは owner/repo の形式で入力してください。'; return; }
    if (!tok && !token()) { status.textContent = 'トークンを入力してください。'; return; }
    const prev = { tok: localStorage.getItem(TOKEN_KEY), repo: localStorage.getItem(REPO_KEY) };
    localStorage.setItem(REPO_KEY, repo);
    if (tok) localStorage.setItem(TOKEN_KEY, tok);
    status.textContent = '接続を確認しています…';
    try {
      const remote = await fetchRemoteUser();
      sync.sha = remote.sha;
      sync.data = applyDirty(remote.data);
      profileCache = null;
      cacheUser();
      if (sync.dirty.size) scheduleSave(0); else setSync('saved');
      status.textContent = '接続できました。';
      render();
      setTimeout(() => $('#settings').close(), 700);
    } catch (e) {
      if (prev.tok == null) localStorage.removeItem(TOKEN_KEY); else localStorage.setItem(TOKEN_KEY, prev.tok);
      if (prev.repo == null) localStorage.removeItem(REPO_KEY); else localStorage.setItem(REPO_KEY, prev.repo);
      status.textContent = `接続できませんでした: ${e.message || e}`;
    }
  }

  // ------------------------------------------------------------ filtering
  /** いいね一覧: 現在のデータにある記事はそのまま、流れて消えた記事はいいね時の内容で表示 */
  function likedItems(tab) {
    const pool = new Map([...state.data[tab], ...(tab === 'feed' ? state.backlog : [])].map((i) => [i.id, i]));
    return Object.entries(sync.data.likes)
      .filter(([, l]) => (l.tab || 'feed') === tab)
      .map(([id, l]) => ({ ...(pool.get(id) || { ...l, id }), extra: false, liked_at: l.liked_at }));
  }

  function filterItems(tab, { ignoreTags = false } = {}) {
    const likedOnly = state.likedOnly && tab !== 'books';
    const terms = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    let since = null;
    if (tab === 'feed' && prefs.period !== 'all') {
      if (prefs.period === '1') { const d = new Date(); d.setHours(0, 0, 0, 0); since = d.getTime(); }
      else since = Date.now() - Number(prefs.period) * 864e5;
    }
    const source = likedOnly ? likedItems(tab) : state.data[tab];
    const items = source.filter((it) => {
      if (!likedOnly) {  // いいね一覧では既読・期間で絞らない
        if (prefs.readFilter === 'unread' && isRead(it.id)) return false;
        if (prefs.readFilter === 'read' && !isRead(it.id)) return false;
        if (since && !it.extra && !(Date.parse(TABS[tab].dateKey(it)) >= since)) return false;
      }
      if (tab === 'feed' && state.source !== 'all' && it.source !== state.source) return false;
      if (tab === 'feed' && state.category !== 'all' && it.category !== state.category) return false;
      if (terms.length) {
        const s = searchText(it) + '\n' + notesText(it).toLowerCase();
        if (!terms.every((t) => s.includes(t))) return false;
      }
      if (!ignoreTags && state.tags.size) {
        const tags = new Set(it.tags || []);
        for (const t of state.tags) if (!tags.has(t)) return false;
      }
      return true;
    });
    if (likedOnly) return items.sort((a, b) => (b.liked_at || '').localeCompare(a.liked_at || ''));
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
    for (const el of $$('[data-only]')) el.hidden = !el.dataset.only.split(' ').includes(state.tab);
    const likedBtn = $('#liked-filter');
    const likedCount = state.tab === 'books' ? 0 : likedItems(state.tab).length;
    likedBtn.setAttribute('aria-pressed', String(state.likedOnly));
    likedBtn.textContent = `${state.likedOnly ? '♥' : '♡'} いいね${likedCount ? ` ${likedCount}` : ''}`;
    $('#read-filter').classList.toggle('disabled', state.likedOnly);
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
    const more = state.tab === 'feed' && !state.likedOnly ? moreButton() : null;
    if (!items.length) {
      container.replaceChildren(...[emptyState(...emptyMessage(total)), more].filter(Boolean));
      return;
    }
    container.replaceChildren(...items.map((it) => renderCard(state.tab, it)), ...(more ? [more] : []));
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
        || (likeProfile().n ? recScore(b) - recScore(a) : 0)  // いいねがあれば好みに近い順
        || (isMust(b) - isMust(a))
        || ((b.relevance_score || 0) - (a.relevance_score || 0))
        || (b.published || '').localeCompare(a.published || ''));
  }

  /** おすすめ度: 評価スコア＋重点ウォッチ＋いいねした記事との近さ */
  const recScore = (it) => (it.relevance_score || 0) + (isMust(it) ? 0.5 : 0) + 1.5 * affinity(it);

  function moreButton() {
    const n = moreCandidates().length;
    if (!n) {
      return state.backlog.length ? h('p', { class: 'more-info' }, '追加できる候補はありません（毎朝の取得で補充されます）') : null;
    }
    return h('div', { class: 'more' },
      h('button', { class: 'btn more-btn', type: 'button', onclick: revealMore },
        `＋ もっと読む（${likeProfile().n ? 'おすすめ順に' : ''}${Math.min(MORE_STEP, n)} 件追加）`),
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
      feed: ['まだフィードがありません', 'Actions の「Daily Fetch」を手動実行するか、毎朝 6:17 JST の自動実行を待ってください。'],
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
      const rec = isRecommended(it);
      if (isMust(it) || it.extra || rec) {
        card.append(h('div', { class: 'card-flags' },
          isMust(it) ? h('span', { class: 'must-badge' }, '🔴 重点ウォッチ') : null,
          rec ? h('span', { class: 'rec-badge', title: 'いいねした記事とタグ・カテゴリが近い記事' }, '♥ 好みに近い') : null,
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
    if (tab !== 'books') {
      card.append(thoughtBlock(`item:${it.id}`, { tab, title: it.title, url: it.url },
        { placeholder: 'この記事を受けて自分はどう考えるか・業務にどう活かすか' }));
    }

    if (it.tags && it.tags.length) {
      card.append(h('div', { class: 'tags' }, it.tags.map((t) => tagChip(t, { active: state.tags.has(t), onclick: () => toggleTag(t) }))));
    }

    // footer
    const toggle = h('button', { class: 'read-toggle', type: 'button' });
    toggle.addEventListener('click', () => toggleRead(it, card, !isRead(it.id)));
    const issueUrl = safeUrl(it.issue_url);
    let like = null;
    if (tab !== 'books') {
      like = h('button', { class: 'like-btn', type: 'button', title: 'いいね（おすすめに反映されます）' });
      like.addEventListener('click', () => toggleLike(it, tab, like));
      syncLike(like, it);
    }
    card.append(h('div', { class: 'card-footer' },
      like,
      issueUrl ? h('a', { href: issueUrl, target: '_blank', rel: 'noopener' }, `Issue #${it.issue_number}`) : null,
      h('span', { class: 'spacer' }),
      toggle));
    syncCard(card, it);
    return card;
  }

  /** 箇条書き（"  " × 深さ + "- " / "1. " + 本文）を入れ子のリストにする。count は最上位の項目数 */
  function renderLearnings(content) {
    const root = h('ul', { class: 'learnings' });
    const stack = [{ depth: 0, list: root }];
    let count = 0;
    for (const raw of (content || '').split('\n')) {
      if (!raw.trim()) continue;
      const m = raw.match(/^(\s*)(?:([-*+・•])|(\d+)[.)．])\s*(.*)$/);
      const indent = m ? m[1].replace(/\t/g, '    ').length : 0;
      const ordered = Boolean(m && m[3]);
      const text = (m ? m[4] : raw).trim();
      if (!text) continue;
      let depth = Math.floor(indent / 2);
      // 深さが前の項目より2段以上深い場合は1段に詰める
      depth = Math.min(depth, stack[stack.length - 1].depth + 1);
      while (stack.length > 1 && stack[stack.length - 1].depth > depth) stack.pop();
      let top = stack[stack.length - 1];
      if (depth > top.depth) {
        const parentLi = top.list.lastElementChild;
        if (parentLi) {
          const sub = h(ordered ? 'ol' : 'ul', { class: 'sub-list' });
          parentLi.append(sub);
          stack.push((top = { depth, list: sub }));
        }
      }
      if (top.list === root) count += 1;
      top.list.append(h('li', {}, text));
    }
    return { el: count ? root : null, count };
  }

  /* ---------- Markdown（SKILL.md など、箇条書き以外の学び）の表示。innerHTML は使わない ---------- */
  const MD_LIST_RE = /^(\s*)(?:([-*+・•])|(\d+)[.)．])\s+(.*)$/;

  /** インライン: `code` / **太字** / [リンク](https://…) / 素の URL */
  function mdInline(text) {
    const out = [];
    const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>」』）)]+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      if (m[1] != null) out.push(h('code', {}, m[1]));
      else if (m[2] != null) out.push(h('strong', {}, m[2]));
      else {
        const url = safeUrl(m[4] || m[5]);
        out.push(url ? h('a', { href: url, target: '_blank', rel: 'noopener' }, m[3] || m[5]) : m[0]);
      }
      last = re.lastIndex;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  /** 箇条書きの行（インデント幅は相対で判定）を入れ子の ul / ol にする */
  function mdList(lines) {
    const items = [];
    for (const raw of lines) {
      const line = raw.replace(/\t/g, '    ');
      const m = line.match(MD_LIST_RE);
      if (m) items.push({ indent: m[1].length, ordered: Boolean(m[3]), start: m[3], text: m[4] });
      else if (items.length) items[items.length - 1].text += ' ' + line.trim(); // 折り返し行
    }
    const first = items[0];
    const root = h(first && first.ordered ? 'ol' : 'ul', { class: 'md-list', start: first && first.ordered && first.start !== '1' ? first.start : null });
    const stack = [{ indent: first ? first.indent : 0, list: root }];
    for (const it of items) {
      while (stack.length > 1 && it.indent < stack[stack.length - 1].indent) stack.pop();
      let top = stack[stack.length - 1];
      if (it.indent > top.indent && top.list.lastElementChild) {
        const sub = h(it.ordered ? 'ol' : 'ul', { class: 'md-list' });
        top.list.lastElementChild.append(sub);
        stack.push((top = { indent: it.indent, list: sub }));
      }
      top.list.append(h('li', {}, mdInline(it.text)));
    }
    return root;
  }

  function mdTable(lines) {
    const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const [head, , ...rows] = lines;
    return h('div', { class: 'md-table-wrap' }, h('table', { class: 'md-table' },
      h('thead', {}, h('tr', {}, cells(head).map((c) => h('th', {}, mdInline(c))))),
      h('tbody', {}, rows.map((r) => h('tr', {}, cells(r).map((c) => h('td', {}, mdInline(c))))))));
  }

  /** Markdown を DOM にする。先頭の frontmatter（--- ～ ---）は SKILL の情報として別に返す */
  function renderMarkdown(src) {
    let lines = (src || '').replace(/\r\n/g, '\n').split('\n');
    const front = {};
    if (lines[0] && lines[0].trim() === '---') {
      const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
      if (end > 0) {
        for (const l of lines.slice(1, end)) {
          const m = l.match(/^([\w-]+)\s*:\s*(.*)$/);
          if (m) front[m[1]] = m[2].replace(/^["']|["']$/g, '');
        }
        lines = lines.slice(end + 1);
      }
    }
    const root = h('div', { class: 'md' });
    let para = [];
    const flush = () => {
      if (!para.length) return;
      root.append(h('p', {}, para.flatMap((l, i) => (i ? [h('br'), ...mdInline(l)] : mdInline(l)))));
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const t = line.trim();
      let m;
      if (!t) { flush(); continue; }
      if ((m = t.match(/^(`{3,}|~{3,})\s*(\S*)/))) {
        flush();
        const fence = m[1];
        const code = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) code.push(lines[i]);
        root.append(h('pre', { class: 'md-code' }, h('code', {}, code.join('\n'))));
        continue;
      }
      if ((m = t.match(/^(#{1,6})\s+(.*?)\s*#*$/))) {
        flush();
        root.append(h(`h${Math.min(m[1].length + 3, 6)}`, { class: `md-h md-h${m[1].length}` }, mdInline(m[2])));
        continue;
      }
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(t)) { flush(); root.append(h('hr')); continue; }
      if (t.startsWith('>')) {
        flush();
        const quote = [];
        for (; i < lines.length && lines[i].trim().startsWith('>'); i++) quote.push(lines[i].trim().replace(/^>\s?/, ''));
        i--;
        root.append(h('blockquote', {}, renderMarkdown(quote.join('\n')).el));
        continue;
      }
      if (t.startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        flush();
        const rows = [];
        for (; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(lines[i]);
        i--;
        root.append(mdTable(rows));
        continue;
      }
      if (MD_LIST_RE.test(line)) {
        flush();
        const list = [];
        for (; i < lines.length; i++) {
          const l = lines[i];
          if (MD_LIST_RE.test(l) || (l.trim() && /^\s+/.test(l) && list.length)) list.push(l);
          else if (!l.trim() && i + 1 < lines.length && MD_LIST_RE.test(lines[i + 1]) && /^\s+/.test(lines[i + 1])) continue;
          else break;
        }
        i--;
        root.append(mdList(list));
        continue;
      }
      para.push(t);
    }
    flush();
    return { el: root, front };
  }

  /** 章の本文。format: "markdown" は Markdown として、それ以外は従来どおり箇条書きとして表示 */
  function renderChapterBody(c) {
    if (c.format !== 'markdown') {
      const l = renderLearnings(c.content);
      return { el: l.el, label: `${l.count} 件` };
    }
    const { el, front } = renderMarkdown(c.content);
    const isSkill = Boolean(front.name);
    const copy = h('button', { class: 'md-copy', type: 'button' }, isSkill ? '📋 SKILL.md をコピー' : '📋 原文をコピー');
    copy.addEventListener('click', async () => {
      const label = copy.textContent;
      try {
        await navigator.clipboard.writeText(c.content);
        copy.textContent = '✓ コピーしました';
      } catch {
        copy.textContent = 'コピーできませんでした';
      }
      setTimeout(() => { copy.textContent = label; }, 1800);
    });
    const head = isSkill
      ? h('div', { class: 'skill-head' },
        h('div', {}, h('span', { class: 'skill-badge' }, '🛠 SKILL'), h('code', { class: 'skill-name' }, front.name), copy),
        front.description ? h('p', { class: 'skill-desc' }, front.description) : null)
      : h('div', { class: 'md-tools' }, copy);
    return { el: h('div', { class: 'md-body' }, head, el), label: isSkill ? 'SKILL' : 'Markdown' };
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
    card.append(thoughtBlock(`book:${b.baseId}`, { kind: 'book', title: b.book_title },
      { label: '💭 この本について', cta: '💭 この本について考えを書く', placeholder: '本全体を通して考えたこと・どう活かすか' }));

    const chapters = b.chapters.map((c, idx) => {
      const learnings = renderChapterBody(c);
      const issueUrl = safeUrl(c.issue_url);
      return h('details', { class: 'chapter-item', open: b.chapters.length === 1 || idx === b.chapters.length - 1 },
        h('summary', {}, h('span', { class: 'chapter-title' }, c.chapter_title),
          h('span', { class: 'chapter-meta' }, `${learnings.label} ・ ${fmtDate(c.created_at)}`)),
        learnings.el,
        c.memo ? h('p', { class: 'note' }, h('span', { class: 'label' }, '📝 メモ'), c.memo) : null,
        thoughtBlock(`chapter:${c.id}`, { kind: 'chapter', title: `${b.book_title} / ${c.chapter_title}` },
          { fallback: c.thought || '', placeholder: 'この章を受けて自分はどう考えるか・どう活かすか' }),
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
    $('#liked-filter').addEventListener('click', () => { state.likedOnly = !state.likedOnly; render(); });

    // 同期の設定
    $('#sync-status').addEventListener('click', () => openSettings());
    $('#set-save').addEventListener('click', saveSettings);
    $('#set-cancel').addEventListener('click', () => $('#settings').close());
    $('#set-clear').addEventListener('click', () => {
      if (!confirm('この端末からトークンを削除しますか？（GitHub 上のトークン自体は GitHub の設定画面で削除してください）')) return;
      localStorage.removeItem(TOKEN_KEY);
      $('#set-status').textContent = 'トークンを削除しました。';
      $('#set-clear').hidden = true;
      setSync('offline');
    });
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
          items = items.map((b) => (b.chapters ? { ...b, baseId: b.id, id: `${b.id}@${b.chapters.length}@${b.updated_at}` } : b));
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
    await Promise.all([loadData(), loadUser()]);
    renderHeader();
    render();
  }

  init();
})();
