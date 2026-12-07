// ==UserScript==
// @name         Claude Inline Usage Tracker
// @namespace    usage-tracker-of-claude
// @author       Niko
// @version      3.0.11
// @description  Minimal usage bar below Claude input
// @match        https://claude.ai/*
// @match        https://claude.com/*
// @grant        none
// @run-at       document-idle
// @license      GNU General Public License v3.0
// @downloadURL  https://raw.githubusercontent.com/Satejp10/Claude-Inline-Usage-Tracker/main/claude-inline-usage-tracker.user.js
// @updateURL    https://raw.githubusercontent.com/Satejp10/Claude-Inline-Usage-Tracker/main/claude-inline-usage-tracker.user.js
// @homepageURL  https://github.com/Satejp10/Claude-Inline-Usage-Tracker
// ==/UserScript==

// Original script by Tianyi Zhang (LMFuture) ("Niko"), GPL-3.0:
//   https://greasyfork.org/en/scripts/567949-claude-inline-usage-tracker
// Unofficial patch (3.0.11) by Satejp10, made with AI tools. Use at your own risk.

// 3.0.11 fixes:
//  - claude.ai dropped/renamed its raw-HSL design tokens (--brand-000, --text-100,
//    --bg-000, --border-300, --warning-100, --danger-100, --always-black), which made
//    every hsl(var(--...)) color invalid: invisible bar, transparent panel, no tracks.
//    Colors are now sampled from the composer's real computed styles (theme-aware)
//    with token probing (new hex format + old component format) and fixed fallbacks.
//  - Panel no longer vanishes when the pointer moves into it (pointer-events:auto
//    while visible; stays open via #cut:hover).
//  - Stale hover-fade (cut-hover) is cleared when the bar is rebuilt, so the
//    composer can no longer stay invisible after React swaps the bar out.
//  - Hardened anchor/chin detection + claude.com match.

