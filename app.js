'use strict';
/* 游戏日历 · 静态前端
   数据：data/events.json（每日 GitHub Actions 搜集回写，见 scripts/collect.mjs）
   条目字段：id, game, category（主玩/乙游/二游/主流游戏/新游上架）,
             type（新卡/限时活动/周边/版本更新/新游上架）,
             title, start_date, end_date（可空）, description, source_url, added_at
*/
const CATEGORIES = ['全部', '主玩', '乙游', '二游', '主流游戏', '新游上架'];
const TYPES = ['全部类型', '新卡', '限时活动', '周边', '版本更新', '新游上架'];

let allEvents = [];
let activeCat = '全部';
let activeType = '全部类型';
let query = '';

const $ = (s) => document.querySelector(s);

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function daysBetween(a, b) {
  return Math.round((new Date(a + 'T00:00:00') - new Date(b + 'T00:00:00')) / 86400000);
}
function fmtDate(s) {
  if (!s) return '';
  const [, m, d] = s.split('-');
  return `${Number(m)}月${Number(d)}日`;
}
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function statusOf(ev, today) {
  if (ev.end_date && ev.end_date < today) return 'ended';
  if (ev.start_date > today) return 'upcoming';
  return 'ongoing';
}

function remainLabel(ev, today) {
  const st = statusOf(ev, today);
  if (st === 'upcoming') {
    const n = daysBetween(ev.start_date, today);
    return { text: n === 1 ? '明天开始' : `${n} 天后开始`, hot: n <= 3 };
  }
  if (!ev.end_date) return { text: '进行中', hot: false };
  const n = daysBetween(ev.end_date, today);
  if (n === 0) return { text: '今天截止', hot: true };
  if (n === 1) return { text: '明天截止', hot: true };
  return { text: `剩 ${n} 天`, hot: n <= 3 };
}

function cardHtml(ev, today) {
  const r = remainLabel(ev, today);
  const urgent = r.hot && statusOf(ev, today) === 'ongoing';
  const dates = ev.end_date
    ? `${fmtDate(ev.start_date)} – ${fmtDate(ev.end_date)}`
    : `${fmtDate(ev.start_date)} 起`;
  const star = ev.category === '主玩' ? '<span class="star" title="主玩">★</span>' : '';
  const src = ev.source_url
    ? `<a class="src" href="${esc(ev.source_url)}" target="_blank" rel="noopener">官方公告 ↗</a>`
    : '';
  return `<article class="card${urgent ? ' urgent' : ''}">
    <div class="card-top">
      <span class="game">${star}${esc(ev.game)}</span>
      <span class="tag tag-${esc(ev.type)}">${esc(ev.type)}</span>
      <span class="remain${r.hot ? ' hot' : ''}">${r.text}</span>
    </div>
    <h3>${esc(ev.title)}</h3>
    ${ev.description ? `<p class="desc">${esc(ev.description)}</p>` : ''}
    <p class="dates">${dates}</p>
    ${src}
  </article>`;
}

function sectionHtml(title, list, today, urgent) {
  if (!list.length) return '';
  return `<div class="section-head${urgent ? ' urgent' : ''}"><h2>${title}</h2><span class="n">${list.length} 条</span></div>
    <div class="grid">${list.map((ev) => cardHtml(ev, today)).join('')}</div>`;
}

function render() {
  const today = todayStr();
  const visible = allEvents.filter((ev) => {
    if (statusOf(ev, today) === 'ended') return false;
    if (activeCat !== '全部' && ev.category !== activeCat) return false;
    if (activeType !== '全部类型' && ev.type !== activeType) return false;
    if (query) {
      const hay = `${ev.game} ${ev.title} ${ev.description || ''}`;
      if (!hay.toLowerCase().includes(query.toLowerCase())) return false;
    }
    return true;
  });

  const endingSoon = visible
    .filter((ev) => statusOf(ev, today) === 'ongoing' && ev.end_date && daysBetween(ev.end_date, today) <= 3)
    .sort((a, b) => a.end_date.localeCompare(b.end_date));
  const soonIds = new Set(endingSoon.map((e) => e.id));
  const ongoing = visible
    .filter((ev) => statusOf(ev, today) === 'ongoing' && !soonIds.has(ev.id))
    .sort((a, b) => (a.end_date || '9999').localeCompare(b.end_date || '9999'));
  const upcoming = visible
    .filter((ev) => statusOf(ev, today) === 'upcoming')
    .sort((a, b) => a.start_date.localeCompare(b.start_date));

  $('#endingSoon').innerHTML = sectionHtml('即将结束', endingSoon, today, true);
  $('#ongoing').innerHTML = sectionHtml('进行中', ongoing, today, false);
  $('#upcoming').innerHTML = sectionHtml('即将开始', upcoming, today, false);
  $('#emptyState').hidden = visible.length > 0;

  // 分类计数（未结束条目）
  const counts = {};
  for (const ev of allEvents) {
    if (statusOf(ev, today) === 'ended') continue;
    counts[ev.category] = (counts[ev.category] || 0) + 1;
    counts['全部'] = (counts['全部'] || 0) + 1;
  }
  $('#catTabs').innerHTML = CATEGORIES.map((c) =>
    `<button class="tab${c === activeCat ? ' active' : ''}" data-cat="${c}">${c}<span class="count">${counts[c] || 0}</span></button>`
  ).join('');
  $('#typeChips').innerHTML = TYPES.map((t) =>
    `<button class="chip${t === activeType ? ' active' : ''}" data-type="${t}">${t}</button>`
  ).join('');
}

async function init() {
  try {
    const res = await fetch('data/events.json?v=' + Date.now(), { cache: 'no-store' });
    const data = await res.json();
    allEvents = Array.isArray(data.events) ? data.events : [];
    const today = todayStr();
    const live = allEvents.filter((ev) => statusOf(ev, today) !== 'ended').length;
    $('#metaLine').textContent =
      `共 ${live} 条进行中 / 即将开始 · 更新于 ${data.updated_at || '—'}`;
  } catch (e) {
    $('#metaLine').textContent = '数据载入失败，请刷新重试';
  }
  render();
}

document.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-cat]');
  if (tab) { activeCat = tab.dataset.cat; render(); return; }
  const chip = e.target.closest('[data-type]');
  if (chip) { activeType = chip.dataset.type; render(); }
});
$('#searchInput').addEventListener('input', (e) => { query = e.target.value.trim(); render(); });

init();
