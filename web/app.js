(function () {
  'use strict';

  const DATA = window.__TM_DATA__;
  if (!DATA || !DATA.datasets || !DATA.players) {
    document.body.innerHTML = '<p style="padding:40px;color:#eef5f1">数据加载失败，请检查 data.js 是否存在。</p>';
    return;
  }

  const BASE_YEAR = DATA.indexBaseYear || 2026;
  const RATE_SCENARIOS = { flat2: 0.02, flat5: 0.05, flat8: 0.08 };
  const SCENARIO_LABELS = { market: '市场指数', flat2: '固定 2%/年', flat5: '固定 5%/年', flat8: '固定 8%/年' };
  const PALETTE = ['#4ade80', '#f6c453', '#60a5fa', '#f472b6', '#a78bfa', '#34d399', '#fb923c', '#22d3ee', '#f87171', '#a3e635'];

  const state = {
    dataset: 't1',
    search: '',
    status: 'all',
    origin: 'all',
    sortKey: 'rank',
    sortDir: 'asc',
    page: 1,
    pageSize: 15,
    scenario: 'market',
    modalPlayerId: null,
    compareId: null,
    compareOpen: false,
    chartMode: 'nominal',
  };

  const els = {};
  const runtime = { t3Cache: {}, lastFocus: null, shareUrl: null };

  const ICONS = {
    trophy: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4a2 2 0 0 0 0 4h1.5M17 6h3a2 2 0 0 1 0 4h-1.5"/></svg>',
    star: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9L12 3z"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18M16 14h2"/></svg>',
    layers: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5M3 16l9 5 9-5"/></svg>',
  };

  /* ---------- Basic helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function normalizeText(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[øØ]/g, 'o')
      .replace(/[ß]/g, 'ss')
      .replace(/[łŁ]/g, 'l')
      .replace(/[đĐ]/g, 'd')
      .replace(/[æÆ]/g, 'ae')
      .toLowerCase();
  }

  function fmtMoney(v) {
    if (v == null) return '—';
    const n = Number(v);
    if (!isFinite(n)) return '—';
    if (n >= 1e9) return '€' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) {
      const m = Math.round((n / 1e6) * 10) / 10;
      return '€' + (Number.isInteger(m) ? String(m) : m.toFixed(1)) + 'M';
    }
    if (n >= 1e3) return '€' + Math.round(n / 1e3) + 'K';
    return '€' + Math.round(n);
  }

  function initials(name) {
    const parts = String(name).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function parseMs(iso) {
    if (!iso) return 0;
    const p = String(iso).slice(0, 10).split('-').map(Number);
    if (p.length !== 3 || p.some((x) => !isFinite(x))) return 0;
    return Date.UTC(p[0], p[1] - 1, p[2]);
  }

  function formatMs(ms) {
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function showToast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => els.toast.classList.remove('show'), 2200);
  }

  /* ---------- Data helpers ---------- */
  const ALL_PLAYERS = Object.values(DATA.players);
  const MARKET_FACTORS = {};
  (DATA.inflationIndex || []).forEach((d) => { MARKET_FACTORS[d.year] = d.factor; });
  const INDEX_MIN_YEAR = Math.min.apply(null, Object.keys(MARKET_FACTORS).map(Number));
  const INDEX_MAX_YEAR = Math.max.apply(null, Object.keys(MARKET_FACTORS).map(Number));

  function playerById(id) { return DATA.players[String(id)]; }
  function currentDs() { return DATA.datasets[state.dataset]; }
  function datasetIds() { return currentDs().playerIds; }
  function isT3() { return state.dataset === 't3'; }

  function marketFactor(year) {
    if (year in MARKET_FACTORS) return MARKET_FACTORS[year];
    if (year < INDEX_MIN_YEAR) return MARKET_FACTORS[INDEX_MIN_YEAR] || 1;
    return 1;
  }

  function scenarioFactor(year, scenario) {
    const sc = scenario || state.scenario;
    if (sc === 'market') return marketFactor(year);
    const r = RATE_SCENARIOS[sc] || 0;
    return Math.pow(1 + r, Math.max(0, BASE_YEAR - year));
  }

  function scenarioMetricsForPlayer(p, scenario) {
    const sc = scenario || state.scenario;
    if (sc === 'market') {
      return { peakAdj: p.peakAdj, peakAdjDate: p.peakAdjDate, weightedAvgAdj: p.weightedAvgAdj };
    }
    const hist = p.history || [];
    let best = 0, bestDate = null;
    const pts = [];
    for (let i = 0; i < hist.length; i++) {
      const date = hist[i][0];
      const nom = hist[i][1];
      const y = Number(date.slice(0, 4));
      const v = nom * scenarioFactor(y, sc);
      pts.push({ d: parseMs(date), v });
      if (v > best || (v === best && (!bestDate || date > bestDate))) {
        best = v;
        bestDate = date;
      }
    }
    const startMs = parseMs(p.startDate);
    const endMs = Math.max(parseMs(p.endDate), pts.length ? pts[pts.length - 1].d : startMs);
    let acc = 0;
    for (let i = 0; i < pts.length; i++) {
      const next = i + 1 < pts.length ? pts[i + 1].d : endMs;
      acc += pts[i].v * Math.max(0, next - pts[i].d);
    }
    const total = Math.max(1, endMs - startMs);
    return {
      peakAdj: Math.round(best),
      peakAdjDate: bestDate,
      weightedAvgAdj: Math.round(acc / total),
    };
  }

  function computeT3Metrics(scenario) {
    const sc = scenario || state.scenario;
    if (runtime.t3Cache[sc]) return runtime.t3Cache[sc];
    const ids = DATA.datasets.t3.playerIds;
    const metrics = {};
    if (sc === 'market') {
      ids.forEach((id) => {
        const p = DATA.players[id];
        metrics[id] = {
          peakAdj: p.peakAdj,
          peakAdjDate: p.peakAdjDate,
          weightedAvgAdj: p.weightedAvgAdj,
          peakRank: p.ranks.t3,
          weightedRank: p.t3WeightedRankAdj,
        };
      });
    } else {
      ids.forEach((id) => {
        const p = DATA.players[id];
        const m = scenarioMetricsForPlayer(p, sc);
        metrics[id] = { peakAdj: m.peakAdj, peakAdjDate: m.peakAdjDate, weightedAvgAdj: m.weightedAvgAdj, peakRank: 0, weightedRank: 0 };
      });
      const byPeak = ids.slice().sort((a, b) => (metrics[b].peakAdj - metrics[a].peakAdj) || (metrics[b].weightedAvgAdj - metrics[a].weightedAvgAdj) || DATA.players[a].name.localeCompare(DATA.players[b].name));
      byPeak.forEach((id, i) => { metrics[id].peakRank = i + 1; });
      const byWa = ids.slice().sort((a, b) => (metrics[b].weightedAvgAdj - metrics[a].weightedAvgAdj) || (metrics[b].peakAdj - metrics[a].peakAdj) || DATA.players[a].name.localeCompare(DATA.players[b].name));
      byWa.forEach((id, i) => { metrics[id].weightedRank = i + 1; });
    }
    runtime.t3Cache[sc] = metrics;
    return metrics;
  }

  function getT3Metric(p, key) {
    const m = computeT3Metrics()[p.id];
    return m ? m[key] : null;
  }

  function getRank(p) { return isT3() ? getT3Metric(p, 'peakRank') : p.ranks.t1; }
  function getPeak(p) { return isT3() ? getT3Metric(p, 'peakAdj') : p.peakRaw; }
  function getPeakDate(p) { return isT3() ? getT3Metric(p, 'peakAdjDate') : p.peakRawDate; }
  function getWeighted(p) { return isT3() ? getT3Metric(p, 'weightedAvgAdj') : p.weightedAvg; }
  function getWeightedRank(p) { return isT3() ? getT3Metric(p, 'weightedRank') : p.ranks.t1; }
  function getRankChange(p) { return isT3() ? (p.t3WeightedRankRaw - getT3Metric(p, 'weightedRank')) : null; }

  function scenarioShortLabel() {
    if (state.scenario === 'market') return '';
    const r = RATE_SCENARIOS[state.scenario] || 0;
    return `${Math.round(r * 100)}%`;
  }

  function matchQuery(p, q) {
    if (!q) return true;
    const hay = normalizeText([p.name, p.club, p.nationality, p.position].join(' '));
    const tokens = q.split(/\s+/).filter(Boolean);
    return tokens.every((t) => hay.includes(t));
  }

  /* ---------- Filtering & sorting ---------- */
  function sortValue(p, key) {
    switch (key) {
      case 'rank': return getRank(p);
      case 'peak': return getPeak(p);
      case 'peakRaw': return p.peakRaw;
      case 'weighted': return getWeighted(p);
      case 'weightedRaw': return p.weightedAvg;
      case 'weightedRankChange': return getRankChange(p);
      case 'current': return p.current;
      case 'coverageYears': return p.coverageYears;
      case 'status': return p.status === '现役' ? 1 : 0;
      case 'inOriginal': return p.inOriginal === '新进' ? 2 : (p.inOriginal === '保留' ? 1 : 0);
      default: return p[key];
    }
  }

  function cmpPlayers(a, b, key, dir) {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    const an = va == null || va === '';
    const bn = vb == null || vb === '';
    if (an && bn) return a.name.localeCompare(b.name, 'zh');
    if (an) return 1;
    if (bn) return -1;
    let res;
    if (typeof va === 'number' && typeof vb === 'number') res = va - vb;
    else res = String(va).localeCompare(String(vb), 'zh');
    if (res === 0) res = a.name.localeCompare(b.name, 'zh');
    return dir === 'asc' ? res : -res;
  }

  function filteredMain() {
    const q = normalizeText(state.search.trim());
    const arr = [];
    const ids = datasetIds();
    for (let i = 0; i < ids.length; i++) {
      const p = DATA.players[ids[i]];
      if (!p) continue;
      if (state.status === 'active' && p.status !== '现役') continue;
      if (state.status === 'retired' && p.status !== '退役') continue;
      if (state.dataset === 't3') {
        if (state.origin === 'kept' && p.inOriginal !== '保留') continue;
        if (state.origin === 'new' && p.inOriginal !== '新进') continue;
      }
      if (q && !matchQuery(p, q)) continue;
      arr.push(p);
    }
    arr.sort((a, b) => cmpPlayers(a, b, state.sortKey, state.sortDir));
    return arr;
  }

  function filteredExtras() {
    const q = normalizeText(state.search.trim());
    if (!q) return [];
    const inDs = new Set(datasetIds());
    const res = [];
    for (let i = 0; i < ALL_PLAYERS.length; i++) {
      const p = ALL_PLAYERS[i];
      if (inDs.has(p.id)) continue;
      if (state.status === 'active' && p.status !== '现役') continue;
      if (state.status === 'retired' && p.status !== '退役') continue;
      if (!matchQuery(p, q)) continue;
      res.push(p);
    }
    res.sort((a, b) => (b.peakRaw - a.peakRaw) || a.name.localeCompare(b.name));
    return res;
  }

  /* ---------- Columns ---------- */
  function getColumns() {
    if (!isT3()) {
      return [
        { key: 'rank', label: '加权平均排名', sortKey: 'rank', type: 'rank', align: 'center', cls: 'th-center' },
        { key: 'name', label: '球员', sortKey: 'name', type: 'player' },
        { key: 'position', label: '位置', sortKey: 'position', type: 'text', cls: 'col-position' },
        { key: 'club', label: '俱乐部', sortKey: 'club', type: 'text', cls: 'col-club' },
        { key: 'status', label: '状态', sortKey: 'status', type: 'status' },
        { key: 'current', label: '当前身价', sortKey: 'current', type: 'money', align: 'right', get: (p) => p.current },
        { key: 'weighted', label: '加权平均身价', sortKey: 'weighted', type: 'money', align: 'right', primary: true, get: (p) => p.weightedAvg },
        { key: 'peak', label: '巅峰身价', sortKey: 'peak', type: 'money', align: 'right', get: (p) => p.peakRaw },
        { key: 'coverageYears', label: '覆盖年数', sortKey: 'coverageYears', type: 'years', align: 'right', cls: 'col-coverage', get: (p) => p.coverageYears },
      ];
    }
    const sfx = scenarioShortLabel();
    const scTag = sfx ? ` (${sfx})` : '';
    const isMarket = state.scenario === 'market';
    return [
      { key: 'rank', label: isMarket ? '通胀巅峰排名' : '情景巅峰排名', sortKey: 'rank', type: 'rank', align: 'center', cls: 'th-center', get: (p) => getRank(p) },
      { key: 'name', label: '球员', sortKey: 'name', type: 'player' },
      { key: 'position', label: '位置', sortKey: 'position', type: 'text', cls: 'col-position' },
      { key: 'club', label: '俱乐部', sortKey: 'club', type: 'text', cls: 'col-club' },
      { key: 'status', label: '状态', sortKey: 'status', type: 'status' },
      { key: 'current', label: '当前身价', sortKey: 'current', type: 'money', align: 'right', get: (p) => p.current },
      { key: 'peak', label: `调整后巅峰${scTag}`, sortKey: 'peak', type: 'money', align: 'right', gold: true, get: (p) => getPeak(p) },
      { key: 'peakRaw', label: '原始巅峰', sortKey: 'peakRaw', type: 'money', align: 'right', get: (p) => p.peakRaw },
      { key: 'weighted', label: `调整后加权平均${scTag}`, sortKey: 'weighted', type: 'money', align: 'right', primary: true, get: (p) => getWeighted(p) },
      { key: 'weightedRankChange', label: '加权排名变化', sortKey: 'weightedRankChange', type: 'change', align: 'right', get: (p) => getRankChange(p) },
      { key: 'weightedRaw', label: '原始加权平均', sortKey: 'weightedRaw', type: 'money', align: 'right', get: (p) => p.weightedAvg },
      { key: 'coverageYears', label: '覆盖年数', sortKey: 'coverageYears', type: 'years', align: 'right', cls: 'col-coverage', get: (p) => p.coverageYears },
      { key: 'inOriginal', label: '巅峰Top100', sortKey: 'inOriginal', type: 'origin', align: 'center', cls: 'th-center', get: (p) => p.inOriginal },
    ];
  }

  /* ---------- Render: header / KPI / notes / inflation ---------- */
  function renderStaticDates() {
    if (els.updateDate) els.updateDate.textContent = DATA.updatedAt;
    if (els.footerDate) els.footerDate.textContent = DATA.updatedAt;
  }

  function renderKpis() {
    const ids = datasetIds();
    const ps = ids.map((id) => DATA.players[id]).filter(Boolean);
    const scLabel = SCENARIO_LABELS[state.scenario] || '';
    let topWA = ps[0], topPeak = ps[0], topCur = null;
    ps.forEach((p) => {
      if (getWeightedRank(p) < getWeightedRank(topWA)) topWA = p;
      if (getPeak(p) > getPeak(topPeak)) topPeak = p;
      if (p.current != null && (!topCur || p.current > topCur.current)) topCur = p;
    });
    const active = ps.filter((p) => p.status === '现役').length;
    const retired = ps.length - active;
    const kept = ps.filter((p) => p.inOriginal === '保留').length;
    const threshold = isT3() ? DATA.thresholds.t3 : DATA.thresholds.t1;
    const scNote = isT3() && state.scenario !== 'market' ? ` · ${scLabel}情景` : '';

    const cards = [
      {
        label: isT3() ? (state.scenario === 'market' ? '通胀加权榜首' : '情景加权榜首') : '加权平均榜首',
        value: fmtMoney(getWeighted(topWA)),
        sub: `${topWA.name} · 覆盖 ${topWA.coverageYears.toFixed(1)} 年${scNote}`,
        icon: ICONS.trophy,
        gold: false,
      },
      {
        label: isT3() ? (state.scenario === 'market' ? '通胀调整巅峰榜首' : '情景调整巅峰榜首') : '巅峰身价榜首',
        value: fmtMoney(getPeak(topPeak)),
        sub: `${topPeak.name} · ${getPeakDate(topPeak) || '—'}`,
        icon: ICONS.star,
        gold: true,
      },
      {
        label: '当前身价榜首',
        value: topCur ? fmtMoney(topCur.current) : '—',
        sub: topCur ? `${topCur.name} · ${topCur.club}` : '—',
        icon: ICONS.wallet,
        gold: false,
      },
      {
        label: '榜单结构',
        value: isT3() ? `新进 ${100 - kept} / 保留 ${kept}` : `${active} 现役 / ${retired} 退役`,
        sub: isT3()
          ? `现役 ${active} · 退役 ${retired} · 分数线 ${fmtMoney(threshold)}`
          : `加权平均分数线 ${fmtMoney(threshold)} · 覆盖 2004–2026`,
        icon: ICONS.layers,
        gold: isT3(),
        text: true,
      },
    ];

    els.kpiGrid.innerHTML = cards
      .map(
        (c) => `<div class="kpi-card ${c.gold ? 'gold' : ''}">
          <div class="kpi-head"><span class="kpi-label">${esc(c.label)}</span><span class="kpi-icon">${c.icon}</span></div>
          <div class="kpi-value ${c.text ? 'text' : ''}">${esc(c.value)}</div>
          <div class="kpi-sub" title="${esc(c.sub)}">${esc(c.sub)}</div>
        </div>`
      )
      .join('');
  }

  function renderNotes() {
    const ds = currentDs();
    const lines = (ds.notes || []).filter(
      (l) => l && !/^德转.*Top100/.test(l) && !/^生成日期/.test(l)
    );
    els.methodNotes.innerHTML = lines
      .map((raw) => {
        const isSub = /^\s+/.test(raw) || /^\s*[-–]/.test(raw);
        const text = raw.trim();
        let cls = 'note-line';
        if (isSub) cls += ' sub';
        else if (/^(数据来源|口径说明)[:：]?$/.test(text)) cls += ' heading';
        return `<p class="${cls}">${esc(text)}</p>`;
      })
      .join('');
  }

  function renderInflationPanel() {
    if (!isT3()) {
      els.inflationSubtitle.textContent = '通胀指数仅用于表3：把历史身价统一换算为 2026 年欧元';
      els.inflationBody.innerHTML = `<div class="infl-empty">
        表3 引入了足球市场身价通胀指数：以「当年身价最高的 100 名球员的平均身价」作为年度价格水平，把 2004 年以来的每条历史估值换算成 2026 年欧元。例如 2004 年系数为 ×5.32，2012 年 ×2.48，2018 年 ×1.09。
        <br><button class="btn-accent" id="goT3Btn" type="button">切换到表3 · 查看通胀重排</button>
      </div>`;
      const btn = document.getElementById('goT3Btn');
      if (btn) btn.addEventListener('click', () => switchDataset('t3'));
      return;
    }

    const idx = DATA.inflationIndex;
    const sc = state.scenario;
    const isMarket = sc === 'market';
    const pickYears = [2004, 2010, 2014, 2018, 2022, 2026];
    const factorForYear = (y) => scenarioFactor(y, sc);
    const chips = pickYears
      .map((y) => `<span class="infl-chip">${y} 年 <b>×${factorForYear(y).toFixed(2)}</b></span>`)
      .join('');

    els.inflationSubtitle.textContent = isMarket
      ? '以「当年身价最高 100 名球员的平均身价」为年度指数，基准 2026=1；历史估值乘以对应年份系数换算为 2026 欧元'
      : `当前情景：${SCENARIO_LABELS[sc]}；柱状为市场指数，虚线为当前情景系数（基准 2026=1）`;

    const W = 760, H = 250, M = { l: 48, r: 18, t: 26, b: 36 };
    const pw = W - M.l - M.r, ph = H - M.t - M.b;
    const scenarioVals = idx.map((d) => factorForYear(d.year));
    const maxF = Math.ceil(Math.max(Math.max.apply(null, idx.map((d) => d.factor)), Math.max.apply(null, scenarioVals)));
    const slot = pw / idx.length;
    const barW = Math.max(6, Math.min(18, slot * 0.58));
    const y = (v) => M.t + ph - (v / maxF) * ph;
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="足球市场通胀系数年度柱状图">`;
    for (let t = 0; t <= maxF; t++) {
      const yy = y(t);
      svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="rgba(255,255,255,0.07)"/>`;
      svg += `<text x="${M.l - 9}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8b9f95">×${t}</text>`;
    }
    idx.forEach((d, i) => {
      const cx = M.l + slot * i + slot / 2;
      const bh = Math.max(2, (d.factor / maxF) * ph);
      const by = M.t + ph - bh;
      const fill = d.factor >= 2 ? 'rgba(246,196,83,0.82)' : 'rgba(74,222,128,0.82)';
      svg += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}"><title>${d.year} 年：市场系数 ×${d.factor.toFixed(3)}（年度 Top100 平均身价 ${fmtMoney(d.level)}）</title></rect>`;
      const step = idx.length > 14 ? 3 : 1;
      if (i === 0 || i === idx.length - 1 || i % step === 0) {
        svg += `<text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#8b9f95">${d.year}</text>`;
      }
    });
    if (!isMarket) {
      const pts = idx.map((d, i) => ({ x: M.l + slot * i + slot / 2, y: y(factorForYear(d.year)), year: d.year, v: factorForYear(d.year) }));
      const line = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
      svg += `<path d="${line}" fill="none" stroke="#f6c453" stroke-width="2" stroke-dasharray="5 4"/>`;
      pts.forEach((pt) => {
        svg += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="2.6" fill="#f6c453"><title>${pt.year} 年：${SCENARIO_LABELS[sc]} 系数 ×${pt.v.toFixed(3)}</title></circle>`;
      });
    }
    svg += '</svg>';
    els.inflationBody.innerHTML = `<div class="infl-chips">${chips}</div><div class="infl-chart-wrap">${svg}</div>`;
  }

  /* ---------- Render: table / cards / extras ---------- */
  function renderHeader(cols) {
    const html = cols
      .map((c) => {
        const sorted = state.sortKey === c.sortKey;
        const arrowCls = sorted ? `sorted ${state.sortDir}` : '';
        const alignCls = c.align === 'right' ? 'th-num' : '';
        const extraCls = c.cls || '';
        return `<th class="${alignCls} ${extraCls}">
          <button class="th-btn ${arrowCls}" data-sort="${esc(c.sortKey)}" type="button" aria-label="按${esc(c.label)}排序">
            <span>${esc(c.label)}</span>
            <span class="sort-icon" aria-hidden="true"><i class="up"></i><i class="down"></i></span>
          </button>
        </th>`;
      })
      .join('');
    els.thead.innerHTML = `<tr>${html}</tr>`;
  }

  function renderCell(p, col) {
    switch (col.type) {
      case 'rank': {
        const r = col.get ? col.get(p) : getRank(p);
        const medal = r === 1 ? 'gold' : r === 2 ? 'silver' : r === 3 ? 'bronze' : '';
        return `<td class="td-center"><span class="rank-badge ${medal}">${r == null ? '—' : r}</span></td>`;
      }
      case 'player': {
        const age = p.age != null ? `${p.age}岁` : '';
        const subParts = [age, p.nationality].filter(Boolean);
        return `<td>
          <div class="player-cell">
            <span class="avatar" aria-hidden="true">${esc(initials(p.name))}</span>
            <div>
              <div class="player-name">${esc(p.name)}</div>
              <div class="player-sub">${esc(subParts.join(' · '))}</div>
            </div>
          </div>
        </td>`;
      }
      case 'text': {
        const text = p[col.key] || '—';
        const spanCls = col.key === 'club' ? 'truncate club-cell' : 'truncate';
        const tdCls = col.cls ? ` class="${col.cls}"` : '';
        return `<td${tdCls}><span class="${spanCls}" title="${esc(text)}">${esc(text)}</span></td>`;
      }
      case 'status': {
        const active = p.status === '现役';
        return `<td><span class="status-pill ${active ? 'active' : 'retired'}">${esc(p.status)}</span></td>`;
      }
      case 'money': {
        const v = col.get(p);
        if (v == null) return `<td class="td-num"><span class="money zero">—</span></td>`;
        const cls = ['money', col.primary ? 'primary' : '', col.gold ? 'gold' : ''].filter(Boolean).join(' ');
        return `<td class="td-num"><span class="${cls}">${fmtMoney(v)}</span></td>`;
      }
      case 'years':
        return `<td class="td-num"><span class="years">${Number(col.get(p)).toFixed(1)} 年</span></td>`;
      case 'origin': {
        const isNew = p.inOriginal === '新进';
        return `<td class="td-center"><span class="origin-badge ${isNew ? 'new' : 'kept'}">${esc(p.inOriginal || '—')}</span></td>`;
      }
      case 'change': {
        const v = col.get(p);
        if (v == null) return `<td class="td-num"><span class="td-change flat">—</span></td>`;
        const cls = v > 0 ? 'up' : v < 0 ? 'down' : 'flat';
        const txt = v > 0 ? `+${v}` : String(v);
        return `<td class="td-num"><span class="td-change ${cls}">${txt}</span></td>`;
      }
      default:
        return '<td>—</td>';
    }
  }

  function mobileCardHtml(p) {
    const r = getRank(p);
    const medal = r === 1 ? 'gold' : r === 2 ? 'silver' : r === 3 ? 'bronze' : '';
    const meta = [p.position, p.club, p.status].filter(Boolean).join(' · ');
    const originBadge = isT3() && p.inOriginal
      ? `<span class="origin-badge ${p.inOriginal === '新进' ? 'new' : 'kept'}">${esc(p.inOriginal)}</span>` : '';
    let stats;
    if (isT3()) {
      const sfx = scenarioShortLabel();
      stats = [
        { label: `调整后加权平均${sfx ? ' ' + sfx : ''}`, value: fmtMoney(getWeighted(p)), cls: 'primary' },
        { label: `调整后巅峰${sfx ? ' ' + sfx : ''}`, value: fmtMoney(getPeak(p)), cls: 'gold' },
        { label: '当前身价', value: p.current != null ? fmtMoney(p.current) : '—', cls: '' },
        { label: '覆盖年数', value: `${p.coverageYears.toFixed(1)} 年`, cls: '' },
      ];
    } else {
      stats = [
        { label: '加权平均身价', value: fmtMoney(p.weightedAvg), cls: 'primary' },
        { label: '巅峰身价', value: fmtMoney(p.peakRaw), cls: '' },
        { label: '当前身价', value: p.current != null ? fmtMoney(p.current) : '—', cls: '' },
        { label: '覆盖年数', value: `${p.coverageYears.toFixed(1)} 年`, cls: '' },
      ];
    }
    return `<div class="mcard" data-player-id="${esc(p.id)}" tabindex="0" role="button" aria-label="${esc(p.name)} 详情">
      <div class="mcard-top">
        <span class="rank-badge ${medal}">${r == null ? '—' : r}</span>
        <span class="avatar" aria-hidden="true">${esc(initials(p.name))}</span>
        <div class="mcard-main">
          <div class="mcard-name">${esc(p.name)}</div>
          <div class="mcard-sub">${esc(meta)}</div>
        </div>
        <div class="mcard-badges">${originBadge}</div>
      </div>
      <div class="mcard-stats">
        ${stats.map((s) => `<div class="mcard-stat"><span>${esc(s.label)}</span><strong class="${s.cls}">${esc(s.value)}</strong></div>`).join('')}
      </div>
    </div>`;
  }

  function renderTable() {
    const cols = getColumns();
    renderHeader(cols);

    const all = filteredMain();
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.page > pages) state.page = pages;
    if (state.page < 1) state.page = 1;
    const start = (state.page - 1) * state.pageSize;
    const pageRows = all.slice(start, start + state.pageSize);

    els.tbody.innerHTML = pageRows
      .map((p) => `<tr data-player-id="${esc(p.id)}" tabindex="0">${cols.map((c) => renderCell(p, c)).join('')}</tr>`)
      .join('');
    els.mobileCards.innerHTML = pageRows.map(mobileCardHtml).join('');

    const extrasCount = filteredExtras().length;
    const noMatchAtAll = total === 0 && extrasCount === 0;
    els.rankTable.hidden = total === 0;
    els.emptyState.hidden = !noMatchAtAll;
    els.mobileEmpty.hidden = !noMatchAtAll;

    let pagerHtml = '';
    pagerHtml += `<button class="pager-btn" type="button" data-page="${state.page - 1}" ${state.page <= 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`;
    for (let i = 1; i <= pages; i++) {
      pagerHtml += `<button class="pager-btn ${i === state.page ? 'active' : ''}" type="button" data-page="${i}">${i}</button>`;
    }
    pagerHtml += `<button class="pager-btn" type="button" data-page="${state.page + 1}" ${state.page >= pages ? 'disabled' : ''} aria-label="下一页">›</button>`;
    els.pager.innerHTML = pagerHtml;

    renderExtras();
    renderCount(total, start, pageRows.length);
  }

  function renderCount(total, start, shown) {
    const dsTotal = datasetIds().length;
    const extras = filteredExtras();
    let text;
    if (total === 0) {
      text = `榜内没有匹配的球员（共 ${dsTotal} 人）`;
    } else if (total === dsTotal) {
      text = `${total} 人 · 显示第 ${start + 1}–${start + shown} 条`;
    } else {
      text = `筛选出 ${total} / ${dsTotal} 人 · 显示第 ${start + 1}–${start + shown} 条`;
    }
    if (extras.length) text += ` · 榜外另有 ${extras.length} 人匹配`;
    els.tableCount.textContent = text;
  }

  function renderExtras() {
    const extras = filteredExtras();
    if (!extras.length) {
      els.extrasPanel.hidden = true;
      els.extrasList.innerHTML = '';
      return;
    }
    const shown = extras.slice(0, 24);
    els.extrasPanel.hidden = false;
    els.extrasNote.textContent = `共 ${extras.length} 人匹配 · 未进入当前榜单 Top100（可点击查看完整指标与曲线）${extras.length > shown.length ? ` · 仅展示前 ${shown.length} 人` : ''}`;
    els.extrasList.innerHTML = shown
      .map((p) => {
        const sub = [p.position, p.club, p.status].filter(Boolean).join(' · ');
        const primary = isT3() ? scenarioMetricsForPlayer(p, state.scenario).weightedAvgAdj : p.weightedAvg;
        const peak = isT3() ? scenarioMetricsForPlayer(p, state.scenario).peakAdj : p.peakRaw;
        return `<button class="extra-item" type="button" data-extra-id="${esc(p.id)}">
          <span class="avatar" aria-hidden="true">${esc(initials(p.name))}</span>
          <span class="extra-main">
            <span class="extra-name">${esc(p.name)}</span>
            <span class="extra-sub">${esc(sub)}</span>
          </span>
          <span class="extra-vals">
            <b>${fmtMoney(primary)}</b>
            <span>巅峰 ${fmtMoney(peak)}</span>
          </span>
        </button>`;
      })
      .join('');
  }

  /* ---------- Sync controls ---------- */
  function syncControls() {
    els.tabs.forEach((tab) => {
      const on = tab.dataset.dataset === state.dataset;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    els.statusFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === state.status));
    els.originFilter.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === state.origin));
    els.originFilter.hidden = state.dataset !== 't3';
    els.scenarioGroup.hidden = state.dataset !== 't3';
    els.scenarioGroup.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.dataset.scenario === state.scenario));
    if (els.searchInput.value !== state.search) els.searchInput.value = state.search;
    els.searchClear.hidden = !state.search;
    // mobile sort
    const optMap = { rank: 'rank', name: 'name', current: 'current', peak: 'peak', weighted: 'weighted', coverageYears: 'coverage' };
    const opt = optMap[state.sortKey] || 'rank';
    if (els.mobileSort.value !== opt) els.mobileSort.value = opt;
    els.mobileDirBtn.textContent = state.sortDir === 'asc' ? '升序 ↑' : '降序 ↓';
  }

  function renderAll() {
    renderKpis();
    renderNotes();
    renderInflationPanel();
    renderTable();
    syncControls();
  }

  function updateSubtitle() {
    const ds = currentDs();
    let note = ds.tagline;
    if (isT3() && state.scenario !== 'market') {
      note += ` · 当前为情景模拟（${SCENARIO_LABELS[state.scenario]}）：仅重算身价与榜内排名，Top100 名单不变`;
    }
    els.switchNote.textContent = note;
    els.tableTitle.textContent = isT3() ? '表3 · 通胀调整巅峰 Top100 排行榜' : '表1 · 加权平均 Top100 排行榜';
    els.tableSubtitle.textContent = ds.description;
  }

  /* ---------- URL hash ---------- */
  function syncHash() {
    const parts = [];
    if (state.dataset !== 't1') parts.push('ds=' + encodeURIComponent(state.dataset));
    if (state.modalPlayerId) parts.push('p=' + encodeURIComponent(state.modalPlayerId));
    if (state.compareId) parts.push('cmp=' + encodeURIComponent(state.compareId));
    if (state.dataset === 't3' && state.scenario !== 'market') parts.push('sc=' + encodeURIComponent(state.scenario));
    const h = parts.join('&');
    try {
      const base = location.href.split('#')[0];
      history.replaceState(null, '', h ? `${base}#${h}` : base);
    } catch (e) {
      try { location.hash = h; } catch (e2) { /* ignore */ }
    }
  }

  function parseHash() {
    const out = {};
    const raw = String(location.hash || '').replace(/^#/, '');
    if (!raw) return out;
    raw.split('&').forEach((pair) => {
      const idx = pair.indexOf('=');
      if (idx <= 0) return;
      out[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
    });
    return out;
  }

  /* ---------- Dataset switching ---------- */
  function switchDataset(id, opts) {
    if (!DATA.datasets[id]) return;
    const options = opts || {};
    state.dataset = id;
    state.search = '';
    state.status = 'all';
    state.origin = 'all';
    state.sortKey = 'rank';
    state.sortDir = 'asc';
    state.page = 1;
    state.scenario = 'market';
    state.compareOpen = false;
    if (!options.keepPlayer) {
      state.compareId = null;
    }
    if (id === 't3') state.chartMode = 'adj'; else state.chartMode = 'nominal';
    updateSubtitle();
    renderAll();
    if (!options.skipHash) syncHash();
  }

  /* ---------- Chart ---------- */
  function seriesFor(p, mode) {
    const useAdj = mode === 'adj';
    const pts = (p.history || [])
      .map((row) => {
        const date = row[0], nom = row[1], club = row[2] || '—';
        const year = Number(date.slice(0, 4));
        const value = useAdj ? nom * scenarioFactor(year, state.scenario) : nom;
        return { d: parseMs(date), date, nom, value, club };
      })
      .filter((x) => x.d > 0 && x.value != null)
      .sort((a, b) => a.d - b.d);
    const endMs = Math.max(parseMs(p.endDate), pts.length ? pts[pts.length - 1].d : 0);
    return { p, pts, endMs, startMs: pts.length ? pts[0].d : 0, useAdj };
  }

  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const exp = Math.floor(Math.log10(raw));
    const frac = raw / Math.pow(10, exp);
    let nice;
    if (frac <= 1) nice = 1;
    else if (frac <= 2) nice = 2;
    else if (frac <= 2.5) nice = 2.5;
    else if (frac <= 5) nice = 5;
    else nice = 10;
    return nice * Math.pow(10, exp);
  }

  function renderChart(shell, legendEl, players, mode) {
    const series = players.map((p) => seriesFor(p, mode)).filter((s) => s.pts.length > 0);
    const allPts = series.reduce((acc, s) => acc.concat(s.pts), []);
    if (!allPts.length) {
      shell.innerHTML = '<p class="muted" style="padding:20px 4px">暂无身价历史</p>';
      if (legendEl) legendEl.innerHTML = '';
      return;
    }
    const startMs = Math.min.apply(null, series.map((s) => s.startMs));
    const endMs = Math.max.apply(null, series.map((s) => s.endMs));
    const maxVal = Math.max.apply(null, allPts.map((x) => x.value).concat([1]));
    const multi = series.length > 1;
    const singleColor = mode === 'adj' ? '#f6c453' : '#4ade80';
    const seriesColors = ['#4ade80', '#f6c453'];

    const W = 760, H = 320, M = { l: 60, r: 18, t: 26, b: 38 };
    const pw = W - M.l - M.r, ph = H - M.t - M.b;
    const yStep = niceStep((maxVal * 1.1) / 4);
    const yMax = Math.ceil((maxVal * 1.1) / yStep) * yStep;
    const x = (ms) => M.l + ((ms - startMs) / Math.max(endMs - startMs, 1)) * pw;
    const y = (v) => M.t + ph - (v / yMax) * ph;

    const yTicks = [];
    for (let v = 0; v <= yMax + yStep * 0.01; v += yStep) yTicks.push(v);

    const startYear = new Date(startMs).getUTCFullYear();
    const endYear = new Date(endMs).getUTCFullYear();
    const span = endYear - startYear;
    const stepYr = span <= 5 ? 1 : Math.ceil(span / 7);
    const tickYears = [];
    for (let yr = startYear; yr <= endYear; yr += stepYr) tickYears.push(yr);
    if (tickYears[tickYears.length - 1] !== endYear) tickYears.push(endYear);
    const ticksX = [];
    tickYears.forEach((yr) => {
      const ms = Math.max(startMs, Math.min(endMs, Date.UTC(yr, 0, 1)));
      const px = x(ms);
      if (!ticksX.length || px - ticksX[ticksX.length - 1].px >= 38) ticksX.push({ yr, px });
    });

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(players.map((p) => p.name).join(' 对比 '))} 生涯身价走势">
      <defs>
        <linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${singleColor}" stop-opacity="0.26"/>
          <stop offset="100%" stop-color="${singleColor}" stop-opacity="0"/>
        </linearGradient>
      </defs>`;
    yTicks.forEach((v) => {
      const yy = y(v);
      svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="rgba(255,255,255,0.07)"/>`;
      svg += `<text x="${M.l - 10}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#8b9f95">${v === 0 ? '€0' : fmtMoney(v)}</text>`;
    });
    ticksX.forEach((t) => {
      svg += `<line x1="${t.px.toFixed(1)}" x2="${t.px.toFixed(1)}" y1="${M.t}" y2="${M.t + ph}" stroke="rgba(255,255,255,0.04)"/>`;
      svg += `<text x="${t.px.toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="11" fill="#8b9f95">${t.yr}</text>`;
    });

    let legendHtml = '';
    if (!multi) {
      const s = series[0];
      const clubColor = {};
      const clubs = [];
      s.pts.forEach((pt) => {
        if (!(pt.club in clubColor)) {
          clubColor[pt.club] = PALETTE[clubs.length % PALETTE.length];
          clubs.push(pt.club);
        }
      });
      // area fill using full step path
      let fullPath = `M ${x(s.pts[0].d).toFixed(1)} ${y(s.pts[0].value).toFixed(1)}`;
      for (let i = 1; i < s.pts.length; i++) {
        fullPath += ` L ${x(s.pts[i].d).toFixed(1)} ${y(s.pts[i - 1].value).toFixed(1)} L ${x(s.pts[i].d).toFixed(1)} ${y(s.pts[i].value).toFixed(1)}`;
      }
      fullPath += ` L ${x(s.endMs).toFixed(1)} ${y(s.pts[s.pts.length - 1].value).toFixed(1)}`;
      svg += `<path d="${fullPath} L ${x(s.endMs).toFixed(1)} ${y(0).toFixed(1)} L ${x(s.pts[0].d).toFixed(1)} ${y(0).toFixed(1)} Z" fill="url(#chartFill)"/>`;
      // segments colored by club
      for (let i = 0; i < s.pts.length; i++) {
        const pt = s.pts[i];
        const nextD = i + 1 < s.pts.length ? s.pts[i + 1].d : s.endMs;
        const nextV = i + 1 < s.pts.length ? s.pts[i + 1].value : pt.value;
        const col = clubColor[pt.club] || singleColor;
        svg += `<path d="M ${x(pt.d).toFixed(1)} ${y(pt.value).toFixed(1)} L ${x(nextD).toFixed(1)} ${y(pt.value).toFixed(1)}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linecap="round"/>`;
        if (i + 1 < s.pts.length) {
          svg += `<path d="M ${x(nextD).toFixed(1)} ${y(pt.value).toFixed(1)} L ${x(nextD).toFixed(1)} ${y(nextV).toFixed(1)}" fill="none" stroke="${clubColor[s.pts[i + 1].club] || singleColor}" stroke-width="2.5"/>`;
        }
      }
      // peak marker
      let peakIdx = 0;
      for (let i = 1; i < s.pts.length; i++) {
        if (s.pts[i].value >= s.pts[peakIdx].value) peakIdx = i;
      }
      const peak = s.pts[peakIdx];
      const peakX = x(peak.d), peakY = y(peak.value);
      const labelX = peakX > W - M.r - 66 ? peakX - 10 : peakX + 10;
      const labelAnchor = peakX > W - M.r - 66 ? 'end' : 'start';
      const labelY = peakY - 11 < M.t + 10 ? peakY + 18 : peakY - 11;
      svg += `<circle cx="${peakX.toFixed(1)}" cy="${peakY.toFixed(1)}" r="5" fill="${singleColor}" stroke="#06140f" stroke-width="2"/>`;
      svg += `<text x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="${labelAnchor}" font-size="11.5" font-weight="650" fill="${singleColor}">${fmtMoney(peak.value)}</text>`;
      legendHtml = `<div class="chart-legend-clubs">${clubs.map((c) => `<span class="club-chip"><span class="club-dot" style="background:${clubColor[c]}"></span>${esc(c)}</span>`).join('')}</div>`;
    } else {
      series.forEach((s, si) => {
        const color = seriesColors[si % seriesColors.length];
        let path = `M ${x(s.pts[0].d).toFixed(1)} ${y(s.pts[0].value).toFixed(1)}`;
        for (let i = 1; i < s.pts.length; i++) {
          path += ` L ${x(s.pts[i].d).toFixed(1)} ${y(s.pts[i - 1].value).toFixed(1)} L ${x(s.pts[i].d).toFixed(1)} ${y(s.pts[i].value).toFixed(1)}`;
        }
        path += ` L ${x(s.endMs).toFixed(1)} ${y(s.pts[s.pts.length - 1].value).toFixed(1)}`;
        svg += `<path d="${path}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" ${si === 1 ? 'stroke-dasharray="7 5"' : ''}/>`;
        svg += `<circle cx="${x(s.endMs).toFixed(1)}" cy="${y(s.pts[s.pts.length - 1].value).toFixed(1)}" r="4" fill="${color}" stroke="#06140f" stroke-width="2"/>`;
      });
      legendHtml = `<div class="chart-legend-clubs">${series.map((s, si) => {
        const color = seriesColors[si % seriesColors.length];
        const wa = isT3() ? scenarioMetricsForPlayer(s.p, state.scenario).weightedAvgAdj : s.p.weightedAvg;
        return `<span class="player-chip"><span class="club-dot" style="background:${color}"></span>${esc(s.p.name)} <span class="pc-val">加权平均 ${fmtMoney(wa)}</span></span>`;
      }).join('')}</div>`;
    }

    svg += `<g id="hoverGroup" style="display:none">
        <line id="hoverLine" x1="0" x2="0" y1="${M.t}" y2="${M.t + ph}" stroke="rgba(255,255,255,0.3)" stroke-width="1" stroke-dasharray="4 4"/>
        ${series.map((s, si) => `<circle class="hover-dot" data-si="${si}" cx="0" cy="0" r="4.2" fill="${multi ? seriesColors[si % seriesColors.length] : singleColor}" stroke="#06140f" stroke-width="2"/>`).join('')}
      </g>`;
    svg += `<rect id="chartOverlay" x="${M.l}" y="${M.t}" width="${pw}" height="${ph}" fill="transparent" style="cursor:crosshair"/>`;
    svg += '</svg><div class="chart-tooltip" id="chartTip"></div>';
    shell.innerHTML = svg;
    if (legendEl) legendEl.innerHTML = legendHtml;

    const svgEl = shell.querySelector('svg');
    const tip = shell.querySelector('#chartTip');
    const hoverGroup = shell.querySelector('#hoverGroup');
    const hoverLine = shell.querySelector('#hoverLine');
    const hoverDots = Array.from(shell.querySelectorAll('.hover-dot'));
    const overlay = shell.querySelector('#chartOverlay');

    function valueAt(s, ms) {
      let idx = 0;
      for (let i = 0; i < s.pts.length; i++) {
        if (s.pts[i].d <= ms) idx = i;
        else break;
      }
      return s.pts[idx];
    }

    function onMove(e) {
      const rect = svgEl.getBoundingClientRect();
      const vbX = ((e.clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (vbX - M.l) / pw));
      const ms = startMs + ratio * (endMs - startMs);
      const px = M.l + ratio * pw;
      hoverLine.setAttribute('x1', px.toFixed(1));
      hoverLine.setAttribute('x2', px.toFixed(1));
      hoverGroup.style.display = '';

      let dateStr = formatMs(ms);
      const rows = series.map((s, si) => {
        const pt = valueAt(s, ms);
        dateStr = formatMs(Math.max(ms, s.startMs));
        const dot = hoverDots[si];
        if (dot) {
          dot.setAttribute('cx', px.toFixed(1));
          dot.setAttribute('cy', y(pt.value).toFixed(1));
        }
        const color = multi ? seriesColors[si % seriesColors.length] : singleColor;
        const extra = s.useAdj ? `<span style="color:#8b9f95"> · 名义 ${fmtMoney(pt.nom)}</span>` : '';
        if (multi) {
          return `<div style="display:flex;align-items:center;gap:6px;margin-top:3px"><span class="club-dot" style="background:${color}"></span><span style="color:#eef5f1">${esc(s.p.name)}</span><b style="margin-left:auto;color:${color}">${fmtMoney(pt.value)}</b></div><div class="tt-club">${esc(pt.club || '—')}${extra}</div>`;
        }
        return `<div class="tt-date">${esc(pt.date)}${s.useAdj ? ' · 调整后' : ''}</div>
          <div class="tt-value">${fmtMoney(pt.value)}</div>
          <div class="tt-club">${esc(pt.club || '—')}${extra}</div>`;
      });
      const header = multi ? `<div class="tt-date">${dateStr}</div>` : rows[0];
      const body = multi ? rows.join('') : rows[0];
      tip.innerHTML = multi ? `${header}${body}` : body;
      tip.classList.add('show');

      const shellRect = shell.getBoundingClientRect();
      const tw = tip.offsetWidth || 170;
      const th = tip.offsetHeight || 80;
      let left = e.clientX - shellRect.left + 14;
      if (left + tw > shellRect.width - 4) left = e.clientX - shellRect.left - tw - 14;
      left = Math.max(4, Math.min(left, shellRect.width - tw - 4));
      let top = e.clientY - shellRect.top - th - 12;
      if (top < 4) top = e.clientY - shellRect.top + 16;
      top = Math.max(4, Math.min(top, shellRect.height - th - 4));
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }

    function onLeave() {
      hoverGroup.style.display = 'none';
      tip.classList.remove('show');
    }

    overlay.addEventListener('pointerdown', onMove);
    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerleave', onLeave);
    overlay.addEventListener('pointercancel', onLeave);
  }

  /* ---------- Modal ---------- */
  function modalStats(p) {
    const active = p.status === '现役';
    if (isT3()) {
      const m = scenarioMetricsForPlayer(p, state.scenario);
      const rank = computeT3Metrics()[p.id];
      const waRank = rank ? rank.weightedRank : p.t3WeightedRankAdj;
      const peakRank = rank ? rank.peakRank : p.ranks.t3;
      return [
        {
          label: '当前身价',
          value: p.current != null ? fmtMoney(p.current) : '—',
          cls: p.current != null ? 'accent' : '',
          sub: active ? `现役 · 榜内现役第 ${p.t3CurrentRank || '—'} 名` : '已退役',
        },
        {
          label: `调整后巅峰${state.scenario !== 'market' ? '（' + scenarioShortLabel() + '）' : ''}`,
          value: fmtMoney(m.peakAdj),
          cls: 'gold',
          sub: `原始 ${fmtMoney(p.peakRaw)} · ${m.peakAdjDate || '—'}`,
        },
        {
          label: `调整后加权平均${state.scenario !== 'market' ? '（' + scenarioShortLabel() + '）' : ''}`,
          value: fmtMoney(m.weightedAvgAdj),
          cls: 'accent',
          sub: `情景排名第 ${waRank || '—'} 名 · 原始 ${fmtMoney(p.weightedAvg)}`,
        },
        {
          label: '覆盖年数',
          value: `${p.coverageYears.toFixed(1)} 年`,
          sub: `${p.startDate} ~ ${p.endDate}`,
        },
      ];
    }
    return [
      {
        label: '当前身价',
        value: p.current != null ? fmtMoney(p.current) : '—',
        cls: p.current != null ? 'accent' : '',
        sub: active ? `现役 · 榜内现役第 ${p.t1CurrentRank || '—'} 名` : '已退役',
      },
      {
        label: '巅峰身价',
        value: fmtMoney(p.peakRaw),
        sub: `${p.peakRawDate} · 榜单第 ${p.ranks.t1 || '—'} 名`,
      },
      {
        label: '加权平均身价',
        value: fmtMoney(p.weightedAvg),
        cls: 'accent',
        sub: `榜单第 ${p.ranks.t1 || '—'} 名`,
      },
      {
        label: '覆盖年数',
        value: `${p.coverageYears.toFixed(1)} 年`,
        sub: `${p.startDate} ~ ${p.endDate}`,
      },
    ];
  }

  function yearlyTableHtml(p) {
    const years = Object.keys(p.yearly || {}).map(Number).sort((a, b) => a - b);
    if (!years.length) return '';
    const useAdj = isT3();
    const rows = years
      .map((y) => {
        const nom = p.yearly[String(y)];
        let adj = null;
        if (useAdj) {
          adj = Math.round(nom * scenarioFactor(y, state.scenario));
        }
        return `<tr>
          <td>${y}</td>
          <td class="td-num">${nom != null ? fmtMoney(nom) : '—'}</td>
          ${useAdj ? `<td class="td-num">${adj != null ? fmtMoney(adj) : '—'}</td>` : ''}
        </tr>`;
      })
      .join('');
    const adjLabel = isT3() ? `调整后 (${state.scenario === 'market' ? '市场指数' : scenarioShortLabel()})` : '';
    return `<details class="yearly-details">
      <summary>查看逐年身价表（${years[0]}–${years[years.length - 1]}）</summary>
      <div class="yearly-table-wrap">
        <table class="mini-table">
          <thead><tr><th>年份</th><th class="td-num">名义身价</th>${useAdj ? `<th class="td-num">${adjLabel}</th>` : ''}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </details>`;
  }

  function crossLinksHtml(p) {
    const cur = state.dataset;
    const items = [
      { ds: 't1', label: '表1 加权平均', rank: p.ranks.t1 },
      { ds: 't3', label: '表3 通胀调整巅峰', rank: p.ranks.t3 },
    ];
    return `<div class="cross-row">${items
      .map((it) => {
        if (it.rank) {
          const cls = it.ds === cur ? 'cross-link current' : 'cross-link';
          return `<button class="${cls}" type="button" data-goto="${it.ds}">${esc(it.label)} · 第 ${it.rank} 名</button>`;
        }
        return `<span class="cross-link muted">未进入${esc(it.label)} Top100</span>`;
      })
      .join('')}</div>`;
  }

  function renderModal() {
    const p = playerById(state.modalPlayerId);
    if (!p) return;
    const mode = isT3() ? state.chartMode : 'nominal';
    const stats = modalStats(p);
    const compareP = state.compareId ? playerById(state.compareId) : null;
    const chartPlayers = compareP ? [p, compareP] : [p];
    const isAdj = mode === 'adj';

    const meta = [
      ['首条身价日期', p.startDate],
      ['统计截止日期', p.endDate],
      ['当前身价排名', isT3() ? (p.t3CurrentRank != null ? `第 ${p.t3CurrentRank} 名` : '—') : (p.t1CurrentRank != null ? `第 ${p.t1CurrentRank} 名` : '—')],
      ['数据编号', `TM #${p.id}`],
    ];

    const toggle = isT3()
      ? `<div class="chart-toggle" role="group" aria-label="身价口径">
          <button type="button" class="mode-btn ${mode === 'adj' ? 'active gold' : ''}" data-mode="adj">调整后 (${state.scenario === 'market' ? '2026€' : scenarioShortLabel()})</button>
          <button type="button" class="mode-btn ${mode === 'nominal' ? 'active' : ''}" data-mode="nominal">名义€</button>
        </div>`
      : '';

    const chartTitle = isT3()
      ? (compareP ? `球员对比 · ${isAdj ? '调整后身价' : '名义身价'}` : (isAdj ? `生涯身价走势 · 调整后（${state.scenario === 'market' ? '市场指数' : scenarioShortLabel()}）` : '生涯身价走势 · 名义身价'))
      : (compareP ? '球员对比 · 名义身价' : '生涯身价走势 · 名义身价');

    const compareChip = compareP
      ? `<span class="compare-chip">对比：${esc(compareP.name)}<button id="btnRemoveCompare" type="button" aria-label="移除对比">×</button></span>`
      : '';
    const comparePanel = state.compareOpen
      ? `<div class="compare-panel">
          <label for="compareInput">搜索要对比的球员（榜单内外均可）</label>
          <input id="compareInput" type="text" placeholder="输入球员名，如 Messi、Haaland" autocomplete="off">
          <div class="compare-results" id="compareResults"></div>
        </div>`
      : '';

    els.modalContent.innerHTML = `
      <div class="pm-head">
        <span class="avatar pm-avatar" aria-hidden="true">${esc(initials(p.name))}</span>
        <div>
          <div class="pm-tags">
            <span class="status-pill ${p.status === '现役' ? 'active' : 'retired'}">${esc(p.status)}</span>
            ${isT3() && p.inOriginal ? `<span class="origin-badge ${p.inOriginal === '新进' ? 'new' : 'kept'}">${esc(p.inOriginal)}</span>` : ''}
            <span class="pm-tag-muted">${esc(p.nationality)}${p.age != null ? ' · ' + p.age + ' 岁' : ''}</span>
          </div>
          <h2 class="pm-name" id="modalName">${esc(p.name)}</h2>
          <p class="pm-sub">${esc(p.position)} · ${esc(p.club)} · 榜单第 ${getRank(p) == null ? '—' : getRank(p)} 名</p>
        </div>
      </div>
      ${crossLinksHtml(p)}
      <div class="pm-actions">
        <button class="action-btn primary" id="btnCompare" type="button">${compareP ? '更换对比球员' : '对比球员'}</button>
        <button class="action-btn" id="btnShare" type="button">生成分享卡片</button>
        <button class="action-btn" id="btnCopyLink" type="button">复制链接</button>
        <a class="action-btn" href="https://www.transfermarkt.com/-/profil/spieler/${encodeURIComponent(p.id)}" target="_blank" rel="noopener">Transfermarkt 档案 ↗</a>
        ${compareChip}
      </div>
      ${comparePanel}
      <div class="pm-stats">
        ${stats.map((s) => `<div class="pm-stat">
          <div class="pm-stat-label">${esc(s.label)}</div>
          <div class="pm-stat-value ${s.cls || ''}">${esc(s.value)}</div>
          <div class="pm-stat-sub">${esc(s.sub)}</div>
        </div>`).join('')}
      </div>
      <div class="chart-card">
        <div class="chart-head">
          <h3>${esc(chartTitle)}</h3>
          ${toggle}
        </div>
        <div class="chart-shell" id="playerChart"></div>
        <div class="chart-legend" id="chartLegend"></div>
      </div>
      <div class="pm-meta-grid">
        ${meta.map(([k, v]) => `<div class="pm-meta-item"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('')}
      </div>
      ${yearlyTableHtml(p)}
    `;

    renderChart(document.getElementById('playerChart'), document.getElementById('chartLegend'), chartPlayers, mode);

    const cmpInput = document.getElementById('compareInput');
    if (cmpInput) {
      cmpInput.addEventListener('input', () => renderCompareResults(cmpInput.value));
      renderCompareResults('');
      setTimeout(() => { try { cmpInput.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }, 30);
    }
  }

  function renderCompareResults(query) {
    const box = document.getElementById('compareResults');
    if (!box) return;
    const q = normalizeText(query.trim());
    const exclude = new Set([state.modalPlayerId, state.compareId]);
    let list = ALL_PLAYERS.filter((p) => !exclude.has(p.id));
    if (q) list = list.filter((p) => matchQuery(p, q));
    list.sort((a, b) => (b.peakRaw - a.peakRaw) || a.name.localeCompare(b.name));
    const shown = list.slice(0, 8);
    if (!shown.length) {
      box.innerHTML = '<div class="compare-empty">没有找到匹配的球员，换个关键词试试</div>';
      return;
    }
    box.innerHTML = shown
      .map((p) => `<button class="compare-result" type="button" data-compare-id="${esc(p.id)}">
        <span class="avatar" aria-hidden="true" style="width:28px;height:28px;font-size:10px">${esc(initials(p.name))}</span>
        <span class="cr-main"><span>${esc(p.name)}</span><span class="cr-sub">${esc([p.position, p.club, p.status].filter(Boolean).join(' · '))}</span></span>
        <span class="cr-val">${fmtMoney(p.peakRaw)}</span>
      </button>`)
      .join('');
  }

  function openPlayer(id, opts) {
    const p = playerById(id);
    if (!p) return;
    const options = opts || {};
    state.modalPlayerId = p.id;
    state.compareId = null;
    state.compareOpen = false;
    state.chartMode = isT3() ? 'adj' : 'nominal';
    if (!els.playerModal.hidden) {
      // already open, just re-render
    } else {
      runtime.lastFocus = document.activeElement;
      ['siteHeader', 'siteFooter'].forEach((k) => { const el = document.getElementById(k); if (el) el.setAttribute('aria-hidden', 'true'); });
      const mainEl = document.querySelector('main');
      if (mainEl) mainEl.setAttribute('aria-hidden', 'true');
      els.playerModal.hidden = false;
      document.body.classList.add('modal-open');
    }
    renderModal();
    if (!options.skipHash) syncHash();
    try { els.modalClose.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  function closeModal() {
    if (els.playerModal.hidden) return;
    els.playerModal.hidden = true;
    document.body.classList.remove('modal-open');
    ['siteHeader', 'siteFooter'].forEach((k) => { const el = document.getElementById(k); if (el) el.removeAttribute('aria-hidden'); });
    const mainEl = document.querySelector('main');
    if (mainEl) mainEl.removeAttribute('aria-hidden');
    state.modalPlayerId = null;
    state.compareId = null;
    state.compareOpen = false;
    syncHash();
    if (runtime.lastFocus && runtime.lastFocus.isConnected) {
      try { runtime.lastFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function handleModalKeydown(e) {
    if (els.playerModal.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
      return;
    }
    if (e.key !== 'Tab') return;
    const modal = els.playerModal.querySelector('.modal');
    const focusables = Array.from(
      modal.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])')
    ).filter((el) => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    } else if (!modal.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  /* ---------- Share card ---------- */
  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function buildShareCard(p, mode) {
    const W = 1080, H = 1350;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const font = '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif';

    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#07130f');
    bg.addColorStop(0.55, '#0a1b15');
    bg.addColorStop(1, '#06110d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    const glow = ctx.createRadialGradient(140, 40, 20, 140, 40, 620);
    glow.addColorStop(0, 'rgba(74,222,128,0.18)');
    glow.addColorStop(1, 'rgba(74,222,128,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
    const glow2 = ctx.createRadialGradient(W - 80, 420, 20, W - 80, 420, 520);
    glow2.addColorStop(0, 'rgba(246,196,83,0.1)');
    glow2.addColorStop(1, 'rgba(246,196,83,0)');
    ctx.fillStyle = glow2;
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255,255,255,0.035)';
    ctx.lineWidth = 1;
    for (let gx = 0; gx <= W; gx += 60) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
    for (let gy = 0; gy <= H; gy += 60) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }

    const pad = 72;
    const isAdj = mode === 'adj';
    const accent = isAdj ? '#f6c453' : '#4ade80';

    // header
    ctx.fillStyle = '#eef5f1';
    ctx.font = `700 30px ${font}`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('德转球员身价榜 · TOP 100', pad, 88);
    ctx.font = `500 22px ${font}`;
    ctx.fillStyle = '#8b9f95';
    const dsLabel = isT3() ? `表3 · 通胀调整巅峰 Top100${state.scenario !== 'market' ? '（' + SCENARIO_LABELS[state.scenario] + '）' : ''}` : '表1 · 加权平均 Top100';
    ctx.textAlign = 'right';
    ctx.fillText(dsLabel, W - pad, 88);
    ctx.textAlign = 'left';

    // player name
    ctx.fillStyle = '#eef5f1';
    ctx.font = `800 66px ${font}`;
    let nameSize = 66;
    while (ctx.measureText(p.name).width > W - pad * 2 && nameSize > 34) {
      nameSize -= 4;
      ctx.font = `800 ${nameSize}px ${font}`;
    }
    ctx.fillText(p.name, pad, 190);

    const metaParts = [p.nationality, p.position, p.age != null ? p.age + ' 岁' : '', p.club, p.status].filter(Boolean);
    ctx.fillStyle = '#a9bdb4';
    ctx.font = `500 25px ${font}`;
    ctx.fillText(metaParts.join(' · '), pad, 240);

    const rank = getRank(p);
    ctx.fillStyle = accent;
    ctx.font = `700 25px ${font}`;
    const rankLine = isT3()
      ? `榜单第 ${rank == null ? '—' : rank} 名 · ${state.scenario === 'market' ? '通胀调整巅峰' : '情景调整巅峰'} ${fmtMoney(getPeak(p))}`
      : `加权平均排名 第 ${rank == null ? '—' : rank} 名 · 加权平均 ${fmtMoney(p.weightedAvg)}`;
    ctx.fillText(rankLine, pad, 284);

    // stat boxes
    const m = isT3() ? scenarioMetricsForPlayer(p, state.scenario) : null;
    const boxes = isT3()
      ? [
          { label: '当前身价', value: p.current != null ? fmtMoney(p.current) : '—', sub: p.status === '现役' ? '现役最新估值' : '已退役', color: '#eef5f1' },
          { label: `调整后加权平均${state.scenario !== 'market' ? ' ' + scenarioShortLabel() : ''}`, value: fmtMoney(m.weightedAvgAdj), sub: '按持续天数加权', color: '#a7f3c4' },
          { label: `调整后巅峰${state.scenario !== 'market' ? ' ' + scenarioShortLabel() : ''}`, value: fmtMoney(m.peakAdj), sub: `原始 ${fmtMoney(p.peakRaw)}`, color: '#f6c453' },
        ]
      : [
          { label: '当前身价', value: p.current != null ? fmtMoney(p.current) : '—', sub: p.status === '现役' ? '现役最新估值' : '已退役', color: '#eef5f1' },
          { label: '加权平均身价', value: fmtMoney(p.weightedAvg), sub: '按持续天数加权', color: '#a7f3c4' },
          { label: '巅峰身价', value: fmtMoney(p.peakRaw), sub: p.peakRawDate || '', color: '#f6c453' },
        ];
    const boxY = 330, boxH = 148, gap = 18;
    const boxW = (W - pad * 2 - gap * 2) / 3;
    boxes.forEach((b, i) => {
      const bx = pad + i * (boxW + gap);
      ctx.fillStyle = 'rgba(255,255,255,0.035)';
      rr(ctx, bx, boxY, boxW, boxH, 18);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1.5;
      rr(ctx, bx, boxY, boxW, boxH, 18);
      ctx.stroke();
      ctx.fillStyle = '#8b9f95';
      ctx.font = `500 19px ${font}`;
      ctx.fillText(b.label, bx + 20, boxY + 38);
      ctx.fillStyle = b.color;
      ctx.font = `800 40px ${font}`;
      ctx.fillText(b.value, bx + 20, boxY + 92);
      ctx.fillStyle = '#8b9f95';
      ctx.font = `500 17px ${font}`;
      ctx.fillText(b.sub, bx + 20, boxY + 126);
    });

    // chart
    const s = seriesFor(p, isT3() ? mode : 'nominal');
    const cX = pad, cY = 540, cW = W - pad * 2, cH = 560;
    ctx.fillStyle = 'rgba(5,13,11,0.5)';
    rr(ctx, cX - 16, cY - 26, cW + 32, cH + 54, 22);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1.5;
    rr(ctx, cX - 16, cY - 26, cW + 32, cH + 54, 22);
    ctx.stroke();

    const pts = s.pts;
    if (pts.length) {
      const startMs = s.startMs;
      const endMs = s.endMs;
      const maxVal = Math.max.apply(null, pts.map((x) => x.value).concat([1]));
      const step = niceStep((maxVal * 1.12) / 4);
      const yMax = Math.ceil((maxVal * 1.12) / step) * step;
      const px = (ms) => cX + ((ms - startMs) / Math.max(endMs - startMs, 1)) * cW;
      const py = (v) => cY + cH - (v / yMax) * cH;

      ctx.font = `500 19px ${font}`;
      ctx.fillStyle = '#8b9f95';
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      for (let v = 0; v <= yMax + step * 0.01; v += step) {
        const yy = py(v);
        ctx.beginPath();
        ctx.moveTo(cX, yy);
        ctx.lineTo(cX + cW, yy);
        ctx.stroke();
        ctx.textAlign = 'right';
        ctx.fillText(v === 0 ? '€0' : fmtMoney(v), cX - 12, yy + 6);
        ctx.textAlign = 'left';
      }

      // step path
      const buildPath = () => {
        ctx.beginPath();
        ctx.moveTo(px(pts[0].d), py(pts[0].value));
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(px(pts[i].d), py(pts[i - 1].value));
          ctx.lineTo(px(pts[i].d), py(pts[i].value));
        }
        ctx.lineTo(px(endMs), py(pts[pts.length - 1].value));
      };
      // area
      buildPath();
      ctx.lineTo(px(endMs), py(0));
      ctx.lineTo(px(pts[0].d), py(0));
      ctx.closePath();
      const fillGrad = ctx.createLinearGradient(0, cY, 0, cY + cH);
      fillGrad.addColorStop(0, isAdj ? 'rgba(246,196,83,0.3)' : 'rgba(74,222,128,0.28)');
      fillGrad.addColorStop(1, isAdj ? 'rgba(246,196,83,0)' : 'rgba(74,222,128,0)');
      ctx.fillStyle = fillGrad;
      ctx.fill();
      // line
      buildPath();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 4;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();

      // peak
      let peakIdx = 0;
      for (let i = 1; i < pts.length; i++) if (pts[i].value >= pts[peakIdx].value) peakIdx = i;
      const peak = pts[peakIdx];
      const pkX = px(peak.d), pkY = py(peak.value);
      ctx.beginPath();
      ctx.arc(pkX, pkY, 8, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.strokeStyle = '#06140f';
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.fillStyle = accent;
      ctx.font = `700 22px ${font}`;
      const alignRight = pkX > cX + cW - 150;
      ctx.textAlign = alignRight ? 'right' : 'left';
      ctx.fillText(fmtMoney(peak.value), pkX + (alignRight ? -14 : 14), pkY - 16 < cY + 20 ? pkY + 34 : pkY - 16);
      ctx.textAlign = 'left';

      // x labels
      ctx.fillStyle = '#8b9f95';
      ctx.font = `500 19px ${font}`;
      const startYr = new Date(startMs).getUTCFullYear();
      const endYr = new Date(endMs).getUTCFullYear();
      const stepYr = endYr - startYr <= 6 ? 1 : Math.ceil((endYr - startYr) / 6);
      ctx.textAlign = 'center';
      for (let yr = startYr; yr <= endYr; yr += stepYr) {
        const ms = Math.max(startMs, Math.min(endMs, Date.UTC(yr, 0, 1)));
        ctx.fillText(String(yr), px(ms), cY + cH + 34);
      }
      ctx.fillText(String(endYr), px(endMs), cY + cH + 34);
      ctx.textAlign = 'left';
    }

    // footer
    ctx.fillStyle = '#8b9f95';
    ctx.font = `500 20px ${font}`;
    ctx.fillText('加权平均 = Σ(身价 × 持续天数) / 总天数；通胀系数说明见网站', pad, H - 88);
    ctx.fillText(`数据来源：Transfermarkt · 数据更新 ${DATA.updatedAt} · 仅作数据研究与交流`, pad, H - 52);

    return canvas;
  }

  function openShareModal() {
    const p = playerById(state.modalPlayerId);
    if (!p) return;
    const mode = isT3() ? state.chartMode : 'nominal';
    let canvas;
    try {
      canvas = buildShareCard(p, mode);
    } catch (e) {
      showToast('生成分享卡片失败');
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) { showToast('生成分享卡片失败'); return; }
      if (runtime.shareUrl) URL.revokeObjectURL(runtime.shareUrl);
      runtime.shareUrl = URL.createObjectURL(blob);
      els.shareImage.src = runtime.shareUrl;
      els.shareDownload.href = runtime.shareUrl;
      const safe = p.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
      els.shareDownload.download = `transfermarkt-${safe}.png`;
      els.shareModal.hidden = false;
      try { els.shareClose.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }, 'image/png');
  }

  function closeShareModal() {
    els.shareModal.hidden = true;
  }

  function copyLink() {
    const url = location.href;
    const done = () => showToast('链接已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done).catch(() => fallbackCopy(url, done));
    } else {
      fallbackCopy(url, done);
    }
  }

  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (e) {
      showToast('复制失败，请手动复制地址栏链接');
    }
  }

  /* ---------- Init & events ---------- */
  function initEls() {
    [
      'tabs', 'switchNote', 'kpiGrid', 'tableTitle', 'tableSubtitle', 'searchInput', 'searchClear',
      'statusFilters', 'originFilter', 'scenarioGroup', 'resetBtn', 'rankTable', 'emptyState',
      'tableCount', 'pager', 'methodNotes', 'inflationSubtitle', 'inflationBody', 'playerModal',
      'modalClose', 'modalContent', 'caveatBar', 'caveatClose', 'extrasPanel', 'extrasNote', 'extrasList',
      'mobileCards', 'mobileEmpty', 'mobileSort', 'mobileDirBtn', 'shareModal', 'shareClose',
      'shareImage', 'shareDownload', 'shareCopyLink', 'toast', 'updateDate', 'footerDate',
    ].forEach((id) => { els[id] = document.getElementById(id); });
    els.tabs = Array.from(document.querySelectorAll('.dataset-tab'));
    els.thead = document.querySelector('#rankTable thead');
    els.tbody = document.querySelector('#rankTable tbody');
    els.shareDownload = document.getElementById('shareDownload');
  }

  function mobileSortKey(opt) {
    if (opt === 'coverage') return 'coverageYears';
    return opt;
  }

  function bindEvents() {
    els.tabs.forEach((tab) => tab.addEventListener('click', () => switchDataset(tab.dataset.dataset)));

    els.searchInput.addEventListener('input', () => {
      state.search = els.searchInput.value;
      state.page = 1;
      els.searchClear.hidden = !state.search;
      renderTable();
    });
    els.searchClear.addEventListener('click', () => {
      state.search = '';
      els.searchInput.value = '';
      els.searchClear.hidden = true;
      state.page = 1;
      renderTable();
      els.searchInput.focus();
    });

    els.statusFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('.chip');
      if (!btn) return;
      state.status = btn.dataset.filter;
      state.page = 1;
      syncControls();
      renderTable();
    });

    els.originFilter.addEventListener('click', (e) => {
      const btn = e.target.closest('.chip');
      if (!btn) return;
      state.origin = btn.dataset.filter;
      state.page = 1;
      syncControls();
      renderTable();
    });

    els.scenarioGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.chip');
      if (!btn) return;
      const sc = btn.dataset.scenario;
      if (!sc || sc === state.scenario) return;
      state.scenario = sc;
      state.page = 1;
      // keep sort if it refers to adjusted values; rank order may change
      if (state.sortKey === 'rank') state.sortDir = 'asc';
      updateSubtitle();
      renderAll();
      if (state.modalPlayerId) renderModal();
      syncHash();
    });

    els.resetBtn.addEventListener('click', () => {
      state.search = '';
      state.status = 'all';
      state.origin = 'all';
      state.sortKey = 'rank';
      state.sortDir = 'asc';
      state.page = 1;
      state.scenario = 'market';
      updateSubtitle();
      renderAll();
      if (state.modalPlayerId) renderModal();
      syncHash();
    });

    els.thead.addEventListener('click', (e) => {
      const btn = e.target.closest('.th-btn');
      if (!btn) return;
      const key = btn.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        const ascKeys = ['rank', 'name', 'position', 'club', 'status', 'inOriginal'];
        state.sortKey = key;
        state.sortDir = ascKeys.includes(key) ? 'asc' : 'desc';
      }
      state.page = 1;
      renderTable();
      syncControls();
    });

    els.pager.addEventListener('click', (e) => {
      const btn = e.target.closest('.pager-btn');
      if (!btn || btn.disabled) return;
      const page = Number(btn.dataset.page);
      if (!isFinite(page)) return;
      state.page = page;
      renderTable();
    });

    function rowClickHandler(e) {
      const tr = e.target.closest('tr[data-player-id]');
      if (tr) { openPlayer(tr.dataset.playerId); return; }
      const card = e.target.closest('.mcard[data-player-id]');
      if (card) { openPlayer(card.dataset.playerId); return; }
      const extra = e.target.closest('[data-extra-id]');
      if (extra) { openPlayer(extra.dataset.extraId); }
    }
    els.tbody.addEventListener('click', rowClickHandler);
    els.mobileCards.addEventListener('click', rowClickHandler);
    els.extrasList.addEventListener('click', rowClickHandler);

    function rowKeyHandler(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target.closest('[data-player-id]');
      if (!target) return;
      e.preventDefault();
      openPlayer(target.dataset.playerId);
    }
    els.tbody.addEventListener('keydown', rowKeyHandler);
    els.mobileCards.addEventListener('keydown', rowKeyHandler);

    els.mobileSort.addEventListener('change', () => {
      const key = mobileSortKey(els.mobileSort.value);
      state.sortKey = key;
      const ascKeys = ['rank', 'name'];
      state.sortDir = ascKeys.includes(key) ? 'asc' : 'desc';
      state.page = 1;
      renderTable();
      syncControls();
    });
    els.mobileDirBtn.addEventListener('click', () => {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      renderTable();
      syncControls();
    });

    // caveat
    try {
      if (localStorage.getItem('tm_caveat_dismissed') === '1') els.caveatBar.hidden = true;
    } catch (e) { /* ignore */ }
    els.caveatClose.addEventListener('click', () => {
      els.caveatBar.hidden = true;
      try { localStorage.setItem('tm_caveat_dismissed', '1'); } catch (e) { /* ignore */ }
    });

    // modal
    els.modalClose.addEventListener('click', closeModal);
    els.playerModal.addEventListener('click', (e) => {
      if (e.target === els.playerModal) { closeModal(); return; }
      const modeBtn = e.target.closest('.mode-btn');
      if (modeBtn && !modeBtn.disabled) {
        state.chartMode = modeBtn.dataset.mode;
        renderModal();
        return;
      }
      if (e.target.closest('#btnCompare')) {
        state.compareOpen = !state.compareOpen;
        renderModal();
        return;
      }
      if (e.target.closest('#btnRemoveCompare')) {
        state.compareId = null;
        syncHash();
        renderModal();
        return;
      }
      if (e.target.closest('#btnShare')) {
        openShareModal();
        return;
      }
      if (e.target.closest('#btnCopyLink')) {
        copyLink();
        return;
      }
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) {
        const targetDs = gotoBtn.dataset.goto;
        if (targetDs !== state.dataset) {
          const keepId = state.modalPlayerId;
          switchDataset(targetDs, { skipHash: true, keepPlayer: true });
          state.modalPlayerId = keepId;
          state.compareId = null;
          state.chartMode = targetDs === 't3' ? 'adj' : 'nominal';
          renderModal();
          syncHash();
        }
        return;
      }
      const cmpBtn = e.target.closest('[data-compare-id]');
      if (cmpBtn) {
        const id = cmpBtn.dataset.compareId;
        if (id && id !== state.modalPlayerId) {
          state.compareId = id;
          state.compareOpen = false;
          syncHash();
          renderModal();
        }
      }
    });
    els.playerModal.addEventListener('keydown', handleModalKeydown);

    // share modal
    els.shareClose.addEventListener('click', closeShareModal);
    els.shareModal.addEventListener('click', (e) => {
      if (e.target === els.shareModal) closeShareModal();
    });
    els.shareCopyLink.addEventListener('click', copyLink);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.shareModal.hidden) {
        closeShareModal();
        return;
      }
      if (e.key === 'Escape' && !els.playerModal.hidden) closeModal();
    });
  }

  function init() {
    initEls();
    renderStaticDates();
    bindEvents();

    const hash = parseHash();
    if (hash.ds && DATA.datasets[hash.ds]) state.dataset = hash.ds;
    if (hash.sc && (hash.sc === 'market' || RATE_SCENARIOS[hash.sc])) state.scenario = hash.sc;
    const startPlayer = hash.p && playerById(hash.p) ? hash.p : null;
    const startCompare = hash.cmp && playerById(hash.cmp) ? hash.cmp : null;

    updateSubtitle();
    renderAll();
    if (startPlayer) {
      openPlayer(startPlayer, { skipHash: true });
      if (startCompare && startCompare !== startPlayer) {
        state.compareId = startCompare;
        renderModal();
      }
    }
    syncHash();
  }

  init();
})();