(() => {
  'use strict';

  if (window.__cutLoaded) return;
  window.__cutLoaded = true;

  const ID = 'cut', SID = 'cut-style', API = '/api/organizations';
  const ORG_KEY = 'cut-org-id';
  const POLL = 60_000, HOVER_REFRESH = 30_000, MIN_GAP = 15_000;
  const WARN = 60, DANGER = 80;
  const A = 'cut-anchor', H = 'cut-hover';

  const PRIMARY_ROWS = [
    ['five_hour',             'Current Session'],
    ['seven_day',             'Weekly Limit (All)'],
    ['seven_day_opus',        'Weekly Limit (Opus)'],
    ['seven_day_sonnet',      'Weekly Limit (Sonnet)'],
    ['seven_day_cowork',      'Weekly Limit (Cowork)'],
    ['seven_day_oauth_apps',  'Weekly Limit (OAuth Apps)'],
  ];

  const LIMIT_LABELS = {
    session: 'Current Session',
    weekly_all: 'Weekly Limit (All)',
    weekly_opus: 'Weekly Limit (Opus)',
    weekly_sonnet: 'Weekly Limit (Sonnet)',
    weekly_cowork: 'Weekly Limit (Cowork)',
    weekly_oauth_apps: 'Weekly Limit (OAuth Apps)',
    daily: 'Daily Limit',
    weekly: 'Weekly Limit',
    monthly: 'Monthly Limit',
  };

  const RESERVED = new Set([
    ...PRIMARY_ROWS.map(([key]) => key),
    'extra_usage', 'spend', 'limits', 'member_dashboard_available',
    'nimbus_quill',
  ]);

  const S = {
    org: null,
    inflight: null,
    last: null,
    lastAt: 0,
    anchor: null,
    ui: null,
    poll: 0,
    sched: 0,
    mo: null,
  };

  const clamp = (v) => {
    v = Math.round(Number(v) || 0);
    return v < 0 ? 0 : v > 100 ? 100 : v;
  };

  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const percentOf = (value) => num(value?.utilization ?? value?.percent);

  const fmtReset = (iso) => {
    if (!iso) return '';
    const m = Math.round((new Date(iso).getTime() - Date.now()) / 60_000);
    if (!Number.isFinite(m)) return '';
    if (m < 1) return 'Resetting soon';
    if (m < 60) return `In ${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `In ${h} hr`;
    return `In ${Math.floor(h / 24)} days`;
  };

  const titleCase = (key) => key
    .replace(/^seven_day_/, 'weekly_')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .replace(/Oauth/g, 'OAuth');

  const money = (minor, currency, exponent = 2) => {
    const amountMinor = num(minor);
    const exp = num(exponent);
    if (amountMinor === null || exp === null || !currency) return '';

    try {
      return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency,
        minimumFractionDigits: exp,
        maximumFractionDigits: exp,
      }).format(amountMinor / (10 ** exp));
    } catch {
      return `${currency} ${(amountMinor / (10 ** exp)).toFixed(exp)}`;
    }
  };

  const jget = async (url) => {
    const r = await fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });

    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`${r.status} ${r.statusText}${body ? `: ${body.slice(0, 300)}` : ''}`);
    }

    return r.json();
  };

  const hasPrimaryQuota = (data) => {
    if (!data || typeof data !== 'object') return false;
    if (percentOf(data.five_hour) !== null) return true;
    if (percentOf(data.seven_day) !== null) return true;
    return Array.isArray(data.limits) && data.limits.some(limit => {
      const kind = limit?.kind;
      return (
        kind === 'session' ||
        kind === 'weekly_all' ||
        kind === 'weekly_scoped' ||
        kind?.startsWith?.('weekly_')
      ) && percentOf(limit) !== null;
    });
  };

  async function resolveOrgAndUsage() {
    if (S.org) {
      return jget(`${API}/${encodeURIComponent(S.org)}/usage`);
    }

    const orgs = await jget(API);
    if (!Array.isArray(orgs) || !orgs.length) return null;

    const stored = localStorage.getItem(ORG_KEY);
    const ordered = stored
      ? [...orgs.filter(org => org?.uuid === stored), ...orgs.filter(org => org?.uuid !== stored)]
      : orgs;

    let firstSuccessful = null;

    for (const org of ordered) {
      const id = org?.uuid;
      if (!id) continue;

      try {
        const data = await jget(`${API}/${encodeURIComponent(id)}/usage`);
        firstSuccessful ??= { id, data };

        if (hasPrimaryQuota(data)) {
          S.org = id;
          localStorage.setItem(ORG_KEY, id);
          return data;
        }
      } catch (error) {
        console.debug('[CUT] usage failed for organization', org?.name ?? id, id, error);
      }
    }

    if (firstSuccessful) {
      S.org = firstSuccessful.id;
      localStorage.setItem(ORG_KEY, firstSuccessful.id);
      return firstSuccessful.data;
    }

    throw new Error('No usable organization');
  }

  function usage(force) {
    const now = Date.now();
    if (!force && now - S.lastAt < MIN_GAP) return Promise.resolve(S.last);
    if (S.inflight) return S.inflight;

    return (S.inflight = (async () => {
      try {
        const data = await resolveOrgAndUsage();
        if (data) {
          S.last = data;
          S.lastAt = Date.now();
        }
        return S.last;
      } catch (error) {
        console.warn('[CUT] usage refresh failed', error);
        S.org = null;
        return S.last;
      } finally {
        S.inflight = null;
      }
    })());
  }

  // ---- palette --------------------------------------------------------------
  // claude.ai no longer ships the raw-HSL design tokens this script used to
  // consume (--brand-000, --text-100, --bg-000, ...). Colors are sampled from
  // the composer's real computed styles (theme-aware) with token probing in
  // both spellings (new full-color values and old "H S% L%" components) and
  // fixed Claude-brand fallbacks, so the bar stays visible no matter how the
  // token system changes.
  const FALLBACK = {
    fg: [250, 249, 245],     // Claude paper white (#faf9f5)
    bg: [20, 20, 19],        // near-black surface (#141413)
    accent: [217, 119, 87],  // Claude coral (#d97757)
    warn: [217, 119, 6],     // amber-600 (#d97706)
    danger: [191, 77, 67],   // Claude error red (#bf4d43)
  };

  const parseRgb = (str) => {
    const m = String(str ?? '').match(/-?\d*\.?\d+/g);
    if (!m || m.length < 3) return null;
    const [r, g, b] = m.map(Number);
    const a = m.length > 3 ? Number(m[3]) : 1;
    if ([r, g, b, a].some(Number.isNaN)) return null;
    return [r, g, b, a];
  };

  const lum = (rgb) => (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;

  const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

  // A token may hold a full color ("#d97757") or raw HSL components ("15 55% 60%");
  // try both spellings and keep the first that parses as a color.
  const probeToken = (scope, names) => {
    if (!scope) return null;
    const cs = getComputedStyle(scope);
    const probe = document.createElement('i');
    for (const name of names) {
      const raw = cs.getPropertyValue(name).trim();
      if (!raw || raw.length > 120) continue;
      for (const form of [raw, `hsl(${raw})`]) {
        probe.style.color = '';
        probe.style.color = form;
        const c = parseRgb(probe.style.color);
        if (c) return [c[0], c[1], c[2]];
      }
    }
    return null;
  };

  const surfaceOf = (start) => {
    for (let el = start; el; el = el.parentElement) {
      const c = parseRgb(getComputedStyle(el).backgroundColor);
      if (c && c[3] > 0.85) return c;
    }
    return null;
  };

  function samplePalette() {
    if (!S.anchor?.isConnected || !S.ui?.root) return;

    const bg =
      surfaceOf(S.anchor.querySelector('[contenteditable="true"]')) ??
      surfaceOf(S.anchor) ??
      FALLBACK.bg.slice();
    const dark = lum(bg) < 0.5;

    let fg = parseRgb(getComputedStyle(S.anchor).color);
    if (!fg || Math.abs(lum(fg) - lum(bg)) < 0.18) {
      fg = dark ? FALLBACK.fg.slice() : [38, 37, 36];
    }

    const accent = probeToken(S.anchor, [
      '--brand-000', '--theme-accent-clay-primary', '--color-clay',
    ]) ?? FALLBACK.accent.slice();

    const warn = probeToken(S.anchor, [
      '--warning-100', '--color-warning',
    ]) ?? FALLBACK.warn.slice();

    const danger = probeToken(S.anchor, [
      '--danger-100', '--color-error',
    ]) ?? FALLBACK.danger.slice();

    const st = S.ui.root.style;
    st.setProperty('--cut-fg', rgba(fg, 1));
    st.setProperty('--cut-bg', rgba(bg, 1));
    st.setProperty('--cut-accent', rgba(accent, 1));
    st.setProperty('--cut-warn', rgba(warn, 1));
    st.setProperty('--cut-danger', rgba(danger, 1));
    st.setProperty('--cut-track', rgba(fg, dark ? 0.16 : 0.13));
    st.setProperty('--cut-meta', rgba(fg, dark ? 0.6 : 0.62));
    st.setProperty('--cut-ring', rgba(fg, dark ? 0.16 : 0.14));
    st.setProperty('--cut-shadow', `rgba(0,0,0,${dark ? 0.4 : 0.14})`);
  }

  function style() {
    if (document.getElementById(SID)) return;
    const s = document.createElement('style');
    s.id = SID;
    s.textContent = `
#${ID}{position:relative;z-index:30;height:12px;margin:0 16px -8px;font-family:var(--font-ui,system-ui,-apple-system,Segoe UI,Roboto,sans-serif);color:var(--cut-fg);--cut-fg:#faf9f5;--cut-bg:#141413;--cut-accent:#d97757;--cut-warn:#d97706;--cut-danger:#bf4d43;--cut-track:rgba(250,249,245,.15);--cut-meta:rgba(250,249,245,.6);--cut-ring:rgba(250,249,245,.16);--cut-shadow:rgba(0,0,0,.4)}
#${ID} .t{height:12px;display:flex;align-items:center;cursor:pointer}
#${ID} .b{width:100%;height:3px;background:var(--cut-track);border-radius:999px;overflow:hidden;transition:height .16s ease}
#${ID} .t:hover .b{height:4px}
#${ID} .f{height:100%;width:0%;background:var(--cut-accent);transition:width .25s ease}
#${ID} .w{background:var(--cut-warn)}
#${ID} .d{background:var(--cut-danger)}
#${ID} .p{position:absolute;bottom:14px;left:0;right:0;max-height:min(70vh,520px);overflow:auto;background:var(--cut-bg);border-radius:16px;display:flex;flex-direction:column;gap:10px;padding:12px 14px 10px;box-shadow:0 .25rem 1.25rem var(--cut-shadow),0 0 0 .5px var(--cut-ring);opacity:0;visibility:hidden;pointer-events:none;transform:translateY(8px);transition:opacity .16s ease,transform .16s ease,visibility 0s linear .16s}
#${ID}:hover .p{opacity:1;visibility:visible;pointer-events:auto;transform:translateY(0);transition:opacity .16s ease,transform .16s ease}
#${ID} .hh{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;margin-bottom:6px;font-size:13px;line-height:1.1}
#${ID} .l{font-weight:550;color:inherit}
#${ID} .m{font-size:12px;font-weight:430;color:var(--cut-meta);white-space:nowrap;text-align:right}
#${ID} .k{width:100%;height:6px;background:var(--cut-track);border-radius:999px;overflow:hidden}
.${A}{transition:background-color .2s ease,box-shadow .2s ease,border-color .2s ease}
.${A}.${H}{background-color:transparent!important;box-shadow:none!important;border-color:transparent!important}
.${A}>:not(#${ID}){transition:opacity .2s ease}
.${A}.${H}>:not(#${ID}){opacity:0!important;pointer-events:none!important}

fieldset:has(#${ID}:hover) > [data-alert-band-wrapper="true"],
fieldset:has(#${ID} .t:hover) > [role="status"]{opacity:0;visibility:hidden;pointer-events:none;transition:opacity .16s ease,visibility 0s linear .16s}

@media (prefers-reduced-motion:reduce){#${ID} .b,#${ID} .f,#${ID} .p,.${A},.${A}>:not(#${ID}){transition:none!important}}
`;
    document.head.appendChild(s);
  }

  function clsFor(p) {
    return p > DANGER ? 'f d' : p > WARN ? 'f w' : 'f';
  }

  function setFill(el, p) {
    const value = clamp(p);
    const sp = String(value);
    if (el.dataset.p !== sp) {
      el.dataset.p = sp;
      el.style.width = `${sp}%`;
      const c = clsFor(value);
      if (el.className !== c) el.className = c;
    }
  }

  function build() {
    const root = document.createElement('div');
    root.id = ID;
    root.innerHTML =
      `<div class="t"><div class="b"><div class="f" data-role="tf"></div></div></div>` +
      `<div class="p" data-role="panel"></div>`;

    const tf = root.querySelector('[data-role="tf"]');
    const panel = root.querySelector('[data-role="panel"]');

    root.addEventListener('pointerenter', () => {
      S.anchor?.classList.add(H);
      if (Date.now() - S.lastAt > HOVER_REFRESH) refresh(1);
    }, { passive: true });

    root.addEventListener('pointerleave', () => {
      S.anchor?.classList.remove(H);
    }, { passive: true });

    return { root, tf, panel, rows: new Map() };
  }

  function createRow(label) {
    const row = document.createElement('div');
    row.className = 'r';

    const head = document.createElement('div');
    head.className = 'hh';

    const labelEl = document.createElement('span');
    labelEl.className = 'l';
    labelEl.textContent = label;

    const meta = document.createElement('span');
    meta.className = 'm';

    const track = document.createElement('div');
    track.className = 'k';

    const fill = document.createElement('div');
    fill.className = 'f';

    head.append(labelEl, meta);
    track.append(fill);
    row.append(head, track);

    return { row, labelEl, meta, fill };
  }

  function syncRows(models) {
    const live = new Set(models.map(model => model.id));

    for (const [id, refs] of S.ui.rows) {
      if (!live.has(id)) {
        refs.row.remove();
        S.ui.rows.delete(id);
      }
    }

    for (const model of models) {
      let refs = S.ui.rows.get(model.id);
      if (!refs) {
        refs = createRow(model.label);
        S.ui.rows.set(model.id, refs);
      }

      if (refs.labelEl.textContent !== model.label) refs.labelEl.textContent = model.label;
      if (refs.meta.textContent !== model.meta) refs.meta.textContent = model.meta;
      setFill(refs.fill, model.percent);

      S.ui.panel.appendChild(refs.row);
    }
  }

  function quotaMeta(percent, resetsAt) {
    const reset = fmtReset(resetsAt);
    return reset ? `${clamp(percent)}% · ${reset}` : `${clamp(percent)}%`;
  }

  function creditModel(data) {
    const spend = data?.spend;
    const extra = data?.extra_usage;
    if (!spend && !extra) return null;

    const percent = clamp(spend?.percent ?? extra?.utilization);
    let used = '';
    let limit = '';

    if (spend) {
      const usedMoney = spend.used;
      const limitMoney = spend.limit ?? spend.cap?.money;
      used = money(usedMoney?.amount_minor, usedMoney?.currency, usedMoney?.exponent);
      limit = money(limitMoney?.amount_minor, limitMoney?.currency, limitMoney?.exponent);
    }

    if ((!used || !limit) && extra) {
      const currency = extra.currency;
      const exponent = extra.decimal_places ?? 2;
      used ||= money(extra.used_credits, currency, exponent);
      limit ||= money(extra.monthly_limit, currency, exponent);
    }

    const enabled = spend?.enabled ?? extra?.is_enabled;
    const disabledReason = spend?.disabled_reason ?? extra?.disabled_reason;
    const parts = [];

    if (used && limit) {
      parts.push(`${used} / ${limit}`);
      parts.push(`${percent}%`);
    } else if (used) {
      parts.push(`${used} / Unlimited`);
    }

    if (enabled === false) {
      parts.push(disabledReason ? `Disabled: ${titleCase(disabledReason)}` : 'Disabled');
    }

    return {
      id: 'extra_usage_credits',
      label: 'Extra Usage Credits',
      percent,
      meta: parts.join(' · '),
    };
  }

  function collectRows(data) {
    const rows = [];
    const seen = new Set();

    const addQuota = (id, label, value) => {
      const percent = percentOf(value);
      if (percent === null || seen.has(id)) return;
      seen.add(id);
      rows.push({
        id,
        label,
        percent: clamp(percent),
        meta: quotaMeta(percent, value?.resets_at),
      });
    };

    const limitAliases = {
      session: 'five_hour',
      weekly_all: 'seven_day',
      weekly_opus: 'seven_day_opus',
      weekly_sonnet: 'seven_day_sonnet',
      weekly_cowork: 'seven_day_cowork',
      weekly_oauth_apps: 'seven_day_oauth_apps',
    };

    // Newer responses may move scoped weekly quotas into limits[].
    // Parse limits first so they win over legacy seven_day_* fields.
    if (Array.isArray(data?.limits)) {
      data.limits.forEach((limit, index) => {
        const kind = limit?.kind;

        if (kind === 'weekly_scoped') {
          const model = limit?.scope?.model;
          const modelId = String(model?.id ?? '').toLowerCase();
          const displayName = String(model?.display_name ?? model?.id ?? `Model ${index + 1}`);
          const name = displayName.toLowerCase();
          const matches = (...keys) => keys.some(key => name.includes(key) || modelId.includes(key));

          let id;
          let label;

          if (matches('opus')) {
            id = 'seven_day_opus';
            label = 'Weekly Limit (Opus)';
          } else if (matches('sonnet')) {
            id = 'seven_day_sonnet';
            label = 'Weekly Limit (Sonnet)';
          } else if (matches('fable', 'mythos')) {
            id = 'seven_day_fable';
            label = `Weekly Limit (${displayName})`;
          } else if (matches('design', 'omelette')) {
            id = 'seven_day_design';
            label = `Weekly Limit (${displayName})`;
          } else {
            id = `limit:weekly_scoped:${modelId || name || index}`;
            label = `Weekly Limit (${displayName})`;
          }

          addQuota(id, label, limit);
          return;
        }

        const alias = limitAliases[kind];
        const scopeId =
          limit?.scope?.model?.id ??
          limit?.scope?.model?.display_name ??
          limit?.scope?.feature ??
          '';
        const id = alias ?? `limit:${kind ?? index}:${scopeId}`;

        addQuota(
          id,
          LIMIT_LABELS[kind] ?? titleCase(kind ?? `Limit ${index + 1}`),
          limit
        );
      });
    }

    for (const [key, label] of PRIMARY_ROWS) {
      addQuota(key, label, data?.[key]);
    }

    for (const [key, value] of Object.entries(data ?? {})) {
      if (
        RESERVED.has(key) ||
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value)
      ) continue;

      addQuota(`field:${key}`, titleCase(key), value);
    }

    const credits = creditModel(data);
    if (credits) rows.push(credits);

    addQuota('extra_usage:daily', 'Extra Usage (Daily)', data?.extra_usage?.daily);
    addQuota('extra_usage:weekly', 'Extra Usage (Weekly)', data?.extra_usage?.weekly);

    return rows;
  }

  function render(data) {
    if (!S.ui || !data) return;

    const rows = collectRows(data);
    const session = rows.find(row => row.id === 'five_hour')
      ?? rows.find(row => row.id === 'limit:session:')
      ?? rows[0];

    setFill(S.ui.tf, session?.percent ?? 0);
    syncRows(rows);
  }

  async function refresh(force) {
    if (!S.ui || (!force && document.hidden)) return;
    render(await usage(Boolean(force)));
  }

  function findAnchor() {
    // New UI kept the tiptap editor but the wrapper names may drift again;
    // resolve the composer through several strategies and re-check the doc.
    const ed =
      document.querySelector('[contenteditable="true"].tiptap') ||
      document.querySelector('[contenteditable="true"].ProseMirror') ||
      document.querySelector('fieldset [contenteditable="true"]');

    return (
      ed?.closest('[data-cds="ChatComposer"]') ||
      ed?.closest('[data-cds*="Composer" i]') ||
      document.querySelector('[data-cds="ChatComposer"]')
    ) ?? null;
  }

  // 条子是流内元素，位置由 DOM 顺序决定：
  // 输入框之后、chin(免责声明/模型选择器)之前。
  function place() {
    const chin =
      S.anchor.querySelector(':scope > [data-cds="ChatComposerChin"]') ||
      S.anchor.querySelector(':scope > [data-cds*="Chin" i]');

    if (chin) {
      if (S.ui.root.nextElementSibling !== chin) S.anchor.insertBefore(S.ui.root, chin);
    } else if (S.anchor.lastElementChild !== S.ui.root) {
      S.anchor.appendChild(S.ui.root);
    }
  }

  // Cowork 的 footer 在 fieldset 外面。
  // 保持原 anchor，只补偿 footer 超出输入框底部的高度。
  function syncOffset() {
    if (!S.anchor || !S.ui) return;

    const fs = S.anchor.closest('fieldset');
    const main = fs?.parentElement?.parentElement;
    const tray = main?.nextElementSibling;

    if (tray?.getAttribute('aria-hidden') === 'false') {
      const margin = parseFloat(getComputedStyle(tray).marginTop) || 0;
      const offset = Math.max(0, tray.scrollHeight + margin);
      S.ui.root.style.top = `${offset}px`;
    } else {
      S.ui.root.style.top = '';
    }
  }

  function attach() {
    // Fast path: our bar is already mounted inside a still-connected anchor.
    if (S.anchor?.isConnected) {
      const cur = document.getElementById(ID);
      if (cur && S.anchor.contains(cur)) {
        place();
        syncOffset();
        samplePalette();
        return;
      }
    }

    const anchor = findAnchor();
    if (!anchor) return;

    const existing = document.getElementById(ID);
    if (anchor === S.anchor && existing && anchor.contains(existing)) {
      place();
      syncOffset();
      samplePalette();
      return;
    }

    existing?.remove();

    // A bar removed while hovered never fires pointerleave — clear any stale
    // fade so the composer cannot stay invisible after a rebuild.
    S.anchor?.classList.remove(H);

    anchor.classList.add(A);
    if (getComputedStyle(anchor).position === 'static') {
      anchor.style.position = 'relative';
    }

    S.anchor = anchor;
    S.ui = build();
    place();
    samplePalette();

    syncOffset();
    refresh(1);
  }

  function scheduleAttach() {
    if (S.sched) return;

    const cb = () => {
      S.sched = 0;
      attach();
    };

    S.sched = window.requestIdleCallback
      ? requestIdleCallback(cb, { timeout: 800 })
      : requestAnimationFrame(cb);
  }

  function startPoll() {
    stopPoll();

    const tick = () => {
      if (document.hidden) {
        S.poll = 0;
        return;
      }

      refresh(0);
      S.poll = setTimeout(tick, POLL);
    };

    S.poll = setTimeout(tick, POLL);
  }

  function stopPoll() {
    if (S.poll) clearTimeout(S.poll);
    S.poll = 0;
  }

  function hooks() {
    const patch = (method) => {
      const original = history[method];

      history[method] = function () {
        const result = original.apply(this, arguments);
        scheduleAttach();
        return result;
      };
    };

    patch('pushState');
    patch('replaceState');

    addEventListener('popstate', scheduleAttach, { passive: true });
    addEventListener('hashchange', scheduleAttach, { passive: true });

    let timer = 0;

    S.mo = new MutationObserver(() => {
      if (timer) return;

      timer = setTimeout(() => {
        timer = 0;
        scheduleAttach();
      }, 200);
    });

    S.mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-hidden'],
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopPoll();
      } else {
        scheduleAttach();
        samplePalette();
        refresh(1);
        startPoll();
      }
    }, { passive: true });

    addEventListener(
      'focus',
      () => !document.hidden && refresh(1),
      { passive: true }
    );
  }

  function init() {
    style();
    hooks();
    scheduleAttach();
    startPoll();
  }

  init();
})();
