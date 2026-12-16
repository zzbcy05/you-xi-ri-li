#!/usr/bin/env node
/**
 * 游戏日历 · 每日自动搜集（全免费路线，复用联名活动日历的成熟做法）
 *
 * 每天由 GitHub Actions 定时运行（见 .github/workflows/daily-collect.yml）：
 * 1) 搜：Tavily 免费搜索，搜主玩三游戏 + 主流乙游/二游/主流游戏的官方公告与新游上架；
 * 2) 理：Gemini 免费版整理成结构化条目（503/429 自动重试）；
 * 3) 写：严格校验 + 去重后合并进 data/events.json，由 Actions 提交回仓库，
 *    GitHub Pages / Vercel 随即自动更新。已结束条目保留 14 天后自动清理。
 *
 * 环境变量（放 GitHub Secrets，绝不写进代码）：
 *   TAVILY_API_KEY、GEMINI_API_KEY
 *
 * 用法：
 *   node scripts/collect.mjs            正常跑一次（写 data/events.json）
 *   node scripts/collect.mjs --dry-run  只打印将要合并的内容
 *   node scripts/collect.mjs --mock     用内置模拟数据跑通校验流程（不调 API、不写文件）
 */
'use strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = join(ROOT, 'data', 'events.json');

// ================= 配置区 =================
const CONFIG = {
  // 主玩游戏：单独定向查询，确保不漏
  MAIN_GAMES: ['燕云十六声', '明日方舟：终末地', '未定事件簿'],
  QUERIES: [
    '燕云十六声 新版本 活动 外观 上线',
    '明日方舟终末地 卡池 寻访 活动 公告',
    '未定事件簿 新卡 活动 公告',
    '恋与深空 光与夜之恋 新卡 活动',
    '世界之外 恋与制作人 时空中的绘旅人 活动 新卡',
    '原神 崩坏星穹铁道 绝区零 卡池 版本更新',
    '鸣潮 明日方舟 重返未来1999 卡池 活动',
    '王者荣耀 和平精英 蛋仔派对 新皮肤 活动',
    '第五人格 逆水寒手游 金铲铲之战 活动 新赛季',
    '游戏周边 预售 上新 乙游 二游',
    '新游戏 公测 上线 预约 乙游 二游',
    '新游首发 公测开启 手游 上线日期',
  ],
  DAYS_BACK: 7,
  SEARCH_RESULTS_PER_QUERY: 8,
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_API_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',
  MAX_EVENTS_PER_RUN: 30,
  KEEP_ENDED_DAYS: 14,
};

const CATEGORIES = ['主玩', '乙游', '二游', '主流游戏', '新游上架'];
const TYPES = ['新卡', '限时活动', '周边', '版本更新', '新游上架'];
// 游戏 → 分类映射（模型填错时以此为准）；主玩优先
const GAME_CATEGORY = {
  '燕云十六声': '主玩', '明日方舟：终末地': '主玩', '未定事件簿': '主玩',
  '恋与深空': '乙游', '光与夜之恋': '乙游', '世界之外': '乙游',
  '恋与制作人': '乙游', '时空中的绘旅人': '乙游',
  '原神': '二游', '崩坏：星穹铁道': '二游', '绝区零': '二游', '鸣潮': '二游',
  '明日方舟': '二游', '碧蓝航线': '二游', '少女前线2：追放': '二游',
  '重返未来：1999': '二游', '尘白禁区': '二游',
  '王者荣耀': '主流游戏', '和平精英': '主流游戏', '蛋仔派对': '主流游戏',
  '第五人格': '主流游戏', '逆水寒手游': '主流游戏', '金铲铲之战': '主流游戏',
};

// ================= 工具 =================
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normalizeUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

function todayStr() {
  // 以北京时间为准
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const daysBetween = (a, b) =>
  Math.round((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 86400000);

async function fetchJson(url, options, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (!res.ok) {
      const detail = (data && (data.error?.message || data.message)) || text.slice(0, 300);
      throw new Error(`HTTP ${res.status}：${detail}`);
    }
    return data;
  } finally { clearTimeout(timer); }
}

function isRetryable(e) {
  const m = /HTTP (\d{3})/.exec((e && e.message) || '');
  if (m) { const s = Number(m[1]); return s === 429 || s >= 500; }
  return true;
}
async function withRetry(fn, label, attempts = 3, delays = [60_000, 120_000]) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!isRetryable(e) || i === attempts) throw e;
      const wait = delays[i - 1] || delays[delays.length - 1];
      log(`⚠️ ${label}失败（${String(e.message).slice(0, 120)}），${wait / 1000} 秒后重试…`);
      await sleep(wait);
    }
  }
  throw last;
}

// ================= 第 1 步：Tavily 搜索 =================
async function tavilySearch(apiKey, query) {
  const data = await fetchJson('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey, query, search_depth: 'basic',
      time_range: 'week', max_results: CONFIG.SEARCH_RESULTS_PER_QUERY,
      include_answer: false, include_raw_content: false,
    }),
  });
  return (data.results || []).map((r) => ({
    title: r.title || '', url: r.url || '',
    content: (r.content || '').slice(0, 800),
    published_date: r.published_date || '',
  }));
}

async function searchAll(apiKey) {
  const all = []; const seen = new Set();
  for (const q of CONFIG.QUERIES) {
    log(`搜索：${q}`);
    const results = await tavilySearch(apiKey, q);
    log(`  → ${results.length} 条`);
    for (const r of results) {
      const key = normalizeUrl(r.url);
      if (!key || seen.has(key)) continue;
      seen.add(key); all.push(r);
    }
  }
  return all;
}

// ================= 第 2 步：Gemini 整理 =================
function buildPrompt(results) {
  const numbered = results.map((r, i) =>
    `[${i + 1}] 标题：${r.title}\n  链接：${r.url}\n  日期：${r.published_date || '未知'}\n  摘要：${r.content}`
  ).join('\n\n');
  return `你是游戏活动日历整理助手。下面是最近一周游戏公告的搜索结果，请整理成条目列表。今天是 ${todayStr()}（北京时间）。

搜索结果：
${numbered}

要求（严格遵守）：
1. 只输出一个 JSON 数组，不要其他文字、不要 markdown 代码块。
2. 每条一个对象，字段（英文名）：
- game（必填）：游戏名，如「燕云十六声」「恋与深空」；新游上架填新游戏名
- category（必填）：只能是 "主玩"、"乙游"、"二游"、"主流游戏"、"新游上架" 之一。燕云十六声/明日方舟：终末地/未定事件簿一律填 "主玩"；新游戏公测/上线/预约填 "新游上架"
- type（必填）：只能是 "新卡"（卡池/新角色/新干员/限定卡）、"限时活动"、"周边"（周边上新/预售）、"版本更新"、"新游上架" 之一
- title（必填）：条目标题，如「洛茜复刻寻访」「江南大版本开启」
- start_date（必填）：开始日期 YYYY-MM-DD；公告没写清的用发布日期
- end_date（可空）：结束/截止日期 YYYY-MM-DD；没公布填 null，绝不推算
- description（必填）：一两句话，只写搜索结果里提到的信息
- source_url（必填）：必须从上面搜索结果逐字复制，绝不编造改写
3. 找不到来源原文的条目直接丢弃。不要编造日期、角色名、价格。
4. 同一活动多条结果只保留信息最全的一条。
5. 已经结束的不要输出；开始超过 45 天前且无未来结束日的旧闻不要输出。
6. 攻略、抽卡建议、流水/排名新闻、爆料猜测不要输出；只要官方公告性质的开池/活动/版本/周边/上架信息。
7. 年份只能是今年或明年；只写月日的按今年算。
8. 最多输出 ${CONFIG.MAX_EVENTS_PER_RUN} 条，主玩三游戏优先。`;
}

function extractJson(text) {
  let t = String(text || '').trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) t = fence[1].trim();
  const parsed = JSON.parse(t);
  if (!Array.isArray(parsed)) throw new Error('模型返回的不是 JSON 数组');
  return parsed;
}

async function callGemini(apiKey, prompt) {
  const url = `${CONFIG.GEMINI_API_BASE}/${encodeURIComponent(CONFIG.GEMINI_MODEL)}:generateContent`;
  const data = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  }, 60000);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
  if (!text) throw new Error('Gemini 没有返回文本');
  return extractJson(text);
}

// ================= 第 3 步：校验 + 去重 + 合并 =================
function validate(candidates, allowedUrls) {
  const today = todayStr();
  const valid = []; const skipped = [];
  for (const raw of candidates) {
    const ev = raw && typeof raw === 'object' ? raw : {};
    const game = String(ev.game || '').trim();
    const title = String(ev.title || '').trim();
    const sourceUrl = normalizeUrl(ev.source_url);
    if (!game || !title || !sourceUrl) { skipped.push({ title, reason: '游戏/标题/来源缺一不可' }); continue; }
    if (!allowedUrls.has(sourceUrl)) { skipped.push({ title, reason: '来源不在搜索结果原文（疑似编造）' }); continue; }

    let start = isValidDate(ev.start_date) ? ev.start_date : today;
    const end = isValidDate(ev.end_date) ? ev.end_date : null;
    if (Number(start.slice(0, 4)) < Number(today.slice(0, 4))) {
      const bumped = today.slice(0, 4) + start.slice(4);
      if (isValidDate(bumped) && Math.abs(daysBetween(bumped, today)) <= 60) start = bumped;
      else { skipped.push({ title, reason: `开始年份异常 ${start}` }); continue; }
    }
    if (end && end < today) { skipped.push({ title, reason: `已结束 ${end}` }); continue; }
    if (daysBetween(today, start) > 45 && !end) { skipped.push({ title, reason: `开始过旧 ${start}` }); continue; }

    const category = GAME_CATEGORY[game]
      || (CATEGORIES.includes(ev.category) ? ev.category : '主流游戏');
    valid.push({
      game: game.slice(0, 30),
      category,
      type: TYPES.includes(ev.type) ? ev.type : '限时活动',
      title: title.slice(0, 70),
      start_date: start,
      end_date: end && end >= start ? end : null,
      description: String(ev.description || '').trim().slice(0, 300),
      source_url: sourceUrl,
    });
  }
  return { valid, skipped };
}

const normKey = (s) => String(s || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
function dedupeKey(ev) {
  // 游戏 + 标题归一 + 开始日期临近（±3 天）视为同一条
  return `${normKey(ev.game)}|${normKey(ev.title)}`;
}

function mergeEvents(existing, incoming) {
  const today = todayStr();
  const byKey = new Map();
  for (const ev of existing) byKey.set(dedupeKey(ev), ev);
  let added = 0; let updated = 0;
  for (const ev of incoming) {
    const key = dedupeKey(ev);
    const old = byKey.get(key);
    if (old && Math.abs(daysBetween(ev.start_date, old.start_date)) <= 3) {
      // 同一条：补齐更全的信息（结束日/描述），保留原 id 与 added_at
      const merged = { ...old };
      if (!merged.end_date && ev.end_date) merged.end_date = ev.end_date;
      if ((ev.description || '').length > (merged.description || '').length) merged.description = ev.description;
      byKey.set(key, merged); updated++;
    } else if (!old) {
      byKey.set(key, {
        id: `${normKey(ev.game)}-${ev.start_date}-${Math.random().toString(36).slice(2, 7)}`,
        ...ev, added_at: today,
      });
      added++;
    }
  }
  // 清理结束超过 KEEP_ENDED_DAYS 的条目
  const kept = [...byKey.values()].filter(
    (ev) => !ev.end_date || daysBetween(today, ev.end_date) <= CONFIG.KEEP_ENDED_DAYS
  );
  kept.sort((a, b) => a.start_date.localeCompare(b.start_date));
  return { events: kept, added, updated };
}

// ================= 主流程 =================
const MOCK = [
  { game: '燕云十六声', category: '主玩', type: '版本更新', title: '测试版本开启', start_date: todayStr(), end_date: null, description: '模拟数据，不写文件。', source_url: 'https://example.com/mock' },
];

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('--mock');
  const mock = args.includes('--mock');

  const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  const existing = Array.isArray(data.events) ? data.events : [];

  let candidates; let allowedUrls;
  if (mock) {
    candidates = MOCK;
    allowedUrls = new Set(MOCK.map((e) => e.source_url));
  } else {
    const tavilyKey = process.env.TAVILY_API_KEY;
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!tavilyKey || !geminiKey) {
      console.error('缺少 TAVILY_API_KEY / GEMINI_API_KEY（请放 GitHub Secrets）');
      process.exit(1);
    }
    const results = await searchAll(tavilyKey);
    allowedUrls = new Set(results.map((r) => normalizeUrl(r.url)));
    log(`共 ${results.length} 条搜索结果，交给 Gemini 整理…`);
    candidates = await withRetry(() => callGemini(geminiKey, buildPrompt(results)), 'Gemini 整理');
  }

  const { valid, skipped } = validate(candidates, allowedUrls);
  for (const s of skipped) log(`丢弃「${s.title}」：${s.reason}`);
  const { events, added, updated } = mergeEvents(existing, valid);
  log(`校验通过 ${valid.length} 条，新增 ${added}，补全 ${updated}，库内共 ${events.length} 条`);

  if (dryRun) { log('--dry-run：不写文件'); return; }
  writeFileSync(DATA_FILE, JSON.stringify({ updated_at: todayStr(), events }, null, 2) + '\n');
  log(`已写入 ${DATA_FILE}`);
}

main().catch((e) => { console.error('搜集失败：', e.message); process.exit(1); });
