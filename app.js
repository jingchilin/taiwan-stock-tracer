"use strict";
/* Taiwan Stock Tracer v0.5.7 — 純前端，個人資料只存 localStorage。
   純函式（匯出/匯入/分數）與 DOM 分離，方便 node 測試 round-trip。 */

/* ================= 純函式區（可被 node require 測試） ================= */

var SCHEMA_VERSION = 1;
var APP_VERSION = "0.5.8";
/* 版本守門（v0.5.1）：index.html 與 app.js 版本不一致（service worker/HTTP 快取
   造成新舊殼混搭，按鈕綁不到 handler）時，自動 reload 一次；已 reload 過仍不一致
   則顯示警告，不無限 reload。回傳 "ok" | "reload" | "warn"。 */
function versionMismatchAction(htmlVersion, jsVersion, alreadyReloaded) {
  if (!htmlVersion || htmlVersion === jsVersion) return "ok";
  return alreadyReloaded ? "warn" : "reload";
}
/* Promise 逾時包裝（純函式，可 node 測試）：ms 內未 settle 就 reject，避免抓取無限掛著 */
function withTimeout(promise, ms, label) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; reject(new Error((label || "請求") + "逾時（" + Math.round(ms / 1000) + " 秒無回應）")); }
    }, ms);
    Promise.resolve(promise).then(function (v) {
      if (!done) { done = true; clearTimeout(timer); resolve(v); }
    }, function (e) {
      if (!done) { done = true; clearTimeout(timer); reject(e); }
    });
  });
}

function emptyState() {
  return {
    version: SCHEMA_VERSION,
    groups: [{ id: 1, name: "我的自選", items: [] }],
    activeGroupId: 1,
    portfolio: [] // {code, shares, avgCost|null}
  };
}

function normalizeCode(c) {
  return String(c == null ? "" : c).trim().toUpperCase();
}

function validateState(obj) {
  var errors = [];
  if (!obj || typeof obj !== "object") return { ok: false, errors: ["不是有效的 JSON 物件"] };
  var groups = [];
  if (!Array.isArray(obj.groups)) errors.push("groups 不是陣列");
  else {
    obj.groups.forEach(function (g, i) {
      if (!g || typeof g.name !== "string" || !Array.isArray(g.items)) {
        errors.push("第 " + (i + 1) + " 個組合格式錯誤"); return;
      }
      var items = [];
      g.items.forEach(function (c) {
        var code = normalizeCode(c);
        if (code && items.indexOf(code) < 0) items.push(code);
      });
      groups.push({ id: groups.length + 1, name: g.name.trim() || ("組合" + (groups.length + 1)), items: items });
    });
  }
  var portfolio = [];
  if (!Array.isArray(obj.portfolio)) errors.push("portfolio 不是陣列");
  else {
    obj.portfolio.forEach(function (p, i) {
      if (!p || !normalizeCode(p.code)) { errors.push("第 " + (i + 1) + " 筆持股缺代號"); return; }
      var shares = Number(p.shares);
      if (!isFinite(shares) || shares < 0) { errors.push("第 " + (i + 1) + " 筆持股股數錯誤"); return; }
      var avgCost = (p.avgCost === null || p.avgCost === undefined || p.avgCost === "") ? null : Number(p.avgCost);
      if (avgCost !== null && (!isFinite(avgCost) || avgCost < 0)) avgCost = null;
      portfolio.push({ code: normalizeCode(p.code), shares: shares, avgCost: avgCost });
    });
  }
  if (errors.length) return { ok: false, errors: errors };
  if (!groups.length) groups = [{ id: 1, name: "我的自選", items: [] }];
  return {
    ok: true,
    state: { version: SCHEMA_VERSION, groups: groups, activeGroupId: groups[0].id, portfolio: portfolio }
  };
}

function exportJSON(state, now) {
  return JSON.stringify({
    app: "gu-hai-ming-deng-pwa",
    schemaVersion: SCHEMA_VERSION,
    exportedAt: (now || new Date()).toISOString(),
    groups: state.groups.map(function (g) { return { name: g.name, items: g.items.slice() }; }),
    portfolio: state.portfolio.map(function (p) {
      return { code: p.code, shares: p.shares, avgCost: p.avgCost };
    })
  }, null, 2);
}

function parseImportJSON(text) {
  var obj;
  try { obj = JSON.parse(text); } catch (e) { return { ok: false, errors: ["JSON 解析失敗：" + e.message] }; }
  return validateState(obj);
}

function csvEscape(v) {
  var s = String(v == null ? "" : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function exportCSV(state) {
  var lines = ["type,group,code,shares,avgCost"];
  state.groups.forEach(function (g) {
    g.items.forEach(function (code) {
      lines.push(["watch", csvEscape(g.name), code, "", ""].join(","));
    });
  });
  state.portfolio.forEach(function (p) {
    lines.push(["portfolio", "", p.code, p.shares, p.avgCost == null ? "" : p.avgCost].join(","));
  });
  return lines.join("\n") + "\n";
}

function splitCsvLine(line) {
  var out = [], cur = "", inQ = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(function (s) { return s.trim(); });
}

/* CSV 匯入：支援 (a) 本 app 格式 type,group,code,shares,avgCost
   (b) 簡單持股 code,shares,avgCost（可有表頭）
   (c) 每行一個代號（自選，放入「匯入自選」組合） */
function parseImportCSV(text) {
  var lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).filter(function (l) { return l.trim(); });
  if (!lines.length) return { ok: false, errors: ["CSV 是空的"] };
  var first = splitCsvLine(lines[0]).map(function (s) { return s.toLowerCase(); });
  var hasHeader = first.indexOf("code") >= 0 || first[0] === "type";
  var rows = lines.slice(hasHeader ? 1 : 0).map(splitCsvLine);
  var groupsMap = {}, groupOrder = [], portfolio = [], errors = [];
  function addWatch(groupName, code) {
    if (!groupsMap[groupName]) { groupsMap[groupName] = []; groupOrder.push(groupName); }
    if (groupsMap[groupName].indexOf(code) < 0) groupsMap[groupName].push(code);
  }
  rows.forEach(function (r, i) {
    if (hasHeader && first[0] === "type") {
      var type = (r[0] || "").toLowerCase(), code = normalizeCode(r[2]);
      if (!code) { errors.push("第 " + (i + 2) + " 行缺代號"); return; }
      if (type === "watch") addWatch(r[1] || "我的自選", code);
      else if (type === "portfolio") {
        var sh = Number(r[3]);
        if (!isFinite(sh) || sh < 0) { errors.push("第 " + (i + 2) + " 行股數錯誤"); return; }
        portfolio.push({ code: code, shares: sh, avgCost: r[4] === "" || r[4] == null ? null : Number(r[4]) });
      } else errors.push("第 " + (i + 2) + " 行 type 不明：" + type);
    } else if (r.length >= 2 && r[1] !== "" && isFinite(Number(r[1]))) {
      var c2 = normalizeCode(r[0]);
      if (!c2) { errors.push("第 " + (i + 1) + " 行缺代號"); return; }
      portfolio.push({ code: c2, shares: Number(r[1]), avgCost: r[2] === "" || r[2] == null ? null : Number(r[2]) });
    } else {
      var c3 = normalizeCode(r[0]);
      if (c3) addWatch("匯入自選", c3);
    }
  });
  if (errors.length) return { ok: false, errors: errors };
  var groups = groupOrder.map(function (name, i) {
    return { id: i + 1, name: name, items: groupsMap[name] };
  });
  return validateState({ groups: groups, portfolio: portfolio });
}

function mergeStates(base, incoming) {
  var groups = base.groups.map(function (g) {
    return { id: g.id, name: g.name, items: g.items.slice() };
  });
  var nextId = groups.reduce(function (m, g) { return Math.max(m, g.id); }, 0) + 1;
  incoming.groups.forEach(function (ig) {
    var found = null;
    groups.forEach(function (g) { if (g.name === ig.name) found = g; });
    if (!found) { found = { id: nextId++, name: ig.name, items: [] }; groups.push(found); }
    ig.items.forEach(function (code) {
      if (found.items.indexOf(code) < 0) found.items.push(code);
    });
  });
  var portfolio = base.portfolio.map(function (p) {
    return { code: p.code, shares: p.shares, avgCost: p.avgCost };
  });
  incoming.portfolio.forEach(function (ip) {
    var found = null;
    portfolio.forEach(function (p) { if (p.code === ip.code) found = p; });
    if (found) { found.shares = ip.shares; found.avgCost = ip.avgCost; }
    else portfolio.push({ code: ip.code, shares: ip.shares, avgCost: ip.avgCost });
  });
  return { version: SCHEMA_VERSION, groups: groups, activeGroupId: base.activeGroupId, portfolio: portfolio };
}

/* ---- 分數說明資料（與 computeScore / fiveFactorScore 實際規則一致，測試會斷言） ---- */
var SCORE_SIGNAL_MIN = 65; /* >=65 偏多（回測訊號門檻） */
var SCORE_WATCH_MIN = 45;  /* 45–64 觀望、<45 偏弱 */
var SCORE_BANDS = [
  { min: SCORE_SIGNAL_MIN, label: "偏多", desc: "多數面向同時偏強，規則模型認為進場時機相對有利；仍可能下跌，回測命中率見下方。" },
  { min: SCORE_WATCH_MIN, label: "觀望", desc: "面向強弱互見，沒有明顯優勢，等趨勢或量能更明確再評估。" },
  { min: 0, label: "偏弱", desc: "多數面向偏弱（趨勢向下、過熱或量能不足），規則模型認為時機不利。" }
];
var SCORE_PART_INFO = [
  { key: "均線趨勢", max: 30, min: 0, what: "看股價與均線的排列方向：趨勢向上、短均線在長均線上方，代表近期買盤占上風。",
    rules: ["收盤價站上 5 日均線：+8 分", "5 日均線在 20 日均線（月線）上方：+10 分", "20 日均線在 60 日均線（季線）上方：+12 分", "三項皆不符合：0 分"] },
  { key: "月線乖離", max: 20, min: 0, what: "看股價離月線（20 日均線）多遠：貼近月線代表沒追高也沒深跌，位置相對健康。",
    rules: ["乖離 -3%～+5%（貼近月線）：20 分", "乖離 +5%～+10% 或 -8%～-3%：12 分", "乖離超過 +10%（短線過熱）：4 分", "乖離低於 -8%（深跌）：5 分"] },
  { key: "RSI", max: 20, min: 0, what: "RSI 看近 14 日漲跌力道（0–100）：中段代表力道溫和，太高是過熱、太低是弱勢。",
    rules: ["RSI 45–65（溫和偏強）：20 分", "RSI 65–75 或 35–45：12 分", "RSI 超過 75（過熱）：4 分", "RSI 低於 35（弱勢）：6 分"] },
  { key: "KD", max: 15, min: 0, what: "以近 9 日高低區間看收盤位置（RSV 近似 K 值，0–100）：中高段代表買盤積極但未極端。",
    rules: ["RSV 40–75：15 分", "RSV 75–90 或 20–40：9 分", "RSV 超過 90（極端過熱）：3 分", "RSV 低於 20（弱勢）：5 分"] },
  { key: "量能", max: 15, min: 0, what: "看今日成交量相對近 5 日均量（量比）：溫和放大代表有人進場，爆量或量縮都扣分。",
    rules: ["量比 1–2 倍（溫和放大）：15 分", "量比 2–3 倍或 0.7–1 倍：10 分", "量比超過 3 倍（爆量）：5 分", "量比低於 0.7 倍（量縮）：5 分"] },
  { key: "追高扣分", max: 0, min: -15, what: "過熱保護：漲太多、指標太熱時直接扣分，避免在情緒最高點追價。",
    rules: ["月線乖離超過 +12%：-10 分", "RSI 超過 80：-5 分", "兩者皆未觸發：0 分（不扣）"] }
];
var FIVE_FACTOR_INFO = [
  { key: "技術面", max: 100, min: 0, what: "就是 AI研判的進場時機分數（均線／乖離／RSI／KD／量能／追高扣分），點各項目可看細則。",
    rules: ["與進場時機分數相同，0–100 分", "≥65 偏多、45–64 觀望、<45 偏弱"] },
  { key: "估值面", max: 100, min: 0, what: "看現在的本益比與殖利率在自己近一年裡算貴還是便宜（百分位），不是跟同業比。",
    rules: ["本益比百分位越低（越便宜）分數越高，權重 0.7", "殖利率百分位越高分數越高，權重 0.3", "ETF 無本益比（來源未提供），估值面改只計殖利率：近12個月現金配息合計÷收盤價，百分位以近一年逐日同口徑殖利率計算"] },
  { key: "法人面", max: 100, min: 0, what: "看三大法人近 20 日淨買超占成交量的比例：法人持續買進代表籌碼有人承接。",
    rules: ["50 分為中性（法人買賣大致抵銷）", "淨買超占量每 +0.1%，約 +1 分；淨賣超反之扣分", "夾在 0–100 分"] },
  { key: "基本面", max: 100, min: 0, what: "看最新月營收與最新季 EPS 的年增率：成長越快分數越高，衰退扣分。",
    rules: ["月營收年增率換算：50＋年增率%（夾 0–100）", "EPS 年增率換算：50＋年增率%÷2（夾 0–100）", "兩者平均；ETF 無月營收／EPS，基本面標「不適用」不計入綜合"] },
  { key: "籌碼面", max: 100, min: 0, what: "量能代理指標：近 20 日上漲日的成交量占總量比例，漲時量大代表買盤積極。",
    rules: ["上漲日量占比 ×100 即分數（0–100）", "50 分約當漲跌日量能各半", "非股權分散資料，僅為量能代理"] }
];
function scoreBandOf(score) {
  for (var i = 0; i < SCORE_BANDS.length; i++)
    if (score >= SCORE_BANDS[i].min) return SCORE_BANDS[i];
  return SCORE_BANDS[SCORE_BANDS.length - 1];
}
/* 同產業/同類型逐檔抓取：待抓清單與自動觸發判斷（純函式） */
function peerTodoList(codes, peers, withValuation) {
  return (codes || []).filter(function (c) {
    var p = (peers || {})[c];
    return !p || p.error || (withValuation && (p.per === undefined || p.yieldBasis === undefined));
  });
}
function shouldAutoFetchPeers(opts) {
  opts = opts || {};
  return !opts.running && !opts.attempted && (opts.todoCount || 0) > 0;
}

/* ---- 預測進場時機點規則分數（透明規則，僅供參考） ----
   輸入 rows: [{date, close, volume}] 由舊到新，至少 65 筆。
   配分：均線趨勢 30、月線乖離 20、RSI 20、KD 15、量能 15，追高扣分最多 -15，夾在 0–100。 */
function sma(vals, n) {
  if (vals.length < n) return null;
  var s = 0; for (var i = vals.length - n; i < vals.length; i++) s += vals[i];
  return s / n;
}
function computeScore(rows) {
  if (!rows || rows.length < 65) return null;
  var closes = rows.map(function (r) { return r.close; });
  var vols = rows.map(function (r) { return r.volume || 0; });
  var last = closes[closes.length - 1];
  var ma5 = sma(closes, 5), ma20 = sma(closes, 20), ma60 = sma(closes, 60);
  var parts = {}, score = 0;
  // 均線趨勢 30
  var trend = 0;
  if (last > ma5) trend += 8;
  if (ma5 > ma20) trend += 10;
  if (ma20 > ma60) trend += 12;
  parts["均線趨勢"] = trend; score += trend;
  // 月線乖離 20：貼近月線最佳，過熱或深跌扣分
  var bias = (last - ma20) / ma20 * 100;
  var biasScore = bias >= -3 && bias <= 5 ? 20 : bias > 5 && bias <= 10 ? 12 :
    bias > 10 ? 4 : bias >= -8 ? 12 : 5;
  parts["月線乖離"] = biasScore; score += biasScore;
  // RSI14 20
  var gains = 0, losses = 0;
  for (var i = closes.length - 14; i < closes.length; i++) {
    var d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  var rsi = losses === 0 ? 100 : 100 - 100 / (1 + (gains / 14) / (losses / 14));
  var rsiScore = rsi >= 45 && rsi <= 65 ? 20 : rsi > 65 && rsi <= 75 ? 12 :
    rsi > 75 ? 4 : rsi >= 35 ? 12 : 6;
  parts["RSI"] = rsiScore; score += rsiScore;
  // KD(9) 簡化：以 9 日 RSV 近似 K 值 15
  var win = closes.slice(-9);
  var hi = Math.max.apply(null, win), lo = Math.min.apply(null, win);
  var rsv = hi === lo ? 50 : (last - lo) / (hi - lo) * 100;
  var kdScore = rsv >= 40 && rsv <= 75 ? 15 : rsv > 75 && rsv <= 90 ? 9 : rsv > 90 ? 3 : rsv >= 20 ? 9 : 5;
  parts["KD"] = kdScore; score += kdScore;
  // 量能 15：量比（今日量/5日均量）溫和放大最佳
  var v5 = sma(vols.slice(0, -1), 5);
  var vr = v5 ? vols[vols.length - 1] / v5 : 0;
  var volScore = vr >= 1 && vr <= 2 ? 15 : vr > 2 && vr <= 3 ? 10 : vr > 3 ? 5 : vr >= 0.7 ? 10 : 5;
  parts["量能"] = volScore; score += volScore;
  // 追高扣分
  var penalty = 0;
  if (bias > 12) penalty -= 10;
  if (rsi > 80) penalty -= 5;
  parts["追高扣分"] = penalty; score += penalty;
  score = Math.max(0, Math.min(100, Math.round(score)));
  var verdict = scoreBandOf(score).label;
  return { score: score, verdict: verdict, parts: parts, bias: bias, rsi: rsi, date: rows[rows.length - 1].date };
}


/* ---- v0.2.0 技術指標與分析純函式 ---- */
function smaSeries(vals, n) {
  var out = new Array(vals.length).fill(null), s = 0;
  for (var i = 0; i < vals.length; i++) {
    s += vals[i]; if (i >= n) s -= vals[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}
function emaSeries(vals, n) {
  var k = 2 / (n + 1), out = [], prev = null;
  vals.forEach(function (v, i) {
    prev = prev === null ? v : v * k + prev * (1 - k);
    out.push(i >= n - 1 ? prev : null);
  });
  return out;
}
/* RSI14（Wilder 平滑） */
function rsiSeries(closes, n) {
  n = n || 14;
  var out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  var gain = 0, loss = 0, i, d;
  for (i = 1; i <= n; i++) { d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= n; loss /= n;
  out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (i = n + 1; i < closes.length; i++) {
    d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
/* KD(9,3,3)：RSV 以 9 日高低，K/D 以 1/3 平滑，初值 50 */
function kdSeries(rows, n) {
  n = n || 9;
  var K = [], D = [], k = 50, d = 50;
  rows.forEach(function (r, i) {
    if (i < n - 1) { K.push(null); D.push(null); return; }
    var hi = -Infinity, lo = Infinity;
    for (var j = i - n + 1; j <= i; j++) {
      hi = Math.max(hi, rows[j].max != null ? rows[j].max : rows[j].close);
      lo = Math.min(lo, rows[j].min != null ? rows[j].min : rows[j].close);
    }
    var rsv = hi === lo ? 50 : (r.close - lo) / (hi - lo) * 100;
    k = k * 2 / 3 + rsv / 3; d = d * 2 / 3 + k / 3;
    K.push(k); D.push(d);
  });
  return { K: K, D: D };
}
function macdSeries(closes) {
  var e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
  var dif = closes.map(function (_, i) {
    return e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null;
  });
  var dea = new Array(closes.length).fill(null), prev = null, k = 2 / 10, cnt = 0;
  dif.forEach(function (v, i) {
    if (v == null) return;
    prev = prev === null ? v : v * k + prev * (1 - k); cnt++;
    if (cnt >= 9) dea[i] = prev;
  });
  var hist = dif.map(function (v, i) { return v != null && dea[i] != null ? v - dea[i] : null; });
  return { dif: dif, dea: dea, hist: hist };
}
function percentileRank(vals, v) {
  var a = vals.filter(function (x) { return x != null && isFinite(x); });
  if (!a.length || v == null) return null;
  return a.filter(function (x) { return x <= v; }).length / a.length * 100;
}
function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

/* 法人彙總：rows 為 FinMind 原始列（buy/sell 單位：股）。
   外資=Foreign_Investor+Foreign_Dealer_Self；投信=Investment_Trust；
   自營商=Dealer_self+Dealer_Hedging。回傳逐日（舊→新）淨額（股）與連買/連賣。 */
function institutionalSummary(rows) {
  var byDate = {};
  (rows || []).forEach(function (r) {
    var net = Number(r.buy || 0) - Number(r.sell || 0);
    var g = r.name === "Foreign_Investor" || r.name === "Foreign_Dealer_Self" ? "foreign" :
      r.name === "Investment_Trust" ? "trust" :
      r.name === "Dealer_self" || r.name === "Dealer_Hedging" ? "dealer" : null;
    if (!g || !r.date) return;
    if (!byDate[r.date]) byDate[r.date] = { date: r.date, foreign: 0, trust: 0, dealer: 0 };
    byDate[r.date][g] += net;
  });
  var days = Object.keys(byDate).sort().map(function (d) {
    var x = byDate[d]; x.total = x.foreign + x.trust + x.dealer; return x;
  });
  function streak(key) {
    if (!days.length) return 0;
    var last = days[days.length - 1][key];
    if (!last) return 0;
    var s = last > 0 ? 1 : -1, n = 0;
    for (var i = days.length - 1; i >= 0; i--) {
      if ((days[i][key] > 0 ? 1 : days[i][key] < 0 ? -1 : 0) === s) n++; else break;
    }
    return s * n;
  }
  return { days: days, streaks: { foreign: streak("foreign"), trust: streak("trust"), dealer: streak("dealer"), total: streak("total") } };
}

/* 月營收：回傳近 months 個月（含年增率，需往前多抓 12 個月資料） */
function revenueSeries(rows, months) {
  var a = (rows || []).slice().sort(function (x, y) {
    return (x.revenue_year - y.revenue_year) || (x.revenue_month - y.revenue_month);
  });
  var out = a.map(function (r, i) {
    var prev = a[i - 12];
    return {
      year: r.revenue_year, month: r.revenue_month, revenue: Number(r.revenue),
      yoy: prev && Number(prev.revenue) ? (Number(r.revenue) / Number(prev.revenue) - 1) * 100 : null,
      date: r.date
    };
  });
  return out.slice(-(months || 13));
}
function epsSeries(rows, quarters) {
  var a = (rows || []).filter(function (r) { return r.type === "EPS"; })
    .sort(function (x, y) { return x.date < y.date ? -1 : 1; });
  var out = a.map(function (r, i) {
    var prev = a[i - 4];
    return { date: r.date, eps: Number(r.value),
      yoy: prev && Number(prev.value) ? (Number(r.value) / Math.abs(Number(prev.value)) - 1) * 100 : null };
  });
  return out.slice(-(quarters || 8));
}

/* 五面向評分（各 0–100、等權 20%；缺資料面向回傳 null，總分以有資料面向平均並標示） */
function fiveFactorScore(input) {
  var f = {};
  f["技術面"] = input.entryScore != null ? input.entryScore : null;
  if (input.perPercentile != null || input.yieldPercentile != null) {
    var parts = [], w = [];
    if (input.perPercentile != null) { parts.push(100 - input.perPercentile); w.push(0.7); }
    if (input.yieldPercentile != null) { parts.push(input.yieldPercentile); w.push(0.3); }
    var sw = w.reduce(function (a, b) { return a + b; }, 0);
    f["估值面"] = Math.round(parts.reduce(function (a, p, i) { return a + p * w[i]; }, 0) / sw);
  } else f["估值面"] = null;
  f["法人面"] = input.instNetRatio != null
    ? Math.round(clamp(50 + input.instNetRatio * 1000, 0, 100)) : null;
  var fund = [];
  if (input.revenueYoY != null) fund.push(clamp(50 + input.revenueYoY, 0, 100));
  if (input.epsYoY != null) fund.push(clamp(50 + input.epsYoY / 2, 0, 100));
  f["基本面"] = fund.length ? Math.round(fund.reduce(function (a, b) { return a + b; }, 0) / fund.length) : null;
  f["籌碼面"] = input.upVolumeShare != null
    ? Math.round(clamp(input.upVolumeShare * 100, 0, 100)) : null;
  var avail = Object.keys(f).filter(function (k) { return f[k] != null; });
  var total = avail.length
    ? Math.round(avail.reduce(function (a, k) { return a + f[k]; }, 0) / avail.length) : null;
  return { factors: f, total: total, available: avail.length };
}

/* 進場時機分數歷史回測：每個交易日只用當日（含）以前資料算分（無未來函數）。
   訊號日 = 分數 >=65（偏多）；正確 = 之後 N 個交易日報酬 > 0（N=20 為主判定，另計 60 日長期持有）。
   未滿 N 日的訊號標「尚未到期」，不計入該持有期統計、另外列未到期數。
   對照組 = 任一天買入（同期間所有可評估日，各持有期分別計已到期者）。 */
function backtestScore(rows) {
  if (!rows || rows.length < 90) return null;
  var sig = [], ctrl20 = [], ctrl60 = [];
  for (var i = 64; i < rows.length; i++) {
    var sc = computeScore(rows.slice(0, i + 1));
    if (!sc) continue;
    function ret(n) { return i + n < rows.length ? rows[i + n].close / rows[i].close - 1 : null; }
    var r20 = ret(20), r60 = ret(60);
    if (r20 != null) ctrl20.push(r20);
    if (r60 != null) ctrl60.push(r60);
    if (sc.score >= SCORE_SIGNAL_MIN)
      sig.push({ date: rows[i].date, score: sc.score, r5: ret(5), r10: ret(10), r20: r20, r60: r60 });
  }
  if (!ctrl20.length) return null;
  function matured(a, k) { return a.filter(function (x) { return x[k] != null; }); }
  function avg(a, k) {
    var m = k ? matured(a, k) : a;
    return m.length ? m.reduce(function (x, y) { return x + (k ? y[k] : y); }, 0) / m.length : null;
  }
  function hit(a, k) {
    var m = k ? matured(a, k) : a;
    return m.length ? m.filter(function (x) { return (k ? x[k] : x) > 0; }).length / m.length * 100 : null;
  }
  var sig20 = matured(sig, "r20"), sig60 = matured(sig, "r60");
  var correct = sig20.filter(function (x) { return x.r20 > 0; }).length;
  var correct60 = sig60.filter(function (x) { return x.r60 > 0; }).length;
  return {
    signals: sig20.length, signalsAll: sig.length, pending20: sig.length - sig20.length,
    correct: correct, wrong: sig20.length - correct,
    hitRate: hit(sig, "r20"),
    avg5: avg(sig20, "r5"), avg10: avg(sig20, "r10"), avg20: avg(sig, "r20"),
    signals60: sig60.length, pending60: sig.length - sig60.length,
    correct60: correct60, wrong60: sig60.length - correct60,
    hitRate60: hit(sig, "r60"), avg60: avg(sig, "r60"),
    controlDays: ctrl20.length, controlHitRate: hit(ctrl20),
    controlAvg20: avg(ctrl20),
    controlDays60: ctrl60.length, controlHitRate60: hit(ctrl60),
    controlAvg60: avg(ctrl60),
    from: rows[64].date, to: rows[rows.length - 21].date,
    lastDate: rows[rows.length - 1].date,
    recent: sig.slice(-15).reverse()
  };
}

/* 含現金股利報酬：cashDivs=[{exDate, amount}]，期間 (startDate, endDate] 除息者加回 */
function dividendAdjustedReturn(startClose, endClose, startDate, endDate, cashDivs) {
  if (!startClose || !endClose) return null;
  var div = (cashDivs || []).filter(function (d) {
    return d.exDate > startDate && d.exDate <= endDate;
  }).reduce(function (a, d) { return a + d.amount; }, 0);
  return { ret: (endClose + div) / startClose - 1, cashDiv: div };
}

/* 近12個月現金殖利率（ETF 用；FinMind TaiwanStockPER 對 ETF 回 0 列，2026-12-19 實測）。
   口徑：除息日在 (asOf 前12個月, asOf] 的現金配息合計 ÷ asOf 收盤價，不年化。
   cashDivs=[{exDate, amount}]（全部歷史）；priceStartDate 為價格歷史起日（判斷期間是否滿一年）。
   partial=true 表示配息/價格歷史未滿一年：數字是實際期間合計，未年化冒充。 */
function trailingYield(cashDivs, close, asOf, priceStartDate) {
  if (!close || !(close > 0) || !asOf) return null;
  var y = Number(asOf.slice(0, 4)) - 1, rest = asOf.slice(4);
  if (rest === "-02-29") rest = "-02-28";
  var from = y + rest;
  var divs = (cashDivs || []).filter(function (d) {
    return d.exDate && d.amount > 0;
  }).slice().sort(function (a, b) { return a.exDate < b.exDate ? -1 : 1; });
  var inWin = divs.filter(function (d) { return d.exDate > from && d.exDate <= asOf; });
  var total = inWin.reduce(function (a, d) { return a + d.amount; }, 0);
  var firstEver = divs.length ? divs[0].exDate : null;
  var partial = (priceStartDate && priceStartDate > from) ||
    (firstEver && firstEver > from && !divs.some(function (d) { return d.exDate <= from; }));
  return {
    yieldPct: total / close * 100, total: total, count: inWin.length,
    from: from, to: asOf, divs: inWin, firstExDate: firstEver,
    partial: !!partial, hasHistory: divs.length > 0
  };
}
/* 近一年逐日同口徑殖利率百分位：rows=[{date,close}]，取最後 maxDays 日，
   每日以該日往前12個月配息合計÷該日收盤，算目前值在序列中的百分位。 */
function trailingYieldPercentile(rows, cashDivs, maxDays) {
  if (!rows || rows.length < 20) return null;
  var divs = (cashDivs || []).filter(function (d) { return d.exDate && d.amount > 0; })
    .slice().sort(function (a, b) { return a.exDate < b.exDate ? -1 : 1; });
  var cum = [0];
  divs.forEach(function (d) { cum.push(cum[cum.length - 1] + d.amount); });
  function sumUpTo(date) {
    var lo = 0, hi = divs.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (divs[mid].exDate <= date) lo = mid + 1; else hi = mid; }
    return cum[lo];
  }
  var view = rows.slice(-(maxDays || 240));
  var series = view.map(function (r) {
    var y = Number(r.date.slice(0, 4)) - 1, rest = r.date.slice(4);
    if (rest === "-02-29") rest = "-02-28";
    var win = sumUpTo(r.date) - sumUpTo(y + rest);
    return r.close > 0 ? win / r.close * 100 : null;
  });
  return percentileRank(series, series[series.length - 1]);
}


/* ---- v0.3.0 第二階段純函式 ---- */
function maxDrawdown(closes) {
  if (!closes || closes.length < 2) return null;
  var peak = closes[0], mdd = 0;
  closes.forEach(function (c) {
    if (c > peak) peak = c;
    if (peak > 0) mdd = Math.min(mdd, c / peak - 1);
  });
  return mdd;
}
function annualizedVol(closes) {
  if (!closes || closes.length < 3) return null;
  var rets = [];
  for (var i = 1; i < closes.length; i++)
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  if (rets.length < 2) return null;
  var mean = rets.reduce(function (a, b) { return a + b; }, 0) / rets.length;
  var varr = rets.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / (rets.length - 1);
  return Math.sqrt(varr) * Math.sqrt(252);
}
/* 雙股對比：以共同交易日對齊，取最近 maxDays 日；正規化起點=100（未含息價格） */
function compareSeries(rowsA, rowsB, maxDays) {
  maxDays = maxDays || 240;
  var mapB = {};
  (rowsB || []).forEach(function (r) { mapB[r.date] = r.close; });
  var common = (rowsA || []).filter(function (r) { return mapB[r.date] != null; })
    .map(function (r) { return { date: r.date, a: r.close, b: mapB[r.date] }; })
    .sort(function (x, y) { return x.date < y.date ? -1 : 1; }).slice(-maxDays);
  if (common.length < 2) return null;
  function stats(key) {
    var closes = common.map(function (x) { return x[key]; });
    return {
      ret: closes[closes.length - 1] / closes[0] - 1,
      vol: annualizedVol(closes),
      mdd: maxDrawdown(closes),
      normalized: closes.map(function (c) { return c / closes[0] * 100; })
    };
  }
  return { dates: common.map(function (x) { return x.date; }),
    from: common[0].date, to: common[common.length - 1].date,
    days: common.length, a: stats("a"), b: stats("b") };
}

/* 均線交叉策略回測（無未來函數）：
   訊號在第 i 日收盤後以當日（含）以前均線判定，次一交易日開盤成交（無開盤價用收盤）。
   全額進出、可買零股（小數股）；買進成本 feeRate、賣出成本 feeRate+taxRate。
   期末市值未扣賣出成本（策略持倉與買入持有同口徑）。 */
function maStrategyBacktest(rows, opts) {
  opts = opts || {};
  var shortN = opts.shortN || 5, longN = opts.longN || 20;
  var fee = opts.feeRate != null ? opts.feeRate : 0.001425;
  var tax = opts.taxRate != null ? opts.taxRate : 0.003;
  var initial = opts.initial || 1000000;
  if (!rows || rows.length < longN + 30 || shortN >= longN) return null;
  var closes = rows.map(function (r) { return r.close; });
  var maS = smaSeries(closes, shortN), maL = smaSeries(closes, longN);
  var startIdx = longN; // 訊號判定自此日收盤起（均線已可算），次日成交
  var cash = initial, shares = 0, trades = [], openTrade = null;
  var equity = [], bhEquity = [];
  var bhShares = 0;
  function execPrice(r) { return r.open != null && isFinite(r.open) && r.open > 0 ? r.open : r.close; }
  for (var i = startIdx; i < rows.length; i++) {
    // 先以今日開盤執行昨日收盤訊號
    if (i > startIdx || true) {
      var sigIdx = i - 1;
      if (sigIdx >= longN - 1 && maS[sigIdx] != null && maL[sigIdx] != null &&
          maS[sigIdx - 1] != null && maL[sigIdx - 1] != null) {
        var crossUp = maS[sigIdx - 1] <= maL[sigIdx - 1] && maS[sigIdx] > maL[sigIdx];
        var crossDown = maS[sigIdx - 1] >= maL[sigIdx - 1] && maS[sigIdx] < maL[sigIdx];
        var px = execPrice(rows[i]);
        if (crossUp && shares === 0) {
          shares = cash / (px * (1 + fee));
          openTrade = { buyDate: rows[i].date, buyPrice: px, shares: shares, cost: cash };
          cash = 0;
        } else if (crossDown && shares > 0) {
          cash = shares * px * (1 - fee - tax);
          openTrade.sellDate = rows[i].date; openTrade.sellPrice = px;
          openTrade.proceeds = cash;
          openTrade.ret = cash / openTrade.cost - 1;
          trades.push(openTrade); openTrade = null; shares = 0;
        }
      }
    }
    if (i === startIdx) {
      var bp = execPrice(rows[i]);
      bhShares = initial / (bp * (1 + fee));
    }
    equity.push({ date: rows[i].date, value: cash + shares * rows[i].close });
    bhEquity.push({ date: rows[i].date, value: bhShares * rows[i].close });
  }
  function summarize(eq) {
    var vals = eq.map(function (x) { return x.value; });
    var days = (new Date(eq[eq.length - 1].date) - new Date(eq[0].date)) / 864e5;
    var total = vals[vals.length - 1] / initial - 1;
    return { finalValue: vals[vals.length - 1], totalRet: total,
      annualRet: days > 30 ? Math.pow(1 + total, 365 / days) - 1 : null,
      mdd: maxDrawdown(vals), equity: eq };
  }
  var closed = trades.filter(function (t) { return t.ret != null; });
  var wins = closed.filter(function (t) { return t.ret > 0; }).length;
  return {
    from: rows[startIdx].date, to: rows[rows.length - 1].date,
    shortN: shortN, longN: longN, feeRate: fee, taxRate: tax, initial: initial,
    strategy: summarize(equity), buyHold: summarize(bhEquity),
    trades: trades, openTrade: openTrade,
    tradeCount: closed.length, winRate: closed.length ? wins / closed.length : null
  };
}

/* 定期定額：每月第一個交易日收盤買入固定金額（扣手續費 feeRate，可買零股）；
   現金股利於除息日依當時持股領取並於除息日收盤再投入（扣手續費）。
   一次投入對照：總投入金額於第一次買入日收盤全額買入，股利同樣再投入。 */
function dcaSim(rows, cashDivs, opts) {
  opts = opts || {};
  var monthly = opts.monthly || 10000, fee = opts.feeRate != null ? opts.feeRate : 0.001425;
  if (!rows || rows.length < 20 || monthly <= 0) return null;
  var divMap = {};
  (cashDivs || []).forEach(function (d) {
    if (d.exDate && d.amount > 0) divMap[d.exDate] = (divMap[d.exDate] || 0) + d.amount;
  });
  var buyIdx = {}, seenMonth = {};
  rows.forEach(function (r, i) {
    var ym = r.date.slice(0, 7);
    if (!seenMonth[ym]) { seenMonth[ym] = 1; buyIdx[i] = 1; }
  });
  var totalInvested = Object.keys(buyIdx).length * monthly;
  function run(lump) {
    var shares = 0, invested = 0, divTotal = 0, points = [];
    rows.forEach(function (r, i) {
      if (divMap[r.date] && shares > 0) {
        var div = shares * divMap[r.date];
        divTotal += div;
        shares += div / (r.close * (1 + fee));
      }
      if (buyIdx[i]) {
        var amt = lump ? (invested === 0 ? totalInvested : 0) : monthly;
        if (amt > 0) { shares += amt / (r.close * (1 + fee)); invested += amt; }
        points.push({ date: r.date, invested: invested, value: shares * r.close });
      }
    });
    var last = rows[rows.length - 1];
    return { invested: invested, shares: shares, divTotal: divTotal,
      finalValue: shares * last.close,
      ret: invested ? shares * last.close / invested - 1 : null, points: points };
  }
  return { from: rows[0].date, to: rows[rows.length - 1].date, monthly: monthly,
    months: Object.keys(buyIdx).length, feeRate: fee,
    dca: run(false), lump: run(true) };
}

/* 持倉警示判定（純函式）：input={rows, score, prevScore, weightPct, dividends, today}
   dividends=[{exDate, amount}]；回傳 [{type, text}]，text 含依據數字。 */
function holdingAlerts(input) {
  var out = [], rows = input.rows || [];
  if (rows.length >= 20) {
    var closes = rows.map(function (r) { return r.close; });
    var last = closes[closes.length - 1];
    var ma20 = sma(closes, 20), ma60 = rows.length >= 60 ? sma(closes, 60) : null;
    if (ma20 && last < ma20) out.push({ type: "belowMA20",
      text: "股價位於月線下方（收盤 " + last + " < MA20 " + ma20.toFixed(2) + "，" +
        ((last / ma20 - 1) * 100).toFixed(1) + "%）" });
    if (ma60 && last < ma60) out.push({ type: "belowMA60",
      text: "股價位於季線下方（收盤 " + last + " < MA60 " + ma60.toFixed(2) + "，" +
        ((last / ma60 - 1) * 100).toFixed(1) + "%）" });
    var hi60 = Math.max.apply(null, closes.slice(-60));
    if (hi60 > 0 && last / hi60 - 1 < -0.15) out.push({ type: "drawdown60",
      text: "距近 60 日高點 " + hi60 + " 回撤 " + ((last / hi60 - 1) * 100).toFixed(1) + "%（門檻 -15%）" });
  }
  if (input.score != null && input.prevScore != null) {
    if (input.prevScore < 50 && input.score - input.prevScore > 20)
      out.push({ type: "scoreJump", text: "進場分數跳升：" + input.prevScore + " → " + input.score +
        "（前次 <50 且上升 >20）" });
    else if (input.prevScore - input.score > 20)
      out.push({ type: "scoreDrop", text: "進場分數驟降：" + input.prevScore + " → " + input.score +
        "（下降 >20）" });
  }
  if (input.weightPct != null && input.weightPct > 20)
    out.push({ type: "concentration", text: "單檔權重 " + input.weightPct.toFixed(1) +
      "% 超過 20%，集中度提醒" });
  var today = input.today || "";
  var limit = new Date(new Date(today + "T00:00:00").getTime() + 30 * 864e5)
    .toISOString().slice(0, 10);
  (input.dividends || []).forEach(function (d) {
    if (d.exDate > today && d.exDate <= limit)
      out.push({ type: "exDividend", text: "未來 30 天內除息：除息日 " + d.exDate +
        "，現金股利每股 " + d.amount + " 元（已公告）" });
  });
  return out;
}

/* 自選選股篩選（純函式）：criteria={align:'5-10-20'|'5-10-20-60'|null, aboveMA20,
   rsiMin, rsiMax, volumeBoost, scoreMin}；回傳 metrics + pass + 未過原因 */
function screenStock(rows, criteria) {
  criteria = criteria || {};
  if (!rows || rows.length < 65) return null;
  var closes = rows.map(function (r) { return r.close; });
  var last = rows[rows.length - 1], prev = rows[rows.length - 2];
  var ma5 = sma(closes, 5), ma10 = sma(closes, 10), ma20 = sma(closes, 20), ma60 = sma(closes, 60);
  var rsiArr = rsiSeries(closes), rsi = rsiArr[rsiArr.length - 1];
  var vols = rows.map(function (r) { return r.volume || 0; });
  var v5 = sma(vols.slice(0, -1), 5);
  var volRatio = v5 ? vols[vols.length - 1] / v5 : null;
  var score = computeScore(rows);
  var m = { date: last.date, close: last.close,
    chgPct: prev && prev.close ? (last.close / prev.close - 1) * 100 : null,
    ma5: ma5, ma10: ma10, ma20: ma20, ma60: ma60, rsi: rsi,
    volRatio: volRatio, score: score ? score.score : null };
  var fails = [];
  if (criteria.align === "5-10-20" && !(ma5 > ma10 && ma10 > ma20)) fails.push("均線未多頭排列(5>10>20)");
  if (criteria.align === "5-10-20-60" && !(ma5 > ma10 && ma10 > ma20 && ma20 > ma60))
    fails.push("均線未多頭排列(5>10>20>60)");
  if (criteria.aboveMA20 && !(last.close > ma20)) fails.push("未站上月線");
  if (criteria.rsiMin != null && !(rsi != null && rsi >= criteria.rsiMin)) fails.push("RSI 低於 " + criteria.rsiMin);
  if (criteria.rsiMax != null && !(rsi != null && rsi <= criteria.rsiMax)) fails.push("RSI 高於 " + criteria.rsiMax);
  if (criteria.volumeBoost && !(volRatio != null && volRatio > 1.5)) fails.push("量未增（量比≤1.5）");
  if (criteria.scoreMin != null && !(m.score != null && m.score >= criteria.scoreMin))
    fails.push("分數低於 " + criteria.scoreMin);
  m.pass = fails.length === 0; m.fails = fails;
  return m;
}

/* 任務報告（Markdown 純函式）：data={date, watch:[{code,name,close,chgPct,dataDate,score}],
   portfolio:[{code,name,close,chgPct,dataDate,score,weightPct}], alerts:[{code,name,text}],
   insufficient:bool} */
function buildReport(data) {
  function pct(v) { return v == null ? "無資料" : (v >= 0 ? "+" : "") + v.toFixed(2) + "%"; }
  function line(x) {
    return "- " + x.code + (x.name ? " " + x.name : "") + "：" +
      (x.close == null ? "無資料" : x.close) + "（" + pct(x.chgPct) + "）" +
      (x.weightPct != null ? "，權重 " + x.weightPct.toFixed(1) + "%" : "") +
      (x.score != null ? "，進場分數 " + x.score : "，分數無資料") +
      (x.dataDate ? "［" + x.dataDate + "］" : "");
  }
  var L = [];
  L.push("# Taiwan Stock Tracer 每日任務報告 " + data.date);
  L.push("");
  if (data.insufficient)
    L.push("> 資料不足：尚未更新行情或掃描，以下僅列已有資料；請先按「更新行情」或執行持倉警示／自選選股掃描後再產生報告。");
  var all = (data.watch || []).concat(data.portfolio || []);
  var seen = {}, uniq = [];
  all.forEach(function (x) { if (!seen[x.code]) { seen[x.code] = 1; uniq.push(x); } });
  var ranked = uniq.filter(function (x) { return x.chgPct != null; })
    .sort(function (a, b) { return b.chgPct - a.chgPct; });
  L.push("## 漲跌排行（自選＋持股去重，依已抓資料）");
  if (!ranked.length) L.push("- 無資料");
  else {
    L.push("### 漲幅前五"); ranked.slice(0, 5).forEach(function (x) { L.push(line(x)); });
    L.push("### 跌幅前五");
    ranked.slice(-5).reverse().forEach(function (x) { L.push(line(x)); });
  }
  L.push("");
  L.push("## 持倉警示摘要");
  if (data.alerts == null) L.push("- 尚未執行持倉警示檢查（請至「持倉警示」分頁）。");
  else if (!data.alerts.length) L.push("- 今日無警示（依已檢查範圍）。");
  else data.alerts.forEach(function (a) {
    L.push("- " + a.code + (a.name ? " " + a.name : "") + "：" + a.text);
  });
  L.push("");
  var hi = uniq.filter(function (x) { return x.score != null && x.score >= 65; });
  var lo = uniq.filter(function (x) { return x.score != null && x.score <= 35; });
  L.push("## 進場分數 >= 65（偏多）");
  if (!hi.length) L.push("- 無（或分數尚未計算）"); else hi.forEach(function (x) { L.push(line(x)); });
  L.push("");
  L.push("## 進場分數 <= 35（偏弱）");
  if (!lo.length) L.push("- 無（或分數尚未計算）"); else lo.forEach(function (x) { L.push(line(x)); });
  L.push("");
  L.push("---");
  L.push("資料來源：FinMind 盤後資料（各檔日期見［］標示）；報告產生日 " + data.date + "。");
  L.push("進場分數為透明規則模型（均線趨勢／月線乖離／RSI／KD／量能／追高扣分），僅供參考、非買賣建議、不保證獲利。");
  return L.join("\n") + "\n";
}


/* 分割/反分割/面額變更還原調整：splits=[{date,type,before_price,after_price}]
   分割日以前價格乘以 after/before、成交量除以該倍率、現金股利同乘倍率，
   使跨分割期間報酬連續（例：0050 於 2025-06-18 分割）。 */
function adjustForSplits(rows, splits, cashDivs) {
  var applied = (splits || []).filter(function (x) {
    return x.date && Number(x.before_price) > 0 && Number(x.after_price) > 0;
  }).map(function (x) {
    return { date: x.date, type: x.type || "分割",
      factor: Number(x.after_price) / Number(x.before_price) };
  }).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  if (!applied.length) return { rows: rows, divs: cashDivs || [], applied: [] };
  function factorBefore(date) {
    var f = 1;
    applied.forEach(function (sp) { if (date < sp.date) f *= sp.factor; });
    return f;
  }
  var adjRows = (rows || []).map(function (r) {
    var f = factorBefore(r.date);
    if (f === 1) return r;
    var c = Object.assign({}, r);
    ["open", "max", "min", "close", "spread"].forEach(function (k) {
      if (c[k] != null && isFinite(c[k])) c[k] = c[k] * f;
    });
    if (c.volume) c.volume = c.volume / f;
    return c;
  });
  var adjDivs = (cashDivs || []).map(function (d) {
    return { exDate: d.exDate, amount: d.amount * factorBefore(d.exDate) };
  });
  return { rows: adjRows, divs: adjDivs, applied: applied };
}

/* ---------- v0.4.0 產業/主力/籌碼純函式 ---------- */
/* TaiwanStockInfo 同一檔常出現兩列：一列細產業（如半導體業）、一列彙總類別
   （電子工業/所有證券/Index 等，2026-12-18 實測 4,417 列、3,205 檔、1,084 檔重複）。
   建表時優先細產業，彙總類別只在無其他分類時才用；ETF 類別一律正規化為 "ETF"。 */
var AGGREGATE_INDUSTRIES = ["電子工業", "所有證券", "Index", "存託憑證", "創新板股票", "ETN", "其他"];
function normalizeIndustry(cat) {
  var c = String(cat || "").trim();
  if (!c) return "";
  if (/ETF|指數股票型基金/.test(c)) return "ETF";
  return c;
}
function industryRank(cat) {
  var c = normalizeIndustry(cat);
  if (!c) return 0;
  if (c === "ETF") return 2;
  return AGGREGATE_INDUSTRIES.indexOf(c) >= 0 ? 1 : 3;
}
function buildSecuritiesMap(rows) {
  var map = {};
  (rows || []).forEach(function (r) {
    var code = normalizeCode(r.stock_id);
    if (!code) return;
    var entry = {
      name: r.stock_name || "",
      market: r.type === "tpex" ? "上櫃" : r.type === "twse" ? "上市" : (r.type || ""),
      industry: normalizeIndustry(r.industry_category)
    };
    var old = map[code];
    if (!old || industryRank(entry.industry) > industryRank(old.industry)) map[code] = entry;
    else if (!old.name && entry.name) old.name = entry.name;
  });
  return map;
}
/* 防洗掉：新表為空沿用舊表；新表某檔產業為空保留舊產業；舊表有、新表缺的檔保留。 */
function mergeSecurities(oldMap, newMap) {
  oldMap = oldMap || {}; newMap = newMap || {};
  if (!Object.keys(newMap).length) return { map: oldMap, keptOld: true };
  var out = {};
  Object.keys(oldMap).forEach(function (k) { out[k] = oldMap[k]; });
  Object.keys(newMap).forEach(function (k) {
    var n = newMap[k], o = oldMap[k];
    out[k] = {
      name: n.name || (o ? o.name : ""),
      market: n.market || (o ? o.market : ""),
      industry: n.industry || (o ? o.industry : "")
    };
  });
  return { map: out, keptOld: false };
}
function median(values) {
  var v = (values || []).filter(function (x) { return x != null && isFinite(x); })
    .slice().sort(function (a, b) { return a - b; });
  if (!v.length) return null;
  var m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
function isEtfEntry(entry, code) {
  return (entry && entry.industry === "ETF") || /^00/.test(String(code || ""));
}
function industryPeers(securities, code) {
  var self = securities[code];
  if (!self || !self.industry || self.industry === "ETF") return [];
  return Object.keys(securities).filter(function (c) {
    return c !== code && securities[c].industry === self.industry && !isEtfEntry(securities[c], c);
  }).sort();
}
/* ETF 類型依名稱推定（寫明依據，非官方分類） */
function etfType(name, code) {
  var n = String(name || "");
  if (/正2|反1|槓桿|反向/.test(n)) return { type: "槓桿／反向", basis: "名稱含正2／反1／槓桿／反向" };
  if (/債/.test(n)) return { type: "債券型", basis: "名稱含「債」" };
  if (/^主動/.test(n) || /A$/.test(String(code || ""))) return { type: "主動式", basis: "名稱以「主動」開頭或代號以 A 結尾" };
  if (/高股息|高息|優息|股息/.test(n)) return { type: "高股息", basis: "名稱含高股息／高息／優息" };
  if (/美國|全球|世界|標普|那斯達克|納斯達克|海外|日本|印度|越南|中國|大陸|歐洲/.test(n))
    return { type: "海外型", basis: "名稱含海外市場關鍵字" };
  if (/科技|半導體|AI|電子|晶片|5G|電動車|生技|醫療|金融|銀行|綠能|ESG|永續|公司治理/.test(n))
    return { type: "主題／產業型", basis: "名稱含主題或產業關鍵字" };
  return { type: "市值型／其他", basis: "名稱無上述關鍵字，歸入市值型／其他" };
}
function sameTypeEtfs(securities, code) {
  var self = securities[code];
  if (!self) return [];
  var t = etfType(self.name, code).type;
  return Object.keys(securities).filter(function (c) {
    return c !== code && isEtfEntry(securities[c], c) &&
      etfType(securities[c].name, c).type === t;
  }).sort();
}
/* 成分股權重依產業彙總（holdings=[{code,weight}]）；查無分類歸「未分類」不捏造。 */
function aggregateIndustryWeights(holdings, securities) {
  var by = {}, total = 0;
  (holdings || []).forEach(function (h) {
    var w = Number(h.weight);
    if (!isFinite(w)) return;
    var ind = securities[h.code] && securities[h.code].industry
      ? securities[h.code].industry : "未分類";
    by[ind] = (by[ind] || 0) + w; total += w;
  });
  return {
    total: total,
    rows: Object.keys(by).map(function (k) { return { industry: k, weight: by[k] }; })
      .sort(function (a, b) { return b.weight - a.weight; })
  };
}
function marginSummary(rows) {
  var r = (rows || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  if (!r.length) return null;
  var last = r[r.length - 1], prev20 = r[Math.max(0, r.length - 21)];
  var bal = Number(last.MarginPurchaseTodayBalance), lim = Number(last.MarginPurchaseLimit);
  var shortBal = Number(last.ShortSaleTodayBalance);
  var prevBal = Number(prev20.MarginPurchaseTodayBalance);
  return {
    date: last.date, marginBalanceLots: bal, marginLimitLots: lim,
    marginUsagePct: lim > 0 ? bal / lim * 100 : null,
    marginChange20Lots: bal - prevBal,
    marginChange20Pct: prevBal > 0 ? (bal - prevBal) / prevBal * 100 : null,
    shortBalanceLots: shortBal,
    shortMarginRatioPct: bal > 0 ? shortBal / bal * 100 : null,
    series: r.map(function (x) {
      return { date: x.date, margin: Number(x.MarginPurchaseTodayBalance),
        short: Number(x.ShortSaleTodayBalance) };
    })
  };
}
function shareholdingSummary(rows) {
  var r = (rows || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  if (!r.length) return null;
  var last = r[r.length - 1], prev20 = r[Math.max(0, r.length - 21)];
  return {
    date: last.date,
    foreignRatioPct: Number(last.ForeignInvestmentSharesRatio),
    foreignChange20Pp: Number(last.ForeignInvestmentSharesRatio) -
      Number(prev20.ForeignInvestmentSharesRatio),
    series: r.map(function (x) {
      return { date: x.date, ratio: Number(x.ForeignInvestmentSharesRatio) };
    })
  };
}
/* 主力動能透明規則判讀：法人20日淨買超方向、連買連賣、融資增減與股價方向。
   回傳 label 與逐條依據；缺資料的項目不計分並註明。 */
function momentumJudge(input) {
  input = input || {};
  var score = 0, used = 0, reasons = [];
  if (input.instNet20Lots != null && isFinite(input.instNet20Lots)) {
    used++;
    if (input.instNet20Lots > 0) { score++; reasons.push("法人近20日合計買超 " + Math.round(input.instNet20Lots) + " 張（+1）"); }
    else if (input.instNet20Lots < 0) { score--; reasons.push("法人近20日合計賣超 " + Math.round(-input.instNet20Lots) + " 張（-1）"); }
    else reasons.push("法人近20日合計約持平（0）");
  }
  if (input.instStreak) {
    used++;
    if (input.instStreak >= 3) { score++; reasons.push("法人連買 " + input.instStreak + " 日（+1）"); }
    else if (input.instStreak <= -3) { score--; reasons.push("法人連賣 " + (-input.instStreak) + " 日（-1）"); }
    else reasons.push("法人連買連賣未達 3 日（0）");
  }
  if (input.marginChange20Pct != null && isFinite(input.marginChange20Pct) &&
      input.priceChange20Pct != null && isFinite(input.priceChange20Pct)) {
    used++;
    var m = input.marginChange20Pct, p = input.priceChange20Pct;
    if (p > 0 && m <= 0) { score++; reasons.push("近20日股價上漲且融資未增，籌碼較乾淨（+1）"); }
    else if (p > 0 && m > 20) { score--; reasons.push("近20日股價上漲但融資增逾20%，追價籌碼偏重（-1）"); }
    else if (p < 0 && m > 0) { score--; reasons.push("近20日股價下跌且融資增加，套牢風險上升（-1）"); }
    else if (p < 0 && m < -10) { score++; reasons.push("近20日股價下跌且融資明顯退場，賣壓宣洩（+1）"); }
    else reasons.push("融資與股價近20日變化未觸發規則（0）");
  }
  return {
    score: score, used: used, reasons: reasons,
    label: !used ? "無資料" : score >= 2 ? "動能偏多" : score <= -2 ? "動能偏弱" : "動能中性"
  };
}
/* 籌碼風險清單：逐項規則，缺資料標無資料不整頁空白。 */
function chipRiskItems(input) {
  input = input || {};
  var items = [];
  function add(name, level, detail) { items.push({ name: name, level: level, detail: detail }); }
  if (input.marginUsagePct == null || !isFinite(input.marginUsagePct))
    add("融資使用率", "無資料", "FinMind 查無融資資料（來源未收錄或該檔無融資）");
  else add("融資使用率", input.marginUsagePct >= 30 ? "偏高" : input.marginUsagePct >= 15 ? "中" : "低",
    "融資餘額占限額 " + input.marginUsagePct.toFixed(1) + "%（規則：≥30% 偏高、15–30% 中、<15% 低）");
  if (input.marginChange20Pct == null || !isFinite(input.marginChange20Pct))
    add("融資20日變化", "無資料", "無融資餘額序列可比較");
  else add("融資20日變化", input.marginChange20Pct > 20 ? "偏高" : input.marginChange20Pct > 0 ? "中" : "低",
    "近20日融資餘額變化 " + (input.marginChange20Pct >= 0 ? "+" : "") +
    input.marginChange20Pct.toFixed(1) + "%（規則：增逾20% 偏高）");
  if (input.shortMarginRatioPct == null || !isFinite(input.shortMarginRatioPct))
    add("券資比", "無資料", "無融券或融資餘額");
  else add("券資比", input.shortMarginRatioPct >= 30 ? "偏高" : input.shortMarginRatioPct >= 10 ? "中" : "低",
    "融券餘額占融資餘額 " + input.shortMarginRatioPct.toFixed(1) + "%（規則：≥30% 偏高；券資比高亦可能代表軋空燃料，方向需配合股價）");
  if (input.foreignRatioPct == null || !isFinite(input.foreignRatioPct))
    add("外資持股比率", "無資料", "FinMind 查無外資持股資料");
  else add("外資持股比率", input.foreignRatioPct >= 50 ? "集中" : input.foreignRatioPct >= 25 ? "中" : "分散",
    "外資持股 " + input.foreignRatioPct.toFixed(2) + "%，近20日變化 " +
    (input.foreignChange20Pp >= 0 ? "+" : "") + Number(input.foreignChange20Pp || 0).toFixed(2) +
    " 個百分點（比率高代表外資動向影響大，非直接風險）");
  add("千張大戶／股權分散", "無資料",
    "FinMind TaiwanStockHoldingSharesPer 為付費會員限定（2026-12-18 實測回 400），免費版查不到，不以其他數字冒充");
  add("券商分點主力", "無資料",
    "FinMind TaiwanStockBrokerDailyConcentration 為付費會員限定（2026-12-18 實測回 400），免費版查不到");
  return items;
}

/* ---------- v0.5.0 漲跌預測純函式 ----------
   透明規則模型：上漲機率 = 50 + 22 × tanh(z)，夾在 5–95%。
   z = w分數×(進場分數-50)/50 + wRS×RS正規化 + w法人×法人正規化 + w隔夜×隔夜正規化
   缺因子時該項以 0 計並在 factorsUsed 標明（不假裝有資料）。
   RS正規化 = clamp((近20日個股報酬-近20日加權指數報酬)×100 / 10, -1, 1)（跑贏10個百分點=1）
   法人正規化 = clamp(近5日法人淨買超股數÷近5日成交量 × 20, -1, 1)（淨買超占量5%=1）
   隔夜正規化 = clamp(隔夜因子% / 2, -1, 1)，隔夜因子 = 台指期夜盤漲跌%與美股三大指數平均漲跌%的平均
   （只有一邊有資料時用該邊）；隔夜權重隨天期遞減，20日與60日不計隔夜。
   60日（約一季，僅 AI研判單檔預測）權重比照20日趨勢延長：
   進場分數 1.3→1.4、相對強度 0.9→1.0、法人 0.4→0.3、隔夜 0。
   預測分頁自選表與快照維持 1/5/10/20 日不變。
   方向門檻：機率 >=55% 偏多、<=45% 偏空、其餘中性。非買賣建議、不給目標價。 */
var PRED_HORIZONS = [1, 5, 10, 20];
var PRED_HORIZONS_AI = [1, 5, 10, 20, 60];
var PRED_WEIGHTS = {
  1:  { score: 0.9, rs: 0.5, inst: 0.6, overnight: 1.2 },
  5:  { score: 1.1, rs: 0.7, inst: 0.6, overnight: 0.3 },
  10: { score: 1.2, rs: 0.8, inst: 0.5, overnight: 0.1 },
  20: { score: 1.3, rs: 0.9, inst: 0.4, overnight: 0 },
  60: { score: 1.4, rs: 1.0, inst: 0.3, overnight: 0 }
};
var PRED_DIR_UP = 55, PRED_DIR_DOWN = 45;
function predDirection(prob) {
  return prob >= PRED_DIR_UP ? "偏多" : prob <= PRED_DIR_DOWN ? "偏空" : "中性";
}
function overnightFactor(nightPct, usAvgPct) {
  var vals = [nightPct, usAvgPct].filter(function (v) { return v != null && isFinite(v); });
  if (!vals.length) return null;
  return vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
}
/* input: {score, rsPp(百分點), instNetRatio5(小數), overnightPct(%)}，任一可為 null。
   horizons 可選，預設 PRED_HORIZONS（預測分頁/快照）；AI研判傳 PRED_HORIZONS_AI（含60日）。 */
function predictHorizons(input, horizons) {
  input = input || {};
  var norm = {
    score: input.score != null ? (input.score - 50) / 50 : null,
    rs: input.rsPp != null && isFinite(input.rsPp) ? clamp(input.rsPp / 10, -1, 1) : null,
    inst: input.instNetRatio5 != null && isFinite(input.instNetRatio5)
      ? clamp(input.instNetRatio5 * 20, -1, 1) : null,
    overnight: input.overnightPct != null && isFinite(input.overnightPct)
      ? clamp(input.overnightPct / 2, -1, 1) : null
  };
  var out = {};
  (horizons || PRED_HORIZONS).forEach(function (h) {
    var w = PRED_WEIGHTS[h], z = 0, used = [];
    ["score", "rs", "inst", "overnight"].forEach(function (k) {
      if (norm[k] != null && w[k]) { z += w[k] * norm[k]; used.push(k); }
    });
    var prob = clamp(50 + 22 * Math.tanh(z), 5, 95);
    out[h] = { prob: Math.round(prob * 10) / 10, dir: predDirection(prob), z: z, factorsUsed: used };
  });
  return out;
}
/* 近20日相對強度（百分點）：個股與指數以共同日期對齊，各取最後21個共同交易日 */
function relativeStrengthPp(rows, indexRows, days) {
  days = days || 20;
  if (!rows || !indexRows) return null;
  var im = {};
  indexRows.forEach(function (r) { im[r.date] = r.close; });
  var common = rows.filter(function (r) { return im[r.date] != null && r.close > 0; });
  if (common.length < days + 1) return null;
  var a = common[common.length - 1 - days], b = common[common.length - 1];
  if (!(a.close > 0) || !(im[a.date] > 0)) return null;
  return (b.close / a.close - im[b.date] / im[a.date]) * 100;
}
/* 預測模型歷史回測：逐日只用當日以前資料（進場分數＋RS；法人/隔夜無歷史序列不納入，頁面明標）。
   每日算各天期機率與方向，實際報酬 = 之後 h 個交易日收盤報酬（未含息）。
   命中 = 方向偏多且報酬>0，或偏空且報酬<0；中性不計命中率分母、另外計數；報酬=0 計錯誤。
   基準率 = 同期間已到期日「永遠猜漲」的正確率。
   horizons 可選，預設四天期；AI研判傳五天期（含60日，樣本較少、逐日重疊嚴重，頁面明標）。 */
function backtestPrediction(rows, indexRows, horizons) {
  if (!rows || rows.length < 110) return null;
  horizons = horizons || PRED_HORIZONS;
  var stats = {};
  horizons.forEach(function (h) {
    stats[h] = { judged: 0, hits: 0, neutral: 0, matured: 0, baseHits: 0, pending: 0 };
  });
  var from = null, to = null;
  for (var i = 84; i < rows.length; i++) {
    var sc = computeScore(rows.slice(0, i + 1));
    if (!sc) continue;
    var rs = indexRows ? relativeStrengthPp(rows.slice(0, i + 1), indexRows, 20) : null;
    var pred = predictHorizons({ score: sc.score, rsPp: rs }, horizons);
    if (!from) from = rows[i].date;
    to = rows[i].date;
    horizons.forEach(function (h) {
      var s = stats[h];
      if (i + h >= rows.length) { s.pending++; return; }
      var ret = rows[i + h].close / rows[i].close - 1;
      s.matured++;
      if (ret > 0) s.baseHits++;
      var dir = pred[h].dir;
      if (dir === "中性") { s.neutral++; return; }
      s.judged++;
      if ((dir === "偏多" && ret > 0) || (dir === "偏空" && ret < 0)) s.hits++;
    });
  }
  if (!from) return null;
  var out = { from: from, to: to, horizons: {} };
  horizons.forEach(function (h) {
    var s = stats[h];
    var hitRate = s.judged ? s.hits / s.judged * 100 : null;
    var baseRate = s.matured ? s.baseHits / s.matured * 100 : null;
    out.horizons[h] = {
      judged: s.judged, hits: s.hits, neutral: s.neutral, pending: s.pending,
      matured: s.matured, baseHits: s.baseHits,
      hitRate: hitRate, baseRate: baseRate,
      edge: (hitRate != null && baseRate != null) ? hitRate - baseRate : null,
      beatsBase: (hitRate != null && baseRate != null) ? hitRate > baseRate : null
    };
  });
  return out;
}

/* 自選股回測彙總：把逐檔 backtestPrediction 結果加總（方向性樣本加權，非逐檔平均）。
   list: [{code, backtest}] 或 [backtest]；無回測者略過並計 skipped。
   基準率以已到期樣本的 baseHits/matured 加總；舊格式缺 baseHits 時以 baseRate 反推。 */
function aggregateBacktests(list) {
  var stats = {}, from = null, to = null, stocks = 0, skipped = 0;
  PRED_HORIZONS.forEach(function (h) {
    stats[h] = { judged: 0, hits: 0, neutral: 0, pending: 0, matured: 0, baseHits: 0 };
  });
  (list || []).forEach(function (item) {
    var bt = item && item.backtest ? item.backtest
      : (item && item.horizons ? item : null);
    if (!bt || !bt.horizons) { skipped++; return; }
    stocks++;
    if (bt.from && (!from || bt.from < from)) from = bt.from;
    if (bt.to && (!to || bt.to > to)) to = bt.to;
    PRED_HORIZONS.forEach(function (h) {
      var b = bt.horizons[h]; if (!b) return;
      var s = stats[h];
      s.judged += b.judged || 0; s.hits += b.hits || 0;
      s.neutral += b.neutral || 0; s.pending += b.pending || 0;
      s.matured += b.matured || 0;
      s.baseHits += b.baseHits != null ? b.baseHits
        : (b.baseRate != null && b.matured ? Math.round(b.baseRate / 100 * b.matured) : 0);
    });
  });
  if (!stocks) return null;
  var out = { from: from, to: to, stocks: stocks, skipped: skipped, horizons: {} };
  PRED_HORIZONS.forEach(function (h) {
    var s = stats[h];
    var hitRate = s.judged ? s.hits / s.judged * 100 : null;
    var baseRate = s.matured ? s.baseHits / s.matured * 100 : null;
    out.horizons[h] = {
      judged: s.judged, hits: s.hits, neutral: s.neutral, pending: s.pending,
      matured: s.matured, baseHits: s.baseHits, hitRate: hitRate, baseRate: baseRate,
      edge: (hitRate != null && baseRate != null) ? hitRate - baseRate : null,
      beatsBase: (hitRate != null && baseRate != null) ? hitRate > baseRate : null
    };
  });
  return out;
}
/* 三時點版本判斷（台北時間由呼叫端換算後傳入 {date:'YYYY-MM-DD', minutes, weekday 0-6}）。
   07:10–15:59 夜盤美股版、16:00–20:59 收盤版、21:00 後法人版；07:10 前與週末回傳最近應有版本。 */
var PRED_SLOTS = [
  { slot: "morning", label: "07:10 夜盤＋美股版", fromMin: 7 * 60 + 10 },
  { slot: "close", label: "16:00 收盤版", fromMin: 16 * 60 },
  { slot: "inst", label: "21:00 法人版", fromMin: 21 * 60 }
];
function predictionSlotFor(now) {
  var dow = now.weekday, mins = now.minutes;
  if (dow === 0 || dow === 6)
    return { slot: "inst", label: "21:00 法人版", weekend: true,
      note: "週末休市，顯示最近交易日法人版；下次開啟（交易日 07:10 後）自動更新夜盤＋美股版" };
  if (mins >= PRED_SLOTS[2].fromMin) return { slot: "inst", label: PRED_SLOTS[2].label };
  if (mins >= PRED_SLOTS[1].fromMin) return { slot: "close", label: PRED_SLOTS[1].label };
  if (mins >= PRED_SLOTS[0].fromMin) return { slot: "morning", label: PRED_SLOTS[0].label };
  return { slot: "inst", label: "21:00 法人版", beforeMorning: true,
    note: "尚未到 07:10，顯示前一交易日法人版；07:10 後開啟自動更新夜盤＋美股版" };
}
/* 預測快照修剪：只保留最近 maxDays 天、總數上限 maxCount（舊的先刪） */
function prunePredictionSnapshots(snaps, today, maxDays, maxCount) {
  maxDays = maxDays || 180; maxCount = maxCount || 360;
  var cutoff = new Date(new Date(today + "T00:00:00").getTime() - maxDays * 864e5)
    .toISOString().slice(0, 10);
  var kept = (snaps || []).filter(function (s) { return s && s.date >= cutoff; })
    .slice().sort(function (a, b) {
      return a.date === b.date ? (a.ts < b.ts ? -1 : 1) : (a.date < b.date ? -1 : 1);
    });
  return kept.slice(-maxCount);
}
/* 快照真實命中率：同一天只取一版（法人版優先，其次收盤版、夜盤版），避免三版重複計。
   priceByCode: code -> rows（舊到新）；以快照 baseDate 在 rows 中的位置往後 h 個交易日收盤判定。 */
function evaluatePredictionSnapshots(snaps, priceByCode) {
  var rank = { inst: 3, close: 2, morning: 1 };
  var byDate = {};
  (snaps || []).forEach(function (s) {
    if (!byDate[s.date] || rank[s.slot] > rank[byDate[s.date].slot]) byDate[s.date] = s;
  });
  var stats = {};
  PRED_HORIZONS.forEach(function (h) { stats[h] = { judged: 0, hits: 0, neutral: 0, pending: 0 }; });
  Object.keys(byDate).forEach(function (date) {
    var snap = byDate[date];
    Object.keys(snap.items || {}).forEach(function (code) {
      var rows = (priceByCode || {})[code];
      var item = snap.items[code];
      if (!rows || !item) return;
      var idx = -1;
      for (var i = rows.length - 1; i >= 0; i--)
        if (rows[i].date <= snap.baseDate) { idx = i; break; }
      if (idx < 0) return;
      PRED_HORIZONS.forEach(function (h) {
        var p = item.probs && item.probs[h];
        if (!p) return;
        if (idx + h >= rows.length) { stats[h].pending++; return; }
        var ret = rows[idx + h].close / rows[idx].close - 1;
        if (p.dir === "中性") { stats[h].neutral++; return; }
        stats[h].judged++;
        if ((p.dir === "偏多" && ret > 0) || (p.dir === "偏空" && ret < 0)) stats[h].hits++;
      });
    });
  });
  var out = {};
  PRED_HORIZONS.forEach(function (h) {
    var s = stats[h];
    out[h] = { judged: s.judged, hits: s.hits, neutral: s.neutral, pending: s.pending,
      hitRate: s.judged ? s.hits / s.judged * 100 : null };
  });
  return out;
}

/* ---------- v0.5.7 AI研判匯出（Markdown 純函式） ----------
   data 由 AI研判頁面以同一份計算結果組裝（entry/pred/backtests 皆頁面同源，不另算）：
   {code, name, market, industry, baseDate, close, exportedAt,
    entry:{score, verdict, parts, bias, rsi},
    factors:{rsPp, instNetRatio5, overnightPct, snapshotLabel},
    pred:{1:{prob,dir},...60}, predBacktest:backtestPrediction 結果或 null,
    scoreBacktest:backtestScore 結果或 null,
    sources:{priceDate, instDate, indexDate, snapshotLabel}}
   匯出內容不含自選/持股等個人資料。 */
function aiExportFilename(code, name, stampStr) {
  var safeName = String(name || "").replace(/[\\/:*?"<>|\s]+/g, "");
  return String(code || "") + (safeName ? "_" + safeName : "") +
    "_AI研判_" + stampStr + ".md";
}
function buildAiExportMarkdown(data) {
  data = data || {};
  var entry = data.entry || {};
  var factors = data.factors || {};
  var sources = data.sources || {};
  function num(v, digits) {
    return v == null || !isFinite(v) ? "無資料" : Number(v).toFixed(digits == null ? 1 : digits);
  }
  function signed(v, digits, unit) {
    return v == null || !isFinite(v) ? "無資料"
      : (v >= 0 ? "+" : "") + Number(v).toFixed(digits) + (unit || "");
  }
  function retPct(v) {
    return v == null || !isFinite(v) ? "無資料"
      : (v >= 0 ? "+" : "") + (v * 100).toFixed(2) + "%";
  }
  function verdictOf(b) {
    if (!b || b.hitRate == null || b.baseRate == null) return "無資料";
    var beats = b.beatsBase != null ? b.beatsBase : b.hitRate > b.baseRate;
    return beats ? "優於基準" : "**無優勢**";
  }
  var L = [];
  L.push("# " + (data.code || "") + (data.name ? " " + data.name : "") + " AI研判");
  L.push("");
  L.push("- 匯出時間：" + (data.exportedAt || "無資料") + "（Taiwan Stock Tracer v" + APP_VERSION + "）");
  L.push("- 基準日：" + (data.baseDate || "無資料") + "（盤後資料，非即時行情）");
  L.push("- 收盤價：" + (data.close == null || !isFinite(data.close) ? "無資料"
    : String(Math.round(data.close * 100) / 100)) + " 元");
  if (data.market || data.industry)
    L.push("- 市場／產業：" + [data.market, data.industry].filter(Boolean).join("・"));
  L.push("");
  L.push("## 進場時機分數");
  L.push("");
  var band = entry.score != null ? scoreBandOf(entry.score) : null;
  L.push("**" + (entry.score == null ? "無資料" : entry.score + " 分") + "・" +
    (entry.verdict || "無資料") + "**" + (band ? "（" + band.desc + "）" : ""));
  L.push("");
  L.push("判讀區間：≥65 分偏多、45–64 分觀望、<45 分偏弱。月線乖離 " +
    signed(entry.bias, 1, "%") + "、RSI " + num(entry.rsi, 1) + "。");
  L.push("");
  L.push("| 組成 | 得分 | 配分 | 說明 |");
  L.push("|---|---|---|---|");
  SCORE_PART_INFO.forEach(function (info) {
    var v = entry.parts ? entry.parts[info.key] : null;
    var cur = v == null ? "無資料" : (v > 0 ? "+" : "") + v + " 分";
    if (info.key === "月線乖離" && entry.bias != null)
      cur += "（乖離 " + signed(entry.bias, 1, "%") + "）";
    if (info.key === "RSI" && entry.rsi != null)
      cur += "（RSI " + num(entry.rsi, 1) + "）";
    var range = info.min < 0 ? info.min + "～0 分（扣分項）" : "滿分 " + info.max + " 分";
    L.push("| " + info.key + " | " + cur + " | " + range + " | " + info.what + " |");
  });
  L.push("");
  L.push("給分規則：");
  SCORE_PART_INFO.forEach(function (info) {
    L.push("- " + info.key + "：" + info.rules.join("；"));
  });
  L.push("");
  L.push("## 未來漲跌預測（五天期）");
  L.push("");
  L.push("因子值：進場分數 " + (entry.score == null ? "無資料" : entry.score) +
    "；相對強度 " + (factors.rsPp == null
      ? "無資料（尚無預測快照的加權指數）"
      : signed(factors.rsPp, 1, " 個百分點") + "（近20日 vs 加權指數）") +
    "；法人近5日淨買超占量 " + (factors.instNetRatio5 == null ? "無資料"
      : signed(factors.instNetRatio5 * 100, 2, "%")) +
    "；隔夜因子 " + (factors.overnightPct == null
      ? "無資料（尚無夜盤/美股快照）"
      : signed(factors.overnightPct, 2, "%") +
        (factors.snapshotLabel ? "（快照 " + factors.snapshotLabel + "）" : "")) + "。");
  L.push("");
  L.push("| 天期 | 上漲機率 | 方向 | 回測命中率 | 永遠猜漲基準 | 判定次數 | 中性 | 判定結果 |");
  L.push("|---|---|---|---|---|---|---|---|");
  var pbt = data.predBacktest;
  PRED_HORIZONS_AI.forEach(function (h) {
    var p = data.pred ? data.pred[h] : null;
    var b = pbt && pbt.horizons ? pbt.horizons[h] : null;
    L.push("| " + h + " 個交易日" + (h === 60 ? "（約一季）" : "") + " | " +
      (p ? p.prob.toFixed(0) + "%" : "無資料") + " | " + (p ? p.dir : "無資料") + " | " +
      (b ? num(b.hitRate, 1) + (b.hitRate == null ? "" : "%") : "無資料") + " | " +
      (b ? num(b.baseRate, 1) + (b.baseRate == null ? "" : "%") : "無資料") + " | " +
      (b ? b.judged : "無資料") + " | " + (b ? b.neutral : "無資料") + " | " +
      verdictOf(b) + " |");
  });
  L.push("");
  if (pbt) {
    L.push("預測回測期間：" + pbt.from + " – " + pbt.to +
      "（訊號日）。逐日只用當日以前資料，只含進場分數＋相對強度" +
      "（法人／隔夜無歷史序列，與即時預測口徑不同）；命中定義為偏多且之後報酬 > 0、" +
      "或偏空且報酬 < 0（未含息），中性不計命中率分母、另外列。" +
      "逐日重疊樣本使有效獨立樣本少於判定次數，60 日重疊尤其嚴重，命中率僅供參考。");
    var weak = PRED_HORIZONS_AI.filter(function (h) {
      var b = pbt.horizons[h];
      return b && b.hitRate != null && b.baseRate != null && b.hitRate <= b.baseRate;
    });
    if (weak.length)
      L.push("");
    if (weak.length)
      L.push("**注意：" + weak.join("、") +
        " 日天期回測命中率未優於「永遠猜漲」基準，此天期預測無優勢，請勿依賴。**");
  } else {
    L.push("預測回測：無資料（歷史不足）。");
  }
  L.push("");
  L.push("## 進場時機回測摘要");
  L.push("");
  var sbt = data.scoreBacktest;
  if (!sbt) {
    L.push("無資料（歷史不足）。");
  } else {
    L.push("回測期間（訊號日）：" + sbt.from + " – " + sbt.to +
      "。偏多訊號（≥65 分）已到期 " + sbt.signals + " 次，20 日後正確 " + sbt.correct +
      "／錯誤 " + sbt.wrong + "，訊號命中率 " + num(sbt.hitRate, 1) +
      (sbt.hitRate == null ? "" : "%") + "；對照組「任一天買入」命中率 " +
      num(sbt.controlHitRate, 1) + "%。60 日命中率 " + num(sbt.hitRate60, 1) +
      (sbt.hitRate60 == null ? "" : "%") + "（已到期 " + sbt.signals60 +
      " 次、未到期 " + sbt.pending60 + " 次，正確 " + sbt.correct60 + "／錯誤 " +
      sbt.wrong60 + "），對照組 60 日命中率 " + num(sbt.controlHitRate60, 1) +
      (sbt.controlHitRate60 == null ? "" : "%") + "。");
    if (sbt.hitRate != null && sbt.hitRate <= sbt.controlHitRate) {
      L.push("");
      L.push("**注意：訊號命中率未優於「任一天買入」對照組（" + sbt.hitRate.toFixed(1) +
        "% vs " + sbt.controlHitRate.toFixed(1) +
        "%），此分數在此期間沒有展現預測優勢（無優勢），請勿單獨依賴。**");
    }
    if (sbt.hitRate60 != null && sbt.controlHitRate60 != null &&
        sbt.hitRate60 <= sbt.controlHitRate60) {
      L.push("");
      L.push("**60 日命中率同樣未優於對照組（" + sbt.hitRate60.toFixed(1) + "% vs " +
        sbt.controlHitRate60.toFixed(1) + "%），長期持有口徑也沒有展現預測優勢（無優勢）。**");
    }
    L.push("");
    L.push("| 訊號後 | 平均報酬（未含息） |");
    L.push("|---|---|");
    [["5 個交易日", sbt.avg5], ["10 個交易日", sbt.avg10],
     ["20 個交易日", sbt.avg20], ["60 個交易日（約一季，長期持有）", sbt.avg60],
     ["對照組 20 日（任一天）", sbt.controlAvg20],
     ["對照組 60 日（任一天）", sbt.controlAvg60]].forEach(function (x) {
      L.push("| " + x[0] + " | " + retPct(x[1]) + " |");
    });
    L.push("");
    L.push("正確定義為訊號後 20 個交易日報酬 > 0（60 日同口徑），未含息、未扣交易成本；" +
      "未到期訊號不計入該持有期統計。每個交易日只用當日以前資料算分（無未來函數）。");
  }
  L.push("");
  L.push("## 模型公式與權重");
  L.push("");
  L.push("進場分數（0–100）＝均線趨勢 30＋月線乖離 20＋RSI 20＋KD 15＋量能 15＋追高扣分" +
    "（最多 -15），夾在 0–100；≥65 偏多、45–64 觀望、<45 偏弱。");
  L.push("");
  L.push("上漲機率 ＝ 50 ＋ 22 × tanh(z)，夾在 5–95%；機率 ≥55% 偏多、≤45% 偏空、其餘中性。");
  L.push("");
  L.push("z ＝ w分數×(進場分數-50)/50 ＋ wRS×clamp(相對強度百分點/10, -1, 1) ＋ " +
    "w法人×clamp(法人近5日淨買超占量×20, -1, 1) ＋ w隔夜×clamp(隔夜因子%/2, -1, 1)。" +
    "缺因子時該項以 0 計（因子值欄已標無資料）。");
  L.push("");
  L.push("| 天期 | w分數 | w相對強度 | w法人 | w隔夜 |");
  L.push("|---|---|---|---|---|");
  PRED_HORIZONS_AI.forEach(function (h) {
    var w = PRED_WEIGHTS[h];
    L.push("| " + h + " 個交易日 | " + w.score + " | " + w.rs + " | " +
      w.inst + " | " + w.overnight + " |");
  });
  L.push("");
  L.push("隔夜因子＝台指期夜盤漲跌%與美股三大指數平均漲跌%的平均（只有一邊有資料時用該邊）；" +
    "隔夜權重隨天期遞減，20 日與 60 日不計隔夜。60 日權重比照 20 日趨勢延長。");
  L.push("");
  L.push("## 資料來源與限制");
  L.push("");
  L.push("- 價格／法人資料來源：FinMind 盤後資料。價格基準日 " +
    (sources.priceDate || data.baseDate || "無資料") +
    "；法人資料最新日 " + (sources.instDate || "無資料") +
    "；加權指數（相對強度用）最新日 " + (sources.indexDate || "無資料") +
    "；隔夜因子快照 " + (sources.snapshotLabel || "無資料") + "。");
  L.push("- 每天數據都會變：本檔為匯出當下（基準日 " + (data.baseDate || "無資料") +
    "）的研判快照，之後分數、機率與回測都會隨新資料更新，存檔僅供日後對照參考。");
  L.push("- 回測為歷史逐日模擬，逐日重疊樣本使有效獨立樣本少於名目次數；" +
    "回測報酬未含息、未扣交易成本，過去表現不保證未來。");
  L.push("- 預測回測不含法人／隔夜因子（無歷史序列），與即時預測口徑不同；" +
    "60 日回測受價格抓取範圍（近 900 天）限制，已到期樣本較少。");
  L.push("- 本研判為透明規則模型，僅供參考、非投資建議、不給目標價、不保證獲利；" +
    "請自行判斷並承擔投資風險。");
  return L.join("\n") + "\n";
}

/* ---------- v0.5.8 勾選批次匯出 AI研判（純函式） ----------
   勾選狀態以 {code:true} map 表示；批次檔 = 目錄 + 逐檔章節，
   每章內容即單檔 buildAiExportMarkdown（標題降一級納入批次檔層級），
   失敗檔以章節明標原因，不默默略過。匯出不含持股。 */
function predSelectionToggle(selected, code, checked) {
  var out = Object.assign({}, selected || {});
  if (checked) out[code] = true; else delete out[code];
  return out;
}
function predSelectionAll(codes, checked) {
  var out = {};
  if (checked) (codes || []).forEach(function (c) { out[c] = true; });
  return out;
}
function predSelectedCodes(codes, selected) {
  return (codes || []).filter(function (c) { return !!(selected && selected[c]); });
}
function batchAiExportFilename(count, stampStr) {
  return "AI研判批次匯出_" + count + "檔_" + stampStr + ".md";
}
/* items: [{code, name, data(buildAiExportMarkdown 入參) 或 markdown, error}]
   meta: {exportedAt} */
function buildBatchAiExportMarkdown(items, meta) {
  items = items || [];
  meta = meta || {};
  var okCount = items.filter(function (x) { return x && !x.error; }).length;
  var failCount = items.length - okCount;
  var L = [];
  L.push("# AI研判批次匯出（勾選 " + items.length + " 檔）");
  L.push("");
  L.push("- 匯出時間：" + (meta.exportedAt || "無資料") +
    "（Taiwan Stock Tracer v" + APP_VERSION + "）");
  L.push("- 內容：漲跌預測分頁勾選的 " + items.length + " 檔逐檔完整 AI研判" +
    "（與個股分析 AI研判單檔匯出同內容：進場分數與組成、五天期機率、因子值、" +
    "回測表、公式權重、資料來源日期、限制與非投資建議）。");
  L.push("- 成功 " + okCount + " 檔" +
    (failCount ? "；失敗 " + failCount + " 檔（各章節明標原因，未略過）" : "") + "。");
  L.push("- 每天數據都會變：本檔為匯出當下各檔研判快照，存檔僅供日後對照參考；" +
    "非投資建議、不給目標價。");
  L.push("");
  L.push("## 目錄");
  L.push("");
  items.forEach(function (x, i) {
    L.push((i + 1) + ". " + (x.code || "") + (x.name ? " " + x.name : "") +
      (x.error ? "（匯出失敗）" : ""));
  });
  items.forEach(function (x) {
    L.push("");
    L.push("---");
    L.push("");
    if (x.error) {
      L.push("## " + (x.code || "") + (x.name ? " " + x.name : "") + " AI研判");
      L.push("");
      L.push("**本檔匯出失敗，未能產生研判。**原因：" + x.error);
      L.push("");
      L.push("請稍後重新更新預測或到個股分析 AI研判單檔匯出；" +
        "失敗檔已在此明標，未默默略過。");
      return;
    }
    var md = x.markdown || buildAiExportMarkdown(x.data || {});
    // 單檔標題降一級（# → ##、## → ###），納入批次檔層級
    md = md.replace(/^(#{1,5}) /gm, "$1# ");
    L.push(md.replace(/\n+$/, ""));
  });
  return L.join("\n") + "\n";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    emptyState: emptyState, validateState: validateState,
    exportJSON: exportJSON, parseImportJSON: parseImportJSON,
    exportCSV: exportCSV, parseImportCSV: parseImportCSV,
    mergeStates: mergeStates, computeScore: computeScore,
    smaSeries: smaSeries, emaSeries: emaSeries, rsiSeries: rsiSeries,
    kdSeries: kdSeries, macdSeries: macdSeries, percentileRank: percentileRank,
    institutionalSummary: institutionalSummary, revenueSeries: revenueSeries,
    epsSeries: epsSeries, fiveFactorScore: fiveFactorScore,
    backtestScore: backtestScore, dividendAdjustedReturn: dividendAdjustedReturn,
    trailingYield: trailingYield, trailingYieldPercentile: trailingYieldPercentile,
    maxDrawdown: maxDrawdown, annualizedVol: annualizedVol, compareSeries: compareSeries,
    maStrategyBacktest: maStrategyBacktest, dcaSim: dcaSim, holdingAlerts: holdingAlerts,
    screenStock: screenStock, buildReport: buildReport, adjustForSplits: adjustForSplits,
    buildSecuritiesMap: buildSecuritiesMap, mergeSecurities: mergeSecurities, median: median,
    industryPeers: industryPeers, etfType: etfType, sameTypeEtfs: sameTypeEtfs,
    aggregateIndustryWeights: aggregateIndustryWeights, marginSummary: marginSummary,
    shareholdingSummary: shareholdingSummary, momentumJudge: momentumJudge, chipRiskItems: chipRiskItems,
    SCORE_SIGNAL_MIN: SCORE_SIGNAL_MIN, SCORE_WATCH_MIN: SCORE_WATCH_MIN,
    SCORE_BANDS: SCORE_BANDS, SCORE_PART_INFO: SCORE_PART_INFO,
    FIVE_FACTOR_INFO: FIVE_FACTOR_INFO, scoreBandOf: scoreBandOf,
    peerTodoList: peerTodoList, shouldAutoFetchPeers: shouldAutoFetchPeers,
    PRED_HORIZONS: PRED_HORIZONS, PRED_HORIZONS_AI: PRED_HORIZONS_AI, PRED_WEIGHTS: PRED_WEIGHTS,
    predictHorizons: predictHorizons, predDirection: predDirection,
    overnightFactor: overnightFactor, relativeStrengthPp: relativeStrengthPp,
    backtestPrediction: backtestPrediction, aggregateBacktests: aggregateBacktests,
    predictionSlotFor: predictionSlotFor,
    prunePredictionSnapshots: prunePredictionSnapshots,
    evaluatePredictionSnapshots: evaluatePredictionSnapshots,
    buildAiExportMarkdown: buildAiExportMarkdown, aiExportFilename: aiExportFilename,
    predSelectionToggle: predSelectionToggle, predSelectionAll: predSelectionAll,
    predSelectedCodes: predSelectedCodes,
    buildBatchAiExportMarkdown: buildBatchAiExportMarkdown,
    batchAiExportFilename: batchAiExportFilename,
    APP_VERSION: APP_VERSION, versionMismatchAction: versionMismatchAction,
    withTimeout: withTimeout
  };
}

/* ================= 瀏覽器 UI 區 ================= */
if (typeof document !== "undefined") (function () {
  window.TST_APP_VERSION = APP_VERSION;
  var LS_STATE = "ghmd-pwa-state-v1";
  var LS_PRICES = "ghmd-pwa-prices-v1";
  var LS_SEC = "ghmd-pwa-securities-v1";
  var state = loadState();
  var prices = loadPrices(); // code -> {name,close,changeAmt,date,market,source}
  var priceMeta = prices.__meta || null;
  delete prices.__meta;
  var scoreCache = {}; // code -> scoreObj|null|'loading'
  var secFetchedDate = null;
  var secStaleNote = null; // 名稱表/產業分類抓取失敗時沿用舊快取的提示（防洗掉）
  var securities = loadSecurities(); // code -> {name, market, industry}
  var editingCode = null;

  function loadState() {
    try {
      var raw = localStorage.getItem(LS_STATE);
      if (raw) {
        var v = validateState(JSON.parse(raw));
        if (v.ok) {
          var parsed = JSON.parse(raw);
          if (parsed.activeGroupId) v.state.activeGroupId = parsed.activeGroupId;
          return v.state;
        }
      }
    } catch (e) { /* fallthrough */ }
    return emptyState();
  }
  function saveState() { localStorage.setItem(LS_STATE, JSON.stringify(state)); }
  function loadPrices() {
    try { return JSON.parse(localStorage.getItem(LS_PRICES) || "{}"); }
    catch (e) { return {}; }
  }
  function savePrices() {
    var copy = Object.assign({}, prices, { __meta: priceMeta });
    try { localStorage.setItem(LS_PRICES, JSON.stringify(copy)); } catch (e) { /* quota */ }
  }

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(n, digits) {
    if (n == null || !isFinite(n)) return "無資料";
    return Number(n).toLocaleString("zh-TW", {
      minimumFractionDigits: digits || 0, maximumFractionDigits: digits == null ? 2 : digits
    });
  }
  function activeGroup() {
    var g = state.groups.filter(function (x) { return x.id === state.activeGroupId; })[0];
    return g || state.groups[0];
  }
  function priceOf(code) { return prices[code] || null; }
  function nameOf(code) {
    if (securities[code]) return securities[code].name;
    var p = priceOf(code); return p ? p.name : "";
  }
  function loadSecurities() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS_SEC) || "{}");
      if (raw && raw.map) { secFetchedDate = raw.__fetchedDate || null; return raw.map; }
      return raw || {}; // 舊格式（純 map，無日期）：視為需更新
    } catch (e) { return {}; }
  }
  function saveSecurities() {
    try {
      localStorage.setItem(LS_SEC, JSON.stringify(
        { __fetchedDate: secFetchedDate, map: securities }));
    } catch (e) { /* quota */ }
  }

  /* ---------- 行情抓取 ----------
     實測（2026-12-16）：證交所/櫃買中心 openapi 無 CORS 標頭，瀏覽器 fetch 會被擋；
     FinMind 有 Access-Control-Allow-Origin: *，故 PWA 版行情走 FinMind：
     TaiwanStockInfo 建名稱表（自動完成），TaiwanStockPrice 逐檔抓盤後歷史
     （最新收盤＋漲跌＋進場時機分數一次取得）。抓不到保留上次快取並標示日期。 */
  function fetchJSON(url) {
    return withTimeout(fetch(url, { cache: "no-store" }), 20000, "資料請求").then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  var FINMIND = "https://api.finmindtrade.com/api/v4/data";
  function fetchSecurities() {
    return fetchJSON(FINMIND + "?dataset=TaiwanStockInfo").then(function (j) {
      if (j.status && j.status !== 200) throw new Error(finmindError(j.status, j.msg));
      var map = buildSecuritiesMap(j.data || []);
      if (!Object.keys(map).length)
        throw new Error("FinMind 名稱表回空資料");
      // 防洗掉：與舊表合併，新表產業為空保留舊分類、舊表獨有檔保留
      securities = mergeSecurities(securities, map).map;
      secFetchedDate = todayStr(); secStaleNote = null; saveSecurities();
      return securities;
    }).catch(function (e) {
      // 抓取失敗絕不清空既有名稱/產業分類，沿用舊快取並標明日期
      secStaleNote = "名稱表／產業分類沿用舊資料（" + (secFetchedDate || "日期不明") +
        "），本次抓取失敗：" + e.message;
      throw e;
    });
  }
  function fetchHistory(code) {
    var start = new Date(Date.now() - 200 * 864e5).toISOString().slice(0, 10);
    return fetchJSON(FINMIND + "?dataset=TaiwanStockPrice&data_id=" +
      encodeURIComponent(code) + "&start_date=" + start).then(function (j) {
      return (j.data || []).map(function (r) {
        return { date: r.date, close: Number(r.close), volume: Number(r.Trading_Volume), spread: Number(r.spread) };
      }).filter(function (r) { return isFinite(r.close); });
    });
  }
  function applyHistory(code, rows) {
    if (!rows.length) { scoreCache[code] = null; return false; }
    var last = rows[rows.length - 1];
    prices[code] = {
      name: nameOf(code), close: last.close,
      changeAmt: isFinite(last.spread) ? last.spread : null,
      date: last.date,
      market: securities[code] ? securities[code].market : "",
      source: "FinMind"
    };
    scoreCache[code] = computeScore(rows);
    return true;
  }
  function neededCodes() {
    var set = {};
    state.groups.forEach(function (g) { g.items.forEach(function (c) { set[c] = 1; }); });
    state.portfolio.forEach(function (p) { set[p.code] = 1; });
    return Object.keys(set);
  }
  function refreshPrices() {
    var btn = $("refreshBtn");
    btn.disabled = true; btn.textContent = "更新中…";
    setStatus("正在抓取 FinMind 名稱表與自選／持股盤後行情（共 " + neededCodes().length +
      " 檔，約 " + (neededCodes().length + 1) + " 個請求，逐檔抓取請稍候）…");
    var errors = [];
    return fetchSecurities().catch(function (e) { errors.push("名稱表：" + e.message); })
      .then(function () {
        var codes = neededCodes();
        var ok = 0;
        var chain = Promise.resolve();
        codes.forEach(function (code) {
          chain = chain.then(function () {
            return fetchHistory(code).then(function (rows) {
              if (applyHistory(code, rows)) ok++;
              else errors.push(code + " 無歷史資料");
            }).catch(function (e) { errors.push(code + "：" + e.message); });
          });
        });
        return chain.then(function () { return { codes: codes, ok: ok }; });
      })
      .then(function (res) {
        btn.disabled = false; btn.textContent = "更新行情";
        var dates = Object.keys(prices).map(function (k) { return prices[k].date; }).sort();
        if (res.ok > 0 || Object.keys(securities).length) {
          priceMeta = {
            fetchedAt: new Date().toISOString(),
            dataDate: dates.length ? dates[dates.length - 1] : null,
            sources: ["FinMind"]
          };
          savePrices();
          setStatus("名稱表 " + Object.keys(securities).length + " 檔；行情更新 " + res.ok + "/" +
            res.codes.length + " 檔" +
            (priceMeta.dataDate ? "，最新資料日期 " + priceMeta.dataDate + "（FinMind 盤後）" : "") +
            (errors.length ? "；失敗：" + errors.join("；") : ""));
        } else {
          setStatus("行情更新失敗（" + errors.join("；") + "）。" +
            (priceMeta && priceMeta.dataDate ? "目前顯示 " + priceMeta.dataDate + " 的快取資料。" : "尚無快取資料，價格顯示「無資料」。"), true);
        }
        renderAll();
      });
  }
  function setStatus(msg, isErr) {
    var el = $("dataStatus");
    el.textContent = msg;
    el.className = "status" + (isErr ? " err" : "");
  }

  /* ---------- 進場時機分數（FinMind 歷史） ---------- */
  function fetchScore(code) {
    if (scoreCache[code] !== undefined && scoreCache[code] !== "loading") {
      return Promise.resolve(scoreCache[code]);
    }
    if (scoreCache[code] === "loading") return Promise.resolve(null);
    scoreCache[code] = "loading";
    return fetchHistory(code).then(function (rows) {
      applyHistory(code, rows);
      savePrices();
      return scoreCache[code];
    }).catch(function () {
      scoreCache[code] = null;
      return null;
    });
  }
  function scoreHtml(code) {
    var s = scoreCache[code];
    if (s === undefined) return '<span class="score">分數未查</span>';
    if (s === "loading") return '<span class="score">分數計算中…</span>';
    if (!s) return '<span class="score">分數無資料</span>';
    var cls = s.score >= 65 ? "good" : s.score < 45 ? "weak" : "";
    var detail = Object.keys(s.parts).map(function (k) { return k + " " + s.parts[k]; }).join("／");
    return '<span class="score ' + cls + '" title="' + esc(detail) + '">進場時機 ' + s.score +
      " 分・" + s.verdict + "（" + esc(s.date) + "）</span>";
  }
  function ensureScores(codes) {
    codes.forEach(function (code) {
      if (scoreCache[code] === undefined) fetchScore(code).then(renderAll);
    });
  }

  /* ---------- 自動完成 ---------- */
  function attachAutocomplete(input, list, onPick) {
    function hide() { list.hidden = true; list.innerHTML = ""; }
    input.addEventListener("input", function () {
      var q = input.value.trim().toUpperCase();
      if (!q) { hide(); return; }
      var hits = Object.keys(securities).filter(function (code) {
        return code.indexOf(q) === 0 || (securities[code].name || "").indexOf(input.value.trim()) >= 0;
      }).slice(0, 12);
      if (!hits.length) { hide(); return; }
      list.innerHTML = hits.map(function (code) {
        var p = securities[code];
        return '<li data-code="' + esc(code) + '">' + esc(code) + " " + esc(p.name) +
          ' <span class="meta">' + esc(p.market) + "</span></li>";
      }).join("");
      list.hidden = false;
      Array.prototype.forEach.call(list.children, function (li) {
        li.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
          input.value = li.getAttribute("data-code");
          hide();
          if (onPick) onPick(li.getAttribute("data-code"));
        });
      });
    });
    input.addEventListener("blur", function () { setTimeout(hide, 150); });
  }
  function resolveInput(value) {
    var v = String(value || "").trim();
    if (!v) return null;
    var code = normalizeCode(v);
    if (securities[code] || prices[code]) return code;
    var hits = Object.keys(securities).filter(function (c) {
      return (securities[c].name || "") === v || (securities[c].name || "").indexOf(v) >= 0;
    });
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return { ambiguous: hits };
    if (/^[0-9A-Z]{4,6}$/.test(code)) return code; // 無行情也允許先加入
    return null;
  }

  /* ---------- 自選股 ---------- */
  function renderGroups() {
    var sel = $("groupSelect");
    sel.innerHTML = state.groups.map(function (g) {
      return '<option value="' + g.id + '"' + (g.id === state.activeGroupId ? " selected" : "") +
        ">" + esc(g.name) + "（" + g.items.length + "）</option>";
    }).join("");
  }
  function changeHtml(p) {
    if (!p || p.changeAmt == null || !p.close) return '<span class="flat">—</span>';
    var prev = p.close - p.changeAmt;
    var pct = prev ? p.changeAmt / prev * 100 : 0;
    var cls = p.changeAmt > 0 ? "up" : p.changeAmt < 0 ? "down" : "flat";
    var sign = p.changeAmt > 0 ? "+" : "";
    return '<span class="' + cls + '">' + sign + fmt(p.changeAmt) + "（" + sign + pct.toFixed(2) + "%）</span>";
  }
  function renderWatch() {
    renderGroups();
    var g = activeGroup();
    var el = $("watchList");
    if (!g.items.length) {
      el.innerHTML = '<p class="empty">這個組合還沒有股票。用上方輸入框以代號或名稱加入。</p>';
      return;
    }
    el.innerHTML = g.items.map(function (code, i) {
      var p = priceOf(code);
      return '<div class="card"><div class="head"><span class="name">' + esc(code) + " " + esc(nameOf(code)) +
        '</span><span>' + (p ? '<span class="price">' + fmt(p.close) + "</span> " + changeHtml(p)
          : '<span class="flat">無資料</span>') + "</span></div>" +
        '<div class="meta">' + (p ? esc(p.market) + "・" + esc(p.date) + "・" + esc(p.source) : "尚無行情，請按右上「更新行情」逐檔抓取") +
        "</div><div style='margin-top:6px'>" + scoreHtml(code) + "</div>" +
        '<div class="actions">' +
        '<button class="btn small" data-act="up" data-i="' + i + '">↑ 上移</button>' +
        '<button class="btn small" data-act="down" data-i="' + i + '">↓ 下移</button>' +
        '<button class="btn small" data-act="score" data-code="' + esc(code) + '">查分數</button>' +
        '<button class="btn small" data-act="analysis" data-code="' + esc(code) + '">個股分析</button>' +
        '<button class="btn small danger" data-act="remove" data-i="' + i + '">移除</button>' +
        "</div></div>";
    }).join("");
    Array.prototype.forEach.call(el.querySelectorAll("button[data-act]"), function (b) {
      b.addEventListener("click", function () {
        var act = b.getAttribute("data-act"), i = Number(b.getAttribute("data-i"));
        if (act === "analysis") { openAnalysis(b.getAttribute("data-code")); return; }
        if (act === "score") { delete scoreCache[b.getAttribute("data-code")]; ensureScores([b.getAttribute("data-code")]); renderWatch(); return; }
        if (act === "remove") g.items.splice(i, 1);
        if (act === "up" && i > 0) { var t = g.items[i - 1]; g.items[i - 1] = g.items[i]; g.items[i] = t; }
        if (act === "down" && i < g.items.length - 1) { var t2 = g.items[i + 1]; g.items[i + 1] = g.items[i]; g.items[i] = t2; }
        saveState(); renderWatch();
      });
    });
  }

  /* ---------- 個人持股 ---------- */
  function renderPortfolio() {
    var el = $("portfolioList"), sum = $("portfolioSummary");
    var total = 0, totalCost = 0, costCovered = 0, missing = 0;
    var rows = state.portfolio.map(function (p) {
      var pr = priceOf(p.code);
      var value = pr ? pr.close * p.shares : null;
      if (value == null) missing++; else total += value;
      var pnl = null;
      if (value != null && p.avgCost != null) {
        pnl = value - p.avgCost * p.shares;
        totalCost += p.avgCost * p.shares; costCovered += value;
      }
      return { p: p, pr: pr, value: value, pnl: pnl };
    });
    var totalPnl = totalCost ? costCovered - totalCost : null;
    sum.innerHTML =
      '<div class="box"><span>總市值' + (priceMeta ? "（" + esc(priceMeta.dataDate) + "）" : "") + '</span><b>' +
      (state.portfolio.length && missing < state.portfolio.length ? fmt(total, 0) + " 元" : "無資料") + "</b></div>" +
      '<div class="box"><span>持股檔數</span><b>' + state.portfolio.length + "</b></div>" +
      '<div class="box"><span>未實現損益（有填成本者）</span><b class="' +
      (totalPnl == null ? "" : totalPnl >= 0 ? "up" : "down") + '">' +
      (totalPnl == null ? "無資料" : (totalPnl >= 0 ? "+" : "") + fmt(totalPnl, 0) + " 元") + "</b></div>" +
      (missing ? '<div class="box"><span>缺行情</span><b>' + missing + " 檔</b></div>" : "");
    if (!rows.length) {
      el.innerHTML = '<p class="empty">還沒有持股。用上方表單新增，或到「匯出／匯入」匯入檔案。</p>';
      return;
    }
    el.innerHTML = rows.map(function (r, i) {
      var weight = r.value != null && total ? r.value / total * 100 : null;
      var pnlPct = r.pnl != null && r.p.avgCost ? r.pnl / (r.p.avgCost * r.p.shares) * 100 : null;
      return '<div class="card"><div class="head"><span class="name">' + esc(r.p.code) + " " + esc(nameOf(r.p.code)) +
        '</span><span class="price">' + (r.value != null ? fmt(r.value, 0) + " 元" : "無資料") + "</span></div>" +
        '<div class="meta">' + fmt(r.p.shares, 0) + " 股" +
        (r.p.avgCost != null ? "・成本 " + fmt(r.p.avgCost) : "・未填成本") +
        (r.pr ? "・收盤 " + fmt(r.pr.close) + "（" + esc(r.pr.date) + "，" + esc(r.pr.source) + "）" : "・無行情") +
        (weight != null ? "・權重 " + weight.toFixed(1) + "%" : "") + "</div>" +
        (r.pnl != null ? '<div class="' + (r.pnl >= 0 ? "up" : "down") + '">未實現 ' +
          (r.pnl >= 0 ? "+" : "") + fmt(r.pnl, 0) + " 元（" + (pnlPct >= 0 ? "+" : "") + pnlPct.toFixed(2) + "%）</div>" : "") +
        '<div class="actions"><button class="btn small" data-analysis="' + esc(r.p.code) + '">個股分析</button>' +
        '<button class="btn small" data-edit="' + i + '">編輯</button>' +
        '<button class="btn small danger" data-del="' + i + '">刪除</button></div></div>';
    }).join("");
    Array.prototype.forEach.call(el.querySelectorAll("button[data-analysis]"), function (b) {
      b.addEventListener("click", function () { openAnalysis(b.getAttribute("data-analysis")); });
    });
    Array.prototype.forEach.call(el.querySelectorAll("button[data-edit]"), function (b) {
      b.addEventListener("click", function () {
        var p = state.portfolio[Number(b.getAttribute("data-edit"))];
        editingCode = p.code;
        $("posCode").value = p.code;
        $("posShares").value = p.shares;
        $("posCost").value = p.avgCost == null ? "" : p.avgCost;
        $("posSubmit").textContent = "儲存修改";
        $("posCancel").hidden = false;
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
    Array.prototype.forEach.call(el.querySelectorAll("button[data-del]"), function (b) {
      b.addEventListener("click", function () {
        state.portfolio.splice(Number(b.getAttribute("data-del")), 1);
        saveState(); renderPortfolio();
      });
    });
  }

  /* ---------- 個股查詢 ---------- */
  function renderSearch(code) {
    var el = $("searchResult");
    var p = priceOf(code);
    el.innerHTML = '<div class="card"><div class="head"><span class="name">' + esc(code) + " " + esc(nameOf(code)) +
      '</span><span>' + (p ? '<span class="price">' + fmt(p.close) + "</span> " + changeHtml(p)
        : '<span class="flat">無資料</span>') + "</span></div>" +
      '<div class="meta">' + (p ? esc(p.market) + "・資料日期 " + esc(p.date) + "・來源 " + esc(p.source)
        : "行情表裡沒有這檔（可能未更新行情，或為興櫃／已下市）。") + "</div>" +
      '<div style="margin-top:8px">' + scoreHtml(code) + "</div>" +
      '<div class="actions"><button class="btn small" id="searchAddWatch">加入目前自選組合</button>' +
      '<button class="btn small" id="searchScore">查進場時機分數</button></div>' +
      '<p class="note">分數為透明規則分數（均線趨勢 30／月線乖離 20／RSI 20／KD 15／量能 15／追高扣分），歷史資料來自 FinMind；僅供參考、非買賣建議。</p></div>';
    $("searchAddWatch").addEventListener("click", function () {
      var g = activeGroup();
      if (g.items.indexOf(code) < 0) { g.items.push(code); saveState(); }
      alert("已加入「" + g.name + "」");
      renderWatch();
    });
    $("searchScore").addEventListener("click", function () {
      delete scoreCache[code]; ensureScores([code]); renderSearch(code);
    });
    if (!p && scoreCache[code] === undefined) {
      ensureScores([code]);
      setTimeout(function () { renderSearch(code); }, 50);
    } else if (scoreCache[code] === "loading") {
      setTimeout(function () { renderSearch(code); }, 1200);
    }
  }

  /* ---------- 匯出／匯入 ---------- */
  function download(filename, text, type) {
    var blob = new Blob([text], { type: type });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function stamp() { return new Date().toISOString().slice(0, 10); }
  var pendingImport = null;
  function previewImport(result, label) {
    var el = $("importPreview");
    if (!result.ok) {
      pendingImport = null;
      el.innerHTML = '<div class="card"><b>匯入失敗</b><br>' + result.errors.map(esc).join("<br>") + "</div>";
      return;
    }
    pendingImport = result.state;
    var watchCount = pendingImport.groups.reduce(function (s, g) { return s + g.items.length; }, 0);
    el.innerHTML = '<div class="card"><b>' + esc(label) + ' 預覽</b><br>' +
      "自選組合 " + pendingImport.groups.length + " 組、共 " + watchCount + " 檔；持股 " +
      pendingImport.portfolio.length + " 筆。<br>" +
      pendingImport.groups.map(function (g) {
        return esc(g.name) + "：" + (g.items.map(esc).join("、") || "（空）");
      }).join("<br>") +
      (pendingImport.portfolio.length ? "<br>持股：" + pendingImport.portfolio.map(function (p) {
        return esc(p.code) + " " + fmt(p.shares, 0) + " 股" + (p.avgCost != null ? "（成本 " + fmt(p.avgCost) + "）" : "");
      }).join("、") : "") +
      '<div class="actions"><button class="btn primary small" id="impMerge">合併匯入</button>' +
      '<button class="btn small" id="impOverwrite">覆蓋現有資料</button>' +
      '<button class="btn small" id="impCancel">取消</button></div>' +
      '<p class="note">合併：同名組合併入、同代號持股以匯入值更新。覆蓋：現有自選與持股全部換成匯入內容，建議先匯出備份。</p></div>';
    $("impMerge").addEventListener("click", function () {
      state = mergeStates(state, pendingImport);
      finishImport("已合併匯入。");
    });
    $("impOverwrite").addEventListener("click", function () {
      if (!confirm("確定覆蓋？現有自選股與持股將被匯入內容取代。")) return;
      state = pendingImport;
      finishImport("已覆蓋匯入。");
    });
    $("impCancel").addEventListener("click", function () {
      pendingImport = null; el.innerHTML = "";
    });
  }
  function finishImport(msg) {
    pendingImport = null;
    $("importPreview").innerHTML = '<div class="card">' + esc(msg) + "</div>";
    saveState(); renderAll();
  }
  function readFile(input, parser, label) {
    var f = input.files && input.files[0];
    if (!f) return;
    f.text().then(function (text) { previewImport(parser(text), label); });
    input.value = "";
  }


  /* ---------- v0.2.0 個股分析頁 ---------- */
  var LS_ANALYSIS = "ghmd-pwa-analysis-v1";
  var analysis = { code: null, sub: "overview", data: {}, errors: {}, loading: {}, newsDate: null };
  var redrawFns = [];

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" +
      String(d.getDate()).padStart(2, "0");
  }
  function daysAgo(n) { return new Date(Date.now() - n * 864e5).toISOString().slice(0, 10); }
  function finmindError(status, msg) {
    if (status === 402 || status === 429 || /limit|quota|次數|額度/i.test(msg || ""))
      return "FinMind 免費額度可能已用完（HTTP " + status + "），請稍後再試。" + (msg ? "（" + msg + "）" : "");
    return "FinMind 回應錯誤 HTTP " + status + (msg ? "：" + msg : "");
  }
  function fetchDataset(dataset, code, start) {
    var url = FINMIND + "?dataset=" + dataset + "&data_id=" + encodeURIComponent(code) +
      (start ? "&start_date=" + start : "");
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 20000) : null;
    return fetch(url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || (j.status && j.status !== 200))
          throw new Error(finmindError(r.status, j.msg));
        return j.data || [];
      });
    }).catch(function (e) {
      if (e && e.name === "AbortError")
        throw new Error("FinMind 請求逾時（20 秒無回應），請確認網路後重試。");
      if (/FinMind|額度/.test(e.message)) throw e;
      throw new Error("網路連線失敗（" + e.message + "），請確認網路後重試。");
    }).then(function (v) { if (timer) clearTimeout(timer); return v; },
      function (e) { if (timer) clearTimeout(timer); throw e; });
  }
  function loadAnalysisCache(code) {
    try {
      var all = JSON.parse(localStorage.getItem(LS_ANALYSIS) || "{}");
      var c = all[code];
      return c && c.fetchedDate === todayStr() ? c.datasets : null;
    } catch (e) { return null; }
  }
  function saveAnalysisCache(code, datasets) {
    try {
      var all = JSON.parse(localStorage.getItem(LS_ANALYSIS) || "{}");
      // 只保留最近 5 檔，避免 localStorage 爆量
      var keys = Object.keys(all).filter(function (k) { return k !== code; }).slice(-4);
      var out = {}; keys.forEach(function (k) { out[k] = all[k]; });
      out[code] = { fetchedDate: todayStr(), datasets: datasets };
      localStorage.setItem(LS_ANALYSIS, JSON.stringify(out));
    } catch (e) { /* quota：快取失敗不影響使用 */ }
  }

  var LS_PEERS = "ghmd-pwa-peers-v1";
  function loadPeerCache() {
    try {
      var c = JSON.parse(localStorage.getItem(LS_PEERS) || "null");
      return c && c.date === todayStr() && c.peers ? c.peers : {};
    } catch (e) { return {}; }
  }
  function savePeerCache() {
    try {
      localStorage.setItem(LS_PEERS, JSON.stringify({ date: todayStr(), peers: analysis.peers }));
    } catch (e) { /* quota：快取失敗不影響使用 */ }
  }
  var DATASETS = {
    price:    { ds: "TaiwanStockPrice", days: 900 },
    inst:     { ds: "TaiwanStockInstitutionalInvestorsBuySell", days: 60 },
    revenue:  { ds: "TaiwanStockMonthRevenue", days: 800 },
    fin:      { ds: "TaiwanStockFinancialStatements", days: 1100 },
    per:      { ds: "TaiwanStockPER", days: 400 },
    dividend: { ds: "TaiwanStockDividend", days: 900 },
    margin:   { ds: "TaiwanStockMarginPurchaseShortSale", days: 90 },
    shareholding: { ds: "TaiwanStockShareholding", days: 90 }
  };
  function openAnalysis(code) {
    analysis = { code: code, sub: "overview", data: {}, errors: {}, loading: {}, newsDate: null,
      peers: loadPeerCache(), peerFetch: null, peerAuto: {} };
    switchTab("search");
    renderAnalysisShell();
    var cached = loadAnalysisCache(code);
    if (cached) {
      analysis.data = cached;
      analysis.fromCache = true;
      renderAnalysisBody();
      // 舊版快取可能缺新 dataset（margin/shareholding），只補抓缺的
      Object.keys(DATASETS).forEach(function (key) {
        if (!analysis.data[key]) loadDataset(key);
      });
      return;
    }
    Object.keys(DATASETS).forEach(function (key) { loadDataset(key); });
  }
  function loadDataset(key) {
    var code = analysis.code, cfg = DATASETS[key];
    analysis.loading[key] = true; delete analysis.errors[key];
    renderAnalysisBody();
    fetchDataset(cfg.ds, code, daysAgo(cfg.days)).then(function (rows) {
      if (analysis.code !== code) return;
      analysis.data[key] = rows; analysis.loading[key] = false;
      if (Object.keys(DATASETS).every(function (k) { return analysis.data[k]; }))
        saveAnalysisCache(code, analysis.data);
      renderAnalysisBody();
    }).catch(function (e) {
      if (analysis.code !== code) return;
      analysis.loading[key] = false; analysis.errors[key] = e.message;
      renderAnalysisBody();
    });
  }
  function loadNews() {
    var code = analysis.code;
    if (analysis.data.news || analysis.loading.news) return;
    analysis.loading.news = true; delete analysis.errors.news;
    renderAnalysisBody();
    // TaiwanStockNews 一次只能抓一天（實測：帶 end_date 回 400），由今天往回找有新聞的一天
    var tries = [0, 1, 2, 3];
    var chain = Promise.resolve(null);
    tries.forEach(function (back) {
      chain = chain.then(function (found) {
        if (found) return found;
        return fetchDataset("TaiwanStockNews", code, daysAgo(back)).then(function (rows) {
          return rows.length ? { rows: rows, date: daysAgo(back) } : null;
        });
      });
    });
    chain.then(function (found) {
      if (analysis.code !== code) return;
      analysis.loading.news = false;
      analysis.data.news = found ? found.rows : [];
      analysis.newsDate = found ? found.date : null;
      renderAnalysisBody();
    }).catch(function (e) {
      if (analysis.code !== code) return;
      analysis.loading.news = false; analysis.errors.news = e.message;
      renderAnalysisBody();
    });
  }
  function switchTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) {
      x.classList.toggle("active", x.getAttribute("data-tab") === name);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".panel"), function (x) {
      x.classList.toggle("active", x.id === "tab-" + name);
    });
  }

  function priceRows() {
    return (analysis.data.price || []).map(function (r) {
      return { date: r.date, open: Number(r.open), max: Number(r.max), min: Number(r.min),
        close: Number(r.close), volume: Number(r.Trading_Volume), spread: Number(r.spread) };
    }).filter(function (r) { return isFinite(r.close); })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  }
  function panelState(keys) {
    // 回傳 null=可渲染；否則 HTML（載入中/錯誤+重試）
    var loading = keys.filter(function (k) { return analysis.loading[k]; });
    var errs = keys.filter(function (k) { return analysis.errors[k]; });
    var missing = keys.filter(function (k) { return !analysis.data[k] && !analysis.loading[k] && !analysis.errors[k]; });
    if (loading.length && missing.length + loading.length === keys.length)
      return '<p class="empty">載入中（FinMind）…</p>';
    if (errs.length && !keys.some(function (k) { return analysis.data[k]; }))
      return '<div class="card"><b>資料載入失敗</b><br>' +
        errs.map(function (k) { return esc(analysis.errors[k]); }).join("<br>") +
        '<div class="actions">' + errs.map(function (k) {
          return '<button class="btn small" data-retry="' + k + '">重試</button>';
        }).join("") + "</div></div>";
    return null;
  }
  function bindRetry(root) {
    Array.prototype.forEach.call(root.querySelectorAll("[data-retry]"), function (b) {
      b.addEventListener("click", function () {
        var k = b.getAttribute("data-retry");
        if (k === "news") loadNews(); else loadDataset(k);
      });
    });
  }
  function srcNote(text) { return '<p class="note">' + text + "</p>"; }

  var SUBS = [["overview", "總覽"], ["kline", "K線工作台"], ["momentum", "主力動能"],
    ["inst", "法人動向"], ["chain", "產業星鏈"], ["indcompare", "產業比較"],
    ["fund", "基本面"], ["value", "財報估值"], ["chip", "籌碼風險"],
    ["ai", "AI研判"], ["news", "相關新聞"]];
  function renderAnalysisShell() {
    var el = $("searchResult"), code = analysis.code;
    el.innerHTML =
      '<div class="analysis-head"><span class="name">' + esc(code) + " " + esc(nameOf(code)) + "</span>" +
      '<span class="meta">' + esc(securities[code] ? securities[code].market : "") +
      (securities[code] && securities[code].industry
        ? "・" + esc(securities[code].industry) : "・產業分類無資料") +
      "・盤後資料（FinMind）" + (analysis.fromCache ? "・今日快取 " + todayStr() : "") +
      (secFetchedDate ? "・產業分類資料 " + esc(secFetchedDate) : "") +
      (secStaleNote ? "・" + esc(secStaleNote) : "") + "</span>" +
      '<button class="btn small" id="analysisAddWatch">加入目前自選組合</button></div>' +
      '<nav class="subtabs">' + SUBS.map(function (s) {
        return '<button type="button" class="subtab' + (analysis.sub === s[0] ? " active" : "") +
          '" data-sub="' + s[0] + '">' + s[1] + "</button>";
      }).join("") + '</nav><div id="analysisBody"></div>';
    Array.prototype.forEach.call(el.querySelectorAll(".subtab"), function (b) {
      b.addEventListener("click", function () {
        analysis.sub = b.getAttribute("data-sub");
        renderAnalysisShell();
        if (analysis.sub === "news") loadNews();
      });
    });
    $("analysisAddWatch").addEventListener("click", function () {
      var g = activeGroup();
      if (g.items.indexOf(code) < 0) { g.items.push(code); saveState(); renderWatch(); }
      alert("已加入「" + g.name + "」");
    });
    renderAnalysisBody();
  }
  function renderAnalysisBody() {
    var body = $("analysisBody");
    if (!body || !analysis.code) return;
    redrawFns = [];
    var fn = { overview: renderOverview, kline: renderKline, momentum: renderMomentum,
      inst: renderInst, chain: renderChain, indcompare: renderIndCompare,
      fund: renderFund, value: renderValue, chip: renderChip,
      ai: renderAI, news: renderNews }[analysis.sub];
    fn(body);
    bindRetry(body);
    redrawFns.forEach(function (f) { f(); });
  }
  window.addEventListener("resize", function () { redrawFns.forEach(function (f) { f(); }); });

  /* ---- canvas 繪圖（自繪、無外部函式庫） ---- */
  function setupCanvas(cv, h) {
    var w = cv.clientWidth || cv.parentElement.clientWidth || 600;
    var dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = h * dpr; cv.style.height = h + "px";
    var ctx = cv.getContext("2d"); ctx.scale(dpr, dpr);
    return { ctx: ctx, w: w, h: h };
  }
  function drawLineChart(cv, series, opts) {
    opts = opts || {};
    redrawFns.push(function () {
      if (!document.body.contains(cv)) return;
      var s = setupCanvas(cv, opts.height || 220), ctx = s.ctx;
      var padL = 8, padR = 52, padT = 10, padB = 22;
      var all = [];
      series.forEach(function (x) { x.data.forEach(function (v) { if (v != null) all.push(v); }); });
      if (!all.length) { ctx.fillStyle = "#64748b"; ctx.fillText("無資料", 12, 24); return; }
      var min = Math.min.apply(null, all), max = Math.max.apply(null, all);
      if (opts.min != null) min = opts.min; if (opts.max != null) max = opts.max;
      if (max === min) { max += 1; min -= 1; }
      var n = Math.max.apply(null, series.map(function (x) { return x.data.length; }));
      var X = function (i) { return padL + (s.w - padL - padR) * (n <= 1 ? 0 : i / (n - 1)); };
      var Y = function (v) { return padT + (s.h - padT - padB) * (1 - (v - min) / (max - min)); };
      ctx.strokeStyle = "#dbe3ec"; ctx.fillStyle = "#64748b"; ctx.font = "11px sans-serif";
      [max, (max + min) / 2, min].forEach(function (v) {
        ctx.beginPath(); ctx.moveTo(padL, Y(v)); ctx.lineTo(s.w - padR, Y(v)); ctx.stroke();
        ctx.fillText(fmt(v, opts.digits == null ? 1 : opts.digits), s.w - padR + 4, Y(v) + 3);
      });
      if (opts.zeroLine && min < 0 && max > 0) {
        ctx.strokeStyle = "#94a3b8"; ctx.beginPath();
        ctx.moveTo(padL, Y(0)); ctx.lineTo(s.w - padR, Y(0)); ctx.stroke();
      }
      series.forEach(function (x) {
        ctx.strokeStyle = x.color; ctx.lineWidth = x.width || 1.6; ctx.beginPath();
        var started = false;
        x.data.forEach(function (v, i) {
          if (v == null) { started = false; return; }
          if (!started) { ctx.moveTo(X(i), Y(v)); started = true; } else ctx.lineTo(X(i), Y(v));
        });
        ctx.stroke();
      });
      if (opts.labels) {
        ctx.fillStyle = "#64748b";
        ctx.fillText(opts.labels[0] || "", padL, s.h - 6);
        var t = opts.labels[1] || "";
        ctx.fillText(t, s.w - padR - ctx.measureText(t).width, s.h - 6);
      }
    });
  }
  function legend(items) {
    return '<div class="legend">' + items.map(function (i) {
      return '<span><i style="background:' + i[1] + '"></i>' + esc(i[0]) + "</span>";
    }).join("") + "</div>";
  }

  /* ---- 分數互動說明（點按展開，button + aria-expanded） ---- */
  var explainSeq = 0;
  function explainItem(info, currentText) {
    var id = "explain-" + (++explainSeq);
    return '<div class="explain"><button type="button" class="explain-btn" aria-expanded="false" ' +
      'aria-controls="' + id + '">' + esc(info.key) + "：" + esc(currentText) +
      ' <span class="explain-hint">說明 ▾</span></button>' +
      '<div class="explain-body" id="' + id + '" hidden>' +
      "<p>" + esc(info.what) + "</p><p><b>配分：</b>" +
      (info.min < 0 ? info.min + "～0 分（扣分項）" : "滿分 " + info.max + " 分") + "</p><ul>" +
      info.rules.map(function (r) { return "<li>" + esc(r) + "</li>"; }).join("") + "</ul></div></div>";
  }
  function bindExplain(root) {
    Array.prototype.forEach.call(root.querySelectorAll(".explain-btn"), function (b) {
      b.addEventListener("click", function () {
        var body = document.getElementById(b.getAttribute("aria-controls"));
        var open = b.getAttribute("aria-expanded") === "true";
        b.setAttribute("aria-expanded", String(!open));
        if (body) body.hidden = open;
        var hint = b.querySelector(".explain-hint");
        if (hint) hint.textContent = open ? "說明 ▾" : "收合 ▴";
      });
    });
  }
  function bandExplain(currentScore) {
    return '<div class="explain"><button type="button" class="explain-btn" aria-expanded="false" ' +
      'aria-controls="explain-bands">總分怎麼判讀（0–100 分） <span class="explain-hint">說明 ▾</span></button>' +
      '<div class="explain-body" id="explain-bands" hidden><ul>' +
      SCORE_BANDS.map(function (b, i) {
        var range = i === 0 ? b.min + " 分以上" : b.min + "–" + (SCORE_BANDS[i - 1].min - 1) + " 分";
        return "<li><b>" + range + "・" + esc(b.label) + "</b>：" + esc(b.desc) + "</li>";
      }).join("") + "</ul><p>目前 " + currentScore + " 分，落在「" +
      esc(scoreBandOf(currentScore).label) + "」區間。分數是規則模型彙總，不是漲跌保證。</p></div></div>";
  }

  /* ---- 總覽 ---- */
  function renderOverview(body) {
    var st = panelState(["price"]);
    if (st) { body.innerHTML = st; return; }
    var rows = priceRows();
    if (!rows.length) { body.innerHTML = '<p class="empty">無資料：FinMind 查無此代號價格（可能為興櫃／已下市／代號錯誤）。</p>'; return; }
    var last = rows[rows.length - 1], prev = rows[rows.length - 2];
    var chg = isFinite(last.spread) ? last.spread : (prev ? last.close - prev.close : null);
    var pct = chg != null && last.close - chg ? chg / (last.close - chg) * 100 : null;
    var closes = rows.map(function (r) { return r.close; });
    var entry = computeScore(rows);
    // 五面向輸入
    var perRows = (analysis.data.per || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var perLast = perRows[perRows.length - 1];
    var inst = analysis.data.inst ? institutionalSummary(analysis.data.inst) : null;
    var inst20 = inst ? inst.days.slice(-20) : [];
    var vol20 = rows.slice(-20).reduce(function (a, r) { return a + r.volume; }, 0);
    var instRatio = inst20.length && vol20
      ? inst20.reduce(function (a, d) { return a + d.total; }, 0) / vol20 : null;
    var rev = analysis.data.revenue ? revenueSeries(analysis.data.revenue, 13) : [];
    var eps = analysis.data.fin ? epsSeries(analysis.data.fin, 8) : [];
    var upVol = 0, totVol = 0;
    rows.slice(-20).forEach(function (r, i, a) {
      var p = i ? a[i - 1] : rows[rows.length - 21];
      if (!p) return;
      totVol += r.volume; if (r.close > p.close) upVol += r.volume;
    });
    var vy = valuationYield(rows, perLast, analysis.data.dividend);
    var five = fiveFactorScore({
      entryScore: entry ? entry.score : null,
      perPercentile: perLast && Number(perLast.PER) > 0
        ? percentileRank(perRows.map(function (r) { return Number(r.PER) > 0 ? Number(r.PER) : null; }), Number(perLast.PER)) : null,
      yieldPercentile: perLast ? percentileRank(perRows.map(function (r) { return Number(r.dividend_yield); }), Number(perLast.dividend_yield))
        : trailingYieldPercentile(rows, cashDivsFrom(analysis.data.dividend), 240),
      instNetRatio: instRatio,
      revenueYoY: rev.length ? rev[rev.length - 1].yoy : null,
      epsYoY: eps.length ? eps[eps.length - 1].yoy : null,
      upVolumeShare: totVol ? upVol / totVol : null
    });
    // 含息報酬
    var cashDivs = (analysis.data.dividend || []).map(function (r) {
      return { exDate: r.CashExDividendTradingDate,
        amount: Number(r.CashEarningsDistribution || 0) + Number(r.CashStatutorySurplus || 0) };
    }).filter(function (d) { return d.exDate && d.amount > 0; });
    var hasDiv = !!analysis.data.dividend;
    function retHtml(label, back) {
      var s = rows[rows.length - 1 - back];
      if (!s) return "<span>" + label + " 無資料</span>";
      var r = dividendAdjustedReturn(s.close, last.close, s.date, last.date, hasDiv ? cashDivs : []);
      var cls = r.ret >= 0 ? "up" : "down";
      return "<span>" + label + ' <b class="' + cls + '">' + (r.ret >= 0 ? "+" : "") +
        (r.ret * 100).toFixed(1) + "%</b></span>";
    }
    var view = rows.slice(-120);
    var ma20 = smaSeries(closes, 20).slice(-120), ma60 = smaSeries(closes, 60).slice(-120);
    body.innerHTML =
      '<div class="bigprice"><span class="price">' + fmt(last.close) + "</span> " +
      (chg != null ? '<span class="' + (chg > 0 ? "up" : chg < 0 ? "down" : "flat") + '">' +
        (chg > 0 ? "+" : "") + fmt(chg) + (pct != null ? "（" + (pct > 0 ? "+" : "") + pct.toFixed(2) + "%）" : "") + "</span>" : "") +
      '<span class="meta">資料日期 ' + esc(last.date) + "・FinMind 盤後</span></div>" +
      '<h3>近 120 個交易日收盤與均線</h3><canvas class="chart" id="ovChart"></canvas>' +
      legend([["收盤", "#b8860b"], ["月線 MA20", "#2563eb"], ["季線 MA60", "#9333ea"]]) +
      '<div class="retrow">' + retHtml("近1月", 20) + retHtml("近3月", 60) +
      retHtml("近半年", 120) + retHtml("近1年", 240) + "</div>" +
      srcNote(hasDiv ? "報酬含現金股利（除息日落在期間內者加回，未含股票股利與分割）；起點為對應交易日收盤。"
        : "股利資料載入失敗或未載入，上列報酬為未含息價格報酬。") +
      '<h3>五面向評分（透明規則模型）</h3>' +
      '<div class="summary"><div class="box"><span>綜合（有資料面向平均）</span><b>' +
      (five.total == null ? "無資料" : five.total + " / 100") + "</b></div>" +
      Object.keys(five.factors).map(function (k) {
        var na = five.factors[k] == null && k === "基本面" && isEtf(analysis.code);
        return '<div class="box"><span>' + k + "</span><b>" +
          (five.factors[k] == null ? (na ? "不適用" : "無資料") : five.factors[k]) + "</b>" +
          (na ? "<span>ETF 無月營收／EPS</span>" : "") + "</div>";
      }).join("") + "</div>" +
      '<p class="note">點任一面向看它在看什麼、怎麼算：</p>' +
      FIVE_FACTOR_INFO.map(function (info) {
        var na2 = five.factors[info.key] == null && info.key === "基本面" && isEtf(analysis.code);
        return explainItem(info, five.factors[info.key] == null
          ? (na2 ? "不適用（ETF 無月營收／EPS）" : "無資料") : five.factors[info.key] + " / 100 分");
      }).join("") +
      srcNote("算法：五面向等權（各 20%）。技術面＝進場時機規則分數；估值面＝本益比近一年百分位（越低越高分，權重 0.7）＋殖利率百分位（0.3）" +
        (vy.basis === "trailing12m" ? "；本檔無本益比資料（ETF 來源未提供），估值面只計殖利率（" + yieldBasisText(vy) + "，百分位以近一年逐日同口徑計算）" : "") + "；" +
        "法人面＝50＋近20日三大法人淨買超股數÷近20日總成交量×1000（夾 0–100）；基本面＝最新月營收年增率與最新季 EPS 年增率換算後平均；" +
        "籌碼面＝近20日上漲日成交量占比×100。缺資料的面向顯示「無資料」（ETF 基本面標「不適用」），綜合分改以有資料面向平均（本次 " +
        five.available + "/5 面向有資料）。此為規則模型，非買賣建議。") +
      (entry ? '<p>進場時機分數 <b>' + entry.score + " 分・" + entry.verdict + "</b>（" +
        esc(entry.date) + "），詳見「AI研判」分頁。</p>" : "<p>進場時機分數：無資料（歷史不足 65 個交易日）。</p>");
    bindExplain(body);
    drawLineChart($("ovChart"), [
      { data: view.map(function (r) { return r.close; }), color: "#b8860b", width: 2 },
      { data: ma20, color: "#2563eb" }, { data: ma60, color: "#9333ea" }
    ], { labels: [view[0].date, last.date] });
  }

  /* ---- K線工作台 ---- */
  var klineSub = "rsi";
  function renderKline(body) {
    var st = panelState(["price"]);
    if (st) { body.innerHTML = st; return; }
    var rows = priceRows().slice(-180);
    if (rows.length < 20) { body.innerHTML = '<p class="empty">無資料：歷史不足，無法繪製 K 線。</p>'; return; }
    body.innerHTML =
      "<h3>日 K 線（近 " + rows.length + " 個交易日）＋成交量</h3>" +
      '<canvas class="chart" id="kChart"></canvas>' +
      legend([["MA5", "#2563eb"], ["MA10", "#f59e0b"], ["MA20", "#9333ea"], ["MA60", "#64748b"]]) +
      '<div class="row gap wrap" style="margin:10px 0">' +
      [["rsi", "RSI"], ["kd", "KD"], ["macd", "MACD"]].map(function (s) {
        return '<button type="button" class="btn small' + (klineSub === s[0] ? " primary" : "") +
          '" data-ksub="' + s[0] + '">' + s[1] + "</button>";
      }).join("") + "</div>" +
      '<canvas class="chart" id="kSub"></canvas><div id="kSubLegend"></div>' +
      srcNote("資料：FinMind TaiwanStockPrice，最新 " + esc(rows[rows.length - 1].date) +
        "。紅漲綠跌（台股慣例）；RSI 為 Wilder 平滑 14 日，KD 為 (9,3,3)，MACD 為 (12,26,9)。");
    Array.prototype.forEach.call(body.querySelectorAll("[data-ksub]"), function (b) {
      b.addEventListener("click", function () { klineSub = b.getAttribute("data-ksub"); renderAnalysisBody(); });
    });
    var all = priceRows(), closes = all.map(function (r) { return r.close; });
    var off = all.length - rows.length;
    var mas = [5, 10, 20, 60].map(function (n) { return smaSeries(closes, n).slice(off); });
    var cv = $("kChart");
    redrawFns.push(function () {
      if (!document.body.contains(cv)) return;
      var s = setupCanvas(cv, 300), ctx = s.ctx;
      var padL = 8, padR = 52, priceH = 210, volTop = 228, volH = 52;
      var hi = Math.max.apply(null, rows.map(function (r) { return r.max; }));
      var lo = Math.min.apply(null, rows.map(function (r) { return r.min; }));
      var vmax = Math.max.apply(null, rows.map(function (r) { return r.volume; })) || 1;
      var step = (s.w - padL - padR) / rows.length, bw = Math.max(1, step * 0.65);
      var Y = function (v) { return 8 + priceH * (1 - (v - lo) / (hi - lo || 1)); };
      ctx.fillStyle = "#64748b"; ctx.font = "11px sans-serif";
      ctx.fillText(fmt(hi, 1), s.w - padR + 4, Y(hi) + 3);
      ctx.fillText(fmt(lo, 1), s.w - padR + 4, Y(lo) + 3);
      rows.forEach(function (r, i) {
        var x = padL + step * i + step / 2;
        var up = r.close >= r.open, col = up ? "#c62828" : "#1b7a43";
        ctx.strokeStyle = col; ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(x, Y(r.max)); ctx.lineTo(x, Y(r.min)); ctx.stroke();
        var y1 = Y(Math.max(r.open, r.close)), y2 = Y(Math.min(r.open, r.close));
        ctx.fillRect(x - bw / 2, y1, bw, Math.max(1, y2 - y1));
        ctx.globalAlpha = 0.55;
        ctx.fillRect(x - bw / 2, volTop + volH * (1 - r.volume / vmax), bw, volH * r.volume / vmax);
        ctx.globalAlpha = 1;
      });
      ["#2563eb", "#f59e0b", "#9333ea", "#64748b"].forEach(function (col, mi) {
        ctx.strokeStyle = col; ctx.lineWidth = 1.3; ctx.beginPath();
        var started = false;
        mas[mi].forEach(function (v, i) {
          if (v == null) { started = false; return; }
          var x = padL + step * i + step / 2;
          if (!started) { ctx.moveTo(x, Y(v)); started = true; } else ctx.lineTo(x, Y(v));
        });
        ctx.stroke();
      });
      ctx.fillStyle = "#64748b";
      ctx.fillText(rows[0].date, padL, 296);
      var t = rows[rows.length - 1].date;
      ctx.fillText(t, s.w - padR - ctx.measureText(t).width, 296);
    });
    var sub = $("kSub"), leg = $("kSubLegend");
    if (klineSub === "rsi") {
      var rsi = rsiSeries(closes).slice(off);
      leg.innerHTML = legend([["RSI14", "#0e6ba8"]]) +
        '<p class="note">最新 RSI ' + (rsi[rsi.length - 1] == null ? "無資料" : rsi[rsi.length - 1].toFixed(1)) + "</p>";
      drawLineChart(sub, [{ data: rsi, color: "#0e6ba8" }], { height: 140, min: 0, max: 100, digits: 0 });
    } else if (klineSub === "kd") {
      var kd = kdSeries(all);
      var K = kd.K.slice(off), D = kd.D.slice(off);
      leg.innerHTML = legend([["K", "#2563eb"], ["D", "#f59e0b"]]) +
        '<p class="note">最新 K ' + K[K.length - 1].toFixed(1) + "／D " + D[D.length - 1].toFixed(1) + "</p>";
      drawLineChart(sub, [{ data: K, color: "#2563eb" }, { data: D, color: "#f59e0b" }],
        { height: 140, min: 0, max: 100, digits: 0 });
    } else {
      var m = macdSeries(closes);
      leg.innerHTML = legend([["DIF", "#2563eb"], ["DEA", "#f59e0b"]]);
      drawLineChart(sub, [
        { data: m.dif.slice(off), color: "#2563eb" },
        { data: m.dea.slice(off), color: "#f59e0b" }
      ], { height: 140, zeroLine: true, digits: 1 });
    }
  }

  /* ---- 法人動向 ---- */
  function lots(shares) {
    var v = Math.round(shares / 1000);
    return '<span class="' + (v > 0 ? "up" : v < 0 ? "down" : "flat") + '">' +
      (v > 0 ? "+" : "") + fmt(v, 0) + "</span>";
  }
  function streakText(n) {
    return n > 0 ? "連買 " + n + " 日" : n < 0 ? "連賣 " + (-n) + " 日" : "—";
  }
  function renderInst(body) {
    var st = panelState(["inst"]);
    if (st) { body.innerHTML = st; return; }
    var sum = institutionalSummary(analysis.data.inst);
    var days = sum.days.slice(-20);
    if (!days.length) { body.innerHTML = '<p class="empty">無資料：FinMind 查無法人買賣超（新上市或來源未收錄）。</p>'; return; }
    var tot = function (k) { return days.reduce(function (a, d) { return a + d[k]; }, 0); };
    body.innerHTML =
      "<h3>三大法人買賣超（近 " + days.length + " 個交易日，單位：張）</h3>" +
      '<div class="summary">' +
      [["外資", "foreign"], ["投信", "trust"], ["自營商", "dealer"], ["合計", "total"]].map(function (x) {
        return '<div class="box"><span>' + x[0] + "・" + streakText(sum.streaks[x[1]]) +
          "</span><b>" + lots(tot(x[1])) + " 張</b></div>";
      }).join("") + "</div>" +
      '<div class="tablewrap"><table class="tbl"><thead><tr><th>日期</th><th>外資</th><th>投信</th><th>自營商</th><th>合計</th></tr></thead><tbody>' +
      days.slice().reverse().map(function (d) {
        return "<tr><td>" + esc(d.date) + "</td><td>" + lots(d.foreign) + "</td><td>" +
          lots(d.trust) + "</td><td>" + lots(d.dealer) + "</td><td>" + lots(d.total) + "</td></tr>";
      }).join("") + "</tbody></table></div>" +
      srcNote("來源：FinMind TaiwanStockInstitutionalInvestorsBuySell（原始單位為股，已除以 1,000 換算為張並四捨五入）。" +
        "外資含外資自營商，自營商含自行買賣與避險。最新資料日 " + esc(days[days.length - 1].date) + "。");
  }

  /* ---- 基本面 ---- */
  function renderFund(body) {
    var st = panelState(["revenue", "fin"]);
    if (st) { body.innerHTML = st; return; }
    var rev = analysis.data.revenue ? revenueSeries(analysis.data.revenue, 13) : [];
    var eps = analysis.data.fin ? epsSeries(analysis.data.fin, 8) : [];
    var html = "";
    if (analysis.errors.revenue) html += '<p class="note">月營收載入失敗：' + esc(analysis.errors.revenue) +
      ' <button class="btn small" data-retry="revenue">重試</button></p>';
    if (rev.length) {
      html += "<h3>月營收（近 " + rev.length + " 個月）</h3>" +
        '<canvas class="chart" id="revChart"></canvas>' +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>年月</th><th>營收（億元）</th><th>年增率</th></tr></thead><tbody>' +
        rev.slice().reverse().map(function (r) {
          return "<tr><td>" + r.year + "/" + r.month + "</td><td>" + fmt(r.revenue / 1e8, 1) + "</td><td>" +
            (r.yoy == null ? "無資料" : '<span class="' + (r.yoy >= 0 ? "up" : "down") + '">' +
              (r.yoy >= 0 ? "+" : "") + r.yoy.toFixed(1) + "%</span>") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    } else if (!analysis.errors.revenue)
      html += isEtf(analysis.code)
        ? '<p class="empty">月營收：不適用（ETF 無月營收，FinMind 該資料集對 ETF 回 0 列）。</p>'
        : '<p class="empty">月營收：無資料（FinMind 未收錄）。</p>';
    if (analysis.errors.fin) html += '<p class="note">財報載入失敗：' + esc(analysis.errors.fin) +
      ' <button class="btn small" data-retry="fin">重試</button></p>';
    if (eps.length) {
      html += "<h3>EPS 基本每股盈餘（近 " + eps.length + " 季，元）</h3>" +
        '<canvas class="chart" id="epsChart"></canvas>' +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>季末日期</th><th>EPS</th><th>年增率</th></tr></thead><tbody>' +
        eps.slice().reverse().map(function (r) {
          return "<tr><td>" + esc(r.date) + "</td><td>" + fmt(r.eps, 2) + "</td><td>" +
            (r.yoy == null ? "無資料" : '<span class="' + (r.yoy >= 0 ? "up" : "down") + '">' +
              (r.yoy >= 0 ? "+" : "") + r.yoy.toFixed(1) + "%</span>") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    } else if (!analysis.errors.fin)
      html += isEtf(analysis.code)
        ? '<p class="empty">EPS：不適用（ETF 無單一公司 EPS，FinMind 財報資料集對 ETF 回 0 列）。</p>'
        : '<p class="empty">EPS：無資料（FinMind 未收錄）。</p>';
    // ETF 改顯示配息紀錄（基本面替代資訊）
    if (isEtf(analysis.code) && analysis.data.dividend) {
      var divs = cashDivsFrom(analysis.data.dividend).slice()
        .sort(function (a, b) { return a.exDate < b.exDate ? 1 : -1; });
      var prow = priceRows(), plast = prow[prow.length - 1];
      var vyF = plast ? valuationYield(prow, null, analysis.data.dividend) : null;
      html += "<h3>現金配息紀錄（近 " + divs.length + " 次）</h3>";
      if (vyF && vyF.yieldPct != null)
        html += '<p>近12個月殖利率 <b>' + vyF.yieldPct.toFixed(2) + "%</b>（" + yieldBasisText(vyF) + "）。</p>";
      else if (!divs.length)
        html += '<p class="empty">近12個月無現金配息紀錄（殖利率 0%，或新上市尚未配息）。</p>';
      if (divs.length)
        html += '<div class="tablewrap"><table class="tbl"><thead><tr><th>除息日</th><th>每股配息（元）</th></tr></thead><tbody>' +
          divs.slice(0, 12).map(function (d) {
            return "<tr><td>" + esc(d.exDate) + "</td><td>" + fmt(d.amount, 2) + "</td></tr>";
          }).join("") + "</tbody></table></div>";
    }
    html += srcNote("來源：FinMind TaiwanStockMonthRevenue／TaiwanStockFinancialStatements（EPS 為基本每股盈餘）。年增率與去年同期比較，缺去年資料時顯示無資料。");
    body.innerHTML = html;
    if (rev.length) drawLineChart($("revChart"),
      [{ data: rev.map(function (r) { return r.revenue / 1e8; }), color: "#0e6ba8", width: 2 }],
      { height: 160, labels: [rev[0].year + "/" + rev[0].month, rev[rev.length - 1].year + "/" + rev[rev.length - 1].month] });
    if (eps.length) drawLineChart($("epsChart"),
      [{ data: eps.map(function (r) { return r.eps; }), color: "#9333ea", width: 2 }],
      { height: 160, zeroLine: true, labels: [eps[0].date, eps[eps.length - 1].date] });
  }

  /* ---- 財報估值 ---- */
  function renderValue(body) {
    var st = panelState(["per", "price", "dividend"]);
    if (st) { body.innerHTML = st; return; }
    var perRows = (analysis.data.per || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var last = perRows[perRows.length - 1];
    var rows = priceRows(), yr = rows.slice(-240);
    var plast = rows[rows.length - 1];
    var vy = valuationYield(rows, last, analysis.data.dividend);
    var pricePos = null, rangeTxt = "";
    if (yr.length > 20) {
      var hi = Math.max.apply(null, yr.map(function (r) { return r.close; }));
      var lo = Math.min.apply(null, yr.map(function (r) { return r.close; }));
      pricePos = hi > lo ? (yr[yr.length - 1].close - lo) / (hi - lo) * 100 : null;
      rangeTxt = fmt(lo) + " – " + fmt(hi);
    }
    var etf = isEtf(analysis.code);
    if (!last) {
      // ETF（或個股缺 PER）：PER/PBR 標不適用原因，殖利率以近12個月配息自算
      var yPct = trailingYieldPercentile(rows, cashDivsFrom(analysis.data.dividend), 240);
      var judge2 = vy.yieldPct == null ? "無配息資料，無法判讀殖利率"
        : "近12個月殖利率 " + vy.yieldPct.toFixed(2) + "%" +
          (yPct != null ? "，位在自己近一年逐日同口徑殖利率的 " + yPct.toFixed(0) + " 百分位" : "") +
          (pricePos != null ? "；股價位在近一年區間 " + pricePos.toFixed(0) + "% 處" : "");
      body.innerHTML =
        "<h3>估值指標" + (plast ? "（股價 " + esc(plast.date) + "）" : "") + "</h3>" +
        '<div class="summary">' +
        '<div class="box"><span>本益比 PER</span><b>不適用</b><span>' +
          (etf ? "ETF 無單一公司本益比，FinMind TaiwanStockPER 對 ETF 回 0 列" : "FinMind 查無本益比資料") + "</span></div>" +
        '<div class="box"><span>股價淨值比 PBR</span><b>不適用</b><span>' +
          (etf ? "ETF 淨值／折溢價 FinMind 免費版無資料集，不以推測值冒充" : "FinMind 查無股價淨值比資料") + "</span></div>" +
        '<div class="box"><span>殖利率（近12個月）</span><b>' +
          (vy.yieldPct == null ? "無配息紀錄" : vy.yieldPct.toFixed(2) + "%") + "</b><span>" +
          esc(yieldBasisText(vy) || "近12個月無現金配息") + "</span></div>" +
        (yPct != null ? '<div class="box"><span>殖利率近一年百分位</span><b>' + yPct.toFixed(0) + "%</b></div>" : "") +
        (pricePos != null ? '<div class="box"><span>股價近一年區間位置</span><b>' + pricePos.toFixed(0) +
          "%</b><span>區間 " + rangeTxt + "</span></div>" : "") +
        "</div>" +
        (vy.ty && vy.ty.divs.length
          ? '<div class="tablewrap"><table class="tbl"><thead><tr><th>除息日</th><th>每股配息（元）</th></tr></thead><tbody>' +
            vy.ty.divs.slice().reverse().map(function (d) {
              return "<tr><td>" + esc(d.exDate) + "</td><td>" + fmt(d.amount, 2) + "</td></tr>";
            }).join("") + "</tbody></table></div>"
          : "") +
        "<p><b>規則判讀：</b>" + esc(judge2) + "。</p>" +
        srcNote("來源：FinMind TaiwanStockDividend（現金配息）與 TaiwanStockPrice（收盤價）。" +
          "殖利率口徑：除息日在近12個月內的現金配息合計÷最新收盤價，未年化、非未來配息保證；" +
          "配息歷史未滿一年者已標明。判讀僅依百分位規則，非買賣建議。");
      return;
    }
    var pers = perRows.map(function (r) { return Number(r.PER) > 0 ? Number(r.PER) : null; });
    var perPct = Number(last.PER) > 0 ? percentileRank(pers, Number(last.PER)) : null;
    var judge = "無資料，無法判讀";
    if (perPct != null) {
      judge = perPct <= 25 ? "本益比位在近一年相對低檔" :
        perPct <= 50 ? "本益比位在近一年中低檔" :
        perPct <= 75 ? "本益比位在近一年中高檔" : "本益比位在近一年相對高檔";
      judge += "（百分位 " + perPct.toFixed(0) + "%，即近一年有 " + perPct.toFixed(0) +
        "% 的交易日本益比低於目前）";
      if (pricePos != null) judge += "；股價位在近一年區間 " + pricePos.toFixed(0) + "% 處";
    }
    body.innerHTML =
      "<h3>估值指標（" + esc(last.date) + "，FinMind）</h3>" +
      '<div class="summary">' +
      '<div class="box"><span>本益比 PER</span><b>' + (Number(last.PER) > 0 ? fmt(Number(last.PER), 2) : "無資料（來源未提供）") + "</b></div>" +
      '<div class="box"><span>股價淨值比 PBR</span><b>' + (Number(last.PBR) > 0 ? fmt(Number(last.PBR), 2) : "無資料（來源未提供）") + "</b></div>" +
      '<div class="box"><span>殖利率</span><b>' + fmt(Number(last.dividend_yield), 2) + "%</b></div>" +
      '<div class="box"><span>PER 近一年百分位</span><b>' + (perPct == null ? "無資料" : perPct.toFixed(0) + "%") + "</b></div>" +
      (pricePos != null ? '<div class="box"><span>股價近一年區間位置</span><b>' + pricePos.toFixed(0) +
        "%</b><span>區間 " + rangeTxt + "</span></div>" : "") +
      "</div>" +
      '<canvas class="chart" id="perChart"></canvas>' + legend([["本益比", "#0e6ba8"]]) +
      "<p><b>規則判讀：</b>" + esc(judge) + "。</p>" +
      srcNote("來源：FinMind TaiwanStockPER（本益比／股價淨值比／殖利率，可能較股價晚一至數日，以上標示其資料日期）。" +
        "判讀僅依百分位規則，不考慮成長性與同業比較，非買賣建議。");
    drawLineChart($("perChart"), [{ data: pers, color: "#0e6ba8" }],
      { height: 160, labels: [perRows[0].date, last.date] });
  }

  /* ---- v0.4.0 產業星鏈／產業比較／主力動能／籌碼風險 ---- */
  function peerCandidates() {
    // 回傳 {kind:'stock'|'etf', label, codes:[同產業/同類型代號], basis}
    var code = analysis.code, sec = securities[code];
    if (isEtf(code)) {
      var t = etfType(sec ? sec.name : nameOf(code), code);
      return { kind: "etf", label: t.type, basis: t.basis, codes: sameTypeEtfs(securities, code) };
    }
    return { kind: "stock", label: sec ? sec.industry : "", basis: "FinMind TaiwanStockInfo industry_category",
      codes: industryPeers(securities, code) };
  }
  function prioritizedPeers(codes, limit) {
    var watch = {};
    state.groups.forEach(function (g) { g.items.forEach(function (c) { watch[c] = 1; }); });
    state.portfolio.forEach(function (p) { watch[p.code] = 1; });
    var first = codes.filter(function (c) { return watch[c]; });
    var rest = codes.filter(function (c) { return !watch[c]; });
    return first.concat(rest).slice(0, limit);
  }
  function fetchPeers(codes, withValuation) {
    if (analysis.peerFetch && analysis.peerFetch.running) return;
    var code = analysis.code;
    var todo = peerTodoList(codes, analysis.peers, withValuation);
    analysis.peerFetch = { running: true, done: 0, total: todo.length, cancel: false };
    renderAnalysisBody();
    var chain = Promise.resolve();
    todo.forEach(function (c) {
      chain = chain.then(function () {
        if (analysis.code !== code || analysis.peerFetch.cancel) return;
        var entry = analysis.peers[c] || {};
        return fetchDataset("TaiwanStockPrice", c, daysAgo(45)).then(function (rows) {
          var r = rowsFromPrice(rows), last = r[r.length - 1];
          if (last) {
            entry.close = last.close; entry.date = last.date;
            entry.volumeLots = Math.round(last.volume / 1000);
            entry.changePct = last.spread != null && last.close - last.spread > 0
              ? last.spread / (last.close - last.spread) * 100 : null;
          }
        }).catch(function (e) { entry.error = e.message; })
        .then(function () {
          if (!withValuation || analysis.peerFetch.cancel) return;
          if (isEtf(c)) {
            // ETF：PER 資料集回 0 列，殖利率以近12個月配息÷收盤自算
            entry.per = null;
            return fetchDataset("TaiwanStockDividend", c, daysAgo(900)).then(function (rows) {
              var vy = entry.close != null
                ? trailingYield(cashDivsFrom(rows), entry.close, entry.date || todayStr(), null) : null;
              entry.yieldPct = vy ? vy.yieldPct : null;
              entry.yieldBasis = "trailing12m";
              entry.perDate = entry.date || null;
            }).catch(function () { entry.yieldPct = null; entry.yieldBasis = "trailing12m"; });
          }
          return fetchDataset("TaiwanStockPER", c, daysAgo(60)).then(function (rows) {
            var r = rows.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
            var last = r[r.length - 1];
            entry.per = last && Number(last.PER) > 0 ? Number(last.PER) : null;
            entry.yieldPct = last ? Number(last.dividend_yield) : null;
            entry.yieldBasis = "per";
            entry.perDate = last ? last.date : null;
          }).catch(function () { entry.per = null; entry.yieldPct = null; entry.yieldBasis = "per"; });
        }).then(function () {
          if (!withValuation || isEtf(c) || analysis.peerFetch.cancel) return;
          return fetchDataset("TaiwanStockMonthRevenue", c, daysAgo(800)).then(function (rows) {
            var rev = revenueSeries(rows, 13);
            entry.revYoy = rev.length ? rev[rev.length - 1].yoy : null;
          }).catch(function () { entry.revYoy = null; });
        }).then(function () {
          analysis.peers[c] = entry;
          analysis.peerFetch.done++;
          var el = $("peerProgress");
          if (el) el.textContent = "抓取中 " + analysis.peerFetch.done + "/" + analysis.peerFetch.total +
            " 檔（逐檔請求 FinMind，免費額度有限）…";
        });
      });
    });
    chain.then(function () {
      savePeerCache();
      if (analysis.code !== code) return;
      analysis.peerFetch.running = false;
      renderAnalysisBody();
    });
  }
  function peerFetchControls(codes, limit, withValuation, label) {
    var pf = analysis.peerFetch;
    if (pf && pf.running)
      return '<p class="note" id="peerProgress">自動抓取中 ' + pf.done + "/" + pf.total +
        " 檔（逐檔請求 FinMind，免費額度有限）…</p>" +
        '<div class="actions"><button class="btn small" id="peerCancel">取消抓取</button></div>';
    var sample = prioritizedPeers(codes, limit);
    var errs = sample.filter(function (c) { return analysis.peers[c] && analysis.peers[c].error; });
    var todo = peerTodoList(sample, analysis.peers, withValuation);
    var html = "";
    if (errs.length)
      html += '<p class="warn">有 ' + errs.length + " 檔抓取失敗：" +
        esc(analysis.peers[errs[0]].error) + "。可按下方按鈕重試失敗的檔。</p>";
    if (!todo.length && sample.length)
      html += '<p class="note">同類行情已抓取（今日快取重用，不重複請求）。</p>';
    html += '<div class="actions"><button class="btn small" id="peerFetch">' + esc(label) +
      "（開啟本頁自動抓取；最多 " + limit + " 檔，優先自選／持股內的同類，其餘依代號排序；每檔 " +
      (withValuation ? "2–3" : "1") + " 個 FinMind 請求）</button></div>";
    return html;
  }
  function maybeAutoFetchPeers(sub, codes, limit, withValuation) {
    var sample = prioritizedPeers(codes, limit);
    var todo = peerTodoList(sample, analysis.peers, withValuation);
    if (!shouldAutoFetchPeers({ running: !!(analysis.peerFetch && analysis.peerFetch.running),
        attempted: !!analysis.peerAuto[sub], todoCount: todo.length })) return;
    analysis.peerAuto[sub] = true;
    var code = analysis.code;
    setTimeout(function () {
      if (analysis.code === code && analysis.sub === sub) fetchPeers(sample, withValuation);
    }, 0);
  }
  function bindPeerControls(codes, limit, withValuation) {
    var b = $("peerFetch"), c = $("peerCancel");
    if (b) b.addEventListener("click", function () {
      fetchPeers(prioritizedPeers(codes, limit), withValuation);
    });
    if (c) c.addEventListener("click", function () {
      if (analysis.peerFetch) analysis.peerFetch.cancel = true;
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-peer]"), function (row) {
      row.addEventListener("click", function () { openAnalysis(row.getAttribute("data-peer")); });
    });
  }
  function peerTable(codes) {
    var fetched = codes.filter(function (c) { return analysis.peers[c] && analysis.peers[c].close != null; });
    if (!fetched.length) return "";
    var rows = fetched.map(function (c) { return { code: c, p: analysis.peers[c] }; })
      .sort(function (a, b) { return (b.p.changePct || -999) - (a.p.changePct || -999); });
    return '<div class="tablewrap"><table class="tbl"><thead><tr><th>排名</th><th>股票</th>' +
      "<th>收盤</th><th>漲跌幅</th><th>成交量（張）</th><th>資料日</th></tr></thead><tbody>" +
      rows.map(function (r, i) {
        return '<tr data-peer="' + esc(r.code) + '" style="cursor:pointer"><td>' + (i + 1) + "</td><td>" +
          esc(r.code) + " " + esc(nameOf(r.code)) + "</td><td>" + fmt(r.p.close) + "</td><td>" +
          (r.p.changePct == null ? "無資料" : '<span class="' + (r.p.changePct >= 0 ? "up" : "down") + '">' +
            (r.p.changePct >= 0 ? "+" : "") + r.p.changePct.toFixed(2) + "%</span>") +
          "</td><td>" + fmt(r.p.volumeLots, 0) + "</td><td>" + esc(r.p.date || "") + "</td></tr>";
      }).join("") + "</tbody></table></div>" +
      '<p class="note">已抓 ' + fetched.length + " 檔（點列可進該檔個股分析）；未抓的同類檔不列入排名，不代表全產業排名。</p>";
  }
  function renderChain(body) {
    var code = analysis.code, sec = securities[code], cand = peerCandidates();
    var html = "";
    if (cand.kind === "etf") {
      html += "<h3>產業星鏈（ETF）</h3>" +
        '<p class="note">ETF 成分股產業分布：FinMind 的 ETF 成分股資料集 TaiwanStockActiveETFHolding ' +
        "為付費會員限定（2026-12-18 實測免費版回 HTTP 400），一般 ETF 亦無免費成分股資料集，" +
        "因此無法顯示前十大成分股權重與產業分布，不以推測權重冒充。</p>" +
        "<p>改顯示同類型 ETF：本檔類型「<b>" + esc(cand.label) + "</b>」（分類依據：" + esc(cand.basis) +
        "，名稱推定、非官方分類），同類型共 " + cand.codes.length + " 檔。</p>";
    } else if (!cand.label) {
      body.innerHTML = '<p class="empty">無資料：名稱表查無本檔產業分類（' +
        (secFetchedDate ? "分類資料 " + esc(secFetchedDate) : "名稱表尚未載入") +
        "）。按右上「更新行情」重抓名稱表；抓取失敗時會沿用舊分類並標明日期，不會清空。</p>";
      return;
    } else {
      html += "<h3>產業星鏈：" + esc(cand.label) + "</h3>" +
        "<p>同產業共 " + cand.codes.length + " 檔（不含本檔）。清單（代號＋名稱，依代號排序，前 60 檔）：" +
        cand.codes.slice(0, 60).map(function (c) { return esc(c) + " " + esc(nameOf(c)); }).join("、") +
        (cand.codes.length > 60 ? "…等共 " + cand.codes.length + " 檔" : "") + "。</p>";
    }
    html += peerFetchControls(cand.codes, 30, false,
      cand.kind === "etf" ? "抓取同類型 ETF 行情比較漲跌" : "抓取同產業行情比較漲跌");
    html += peerTable(cand.codes);
    html += srcNote("產業分類來源：FinMind TaiwanStockInfo industry_category（細產業優先於「電子工業」等彙總類別）" +
      (secFetchedDate ? "，分類資料 " + esc(secFetchedDate) : "") +
      (secStaleNote ? "；" + esc(secStaleNote) : "") +
      "。行情逐檔抓 FinMind TaiwanStockPrice，受免費額度限制只抓上限內樣本並標明檔數。");
    body.innerHTML = html;
    bindPeerControls(cand.codes, 30, false);
    maybeAutoFetchPeers("chain", cand.codes, 30, false);
  }
  function selfMetrics() {
    var rows = priceRows(), last = rows[rows.length - 1];
    var perRows = (analysis.data.per || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var perLast = perRows[perRows.length - 1];
    var rev = analysis.data.revenue ? revenueSeries(analysis.data.revenue, 13) : [];
    var vy = valuationYield(rows, perLast, analysis.data.dividend);
    return {
      changePct: last && last.spread != null && last.close - last.spread > 0
        ? last.spread / (last.close - last.spread) * 100 : null,
      per: perLast && Number(perLast.PER) > 0 ? Number(perLast.PER) : null,
      yieldPct: vy.yieldPct, yieldBasis: vy.basis,
      revYoy: rev.length ? rev[rev.length - 1].yoy : null
    };
  }
  function renderIndCompare(body) {
    var cand = peerCandidates(), self = selfMetrics();
    var fetched = cand.codes.filter(function (c) { return analysis.peers[c]; });
    var med = {
      changePct: median(fetched.map(function (c) { return analysis.peers[c].changePct; })),
      per: median(fetched.map(function (c) { return analysis.peers[c].per; })),
      yieldPct: median(fetched.map(function (c) { return analysis.peers[c].yieldPct; })),
      revYoy: median(fetched.map(function (c) { return analysis.peers[c].revYoy; }))
    };
    function cell(v, suffix, digits) {
      return v == null || !isFinite(v) ? "無資料" : fmt(v, digits == null ? 2 : digits) + (suffix || "");
    }
    var title = cand.kind === "etf" ? "同類型 ETF 比較（" + cand.label + "）" : "產業比較（" + cand.label + "）";
    var html = "<h3>" + esc(title) + "</h3>";
    if (cand.kind === "etf")
      html += '<p class="note">ETF 無單一產業分類，改與同類型 ETF 比較（分類依據：' + esc(cand.basis) +
        "，名稱推定）。規模／淨值／折溢價 FinMind 免費版無資料集，規模欄標不適用；PER 對 ETF 不適用，殖利率以近12個月現金配息合計÷收盤價計算。</p>";
    html += peerFetchControls(cand.codes, 15, true, "抓取同類估值樣本（漲跌／PER／殖利率" +
      (cand.kind === "etf" ? "" : "／營收年增") + "）");
    html += '<div class="tablewrap"><table class="tbl"><thead><tr><th>指標</th><th>本檔</th>' +
      "<th>同類中位數（已抓樣本）</th></tr></thead><tbody>" +
      "<tr><td>漲跌幅</td><td>" + cell(self.changePct, "%") + "</td><td>" + cell(med.changePct, "%") + "</td></tr>" +
      (cand.kind === "etf"
        ? "<tr><td>本益比 PER</td><td>不適用（ETF 無單一公司本益比）</td><td>不適用</td></tr>"
        : "<tr><td>本益比 PER</td><td>" + cell(self.per) + "</td><td>" + cell(med.per) + "</td></tr>") +
      "<tr><td>殖利率" + (cand.kind === "etf" ? "（近12個月配息÷收盤）" : "") + "</td><td>" +
        cell(self.yieldPct, "%") + "</td><td>" + cell(med.yieldPct, "%") + "</td></tr>" +
      (cand.kind === "etf"
        ? "<tr><td>規模</td><td>不適用（免費版無規模／淨值資料集）</td><td>不適用</td></tr>"
        : "<tr><td>月營收年增率</td><td>" + cell(self.revYoy, "%", 1) + "</td><td>" + cell(med.revYoy, "%", 1) + "</td></tr>") +
      "</tbody></table></div>" +
      '<p class="note">中位數樣本：已抓 ' + fetched.length + " / 同類共 " + cand.codes.length +
      " 檔（上限 15 檔，優先自選／持股內同類、其餘依代號排序），是樣本中位數、不是全產業中位數；" +
      "個別指標缺資料者不計入該指標中位數。個股 PER／殖利率為 FinMind TaiwanStockPER；ETF 該資料集回 0 列，殖利率改以 TaiwanStockDividend 近12個月配息自算（未年化）。</p>" +
      srcNote("產業分類來源：FinMind TaiwanStockInfo" + (secFetchedDate ? "（" + esc(secFetchedDate) + "）" : "") +
        (secStaleNote ? "；" + esc(secStaleNote) : "") + "。");
    body.innerHTML = html;
    bindPeerControls(cand.codes, 15, true);
    maybeAutoFetchPeers("indcompare", cand.codes, 15, true);
  }
  function renderMomentum(body) {
    var st = panelState(["inst", "margin", "price"]);
    if (st) { body.innerHTML = st; return; }
    var inst = analysis.data.inst ? institutionalSummary(analysis.data.inst) : null;
    var inst20 = inst ? inst.days.slice(-20) : [];
    var instNet = inst20.length ? inst20.reduce(function (a, d) { return a + d.total; }, 0) / 1000 : null;
    var mg = analysis.data.margin ? marginSummary(analysis.data.margin) : null;
    var rows = priceRows();
    var priceChg20 = rows.length > 20
      ? (rows[rows.length - 1].close / rows[rows.length - 21].close - 1) * 100 : null;
    var judge = momentumJudge({
      instNet20Lots: instNet,
      instStreak: inst ? inst.streaks.total : 0,
      marginChange20Pct: mg ? mg.marginChange20Pct : null,
      priceChange20Pct: priceChg20
    });
    var html = "<h3>主力動能</h3>" +
      '<div class="summary">' +
      '<div class="box"><span>規則判讀</span><b>' + esc(judge.label) + "</b><span>計分 " +
      judge.score + "（" + judge.used + " 項規則）</span></div>" +
      '<div class="box"><span>法人近20日淨買超</span><b>' +
      (instNet == null ? "無資料" : fmt(Math.round(instNet), 0) + " 張") + "</b></div>" +
      '<div class="box"><span>融資餘額</span><b>' +
      (mg ? fmt(mg.marginBalanceLots, 0) + " 張" : "無資料") + "</b>" +
      (mg ? "<span>" + esc(mg.date) + "・使用率 " +
        (mg.marginUsagePct == null ? "無資料" : mg.marginUsagePct.toFixed(1) + "%") + "</span>" : "") + "</div>" +
      '<div class="box"><span>融券餘額</span><b>' +
      (mg ? fmt(mg.shortBalanceLots, 0) + " 張" : "無資料") + "</b></div></div>";
    if (analysis.errors.margin) html += '<p class="note">融資融券載入失敗：' + esc(analysis.errors.margin) +
      ' <button class="btn small" data-retry="margin">重試</button></p>';
    else if (!mg) html += '<p class="empty">融資融券：無資料（FinMind 未收錄或該檔無融資融券）。</p>';
    if (mg && mg.series.length > 1)
      html += '<canvas class="chart" id="marginChart"></canvas>' +
        legend([["融資餘額（張）", "#c2410c"], ["融券餘額（張）", "#0e6ba8"]]);
    html += "<p><b>判讀依據（透明規則，每項 +1／0／-1）：</b></p><ul>" +
      (judge.reasons.length ? judge.reasons.map(function (r) { return "<li>" + esc(r) + "</li>"; }).join("")
        : "<li>無資料，無法判讀</li>") + "</ul>" +
      srcNote("券商分點主力資料 FinMind TaiwanStockBrokerDailyConcentration 為付費會員限定" +
        "（2026-12-18 實測免費版回 HTTP 400），本頁以三大法人＋融資融券為代理並標明。" +
        "來源：FinMind 法人買賣超／TaiwanStockMarginPurchaseShortSale（單位：張）。判讀為規則模型，非買賣建議。");
    body.innerHTML = html;
    if (mg && mg.series.length > 1)
      drawLineChart($("marginChart"), [
        { data: mg.series.map(function (x) { return x.margin; }), color: "#c2410c" },
        { data: mg.series.map(function (x) { return x.short; }), color: "#0e6ba8" }
      ], { height: 170, digits: 0, labels: [mg.series[0].date, mg.date] });
  }
  function renderChip(body) {
    var st = panelState(["margin", "shareholding"]);
    if (st) { body.innerHTML = st; return; }
    var mg = analysis.data.margin ? marginSummary(analysis.data.margin) : null;
    var sh = analysis.data.shareholding ? shareholdingSummary(analysis.data.shareholding) : null;
    var items = chipRiskItems({
      marginUsagePct: mg ? mg.marginUsagePct : null,
      marginChange20Pct: mg ? mg.marginChange20Pct : null,
      shortMarginRatioPct: mg ? mg.shortMarginRatioPct : null,
      foreignRatioPct: sh ? sh.foreignRatioPct : null,
      foreignChange20Pp: sh ? sh.foreignChange20Pp : null
    });
    var html = "<h3>籌碼風險</h3>" +
      '<div class="summary">' +
      '<div class="box"><span>融資使用率</span><b>' +
      (mg && mg.marginUsagePct != null ? mg.marginUsagePct.toFixed(1) + "%" : "無資料") + "</b></div>" +
      '<div class="box"><span>券資比</span><b>' +
      (mg && mg.shortMarginRatioPct != null ? mg.shortMarginRatioPct.toFixed(1) + "%" : "無資料") + "</b></div>" +
      '<div class="box"><span>外資持股比率</span><b>' +
      (sh ? sh.foreignRatioPct.toFixed(2) + "%" : "無資料") + "</b>" +
      (sh ? "<span>" + esc(sh.date) + "・20日 " + (sh.foreignChange20Pp >= 0 ? "+" : "") +
        sh.foreignChange20Pp.toFixed(2) + " pp</span>" : "") + "</div></div>";
    if (analysis.errors.margin) html += '<p class="note">融資融券載入失敗：' + esc(analysis.errors.margin) +
      ' <button class="btn small" data-retry="margin">重試</button></p>';
    if (analysis.errors.shareholding) html += '<p class="note">外資持股載入失敗：' +
      esc(analysis.errors.shareholding) + ' <button class="btn small" data-retry="shareholding">重試</button></p>';
    if (sh && sh.series.length > 1)
      html += '<canvas class="chart" id="foreignChart"></canvas>' + legend([["外資持股比率 %", "#0e6ba8"]]);
    html += '<div class="tablewrap"><table class="tbl"><thead><tr><th>項目</th><th>等級</th><th>依據</th></tr></thead><tbody>' +
      items.map(function (i) {
        return "<tr><td>" + esc(i.name) + "</td><td>" + esc(i.level) + "</td><td>" + esc(i.detail) + "</td></tr>";
      }).join("") + "</tbody></table></div>" +
      srcNote("來源：FinMind TaiwanStockMarginPurchaseShortSale／TaiwanStockShareholding（外資持股比率）。" +
        "千張大戶股權分散與券商分點為 FinMind 付費資料，免費版查不到，逐項標無資料。等級為透明規則，非買賣建議。");
    body.innerHTML = html;
    if (sh && sh.series.length > 1)
      drawLineChart($("foreignChart"),
        [{ data: sh.series.map(function (x) { return x.ratio; }), color: "#0e6ba8" }],
        { height: 150, labels: [sh.series[0].date, sh.date] });
  }

  /* ---- AI研判 ---- */
  function renderAI(body) {
    var st = panelState(["price"]);
    if (st) { body.innerHTML = st; return; }
    var rows = priceRows();
    var entry = computeScore(rows);
    if (!entry) { body.innerHTML = '<p class="empty">無資料：歷史不足 65 個交易日，無法計算分數。</p>'; return; }
    var bt = backtestScore(rows);
    var partHtml = SCORE_PART_INFO.map(function (info) {
      var v = entry.parts[info.key];
      var cur = (v > 0 ? "+" : "") + v + " / " + (info.min < 0 ? "0" : info.max) + " 分";
      if (info.key === "月線乖離") cur += "（乖離 " + entry.bias.toFixed(1) + "%）";
      if (info.key === "RSI") cur += "（RSI " + entry.rsi.toFixed(1) + "）";
      return explainItem(info, cur);
    }).join("");
    var btHtml = "";
    if (!bt) btHtml = '<p class="empty">回測：無資料（歷史不足）。</p>';
    else {
      var beat = bt.hitRate != null && bt.hitRate > bt.controlHitRate;
      btHtml =
        "<h3>歷史回測（" + esc(bt.from) + " – " + esc(bt.to) + " 訊號日）</h3>" +
        '<div class="summary">' +
        '<div class="box"><span>偏多訊號（≥65分）次數</span><b>' + bt.signals + "</b></div>" +
        '<div class="box"><span>正確／錯誤（20日後上漲）</span><b>' + bt.correct + "／" + bt.wrong + "</b></div>" +
        '<div class="box"><span>訊號命中率</span><b>' + (bt.hitRate == null ? "無資料" : bt.hitRate.toFixed(1) + "%") + "</b></div>" +
        '<div class="box"><span>對照組：任一天買入命中率</span><b>' + bt.controlHitRate.toFixed(1) + "%</b></div>" +
        '<div class="box"><span>60日命中率（長期持有）</span><b>' +
        (bt.hitRate60 == null ? "無資料" : bt.hitRate60.toFixed(1) + "%") + "</b><span>已到期 " +
        bt.signals60 + " 次・未到期 " + bt.pending60 + " 次</span></div>" +
        '<div class="box"><span>對照組 60日命中率</span><b>' +
        (bt.controlHitRate60 == null ? "無資料" : bt.controlHitRate60.toFixed(1) + "%") + "</b></div>" +
        "</div>" +
        '<p class="' + (beat ? "" : "warn") + '">' + (bt.signals === 0
          ? "期間內沒有出現偏多訊號，無法評估命中率。"
          : beat ? "訊號命中率高於對照組 " + (bt.hitRate - bt.controlHitRate).toFixed(1) +
              " 個百分點；但過去表現不保證未來，樣本 " + bt.signals + " 次仍有限。"
            : "<b>注意：訊號命中率未優於「任一天買入」對照組</b>（" + bt.hitRate.toFixed(1) + "% vs " +
              bt.controlHitRate.toFixed(1) + "%），此分數在此期間沒有展現預測優勢，請勿單獨依賴。") + "</p>" +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>訊號後</th><th>平均報酬（未含息）</th></tr></thead><tbody>' +
        [["5 個交易日", bt.avg5], ["10 個交易日", bt.avg10], ["20 個交易日", bt.avg20],
         ["60 個交易日（約一季，長期持有）", bt.avg60],
         ["對照組 20 日（任一天）", bt.controlAvg20],
         ["對照組 60 日（任一天）", bt.controlAvg60]].map(function (x) {
          return "<tr><td>" + x[0] + "</td><td>" + (x[1] == null ? "無資料" :
            '<span class="' + (x[1] >= 0 ? "up" : "down") + '">' + (x[1] >= 0 ? "+" : "") +
            (x[1] * 100).toFixed(2) + "%</span>") + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        '<p class="note">60 日為約一季的長期持有口徑：只計已滿 60 個交易日的訊號（' + bt.signals60 +
        " 次，正確 " + bt.correct60 + "／錯誤 " + bt.wrong60 + "），未滿者 " + bt.pending60 +
        " 次標「尚未到期」，不算對也不算錯；對照組同口徑（已到期 " + bt.controlDays60 + " 天）。" +
        (bt.hitRate60 != null && bt.controlHitRate60 != null && bt.hitRate60 <= bt.controlHitRate60
          ? "<b>60 日命中率同樣未優於對照組</b>（" + bt.hitRate60.toFixed(1) + "% vs " +
            bt.controlHitRate60.toFixed(1) + "%），長期持有口徑也沒有展現預測優勢。" : "") + "</p>" +
        (bt.recent.length ? "<h3>最近訊號</h3><div class=\"tablewrap\"><table class=\"tbl\"><thead><tr><th>日期</th><th>分數</th><th>20日後報酬</th><th>60日後報酬</th><th>判定（20日）</th></tr></thead><tbody>" +
          bt.recent.map(function (x) {
            function rc(v) {
              return v == null ? "尚未到期" : '<span class="' + (v >= 0 ? "up" : "down") + '">' +
                (v >= 0 ? "+" : "") + (v * 100).toFixed(2) + "%</span>";
            }
            return "<tr><td>" + esc(x.date) + "</td><td>" + x.score + "</td><td>" + rc(x.r20) +
              "</td><td>" + rc(x.r60) + "</td><td>" +
              (x.r20 == null ? "尚未到期" : x.r20 > 0 ? "正確" : "錯誤") + "</td></tr>";
          }).join("") + "</tbody></table></div>" : "");
    }
    var predCtx = predAiContext(rows, entry);
    var lastRow = rows[rows.length - 1];
    var exportData = {
      code: analysis.code, name: nameOf(analysis.code),
      market: securities[analysis.code] ? securities[analysis.code].market : "",
      industry: securities[analysis.code] ? securities[analysis.code].industry : "",
      baseDate: entry.date, close: lastRow ? lastRow.close : null,
      entry: entry,
      factors: { rsPp: predCtx.rsPp, instNetRatio5: predCtx.instRatio5,
        overnightPct: predCtx.overnightPct, snapshotLabel: predCtx.snapshotLabel },
      pred: predCtx.pred, predBacktest: predCtx.bt, scoreBacktest: bt,
      sources: { priceDate: entry.date, instDate: predCtx.instDate,
        indexDate: predCtx.indexDate, snapshotLabel: predCtx.snapshotLabel }
    };
    body.innerHTML =
      "<h3>預測進場時機點（" + esc(entry.date) + "）</h3>" +
      '<div class="actions" style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0">' +
      '<button type="button" class="btn small" id="aiExportDownload">匯出研判（Markdown）</button>' +
      '<button type="button" class="btn small" id="aiExportCopy">複製研判</button>' +
      '<span class="note" id="aiExportStatus" role="status"></span></div>' +
      '<div id="aiExportFallback" hidden><p class="note">複製失敗，請選取下方文字手動複製：</p>' +
      '<textarea id="aiExportText" readonly rows="12" ' +
      'style="width:100%;box-sizing:border-box;font-family:monospace"></textarea></div>' +
      '<div class="bigprice"><span class="price">' + entry.score + ' 分</span><span class="score ' +
      (entry.score >= 65 ? "good" : entry.score < 45 ? "weak" : "") + '">' + entry.verdict + "</span></div>" +
      bandExplain(entry.score) +
      '<p class="note">點任一項目看它在看什麼、滿分多少、怎麼給分：</p>' + partHtml +
      srcNote("算法：均線趨勢 30／月線乖離 20／RSI 20／KD 15／量能 15／追高扣分（月線乖離 " +
        entry.bias.toFixed(1) + "%、RSI " + entry.rsi.toFixed(1) + "）。≥65 偏多、45–64 觀望、<45 偏弱。" +
        "回測每個交易日只用當日以前資料算分（無未來函數），正確定義為之後 20 個交易日報酬 > 0（未含息、未扣交易成本），" +
        "60 日同口徑代表約一季長期持有，未到期訊號不計入。" +
        "此為透明規則模型，非買賣建議、不保證獲利。") + predAiHtml(entry, predCtx) + btHtml;
    bindExplain(body);
    bindAiExport(body, exportData);
  }

  /* AI研判匯出（v0.5.7）：下載 .md 或複製 Markdown，內容與頁面同源（exportData）。
     每天數據會變，匯出檔含基準日與匯出時間，供存檔對照。 */
  function aiExportNow() {
    var d = new Date();
    function p2(n) { return (n < 10 ? "0" : "") + n; }
    var date = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());
    var time = p2(d.getHours()) + ":" + p2(d.getMinutes());
    return { stamp: date.replace(/-/g, "") + "-" + time.replace(":", ""),
      text: date + " " + time };
  }
  function bindAiExport(body, exportData) {
    function build() {
      var now = aiExportNow();
      var data = Object.assign({}, exportData, { exportedAt: now.text });
      return { markdown: buildAiExportMarkdown(data),
        filename: aiExportFilename(exportData.code, exportData.name, now.stamp) };
    }
    var dl = body.querySelector("#aiExportDownload");
    var cp = body.querySelector("#aiExportCopy");
    var status = body.querySelector("#aiExportStatus");
    if (dl) dl.addEventListener("click", function () {
      var out = build();
      download(out.filename, out.markdown, "text/markdown;charset=utf-8");
      if (status) status.textContent = "已匯出 " + out.filename;
    });
    if (cp) cp.addEventListener("click", function () {
      var out = build();
      function showFallback() {
        var box = body.querySelector("#aiExportFallback");
        var ta = body.querySelector("#aiExportText");
        if (box && ta) {
          box.hidden = false;
          ta.value = out.markdown;
          ta.focus(); ta.select();
        }
        if (status) status.textContent = "複製失敗，請選取下方文字手動複製。";
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(out.markdown).then(function () {
          if (status) status.textContent = "研判已複製到剪貼簿。";
        }, showFallback);
      } else showFallback();
    });
  }


  /* AI研判內單檔漲跌預測：法人用本頁資料，隔夜/指數用最近預測快照的市場因子。
     context 一次算好，頁面呈現與 Markdown 匯出共用同一份數字（不另算）。 */
  function predAiContext(rows, entry) {
    var snaps = loadPredSnapshots();
    var snap = snaps.length ? snaps[snaps.length - 1] : null;
    var market = snap && snap.market ? snap.market : null;
    var indexRows = market && market.indexCloses ? market.indexCloses : null;
    var rsPp = indexRows ? relativeStrengthPp(rows, indexRows, 20) : null;
    var instRatio5 = null, instDate = null;
    if (analysis.data.inst) {
      var sum = institutionalSummary(analysis.data.inst);
      var d5 = sum.days.slice(-5);
      var vol5 = rows.slice(-5).reduce(function (a, x) { return a + x.volume; }, 0);
      if (d5.length && vol5)
        instRatio5 = d5.reduce(function (a, d) { return a + d.total; }, 0) / vol5;
      if (sum.days.length) instDate = sum.days[sum.days.length - 1].date;
    }
    var overnightPct = market ? market.overnightPct : null;
    return {
      pred: predictHorizons({ score: entry.score, rsPp: rsPp,
        instNetRatio5: instRatio5, overnightPct: overnightPct }, PRED_HORIZONS_AI),
      bt: backtestPrediction(rows, indexRows, PRED_HORIZONS_AI),
      rsPp: rsPp, instRatio5: instRatio5, overnightPct: overnightPct,
      snapshotLabel: snap ? snap.date + " " + snap.slot + " 版" : null,
      instDate: instDate,
      indexDate: indexRows && indexRows.length ? indexRows[indexRows.length - 1].date : null
    };
  }
  function predAiHtml(entry, ctx) {
    var pred = ctx.pred, bt = ctx.bt, rsPp = ctx.rsPp, instRatio5 = ctx.instRatio5;
    var html = "<h3>未來漲跌預測（基準日 " + esc(entry.date) + "）</h3>" +
      '<div class="tablewrap"><table class="tbl"><thead><tr><th>天期</th><th>上漲機率</th><th>方向</th>' +
      "<th>回測命中率</th><th>永遠猜漲基準</th><th>判定次數</th></tr></thead><tbody>" +
      PRED_HORIZONS_AI.map(function (h) {
        var b = bt ? bt.horizons[h] : null;
        return "<tr><td>" + h + " 個交易日" + (h === 60 ? "（約一季）" : "") + "</td><td>" + pred[h].prob.toFixed(0) + "%</td><td>" +
          "<span class=\"" + (pred[h].dir === "偏多" ? "up" : pred[h].dir === "偏空" ? "down" : "flat") + "\">" + pred[h].dir + "</span>" + "</td><td>" +
          (b && b.hitRate != null ? b.hitRate.toFixed(1) + "%" : "無資料") + "</td><td>" +
          (b && b.baseRate != null ? b.baseRate.toFixed(1) + "%" : "無資料") + "</td><td>" +
          (b ? b.judged + "（中性 " + b.neutral + "）" : "無資料") + "</td></tr>";
      }).join("") + "</tbody></table></div>";
    var weak = bt ? PRED_HORIZONS_AI.filter(function (h) {
      var b = bt.horizons[h];
      return b.hitRate != null && b.baseRate != null && b.hitRate <= b.baseRate;
    }) : [];
    html += '<p class="note">因子：進場分數 ' + entry.score +
      "；相對強度 " + (rsPp == null ? "無資料（尚無預測快照的加權指數，請先到「漲跌預測」分頁更新）"
        : (rsPp >= 0 ? "+" : "") + rsPp.toFixed(1) + " 個百分點（近20日 vs 加權指數）") +
      "；法人近5日淨買超占量 " + (instRatio5 == null ? "無資料"
        : (instRatio5 * 100).toFixed(2) + "%") +
      "；隔夜因子 " + (ctx.overnightPct == null
        ? "無資料（尚無夜盤/美股快照）"
        : (ctx.overnightPct >= 0 ? "+" : "") + ctx.overnightPct.toFixed(2) +
          "%（快照 " + esc(ctx.snapshotLabel) + "）") + "。" +
      (bt ? "回測期間 " + esc(bt.from) + " – " + esc(bt.to) +
        "，只含分數＋相對強度（法人/隔夜無歷史序列），中性不計命中率分母。" +
        "60 日回測受抓取範圍（價格近 900 天）限制，已到期樣本較少且逐日重疊嚴重（相鄰訊號共用大部分持有期），" +
        "有效獨立樣本遠少於判定次數，命中率僅供參考。" : "歷史不足，回測無資料。") +
      (weak.length ? "<b>注意：" + weak.join("、") +
        " 日天期回測命中率未優於「永遠猜漲」基準，此天期預測無優勢，請勿依賴。</b>" : "") +
      "機率 ≥55% 偏多、≤45% 偏空。60 日權重比照 20 日趨勢延長（進場分數 1.4、相對強度 1.0、法人 0.3、隔夜 0），" +
      "其餘天期公式見「漲跌預測」分頁；預測分頁自選表維持 1/5/10/20 日。非買賣建議、不給目標價。</p>";
    return html;
  }

  /* ---- 相關新聞 ---- */
  function renderNews(body) {
    if (analysis.loading.news) { body.innerHTML = '<p class="empty">新聞載入中（FinMind）…</p>'; return; }
    if (analysis.errors.news) {
      body.innerHTML = '<div class="card"><b>新聞載入失敗</b><br>' + esc(analysis.errors.news) +
        '<div class="actions"><button class="btn small" data-retry="news">重試</button></div></div>';
      return;
    }
    var rows = (analysis.data.news || []).slice()
      .sort(function (a, b) { return a.date < b.date ? 1 : -1; }).slice(0, 30);
    if (!rows.length) {
      body.innerHTML = '<p class="empty">無資料：最近四天 FinMind 查無此代號新聞。</p>';
      return;
    }
    body.innerHTML = "<h3>相關新聞（" + esc(analysis.newsDate || "") + "，FinMind TaiwanStockNews）</h3>" +
      '<div class="list">' + rows.map(function (r) {
        var link = /^https?:\/\//.test(r.link || "") ? r.link : null;
        return '<div class="card"><div>' + (link
          ? '<a href="' + esc(link) + '" target="_blank" rel="noopener noreferrer">' + esc(r.title) + "</a>"
          : esc(r.title)) + '</div><div class="meta">' + esc(r.date) + "・" + esc(r.source || "") + "</div></div>";
      }).join("") + "</div>" +
      srcNote("新聞標題與連結來自 FinMind，內容真偽請以原始來源為準；本 app 不做新聞判讀。");
  }



  /* ---------- v0.3.0 第二階段 ---------- */
  var LS_SCORE_HIST = "ghmd-pwa-score-history-v1";
  function rowsFromPrice(data) {
    return (data || []).map(function (r) {
      return { date: r.date, open: Number(r.open), max: Number(r.max), min: Number(r.min),
        close: Number(r.close), volume: Number(r.Trading_Volume), spread: Number(r.spread) };
    }).filter(function (r) { return isFinite(r.close); })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  }
  function fetchPriceRows(code, days) {
    var cached = loadAnalysisCache(code);
    if (cached && cached.price && days <= 900) return Promise.resolve(rowsFromPrice(cached.price));
    return fetchDataset("TaiwanStockPrice", code, daysAgo(days)).then(rowsFromPrice);
  }
  function cashDivsFrom(data) {
    return (data || []).map(function (r) {
      return { exDate: r.CashExDividendTradingDate,
        amount: Number(r.CashEarningsDistribution || 0) + Number(r.CashStatutorySurplus || 0) };
    }).filter(function (d) { return d.exDate && d.amount > 0; });
  }
  function isEtf(code) { return isEtfEntry(securities[code], code); }
  /* 殖利率：優先 FinMind TaiwanStockPER 的 dividend_yield（個股）；
     ETF 該資料集回 0 列，改以近12個月現金配息合計÷收盤價自算（口徑明標）。 */
  function valuationYield(rows, perLast, dividendData) {
    if (perLast && isFinite(Number(perLast.dividend_yield)))
      return { yieldPct: Number(perLast.dividend_yield), basis: "per", ty: null };
    if (!rows || !rows.length || !dividendData) return { yieldPct: null, basis: null, ty: null };
    var last = rows[rows.length - 1];
    var ty = trailingYield(cashDivsFrom(dividendData), last.close, last.date, rows[0].date);
    return { yieldPct: ty ? ty.yieldPct : null, basis: ty ? "trailing12m" : null, ty: ty };
  }
  function yieldBasisText(vy) {
    if (!vy || vy.yieldPct == null) return "";
    if (vy.basis === "per") return "FinMind TaiwanStockPER 殖利率";
    var ty = vy.ty;
    return "近12個月現金配息合計 " + fmt(ty.total, 2) + " 元（" + ty.count + " 次，除息日 " +
      ty.from + " 之後至 " + ty.to + "）÷收盤價" +
      (ty.partial ? "；配息歷史未滿一年（首次配息 " + (ty.firstExDate || "—") + "），未年化" : "");
  }
  function resolveOrPick(input, resultEl, retry) {
    var r = resolveInput(input.value);
    if (!r) { resultEl.innerHTML = '<p class="empty">找不到「' + esc(input.value) + '」。請確認代號／名稱（名稱表載入後可用名稱搜尋）。</p>'; return null; }
    if (r.ambiguous) {
      resultEl.innerHTML = '<p class="empty">名稱符合多檔，請選一檔（不會自動猜）：</p>' +
        '<div class="row gap wrap">' + r.ambiguous.map(function (c) {
          return '<button type="button" class="btn small" data-pick2="' + esc(c) + '">' +
            esc(c) + " " + esc(nameOf(c)) + "</button>";
        }).join("") + "</div>";
      Array.prototype.forEach.call(resultEl.querySelectorAll("[data-pick2]"), function (b) {
        b.addEventListener("click", function () { input.value = b.getAttribute("data-pick2"); retry(); });
      });
      return null;
    }
    return r;
  }
  function pctTxt(v, digits) {
    if (v == null || !isFinite(v)) return "無資料";
    var p = v * 100;
    return '<span class="' + (p >= 0 ? "up" : "down") + '">' + (p >= 0 ? "+" : "") +
      p.toFixed(digits == null ? 2 : digits) + "%</span>";
  }
  function fiveFromDatasets(rows, ds) {
    var entry = computeScore(rows);
    var perRows = (ds.per || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var perLast = perRows[perRows.length - 1];
    var inst = ds.inst ? institutionalSummary(ds.inst) : null;
    var inst20 = inst ? inst.days.slice(-20) : [];
    var vol20 = rows.slice(-20).reduce(function (a, r) { return a + r.volume; }, 0);
    var rev = ds.revenue ? revenueSeries(ds.revenue, 13) : [];
    var eps = ds.fin ? epsSeries(ds.fin, 8) : [];
    var upVol = 0, totVol = 0;
    rows.slice(-20).forEach(function (r, i, a) {
      var p = i ? a[i - 1] : rows[rows.length - 21];
      if (!p) return;
      totVol += r.volume; if (r.close > p.close) upVol += r.volume;
    });
    var five = fiveFactorScore({
      entryScore: entry ? entry.score : null,
      perPercentile: perLast && Number(perLast.PER) > 0
        ? percentileRank(perRows.map(function (r) { return Number(r.PER) > 0 ? Number(r.PER) : null; }), Number(perLast.PER)) : null,
      yieldPercentile: perLast ? percentileRank(perRows.map(function (r) { return Number(r.dividend_yield); }), Number(perLast.dividend_yield))
        : trailingYieldPercentile(rows, cashDivsFrom(ds.dividend), 240),
      instNetRatio: inst20.length && vol20
        ? inst20.reduce(function (a, d) { return a + d.total; }, 0) / vol20 : null,
      revenueYoY: rev.length ? rev[rev.length - 1].yoy : null,
      epsYoY: eps.length ? eps[eps.length - 1].yoy : null,
      upVolumeShare: totVol ? upVol / totVol : null
    });
    return { entry: entry, five: five, perLast: perLast, inst20: inst20, rev: rev,
      vy: valuationYield(rows, perLast, ds.dividend) };
  }
  function fetchCompareData(code) {
    var cached = loadAnalysisCache(code);
    var keys = ["price", "per", "inst", "revenue", "fin", "dividend", "split"];
    var ds = {}, errors = {};
    var chain = Promise.resolve();
    keys.forEach(function (k) {
      chain = chain.then(function () {
        if (cached && cached[k]) { ds[k] = cached[k]; return; }
        var cfg = k === "split" ? { ds: "TaiwanStockSplitPrice", days: 1500 } : DATASETS[k];
        return fetchDataset(cfg.ds, code, daysAgo(k === "price" ? 500 : cfg.days))
          .then(function (rows) { ds[k] = rows; })
          .catch(function (e) { errors[k] = e.message; });
      });
    });
    return chain.then(function () { return { code: code, ds: ds, errors: errors }; });
  }

  /* ---- 雙股對比 ---- */
  function runCompare() {
    var el = $("compareResult");
    var a = resolveOrPick($("cmpInputA"), el, runCompare); if (!a) return;
    var b = resolveOrPick($("cmpInputB"), el, runCompare); if (!b) return;
    el.innerHTML = '<p class="empty">載入中（FinMind，兩檔各 7 個資料集）…</p>';
    redrawFns = [];
    fetchCompareData(a).then(function (ra) {
      return fetchCompareData(b).then(function (rb) { return [ra, rb]; });
    }).then(function (res) {
      var infos = res.map(function (r) {
        var adj = adjustForSplits(rowsFromPrice(r.ds.price), r.ds.split || [], []);
        var rows = adj.rows;
        var f = rows.length ? fiveFromDatasets(rows, r.ds) : null;
        return { code: r.code, rows: rows, f: f, errors: r.errors, splits: adj.applied };
      });
      var cmp = compareSeries(infos[0].rows, infos[1].rows, 240);
      if (!cmp) {
        el.innerHTML = '<p class="empty">無資料：兩檔共同交易日不足，無法對比（請確認代號）。</p>' +
          infos.map(function (x) {
            return Object.keys(x.errors).length ? '<p class="note">' + esc(x.code) + "：" +
              Object.keys(x.errors).map(function (k) { return esc(x.errors[k]); }).join("；") + "</p>" : "";
          }).join("");
        return;
      }
      function cell(fn) {
        return infos.map(function (x, i) { return "<td>" + fn(x, i === 0 ? cmp.a : cmp.b) + "</td>"; }).join("");
      }
      function perCell(x, field, suffix) {
        var p = x.f && x.f.perLast;
        if (!p || !(Number(p[field]) > 0))
          return isEtf(x.code) ? "不適用（ETF 無單一公司" + (field === "PER" ? "本益比" : "股價淨值比") + "）"
            : "無資料（來源未提供）";
        return fmt(Number(p[field]), 2) + (suffix || "");
      }
      function yieldCell(x) {
        var vy = x.f && x.f.vy;
        if (!vy || vy.yieldPct == null) return "無配息紀錄（近12個月）";
        return fmt(vy.yieldPct, 2) + "%" +
          (vy.basis === "trailing12m" ? "（近12月配息 " + fmt(vy.ty.total, 2) + " 元÷收盤" +
            (vy.ty.partial ? "，配息歷史未滿一年未年化" : "") + "）" : "");
      }
      var rowsHtml = [
        ["期間報酬（未含息）", function (x, s) { return pctTxt(s.ret, 1); }],
        ["年化波動（日報酬標準差×√252）", function (x, s) { return s.vol == null ? "無資料" : (s.vol * 100).toFixed(1) + "%"; }],
        ["最大回撤", function (x, s) { return pctTxt(s.mdd, 1); }],
        ["本益比 PER", function (x) { return perCell(x, "PER"); }],
        ["股價淨值比 PBR", function (x) { return perCell(x, "PBR"); }],
        ["殖利率", function (x) { return yieldCell(x); }],
        ["最新月營收年增率", function (x) {
          var r = x.f && x.f.rev.length ? x.f.rev[x.f.rev.length - 1] : null;
          if (r && r.yoy != null) return pctTxt(r.yoy / 100, 1) + "（" + r.year + "/" + r.month + "）";
          return isEtf(x.code) ? "不適用（ETF 無月營收）" : "無資料（來源未提供）";
        }],
        ["近20日法人淨買超（張）", function (x) {
          if (!x.f || !x.f.inst20.length) return "無資料";
          return lots(x.f.inst20.reduce(function (s2, d) { return s2 + d.total; }, 0));
        }],
        ["進場時機分數", function (x) {
          return x.f && x.f.entry ? x.f.entry.score + " 分・" + x.f.entry.verdict : "無資料";
        }],
        ["五面向綜合", function (x) {
          return x.f && x.f.five.total != null
            ? x.f.five.total + " / 100（" + x.f.five.available + "/5 面向）" : "無資料";
        }]
      ].map(function (r) { return "<tr><td>" + r[0] + "</td>" + cell(r[1]) + "</tr>"; }).join("");
      el.innerHTML =
        "<h3>" + esc(infos[0].code) + " " + esc(nameOf(infos[0].code)) + " vs " +
        esc(infos[1].code) + " " + esc(nameOf(infos[1].code)) + "</h3>" +
        '<p class="note">共同交易日 ' + esc(cmp.from) + " – " + esc(cmp.to) + "（" + cmp.days +
        " 日），正規化起點=100、未含息價格報酬" +
        (infos.some(function (x) { return x.splits.length; })
          ? "，已依分割還原調整（" + infos.filter(function (x) { return x.splits.length; })
              .map(function (x) { return x.code + " " + x.splits.map(function (sp) { return sp.date + sp.type; }).join("、"); }).join("；") + "）" : "") +
        "；PER 等估值以各檔最新資料日為準" +
        infos.map(function (x) {
          return x.f && x.f.perLast ? "（" + esc(x.code) + "：" + esc(x.f.perLast.date) + "）" : "";
        }).join("") + "。來源：FinMind。</p>" +
        '<canvas class="chart" id="cmpChart"></canvas>' +
        legend([[infos[0].code + " " + nameOf(infos[0].code), "#c62828"],
                [infos[1].code + " " + nameOf(infos[1].code), "#2563eb"]]) +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>指標</th><th>' +
        esc(infos[0].code) + " " + esc(nameOf(infos[0].code)) + "</th><th>" +
        esc(infos[1].code) + " " + esc(nameOf(infos[1].code)) + "</th></tr></thead><tbody>" +
        rowsHtml + "</tbody></table></div>" +
        srcNote("五面向與進場分數算法同個股分析頁（透明規則模型）；ETF 本益比／淨值比／月營收標「不適用」並註明原因，殖利率以近12個月現金配息合計÷收盤價計算（未年化，配息歷史未滿一年者標明）。僅供參考、非買賣建議。");
      drawLineChart($("cmpChart"), [
        { data: cmp.a.normalized, color: "#c62828", width: 2 },
        { data: cmp.b.normalized, color: "#2563eb", width: 2 }
      ], { labels: [cmp.from, cmp.to], digits: 0 });
      redrawFns.forEach(function (f) { f(); });
    }).catch(function (e) {
      el.innerHTML = '<div class="card"><b>對比失敗</b><br>' + esc(e.message) + "</div>";
    });
  }

  /* ---- 策略回測 ---- */
  function runBacktest() {
    var el = $("btResult");
    var code = resolveOrPick($("btInput"), el, runBacktest); if (!code) return;
    var shortN = Number($("btShort").value), longN = Number($("btLong").value);
    if (shortN >= longN) { el.innerHTML = '<p class="empty">短均線必須小於長均線，請重新選擇。</p>'; return; }
    var fee = Number($("btFee").value) / 100;
    var taxRaw = $("btTax").value.trim();
    var tax = taxRaw === "" ? (isEtf(code) ? 0.001 : 0.003) : Number(taxRaw) / 100;
    el.innerHTML = '<p class="empty">載入中（FinMind 約 2 年價格）…</p>';
    redrawFns = [];
    Promise.all([fetchPriceRows(code, 800),
      fetchDataset("TaiwanStockSplitPrice", code, daysAgo(1500)).catch(function () { return null; })
    ]).then(function (res) {
      var adj = adjustForSplits(res[0], res[1] || [], []);
      var rows = adj.rows;
      var bt = maStrategyBacktest(rows, { shortN: shortN, longN: longN, feeRate: fee, taxRate: tax });
      if (!bt) { el.innerHTML = '<p class="empty">無資料：歷史不足，無法回測。</p>'; return; }
      function statRow(label, fn) {
        return "<tr><td>" + label + "</td><td>" + fn(bt.strategy) + "</td><td>" + fn(bt.buyHold) + "</td></tr>";
      }
      el.innerHTML =
        "<h3>" + esc(code) + " " + esc(nameOf(code)) + " 均線策略 " + shortN + "/" + longN + "</h3>" +
        '<p class="note">期間 ' + esc(bt.from) + " – " + esc(bt.to) + "；初始資金 " + fmt(bt.initial, 0) +
        " 元；手續費買賣各 " + (fee * 100).toFixed(4) + "%、賣出證交稅 " + (tax * 100).toFixed(2) +
        "%" + (taxRaw === "" ? "（依" + (isEtf(code) ? " ETF 稅率" : "一般股票稅率") + "自動帶入）" : "（手動設定）") +
        "；訊號收盤判定、次日開盤成交；期末市值未扣賣出成本；未含股利" +
        (adj.applied.length ? "；價格已依分割還原調整（" +
          adj.applied.map(function (sp) { return sp.date + sp.type; }).join("、") + "）" :
          res[1] === null ? "；分割資料載入失敗，價格未調整" : "") + "。來源：FinMind。</p>" +
        '<canvas class="chart" id="btChart"></canvas>' +
        legend([["均線策略", "#c62828"], ["買入持有", "#2563eb"]]) +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>指標</th><th>均線策略</th><th>買入持有</th></tr></thead><tbody>' +
        statRow("期末市值（元）", function (s) { return fmt(s.finalValue, 0); }) +
        statRow("總報酬", function (s) { return pctTxt(s.totalRet, 1); }) +
        statRow("年化報酬", function (s) { return pctTxt(s.annualRet, 1); }) +
        statRow("最大回撤", function (s) { return pctTxt(s.mdd, 1); }) +
        "</tbody></table></div>" +
        "<p>已平倉交易 " + bt.tradeCount + " 次，勝率 " +
        (bt.winRate == null ? "無資料" : (bt.winRate * 100).toFixed(0) + "%") +
        (bt.openTrade ? "；目前持倉中（買入 " + esc(bt.openTrade.buyDate) + " @ " + fmt(bt.openTrade.buyPrice) + "，未平倉不計勝率）" : "；目前空手") + "。</p>" +
        (bt.trades.length ? '<div class="tablewrap"><table class="tbl"><thead><tr><th>買入日</th><th>買價</th><th>賣出日</th><th>賣價</th><th>淨報酬（含成本）</th></tr></thead><tbody>' +
          bt.trades.slice().reverse().map(function (t) {
            return "<tr><td>" + esc(t.buyDate) + "</td><td>" + fmt(t.buyPrice) + "</td><td>" +
              esc(t.sellDate) + "</td><td>" + fmt(t.sellPrice) + "</td><td>" + pctTxt(t.ret, 2) + "</td></tr>";
          }).join("") + "</tbody></table></div>" : '<p class="empty">期間內無完整買賣交易。</p>') +
        srcNote("回測假設：全額進出、可買零股、不計滑價與漲跌停無法成交情形；過去績效不代表未來，非買賣建議。");
      drawLineChart($("btChart"), [
        { data: bt.strategy.equity.map(function (x) { return x.value / bt.initial * 100; }), color: "#c62828", width: 2 },
        { data: bt.buyHold.equity.map(function (x) { return x.value / bt.initial * 100; }), color: "#2563eb", width: 2 }
      ], { labels: [bt.from, bt.to], digits: 0 });
      redrawFns.forEach(function (f) { f(); });
    }).catch(function (e) {
      el.innerHTML = '<div class="card"><b>回測失敗</b><br>' + esc(e.message) + "</div>";
    });
  }

  /* ---- 定期定額 ---- */
  function runDca() {
    var el = $("dcaResult");
    var code = resolveOrPick($("dcaInput"), el, runDca); if (!code) return;
    var monthly = Number($("dcaMonthly").value), years = Number($("dcaYears").value);
    if (!(monthly > 0)) { el.innerHTML = '<p class="empty">每月金額請填正數。</p>'; return; }
    el.innerHTML = '<p class="empty">載入中（FinMind 價格＋股利）…</p>';
    redrawFns = [];
    var days = years * 370 + 40;
    Promise.all([
      fetchDataset("TaiwanStockPrice", code, daysAgo(days)).then(rowsFromPrice),
      fetchDataset("TaiwanStockDividend", code, daysAgo(days)).then(cashDivsFrom)
        .catch(function () { return null; }),
      fetchDataset("TaiwanStockSplitPrice", code, daysAgo(days + 400))
        .catch(function () { return null; })
    ]).then(function (res) {
      var adj = adjustForSplits(res[0], res[2] || [], res[1] || []);
      var rows = adj.rows, divs = res[1] ? adj.divs : null;
      var cutoff = daysAgo(years * 365);
      rows = rows.filter(function (r) { return r.date >= cutoff; });
      var sim = dcaSim(rows, divs || [], { monthly: monthly });
      if (!sim) { el.innerHTML = '<p class="empty">無資料：歷史不足，無法試算。</p>'; return; }
      el.innerHTML =
        "<h3>" + esc(code) + " " + esc(nameOf(code)) + " 每月 " + fmt(monthly, 0) + " 元 × " + sim.months + " 個月</h3>" +
        '<p class="note">期間 ' + esc(sim.from) + " – " + esc(sim.to) + "；每月第一個交易日收盤買入，扣手續費 " +
        (sim.feeRate * 100).toFixed(4) + "%、可買零股；" +
        (divs ? "現金股利除息日領取並再投入（含息，未含股票股利）" : "股利資料載入失敗，本試算為未含息") +
        (adj.applied.length ? "；價格與股利已依分割還原調整（" +
          adj.applied.map(function (sp) { return sp.date + sp.type; }).join("、") + "）" :
          res[2] === null ? "；分割資料載入失敗，價格未調整" : "") +
        "。來源：FinMind。</p>" +
        '<canvas class="chart" id="dcaChart"></canvas>' +
        legend([["累計投入", "#64748b"], ["定期定額市值", "#c62828"], ["一次投入市值", "#2563eb"]]) +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>指標</th><th>定期定額</th><th>一次投入</th></tr></thead><tbody>' +
        "<tr><td>投入總額（元）</td><td>" + fmt(sim.dca.invested, 0) + "</td><td>" + fmt(sim.lump.invested, 0) + "</td></tr>" +
        "<tr><td>期末市值（元）</td><td>" + fmt(sim.dca.finalValue, 0) + "</td><td>" + fmt(sim.lump.finalValue, 0) + "</td></tr>" +
        "<tr><td>報酬率</td><td>" + pctTxt(sim.dca.ret, 1) + "</td><td>" + pctTxt(sim.lump.ret, 1) + "</td></tr>" +
        "<tr><td>累計現金股利（再投入，元）</td><td>" + fmt(sim.dca.divTotal, 0) + "</td><td>" + fmt(sim.lump.divTotal, 0) + "</td></tr>" +
        "</tbody></table></div>" +
        srcNote("一次投入對照：總投入金額於第一次買入日收盤全額買入（事後才知道總額，僅作對照）。未扣期末賣出成本與稅；過去績效不代表未來，非買賣建議。");
      drawLineChart($("dcaChart"), [
        { data: sim.dca.points.map(function (p) { return p.invested; }), color: "#64748b" },
        { data: sim.dca.points.map(function (p) { return p.value; }), color: "#c62828", width: 2 },
        { data: sim.lump.points.map(function (p) { return p.value; }), color: "#2563eb", width: 2 }
      ], { labels: [sim.from, sim.to], digits: 0 });
      redrawFns.forEach(function (f) { f(); });
    }).catch(function (e) {
      el.innerHTML = '<div class="card"><b>試算失敗</b><br>' + esc(e.message) + "</div>";
    });
  }

  /* ---- 持倉警示 ---- */
  var alertsState = { running: false, cancel: false, ran: false, results: null, checkedAt: null, partial: false };
  function loadScoreHist() {
    try { return JSON.parse(localStorage.getItem(LS_SCORE_HIST) || "{}"); } catch (e) { return {}; }
  }
  function progressHtml(done, total, label) {
    var p = total ? Math.round(done / total * 100) : 100;
    return '<p class="note">' + esc(label) + " " + done + "/" + total + '</p>' +
      '<div class="progress"><i style="width:' + p + '%"></i></div>';
  }
  function runAlerts() {
    if (alertsState.running) return;
    var holdings = state.portfolio.slice();
    var el = $("alertsResult"), prog = $("alertsProgress");
    if (!holdings.length) {
      el.innerHTML = '<p class="empty">尚無持股。請先到「個人持股」新增或匯入。</p>';
      alertsState.ran = true; alertsState.results = [];
      return;
    }
    alertsState.running = true; alertsState.cancel = false;
    $("alertsRun").disabled = true; $("alertsCancel").hidden = false;
    var collected = [], errors = [], done = 0;
    prog.innerHTML = progressHtml(0, holdings.length, "檢查中（逐檔抓價格＋股利）");
    var chain = Promise.resolve();
    holdings.forEach(function (h) {
      chain = chain.then(function () {
        if (alertsState.cancel) return;
        return Promise.all([
          fetchPriceRows(h.code, 200),
          fetchDataset("TaiwanStockDividend", h.code, daysAgo(400)).then(cashDivsFrom)
            .catch(function () { return null; })
        ]).then(function (res) {
          collected.push({ h: h, rows: res[0], divs: res[1] });
        }).catch(function (e) { errors.push(h.code + "：" + e.message); })
        .then(function () {
          done++;
          prog.innerHTML = progressHtml(done, holdings.length, "檢查中（逐檔抓價格＋股利）");
        });
      });
    });
    chain.then(function () {
      alertsState.running = false; alertsState.ran = true;
      alertsState.partial = alertsState.cancel || collected.length < holdings.length;
      alertsState.checkedAt = todayStr();
      $("alertsRun").disabled = false; $("alertsCancel").hidden = true;
      prog.innerHTML = "";
      var totalValue = collected.reduce(function (s, c) {
        return s + (c.rows.length ? c.rows[c.rows.length - 1].close * c.h.shares : 0);
      }, 0);
      var hist = loadScoreHist();
      var results = collected.map(function (c) {
        var last = c.rows[c.rows.length - 1];
        var score = computeScore(c.rows);
        if (last) {
          prices[c.h.code] = { name: nameOf(c.h.code), close: last.close,
            changeAmt: isFinite(last.spread) ? last.spread : null, date: last.date,
            market: securities[c.h.code] ? securities[c.h.code].market : "", source: "FinMind" };
          scoreCache[c.h.code] = score;
        }
        var prevScore = null, prevDate = null;
        var entry = hist[c.h.code];
        if (entry && score) {
          if (entry.date < (score.date || "")) { prevScore = entry.score; prevDate = entry.date; }
          else { prevScore = entry.prevScore; prevDate = entry.prevDate; }
        }
        var weight = last && totalValue ? last.close * c.h.shares / totalValue * 100 : null;
        var alerts = holdingAlerts({
          rows: c.rows, score: score ? score.score : null, prevScore: prevScore,
          weightPct: weight, dividends: c.divs || [], today: todayStr()
        });
        if (score) hist[c.h.code] = { date: score.date, score: score.score,
          prevScore: prevScore, prevDate: prevDate };
        return { code: c.h.code, name: nameOf(c.h.code), dataDate: last ? last.date : null,
          score: score ? score.score : null, prevScore: prevScore, prevDate: prevDate,
          weightPct: weight, divsKnown: c.divs !== null, alerts: alerts };
      });
      try { localStorage.setItem(LS_SCORE_HIST, JSON.stringify(hist)); } catch (e) { /* quota */ }
      savePrices(); renderAll();
      alertsState.results = results;
      var flat = [];
      results.forEach(function (r) {
        r.alerts.forEach(function (a) { flat.push({ code: r.code, name: r.name, text: a.text }); });
      });
      el.innerHTML =
        '<p class="note">檢查完成 ' + esc(alertsState.checkedAt) + "，共 " + results.length + "/" +
        holdings.length + " 檔" + (alertsState.partial ? "（已取消或部分失敗，權重以已抓持股計算）" : "") +
        "；警示 " + flat.length + " 項。分數跳升／驟降與上次檢查的分數快取比較（首次檢查無前次分數，不判定跳升）。" +
        "除息僅查 FinMind 已公告資料，未公告者查不到。無背景推播。</p>" +
        (errors.length ? '<p class="warn">失敗：' + errors.map(esc).join("；") + "</p>" : "") +
        (flat.length ? '<div class="list">' + results.filter(function (r) { return r.alerts.length; })
          .map(function (r) {
            return '<div class="card"><div class="head"><span class="name">' + esc(r.code) + " " +
              esc(r.name) + '</span><span class="meta">資料 ' + esc(r.dataDate || "無") +
              (r.score != null ? "・分數 " + r.score : "") +
              (r.prevScore != null ? "（前次 " + r.prevScore + "，" + esc(r.prevDate || "") + "）" : "") +
              "</span></div><ul class='alertlist'>" +
              r.alerts.map(function (a) { return "<li>" + esc(a.text) + "</li>"; }).join("") +
              '</ul><div class="actions"><button class="btn small" data-alert-analysis="' +
              esc(r.code) + '">個股分析</button></div></div>';
          }).join("") + "</div>"
          : '<p class="empty">今日無警示（依已檢查的 ' + results.length + ' 檔持股與上述門檻）。</p>');
      Array.prototype.forEach.call(el.querySelectorAll("[data-alert-analysis]"), function (b) {
        b.addEventListener("click", function () { openAnalysis(b.getAttribute("data-alert-analysis")); });
      });
    });
  }

  /* ---- 自選選股 ---- */
  var screenState = { running: false, cancel: false, results: null, scopeLabel: "" };
  function renderScreenResults() {
    var el = $("screenResult"), res = screenState.results;
    if (!res) return;
    var sortKey = $("screenSort").value;
    var passed = res.filter(function (r) { return r.m && r.m.pass; })
      .sort(function (a, b) { return (b.m[sortKey] || -999) - (a.m[sortKey] || -999); });
    var failed = res.filter(function (r) { return !r.m || !r.m.pass; });
    function row(r) {
      var m = r.m;
      return '<tr data-screen-code="' + esc(r.code) + '" style="cursor:pointer"><td>' + esc(r.code) +
        " " + esc(nameOf(r.code)) + "</td><td>" + (m ? fmt(m.close) : "無資料") + "</td><td>" +
        (m && m.chgPct != null ? pctTxt(m.chgPct / 100, 2) : "無資料") + "</td><td>" +
        (m && m.rsi != null ? m.rsi.toFixed(1) : "無資料") + "</td><td>" +
        (m && m.volRatio != null ? m.volRatio.toFixed(2) : "無資料") + "</td><td>" +
        (m && m.score != null ? m.score : "無資料") + "</td><td>" +
        (m ? esc(m.date) : esc(r.error || "")) + "</td></tr>";
    }
    el.innerHTML =
      '<p class="note">範圍：' + esc(screenState.scopeLabel) + "，掃描 " + res.length +
      " 檔，通過 " + passed.length + " 檔（依" +
      { score: "進場分數", chgPct: "漲跌幅", rsi: "RSI" }[sortKey] + "排序）。點列進入個股分析。</p>" +
      (passed.length
        ? '<div class="tablewrap"><table class="tbl"><thead><tr><th>股票</th><th>收盤</th><th>漲跌幅</th><th>RSI</th><th>量比</th><th>分數</th><th>資料日</th></tr></thead><tbody>' +
          passed.map(row).join("") + "</tbody></table></div>"
        : '<p class="empty">沒有股票通過目前條件，可放寬篩選再掃描。</p>') +
      (failed.length ? "<h3>未通過（" + failed.length + " 檔）</h3>" +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>股票</th><th>收盤</th><th>漲跌幅</th><th>RSI</th><th>量比</th><th>分數</th><th>未過原因</th></tr></thead><tbody>' +
        failed.map(function (r) {
          var m = r.m;
          return '<tr data-screen-code="' + esc(r.code) + '" style="cursor:pointer"><td>' + esc(r.code) +
            " " + esc(nameOf(r.code)) + "</td><td>" + (m ? fmt(m.close) : "無資料") + "</td><td>" +
            (m && m.chgPct != null ? pctTxt(m.chgPct / 100, 2) : "無資料") + "</td><td>" +
            (m && m.rsi != null ? m.rsi.toFixed(1) : "無資料") + "</td><td>" +
            (m && m.volRatio != null ? m.volRatio.toFixed(2) : "無資料") + "</td><td>" +
            (m && m.score != null ? m.score : "無資料") + "</td><td>" +
            esc(m ? m.fails.join("；") : (r.error || "歷史不足")) + "</td></tr>";
        }).join("") + "</tbody></table></div>" : "") +
      srcNote("量比＝今日量÷前 5 日均量；RSI 為 Wilder 14 日；分數為進場時機規則分數。來源：FinMind 盤後；全市場篩選受免費額度限制，此為自選範圍。非買賣建議。");
    Array.prototype.forEach.call(el.querySelectorAll("[data-screen-code]"), function (tr) {
      tr.addEventListener("click", function () { openAnalysis(tr.getAttribute("data-screen-code")); });
    });
  }
  function runScreen() {
    if (screenState.running) return;
    var scope = $("screenScope").value;
    var codes, label;
    if (scope === "all") {
      var set = {};
      state.groups.forEach(function (g) { g.items.forEach(function (c) { set[c] = 1; }); });
      codes = Object.keys(set); label = "全部組合（去重）";
    } else {
      codes = activeGroup().items.slice(); label = "組合「" + activeGroup().name + "」";
    }
    var el = $("screenResult"), prog = $("screenProgress");
    if (!codes.length) { el.innerHTML = '<p class="empty">範圍內沒有股票。</p>'; return; }
    var criteria = {
      align: $("screenAlign").value || null,
      aboveMA20: $("screenAbove").checked,
      volumeBoost: $("screenVol").checked,
      rsiMin: $("screenRsiMin").value === "" ? null : Number($("screenRsiMin").value),
      rsiMax: $("screenRsiMax").value === "" ? null : Number($("screenRsiMax").value),
      scoreMin: $("screenScoreMin").value === "" ? null : Number($("screenScoreMin").value)
    };
    screenState.running = true; screenState.cancel = false; screenState.scopeLabel = label;
    $("screenCancel").hidden = false;
    var results = [], done = 0;
    prog.innerHTML = progressHtml(0, codes.length, "掃描中（逐檔抓價格）");
    var chain = Promise.resolve();
    codes.forEach(function (code) {
      chain = chain.then(function () {
        if (screenState.cancel) return;
        return fetchPriceRows(code, 200).then(function (rows) {
          var m = screenStock(rows, criteria);
          var last = rows[rows.length - 1];
          if (last) {
            prices[code] = { name: nameOf(code), close: last.close,
              changeAmt: isFinite(last.spread) ? last.spread : null, date: last.date,
              market: securities[code] ? securities[code].market : "", source: "FinMind" };
            scoreCache[code] = computeScore(rows);
          }
          results.push({ code: code, m: m, error: m ? null : "歷史不足 65 日" });
        }).catch(function (e) {
          results.push({ code: code, m: null, error: e.message });
        }).then(function () {
          done++;
          prog.innerHTML = progressHtml(done, codes.length, "掃描中（逐檔抓價格）");
        });
      });
    });
    chain.then(function () {
      screenState.running = false;
      $("screenCancel").hidden = true;
      prog.innerHTML = screenState.cancel
        ? '<p class="note">已取消，顯示已掃描的 ' + results.length + "/" + codes.length + " 檔。</p>" : "";
      screenState.results = results;
      savePrices(); renderAll();
      renderScreenResults();
    });
  }

  /* ---- 任務報告 ---- */
  var lastReport = "";
  function collectReportData() {
    function item(code, weightPct) {
      var p = priceOf(code), s = scoreCache[code];
      var chgPct = null;
      if (p && p.changeAmt != null && p.close - p.changeAmt)
        chgPct = p.changeAmt / (p.close - p.changeAmt) * 100;
      return { code: code, name: nameOf(code), close: p ? p.close : null,
        chgPct: chgPct, dataDate: p ? p.date : null,
        score: s && s !== "loading" ? s.score : null, weightPct: weightPct };
    }
    var watchSet = {}, watch = [];
    state.groups.forEach(function (g) {
      g.items.forEach(function (c) { if (!watchSet[c]) { watchSet[c] = 1; watch.push(item(c)); } });
    });
    var total = state.portfolio.reduce(function (s, p) {
      var pr = priceOf(p.code); return s + (pr ? pr.close * p.shares : 0);
    }, 0);
    var portfolio = state.portfolio.map(function (p) {
      var pr = priceOf(p.code);
      return item(p.code, pr && total ? pr.close * p.shares / total * 100 : null);
    });
    var withPrice = watch.concat(portfolio).filter(function (x) { return x.close != null; }).length;
    var alerts = null;
    if (alertsState.results) {
      alerts = [];
      alertsState.results.forEach(function (r) {
        r.alerts.forEach(function (a) { alerts.push({ code: r.code, name: r.name, text: a.text }); });
      });
    }
    return { date: todayStr(), watch: watch, portfolio: portfolio, alerts: alerts,
      insufficient: withPrice === 0 };
  }
  function generateReport() {
    lastReport = buildReport(collectReportData());
    $("reportPreview").textContent = lastReport;
  }

  /* ---- v0.5.0 漲跌預測（自選股） ---- */
  var LS_PRED = "ghmd-pwa-predictions-v1";
  var predState = { running: false, cancel: false, ran: false, market: null,
    results: null, slotInfo: null, errors: [], priceByCode: {}, backtests: {},
    backtestAggCache: null, indexRows: null,
    selected: {}, batchRunning: false, batchCancel: false };
  function loadPredSnapshots() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS_PRED) || "{}");
      return Array.isArray(raw.snapshots) ? raw.snapshots : [];
    } catch (e) { return []; }
  }
  function savePredSnapshot(snap) {
    var snaps = loadPredSnapshots().filter(function (s) {
      return !(s.date === snap.date && s.slot === snap.slot);
    });
    snaps.push(snap);
    snaps = prunePredictionSnapshots(snaps, todayStr(), 180, 360);
    try { localStorage.setItem(LS_PRED, JSON.stringify({ snapshots: snaps })); }
    catch (e) { /* quota：快照存不下不影響預測顯示 */ }
    return snaps;
  }
  function taipeiNow() {
    var parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
      minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date());
    var m = {};
    parts.forEach(function (p) { m[p.type] = p.value; });
    var dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[m.weekday];
    return { date: m.year + "-" + m.month + "-" + m.day,
      minutes: Number(m.hour) * 60 + Number(m.minute), weekday: dow,
      hhmm: m.hour + ":" + m.minute };
  }
  function watchCodesDedup() {
    var set = {}, out = [];
    state.groups.forEach(function (g) {
      g.items.forEach(function (c) { if (!set[c]) { set[c] = 1; out.push(c); } });
    });
    return out;
  }
  /* 美股三大指數：FinMind USStockPrice（^DJI/^GSPC/^IXIC，官方文件範例 ^DJI；
     資料每日約 08:00 更新，07:10 開啟時可能還是前一晚未更新值，頁面標資料日期）。
     Stooq/Yahoo 無 CORS 標頭（2026-12-20 實測），瀏覽器抓不到，不採用。 */
  var US_INDICES = [["^DJI", "道瓊"], ["^GSPC", "S&P 500"], ["^IXIC", "那斯達克"]];
  function fetchUsIndices() {
    var out = [], errors = [];
    var chain = Promise.resolve();
    US_INDICES.forEach(function (x) {
      chain = chain.then(function () {
        return fetchDataset("USStockPrice", x[0], daysAgo(14)).then(function (rows) {
          var r = rows.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
          var last = r[r.length - 1], prev = r[r.length - 2];
          if (!last || !prev) { errors.push(x[1] + "無資料"); return; }
          var close = Number(last.Close != null ? last.Close : last.close);
          var prevClose = Number(prev.Close != null ? prev.Close : prev.close);
          out.push({ id: x[0], name: x[1], date: last.date, close: close,
            pct: prevClose > 0 ? (close / prevClose - 1) * 100 : null });
        }).catch(function (e) { errors.push(x[1] + "：" + e.message); });
      });
    });
    return chain.then(function () { return { indices: out, errors: errors }; });
  }
  /* 台指期夜盤：FinMind TaiwanFuturesDaily（trading_session=after_market，近月最大量合約）。
     期交所官網無 CORS 標頭（2026-12-20 實測），瀏覽器直連會被擋，故走 FinMind。 */
  function fetchNightFutures() {
    return fetchDataset("TaiwanFuturesDaily", "TX", daysAgo(10)).then(function (rows) {
      var night = rows.filter(function (r) { return r.trading_session === "after_market"; });
      if (!night.length) return { night: null, error: "FinMind 查無台指期夜盤資料" };
      var latestDate = night.map(function (r) { return r.date; }).sort().pop();
      var cands = night.filter(function (r) { return r.date === latestDate; })
        .sort(function (a, b) { return Number(b.volume || 0) - Number(a.volume || 0); });
      var r = cands[0];
      return { night: { date: r.date, contract: r.contract_date,
        close: Number(r.close), pct: Number(r.spread_per),
        volume: Number(r.volume || 0) }, error: null };
    }).catch(function (e) { return { night: null, error: e.message }; });
  }
  function fetchTaiexRows() {
    return fetchDataset("TaiwanStockPrice", "TAIEX", daysAgo(400)).then(rowsFromPrice)
      .catch(function () { return null; });
  }
  function predProbCell(p) {
    if (!p) return "無資料";
    var cls = p.dir === "偏多" ? "up" : p.dir === "偏空" ? "down" : "flat";
    return '<span class="pred-prob ' + cls + '"><span class="pred-pct">' +
      p.prob.toFixed(0) + '%</span> <span class="pred-dir">' + p.dir + "</span></span>";
  }
  function predShowError(e) {
    predState.running = false;
    var btn = $("predRun"), cancel = $("predCancel");
    if (btn) btn.disabled = false;
    if (cancel) cancel.hidden = true;
    var prog = $("predProgress"); if (prog) prog.innerHTML = "";
    var el = $("predResult");
    if (el) el.innerHTML = '<div class="card"><b>預測更新失敗</b><br>' +
      esc(e && e.message ? e.message : String(e)) +
      '<br>舊快照保留，可按「立即更新」重試；若按鈕仍無反應，請重新整理頁面（Ctrl+F5）。</div>';
  }
  function runPrediction(manual) {
    if (predState.running) return Promise.resolve();
    // 即時回饋：在任何可能 throw 的邏輯之前先 disabled 按鈕並顯示進度，不可靜默
    var btn0 = $("predRun"), cancel0 = $("predCancel"), prog0 = $("predProgress");
    if (btn0) btn0.disabled = true;
    if (cancel0) cancel0.hidden = false;
    if (prog0) prog0.innerHTML = '<p class="note">更新中…正在準備預測資料</p>' +
      '<div class="progress"><i style="width:0%"></i></div>';
    var codes, el, prog, now, slotInfo;
    try {
      codes = watchCodesDedup();
      el = $("predResult"); prog = $("predProgress");
      now = taipeiNow();
      slotInfo = predictionSlotFor(now);
    } catch (e) { predShowError(e); return Promise.resolve(); }
    predState.slotInfo = slotInfo;
    if (!codes.length) {
      if (btn0) btn0.disabled = false;
      if (cancel0) cancel0.hidden = true;
      if (prog) prog.innerHTML = "";
      el.innerHTML = '<p class="empty">自選股是空的。請先到「自選股」加入股票，再回來算預測。</p>';
      predState.ran = true;
      return Promise.resolve();
    }
    predState.running = true; predState.cancel = false; predState.errors = [];
    prog.innerHTML = progressHtml(0, codes.length, "抓取市場因子（夜盤／美股／加權指數）與自選股");
    var market = { fetchedAt: now.date + " " + now.hhmm + "（台北）", slot: slotInfo.slot,
      slotLabel: slotInfo.label, us: [], usAvgPct: null, night: null,
      overnightPct: null, indexCloses: null, errors: [] };
    return Promise.all([fetchUsIndices(), fetchNightFutures(), fetchTaiexRows()])
      .then(function (res) {
        market.us = res[0].indices;
        market.errors = market.errors.concat(res[0].errors);
        var pcts = market.us.map(function (x) { return x.pct; })
          .filter(function (v) { return v != null && isFinite(v); });
        market.usAvgPct = pcts.length
          ? pcts.reduce(function (a, b) { return a + b; }, 0) / pcts.length : null;
        market.night = res[1].night;
        if (res[1].error) market.errors.push("台指期夜盤：" + res[1].error);
        market.overnightPct = overnightFactor(
          market.night ? market.night.pct : null, market.usAvgPct);
        var indexRows = res[2];
        predState.indexRows = indexRows && indexRows.length ? indexRows : null;
        if (!indexRows || !indexRows.length)
          market.errors.push("加權指數：FinMind 查無 TAIEX，相對強度因子缺席");
        else market.indexCloses = indexRows.slice(-90).map(function (r) {
          return { date: r.date, close: r.close };
        });
        predState.market = market;
        var results = [], done = 0, priceByCode = {};
        var chain = Promise.resolve();
        codes.forEach(function (code) {
          chain = chain.then(function () {
            if (predState.cancel) return;
            return Promise.all([
              fetchPriceRows(code, 600),
              fetchDataset("TaiwanStockInstitutionalInvestorsBuySell", code, daysAgo(30))
                .catch(function (e) { predState.errors.push(code + " 法人：" + e.message); return null; })
            ]).then(function (r2) {
              var rows = r2[0];
              priceByCode[code] = rows;
              var entry = computeScore(rows);
              var last = rows[rows.length - 1];
              if (last) {
                prices[code] = { name: nameOf(code), close: last.close,
                  changeAmt: isFinite(last.spread) ? last.spread : null, date: last.date,
                  market: securities[code] ? securities[code].market : "", source: "FinMind" };
                scoreCache[code] = entry;
              }
              var instRatio5 = null, instDate = null;
              if (r2[1]) {
                var sum = institutionalSummary(r2[1]);
                var d5 = sum.days.slice(-5);
                var vol5 = rows.slice(-5).reduce(function (a, x) { return a + x.volume; }, 0);
                if (d5.length && vol5)
                  instRatio5 = d5.reduce(function (a, d) { return a + d.total; }, 0) / vol5;
                if (sum.days.length) instDate = sum.days[sum.days.length - 1].date;
              }
              var rsPp = indexRows ? relativeStrengthPp(rows, indexRows, 20) : null;
              var pred = entry ? predictHorizons({ score: entry.score, rsPp: rsPp,
                instNetRatio5: instRatio5, overnightPct: market.overnightPct }) : null;
              results.push({ code: code, name: nameOf(code),
                close: last ? last.close : null, baseDate: last ? last.date : null,
                score: entry ? entry.score : null, rsPp: rsPp,
                instNetRatio5: instRatio5, instDate: instDate, pred: pred,
                backtest: rows.length >= 110 ? backtestPrediction(rows, indexRows) : null });
            }).catch(function (e) {
              predState.errors.push(code + "：" + e.message);
              results.push({ code: code, name: nameOf(code), error: e.message });
            }).then(function () {
              done++;
              prog.innerHTML = progressHtml(done, codes.length, "逐檔計算預測");
            });
          });
        });
        return chain.then(function () {
          predState.running = false; predState.ran = true;
          predState.results = results; predState.priceByCode = priceByCode;
          $("predRun").disabled = false; $("predCancel").hidden = true;
          prog.innerHTML = predState.cancel
            ? '<p class="note">已取消，顯示已完成的 ' + results.length + "/" + codes.length + " 檔。</p>" : "";
          savePrices(); renderAll();
          var okItems = {};
          results.forEach(function (r) {
            if (r.pred) okItems[r.code] = { close: r.close, baseDate: r.baseDate,
              probs: r.pred };
          });
          var baseDates = results.map(function (r) { return r.baseDate; })
            .filter(Boolean).sort();
          if (Object.keys(okItems).length && !predState.cancel) {
            savePredSnapshot({ date: now.date, slot: slotInfo.slot,
              ts: market.fetchedAt, baseDate: baseDates[baseDates.length - 1],
              market: { overnightPct: market.overnightPct, usAvgPct: market.usAvgPct,
                nightPct: market.night ? market.night.pct : null,
                indexCloses: market.indexCloses },
              items: okItems });
          }
          renderPrediction();
        });
      }).catch(function (e) { predShowError(e); });
  }

  /* 回測彙總當日快取：以逐檔代號+基準日+回測期間為 key，同日重繪不重算 */
  function getBacktestAggregate(results) {
    var key = (results || []).map(function (r) {
      return r.code + "@" + (r.baseDate || "") + ":" +
        (r.backtest ? r.backtest.from + "~" + r.backtest.to : "none");
    }).join("|");
    var c = predState.backtestAggCache;
    if (c && c.key === key) return c.agg;
    var agg = aggregateBacktests(results || []);
    predState.backtestAggCache = { key: key, agg: agg };
    return agg;
  }
  /* 逐檔回測明細（v0.5.5）：按鈕顯示 20 日，點開在該列下方插入整列寬明細
     （舊版 details 擠在最右窄欄逐字換行，改跨欄列四天期一行一列）。 */
  /* 判定結果文字（v0.5.6）：優先用 beatsBase，舊快取物件缺欄位時以
     hitRate/baseRate 現算；兩者缺一（資料缺漏）才顯示「—」。 */
  function backtestVerdictText(b) {
    if (!b) return "—";
    var beats = b.beatsBase != null ? b.beatsBase
      : (b.hitRate != null && b.baseRate != null) ? b.hitRate > b.baseRate : null;
    if (beats === false) return "<b>無優勢</b>";
    if (beats === true) return "優於基準";
    return "—";
  }
  function predBacktestCell(r) {
    if (!r.backtest) return "無資料";
    var b20 = r.backtest.horizons[20];
    return '<button type="button" class="pred-bt-btn" data-pred-bt="' + esc(r.code) +
      '" aria-expanded="false" title="點開四天期回測明細">20日 ' +
      (b20 && b20.hitRate != null ? b20.hitRate.toFixed(0) + "%" : "無資料") +
      ' <span class="pred-bt-arrow">▸</span></button>';
  }
  function predBacktestDetailRow(r) {
    if (!r.backtest) return "";
    var rows = PRED_HORIZONS.map(function (h) {
      var b = r.backtest.horizons[h];
      return "<tr><td>" + h + " 日</td><td>" +
        (b && b.hitRate != null ? b.hitRate.toFixed(1) + "%" : "無資料") + "</td><td>" +
        (b && b.baseRate != null ? b.baseRate.toFixed(1) + "%" : "無資料") + "</td><td>" +
        (b ? b.judged : "—") + "</td><td>" + (b ? b.neutral : "—") + "</td><td>" +
        backtestVerdictText(b) + "</td></tr>";
    }).join("");
    return '<tr class="pred-bt-row" data-pred-bt-row="' + esc(r.code) + '" hidden>' +
      '<td colspan="9"><div class="pred-bt-detail">' +
      '<div class="pred-bt-title">' + esc(r.code) + " " + esc(r.name) +
      " 回測明細（期間 " + esc(r.backtest.from) + " – " + esc(r.backtest.to) + "）</div>" +
      '<table class="pred-bt-tbl"><thead><tr><th>天期</th><th>命中率</th>' +
      "<th>永遠猜漲基準</th><th>判定</th><th>中性</th><th>判定結果</th></tr></thead>" +
      "<tbody>" + rows + "</tbody></table></div></td></tr>";
  }
  /* 批次匯出組裝（v0.5.8）：優先用預測更新已抓的價格/法人/市場因子，
     缺的逐檔補抓（循序抓取節流，沿用既有模式）；失敗回 error item 明標。 */
  function batchAiItem(code, exportedAt) {
    var r = (predState.results || []).filter(function (x) { return x.code === code; })[0] || {};
    var market = predState.market;
    var rows = predState.priceByCode[code] || null;
    var instRatio5 = r.instNetRatio5 != null ? r.instNetRatio5 : null;
    var instDate = r.instDate || null;
    var needPrice = !rows || rows.length < 65;
    var needInst = instRatio5 == null && !r.pred;
    var chain = Promise.resolve();
    if (needPrice) chain = chain.then(function () {
      return fetchPriceRows(code, 900).then(function (fetched) {
        rows = fetched;
        if (rows && rows.length) predState.priceByCode[code] = rows;
      });
    });
    if (needInst) chain = chain.then(function () {
      return fetchDataset("TaiwanStockInstitutionalInvestorsBuySell", code, daysAgo(30))
        .then(function (inst) {
          var sum = institutionalSummary(inst);
          var d5 = sum.days.slice(-5);
          var vol5 = (rows || []).slice(-5)
            .reduce(function (a, x) { return a + x.volume; }, 0);
          if (d5.length && vol5)
            instRatio5 = d5.reduce(function (a, d) { return a + d.total; }, 0) / vol5;
          if (sum.days.length) instDate = sum.days[sum.days.length - 1].date;
        }).catch(function () { /* 法人補抓失敗：因子以無資料計，檔內明標 */ });
    });
    return chain.then(function () {
      var entry = rows ? computeScore(rows) : null;
      if (!entry)
        return { code: code, name: nameOf(code),
          error: r.error || "歷史不足 65 個交易日，無法計算進場分數" };
      var snaps = loadPredSnapshots();
      var snap = snaps.length ? snaps[snaps.length - 1] : null;
      var indexRows = predState.indexRows ||
        (market && market.indexCloses ? market.indexCloses
          : (snap && snap.market ? snap.market.indexCloses : null));
      var rsPp = r.rsPp != null ? r.rsPp
        : (indexRows ? relativeStrengthPp(rows, indexRows, 20) : null);
      var overnightPct = market ? market.overnightPct
        : (snap && snap.market ? snap.market.overnightPct : null);
      var snapshotLabel = market ? market.fetchedAt + " " + market.slotLabel
        : (snap ? snap.date + " " + snap.slot + " 版" : null);
      var lastRow = rows[rows.length - 1];
      return { code: code, name: nameOf(code), data: {
        code: code, name: nameOf(code),
        market: securities[code] ? securities[code].market : "",
        industry: securities[code] ? securities[code].industry : "",
        baseDate: entry.date, close: lastRow ? lastRow.close : null,
        exportedAt: exportedAt, entry: entry,
        factors: { rsPp: rsPp, instNetRatio5: instRatio5,
          overnightPct: overnightPct, snapshotLabel: snapshotLabel },
        pred: predictHorizons({ score: entry.score, rsPp: rsPp,
          instNetRatio5: instRatio5, overnightPct: overnightPct }, PRED_HORIZONS_AI),
        predBacktest: backtestPrediction(rows, indexRows, PRED_HORIZONS_AI),
        scoreBacktest: backtestScore(rows),
        sources: { priceDate: entry.date, instDate: instDate,
          indexDate: indexRows && indexRows.length
            ? indexRows[indexRows.length - 1].date : null,
          snapshotLabel: snapshotLabel }
      } };
    }).catch(function (e) {
      return { code: code, name: nameOf(code), error: e.message };
    });
  }
  function runBatchAiExport(mode) {
    if (predState.batchRunning) return;
    var codes = predSelectedCodes(
      (predState.results || []).map(function (r) { return r.code; }),
      predState.selected);
    var status = $("predBatchStatus"), prog = $("predBatchProgress");
    if (!codes.length) {
      if (status) status.textContent = "尚未勾選任何股票，請先勾選再批次匯出。";
      return;
    }
    predState.batchRunning = true; predState.batchCancel = false;
    var exportBtn = $("predBatchExport"), copyBtn = $("predBatchCopy");
    var cancelBtn = $("predBatchCancel");
    if (exportBtn) exportBtn.disabled = true;
    if (copyBtn) copyBtn.disabled = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (status) status.textContent = "批次組裝中…";
    var now = aiExportNow();
    var items = [], done = 0;
    var chain = Promise.resolve();
    codes.forEach(function (code) {
      chain = chain.then(function () {
        if (predState.batchCancel) return;
        return batchAiItem(code, now.text).then(function (item) {
          items.push(item);
        }).then(function () {
          done++;
          if (prog) prog.innerHTML =
            progressHtml(done, codes.length, "逐檔組裝 AI研判（缺資料才補抓）");
        });
      });
    });
    chain.then(function () {
      predState.batchRunning = false;
      if (cancelBtn) cancelBtn.hidden = true;
      if (prog) prog.innerHTML = "";
      updatePredSelectionUi();
      if (predState.batchCancel) {
        if (status) status.textContent = "已取消批次匯出（完成 " + items.length +
          "/" + codes.length + " 檔），未產生檔案。";
        return;
      }
      var markdown = buildBatchAiExportMarkdown(items, { exportedAt: now.text });
      var filename = batchAiExportFilename(items.length, now.stamp);
      var failCount = items.filter(function (x) { return x.error; }).length;
      if (mode === "copy") {
        var showFallback = function () {
          var box = $("predBatchFallback"), ta = $("predBatchText");
          if (box && ta) { box.hidden = false; ta.value = markdown; ta.focus(); ta.select(); }
          if (status) status.textContent = "複製失敗，請選取下方文字手動複製。";
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(markdown).then(function () {
            if (status) status.textContent = "批次全文已複製（" + items.length + " 檔" +
              (failCount ? "，含失敗 " + failCount + " 檔明標" : "") + "）。";
          }, showFallback);
        } else showFallback();
      } else {
        download(filename, markdown, "text/markdown;charset=utf-8");
        if (status) status.textContent = "已匯出 " + filename +
          (failCount ? "（含失敗 " + failCount + " 檔，檔內明標）" : "");
      }
    }).catch(function (e) {
      predState.batchRunning = false;
      if (cancelBtn) cancelBtn.hidden = true;
      if (prog) prog.innerHTML = "";
      updatePredSelectionUi();
      if (status) status.textContent = "批次匯出失敗：" + e.message;
    });
  }
  function updatePredSelectionUi() {
    var codes = (predState.results || []).map(function (r) { return r.code; });
    var n = predSelectedCodes(codes, predState.selected).length;
    var count = $("predSelCount");
    if (count) count.textContent = "已勾選 " + n + " / " + codes.length + " 檔";
    var exportBtn = $("predBatchExport"), copyBtn = $("predBatchCopy");
    if (exportBtn) exportBtn.disabled = !n || predState.batchRunning;
    if (copyBtn) copyBtn.disabled = !n || predState.batchRunning;
    Array.prototype.forEach.call(document.querySelectorAll("[data-pred-check]"),
      function (box) { box.checked = !!predState.selected[box.getAttribute("data-pred-check")]; });
  }
  function renderPrediction() {
    var el = $("predResult");
    var market = predState.market, results = predState.results;
    var snaps = loadPredSnapshots();
    var now = taipeiNow();
    var slotInfo = predState.slotInfo || predictionSlotFor(now);
    var html = "";
    if (market) {
      html += '<div class="summary">' +
        market.us.map(function (x) {
          return '<div class="box"><span>' + esc(x.name) + "（" + esc(x.date) + "）</span><b class=\"" +
            (x.pct >= 0 ? "up" : "down") + '">' + (x.pct >= 0 ? "+" : "") +
            x.pct.toFixed(2) + "%</b><span>" + fmt(x.close, 0) + "</span></div>";
        }).join("") +
        (market.night ? '<div class="box"><span>台指期夜盤 ' + esc(String(market.night.contract)) +
          "（" + esc(market.night.date) + '）</span><b class="' +
          (market.night.pct >= 0 ? "up" : "down") + '">' + (market.night.pct >= 0 ? "+" : "") +
          market.night.pct.toFixed(2) + "%</b><span>收 " + fmt(market.night.close, 0) + "</span></div>"
          : '<div class="box"><span>台指期夜盤</span><b>無資料</b><span>隔夜因子只用美股</span></div>') +
        '<div class="box"><span>隔夜因子（夜盤與美股平均）</span><b>' +
        (market.overnightPct == null ? "無資料"
          : (market.overnightPct >= 0 ? "+" : "") + market.overnightPct.toFixed(2) + "%") +
        "</b></div></div>";
    }
    html += '<p class="note">目前版本：<b>' + esc(slotInfo.label) + "</b>" +
      (market ? "，抓取時間 " + esc(market.fetchedAt) : "") +
      (slotInfo.note ? "。" + esc(slotInfo.note) : "") +
      "。三時點（07:10 夜盤＋美股／16:00 收盤／21:00 法人）只在你開啟 app 時依當下時間自動抓對應版本，" +
      "瀏覽器關閉時不會背景抓取（靜態 PWA 無伺服器排程，與 Muse 版股海明燈不同）；下次開啟自動更新，也可按「立即更新」。" +
      "美股資料 FinMind 每日約 08:00 更新，07:10 開啟時美股指數可能是前一交易日值，請看各指數日期。" +
      "法人資料公布時間不一，21:00 版若當日法人未公布，法人因子用最近公布日（表內標日期）。</p>";
    if (market && market.errors.length)
      html += '<p class="warn">市場因子缺漏：' + market.errors.map(esc).join("；") + "</p>";
    if (predState.errors.length)
      html += '<p class="warn">逐檔失敗：' + predState.errors.map(esc).join("；") + "</p>";
    if (results && results.length) {
      var resultCodes = results.map(function (r) { return r.code; });
      // 勾選只保留仍在表內的代號（自選變動/重跑後不留幽靈勾選）
      predState.selected = predSelectionAll(
        predSelectedCodes(resultCodes, predState.selected), true);
      var selCount = predSelectedCodes(resultCodes, predState.selected).length;
      html += '<div class="row wrap gap pred-batch-bar">' +
        '<button type="button" class="btn small" id="predSelectAll">全選</button>' +
        '<button type="button" class="btn small" id="predSelectNone">取消全選</button>' +
        '<span class="note" id="predSelCount">已勾選 ' + selCount + " / " +
        results.length + " 檔</span>" +
        '<button type="button" class="btn small primary" id="predBatchExport"' +
        (selCount ? "" : " disabled") + ">批次匯出 AI研判（Markdown）</button>" +
        '<button type="button" class="btn small" id="predBatchCopy"' +
        (selCount ? "" : " disabled") + ">複製批次全文</button>" +
        '<button type="button" class="btn small" id="predBatchCancel" hidden>取消批次</button>' +
        '<span class="note" id="predBatchStatus" role="status"></span></div>' +
        '<div id="predBatchProgress"></div>' +
        '<div id="predBatchFallback" hidden><p class="note">複製失敗，請選取下方文字手動複製：</p>' +
        '<textarea id="predBatchText" readonly rows="12" ' +
        'style="width:100%;box-sizing:border-box;font-family:monospace"></textarea></div>' +
        '<div class="tablewrap pred-tablewrap"><table class="tbl pred-tbl">' +
        '<colgroup><col class="pc-check"><col class="pc-stock"><col class="pc-close"><col class="pc-score">' +
        '<col class="pc-prob"><col class="pc-prob"><col class="pc-prob"><col class="pc-prob">' +
        '<col class="pc-bt"></colgroup>' +
        '<thead><tr><th>勾選</th><th>股票</th><th>收盤</th>' +
        "<th>分數</th><th>1日</th><th>5日</th><th>10日</th><th>20日</th>" +
        "<th>回測</th></tr></thead><tbody>" +
        results.map(function (r) {
          var checkCell = '<td class="pred-check-cell">' +
            '<input type="checkbox" class="pred-check" data-pred-check="' + esc(r.code) +
            '" aria-label="勾選 ' + esc(r.code) + " " + esc(r.name) + ' 批次匯出"' +
            (predState.selected[r.code] ? " checked" : "") + "></td>";
          var stockCell = '<span class="pred-code">' + esc(r.code) + '</span>' +
            '<span class="pred-name">' + esc(r.name) + "</span>";
          if (!r.pred) return '<tr data-pred-code="' + esc(r.code) + '" style="cursor:pointer">' +
            checkCell + "<td>" + stockCell + '</td><td colspan="7">' +
            esc(r.error || "歷史不足 65 個交易日，無法預測") + "</td></tr>";
          return '<tr data-pred-code="' + esc(r.code) + '" style="cursor:pointer">' +
            checkCell + "<td>" + stockCell + '</td><td><span class="pred-close">' + fmt(r.close) + "</span>" +
            '<span class="pred-date" title="基準日 ' + esc(r.baseDate || "") + '">' +
            esc(String(r.baseDate || "").slice(5)) + "</span></td><td>" +
            r.score + "</td>" +
            PRED_HORIZONS.map(function (h) { return "<td>" + predProbCell(r.pred[h]) + "</td>"; }).join("") +
            "<td>" + predBacktestCell(r) + "</td></tr>" + predBacktestDetailRow(r);
        }).join("") + "</tbody></table></div>" +
        '<p class="note">機率為未來 N 個交易日收盤高於基準日收盤的模型機率；≥55% 偏多、≤45% 偏空、其餘中性。收盤下小字為基準日（月-日）；點列進個股分析（點勾選框不會跳轉）；「回測」欄點開在該列下方看逐檔四天期明細（含基準），再點一次收合。勾選後可批次匯出所選檔的完整 AI研判（合併一個 Markdown，含目錄與逐檔章節），或複製批次全文；優先用本次預測已抓資料組裝，缺的逐檔補抓（進度顯示、可取消），失敗檔在檔內明標。</p>';
    } else if (!predState.running) {
      var todaySnaps = snaps.filter(function (s) { return s.date === now.date; });
      html += '<p class="empty">' + (todaySnaps.length
        ? "今日已有 " + todaySnaps.length + " 版預測快照（" +
          todaySnaps.map(function (s) { return s.slot; }).join("、") +
          "），按「立即更新」重新抓取目前時點版本。"
        : "尚未計算。開啟 app 會依目前時間自動抓對應版本，或按「立即更新」。") + "</p>";
    }
    // 當日三版差異（1日機率）
    var daySnaps = snaps.filter(function (s) { return s.date === now.date; });
    if (daySnaps.length > 1) {
      var slotLabel = { morning: "07:10", close: "16:00", inst: "21:00" };
      html += "<h3>今日版本差異（1 日上漲機率）</h3>" +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>股票</th>' +
        daySnaps.map(function (s) { return "<th>" + slotLabel[s.slot] + " 版</th>"; }).join("") +
        "</tr></thead><tbody>" +
        watchCodesDedup().map(function (code) {
          return "<tr><td>" + esc(code) + " " + esc(nameOf(code)) + "</td>" +
            daySnaps.map(function (s) {
              var it = s.items[code];
              return "<td>" + (it && it.probs[1] ? predProbCell(it.probs[1]) : "—") + "</td>";
            }).join("") + "</tr>";
        }).join("") + "</tbody></table></div>" +
        '<p class="note">版本間差異來自新資訊：07:10 版加入夜盤／美股隔夜因子，16:00 版換入當日收盤，21:00 版換入當日法人。' +
        daySnaps.map(function (s) {
          return slotLabel[s.slot] + " 版隔夜因子 " +
            (s.market && s.market.overnightPct != null
              ? (s.market.overnightPct >= 0 ? "+" : "") + s.market.overnightPct.toFixed(2) + "%" : "無資料");
        }).join("；") + "。</p>";
    }

    // 歷史回測正確率（自選股彙總）——與下方快照累積命中率區分
    if (results && results.length) {
      var agg = getBacktestAggregate(results);
      if (agg) {
        var weakAgg = PRED_HORIZONS.filter(function (h) {
          return agg.horizons[h].beatsBase === false;
        });
        html += "<h3>歷史回測正確率（自選股彙總，歷史逐日模擬）</h3>" +
          '<div class="tablewrap"><table class="tbl"><thead><tr><th>天期</th><th>回測命中率</th>' +
          "<th>永遠猜漲基準</th><th>差（百分點）</th><th>方向性樣本</th><th>中性</th><th>判定</th></tr></thead><tbody>" +
          PRED_HORIZONS.map(function (h) {
            var b = agg.horizons[h];
            return "<tr><td>" + h + " 個交易日</td><td>" +
              (b.hitRate == null ? "無資料" : b.hitRate.toFixed(1) + "%") + "</td><td>" +
              (b.baseRate == null ? "無資料" : b.baseRate.toFixed(1) + "%") + "</td><td>" +
              (b.edge == null ? "無資料" : (b.edge >= 0 ? "+" : "") + b.edge.toFixed(1)) +
              "</td><td>" + b.judged + "</td><td>" + b.neutral + "</td><td>" +
              (b.beatsBase == null ? "無資料" : b.beatsBase ? "優於基準" : "<b>無優勢</b>") +
              "</td></tr>";
          }).join("") + "</tbody></table></div>" +
          '<p class="note">彙總 ' + agg.stocks + " 檔自選股" +
          (agg.skipped ? "（另 " + agg.skipped + " 檔歷史不足未納入）" : "") +
          "，回測期間 " + esc(agg.from || "無資料") + " – " + esc(agg.to || "無資料") +
          "（逐檔期間略有不同）；命中率以方向性樣本加權彙總（非逐檔平均）。" +
          "口徑：逐日只用當日以前資料模擬（無未來函數），只含進場分數＋相對強度" +
          "（法人／隔夜因子無歷史序列，與上方即時預測口徑不同）；" +
          "命中＝偏多且之後報酬&gt;0 或偏空且報酬&lt;0（未含息），中性不計命中率分母、另外列；" +
          "逐日重疊樣本（相鄰日天期重疊），有效獨立樣本較少，命中率僅供參考。" +
          (weakAgg.length ? "<b>注意：" + weakAgg.join("、") +
            " 日天期彙總命中率未優於「永遠猜漲」基準，此天期預測無優勢，請勿依賴。</b>" : "") +
          "此為歷史模擬，與下方「預測快照累積命中率」（上線後每日預測的真實結果對照）不同。</p>";
      }
    }
    // 快照真實命中率
    if (snaps.length && Object.keys(predState.priceByCode).length) {
      var ev = evaluatePredictionSnapshots(snaps, predState.priceByCode);
      html += "<h3>預測快照累積命中率（上線後真實結果對照）</h3>" +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>天期</th><th>已判定</th><th>命中率</th><th>中性</th><th>尚未到期</th></tr></thead><tbody>' +
        PRED_HORIZONS.map(function (h) {
          var s = ev[h];
          return "<tr><td>" + h + " 個交易日</td><td>" + s.judged + "</td><td>" +
            (s.hitRate == null ? "無資料（樣本不足）" : s.hitRate.toFixed(1) + "%") +
            "</td><td>" + s.neutral + "</td><td>" + s.pending + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        '<p class="note">快照共 ' + snaps.length + " 版（保留最近 180 天），同一天只取一版計（法人版優先）避免重複；" +
        "初期樣本少，命中率僅供參考，累積越久越有意義。</p>";
    }
    html += srcNote("模型：上漲機率 = 50 + 22×tanh(z)，夾 5–95%。z 權重（1/5/10/20 日）：進場分數 0.9/1.1/1.2/1.3、" +
      "相對強度（近20日跑贏加權指數百分點÷10，夾±1）0.5/0.7/0.8/0.9、法人（近5日淨買超占量×20，夾±1）0.6/0.6/0.5/0.4、" +
      "隔夜因子（夜盤與美股三大指數平均漲跌÷2，夾±1）1.2/0.3/0.1/0。缺因子以 0 計並在上方明說。" +
      "個股分析 AI研判另有 60 日（約一季）單檔預測，權重比照 20 日趨勢延長（分數 1.4、相對強度 1.0、法人 0.3、隔夜 0）；本分頁自選表與快照維持四天期。" +
      "回測只含分數＋相對強度（法人/隔夜無歷史序列），與即時預測口徑不同，命中率未優於「永遠猜漲」基準時請勿依賴。" +
      "來源：FinMind（台股價格／法人／台指期夜盤 TaiwanFuturesDaily／美股 USStockPrice）。" +
      "機率預測非買賣建議、不給目標價、不保證漲跌。");
    el.innerHTML = html;
    Array.prototype.forEach.call(el.querySelectorAll("[data-pred-code]"), function (tr) {
      tr.addEventListener("click", function () { openAnalysis(tr.getAttribute("data-pred-code")); });
    });
    Array.prototype.forEach.call(el.querySelectorAll("[data-pred-bt]"), function (btn) {
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var row = el.querySelector('[data-pred-bt-row="' + btn.getAttribute("data-pred-bt") + '"]');
        if (!row) return;
        var open = row.hidden;
        row.hidden = !open;
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        var arrow = btn.querySelector(".pred-bt-arrow");
        if (arrow) arrow.textContent = open ? "▾" : "▸";
      });
    });
    Array.prototype.forEach.call(el.querySelectorAll(".pred-bt-row"), function (row) {
      row.addEventListener("click", function (ev) { ev.stopPropagation(); });
    });
    // 勾選批次匯出（v0.5.8）：點勾選框不觸發列跳轉
    Array.prototype.forEach.call(el.querySelectorAll("[data-pred-check]"), function (box) {
      box.addEventListener("click", function (ev) { ev.stopPropagation(); });
      box.addEventListener("change", function () {
        predState.selected = predSelectionToggle(
          predState.selected, box.getAttribute("data-pred-check"), box.checked);
        updatePredSelectionUi();
      });
    });
    var selAll = el.querySelector("#predSelectAll");
    if (selAll) selAll.addEventListener("click", function () {
      predState.selected = predSelectionAll(
        (predState.results || []).map(function (r) { return r.code; }), true);
      updatePredSelectionUi();
    });
    var selNone = el.querySelector("#predSelectNone");
    if (selNone) selNone.addEventListener("click", function () {
      predState.selected = predSelectionAll([], false);
      updatePredSelectionUi();
    });
    var batchExport = el.querySelector("#predBatchExport");
    if (batchExport) batchExport.addEventListener("click", function () {
      runBatchAiExport("download");
    });
    var batchCopy = el.querySelector("#predBatchCopy");
    if (batchCopy) batchCopy.addEventListener("click", function () {
      runBatchAiExport("copy");
    });
    var batchCancel = el.querySelector("#predBatchCancel");
    if (batchCancel) batchCancel.addEventListener("click", function () {
      predState.batchCancel = true;
    });
  }
  function maybeAutoPrediction() {
    try {
      var now = taipeiNow();
      var slotInfo = predictionSlotFor(now);
      var snaps = loadPredSnapshots();
      var has = snaps.some(function (s) { return s.date === now.date && s.slot === slotInfo.slot; });
      if (!has && watchCodesDedup().length) runPrediction(false);
      else renderPrediction();
    } catch (e) { predShowError(e); }
  }


  /* ---------- 事件綁定 ---------- */
  function renderAll() { renderWatch(); renderPortfolio(); }

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
    t.addEventListener("click", function () {
      switchTab(t.getAttribute("data-tab"));
      if (t.getAttribute("data-tab") === "alerts" && !alertsState.ran) runAlerts();
      if (t.getAttribute("data-tab") === "report") generateReport();
      if (t.getAttribute("data-tab") === "predict" && !predState.ran && !predState.running) maybeAutoPrediction();
    });
  });

  $("refreshBtn").addEventListener("click", refreshPrices);
  $("groupSelect").addEventListener("change", function () {
    state.activeGroupId = Number(this.value); saveState(); renderWatch();
  });
  $("groupAdd").addEventListener("click", function () {
    var name = prompt("新組合名稱", "組合" + (state.groups.length + 1));
    if (!name) return;
    var id = state.groups.reduce(function (m, g) { return Math.max(m, g.id); }, 0) + 1;
    state.groups.push({ id: id, name: name.trim(), items: [] });
    state.activeGroupId = id; saveState(); renderWatch();
  });
  $("groupRename").addEventListener("click", function () {
    var g = activeGroup();
    var name = prompt("組合改名", g.name);
    if (!name) return;
    g.name = name.trim(); saveState(); renderWatch();
  });
  $("groupDelete").addEventListener("click", function () {
    if (state.groups.length <= 1) { alert("至少保留一個組合。"); return; }
    var g = activeGroup();
    if (!confirm("刪除組合「" + g.name + "」？組合內 " + g.items.length + " 檔自選會一併移除（其他組合不受影響）。")) return;
    state.groups = state.groups.filter(function (x) { return x.id !== g.id; });
    state.activeGroupId = state.groups[0].id;
    saveState(); renderWatch();
  });
  function moveGroup(dir) {
    var i = state.groups.findIndex(function (g) { return g.id === state.activeGroupId; });
    var j = i + dir;
    if (i < 0 || j < 0 || j >= state.groups.length) return;
    var t = state.groups[i]; state.groups[i] = state.groups[j]; state.groups[j] = t;
    saveState(); renderWatch();
  }
  $("groupUp").addEventListener("click", function () { moveGroup(-1); });
  $("groupDown").addEventListener("click", function () { moveGroup(1); });

  attachAutocomplete($("watchInput"), $("watchSuggest"));
  attachAutocomplete($("posCode"), $("posSuggest"));
  attachAutocomplete($("searchInput"), $("searchSuggest"), function (code) { openAnalysis(code); });

  $("watchAddForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var r = resolveInput($("watchInput").value);
    if (!r) { alert("找不到這檔。請先更新行情，或輸入正確代號。"); return; }
    if (r.ambiguous) { alert("名稱符合多檔（" + r.ambiguous.join("、") + "），請改輸入代號或從建議清單選。"); return; }
    var g = activeGroup();
    if (g.items.indexOf(r) >= 0) { alert(r + " 已在「" + g.name + "」裡。"); return; }
    g.items.push(r);
    $("watchInput").value = "";
    saveState(); renderWatch();
  });

  $("posForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var r = resolveInput($("posCode").value);
    if (!r || r.ambiguous) { alert("請輸入正確代號，或從建議清單選一檔。"); return; }
    var shares = Number($("posShares").value);
    if (!isFinite(shares) || shares < 0) { alert("股數請填 0 以上數字。"); return; }
    var costRaw = $("posCost").value.trim();
    var avgCost = costRaw === "" ? null : Number(costRaw);
    if (avgCost !== null && (!isFinite(avgCost) || avgCost < 0)) { alert("平均成本請填 0 以上數字或留空。"); return; }
    if (editingCode) {
      state.portfolio = state.portfolio.filter(function (p) { return p.code !== editingCode; });
      editingCode = null;
      $("posSubmit").textContent = "新增持股";
      $("posCancel").hidden = true;
    }
    var found = state.portfolio.filter(function (p) { return p.code === r; })[0];
    if (found) { found.shares = shares; found.avgCost = avgCost; }
    else state.portfolio.push({ code: r, shares: shares, avgCost: avgCost });
    $("posCode").value = ""; $("posShares").value = ""; $("posCost").value = "";
    saveState(); renderPortfolio();
  });
  $("posCancel").addEventListener("click", function () {
    editingCode = null;
    $("posCode").value = ""; $("posShares").value = ""; $("posCost").value = "";
    $("posSubmit").textContent = "新增持股";
    $("posCancel").hidden = true;
  });

  $("searchForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var r = resolveInput($("searchInput").value);
    if (!r) { $("searchResult").innerHTML = '<p class="empty">找不到這檔。請先更新行情，或確認代號／名稱。</p>'; return; }
    if (r.ambiguous) {
      $("searchResult").innerHTML = '<p class="empty">名稱符合多檔，請選一檔（不會自動猜）：</p>' +
        '<div class="row gap wrap">' + r.ambiguous.map(function (c) {
          return '<button type="button" class="btn small" data-pick="' + esc(c) + '">' +
            esc(c) + " " + esc(nameOf(c)) + "</button>";
        }).join("") + "</div>";
      Array.prototype.forEach.call($("searchResult").querySelectorAll("[data-pick]"), function (b) {
        b.addEventListener("click", function () { openAnalysis(b.getAttribute("data-pick")); });
      });
      return;
    }
    openAnalysis(r);
  });

  attachAutocomplete($("cmpInputA"), $("cmpSuggestA"));
  attachAutocomplete($("cmpInputB"), $("cmpSuggestB"));
  attachAutocomplete($("btInput"), $("btSuggest"));
  attachAutocomplete($("dcaInput"), $("dcaSuggest"));
  $("compareForm").addEventListener("submit", function (ev) { ev.preventDefault(); runCompare(); });
  $("btForm").addEventListener("submit", function (ev) { ev.preventDefault(); runBacktest(); });
  $("dcaForm").addEventListener("submit", function (ev) { ev.preventDefault(); runDca(); });
  $("alertsRun").addEventListener("click", runAlerts);
  $("alertsCancel").addEventListener("click", function () { alertsState.cancel = true; });
  $("screenForm").addEventListener("submit", function (ev) { ev.preventDefault(); runScreen(); });
  $("screenCancel").addEventListener("click", function () { screenState.cancel = true; });
  $("screenSort").addEventListener("change", renderScreenResults);
  if ($("predRun")) $("predRun").addEventListener("click", function () { runPrediction(true); });
  if ($("predCancel")) $("predCancel").addEventListener("click", function () { predState.cancel = true; });
  $("reportGen").addEventListener("click", generateReport);
  $("reportCopy").addEventListener("click", function () {
    if (!lastReport) generateReport();
    function done() { alert("報告已複製到剪貼簿。"); }
    if (navigator.clipboard && navigator.clipboard.writeText)
      navigator.clipboard.writeText(lastReport).then(done, function () { fallbackCopy(); });
    else fallbackCopy();
    function fallbackCopy() {
      var ta = document.createElement("textarea");
      ta.value = lastReport; document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); done(); }
      catch (e) { alert("複製失敗，請手動選取預覽文字複製。"); }
      ta.remove();
    }
  });
  $("reportDownload").addEventListener("click", function () {
    if (!lastReport) generateReport();
    download("taiwan-stock-tracer-report-" + stamp() + ".md", lastReport, "text/markdown;charset=utf-8");
  });

  $("exportJson").addEventListener("click", function () {
    download("gu-hai-ming-deng-" + stamp() + ".json", exportJSON(state), "application/json");
  });
  $("exportCsv").addEventListener("click", function () {
    download("gu-hai-ming-deng-" + stamp() + ".csv", exportCSV(state), "text/csv;charset=utf-8");
  });
  $("importJsonFile").addEventListener("change", function () { readFile(this, parseImportJSON, "JSON"); });
  $("importCsvFile").addEventListener("change", function () { readFile(this, parseImportCSV, "CSV"); });

  function statusHint() {
    var n = neededCodes().length;
    var namePart = Object.keys(securities).length
      ? "名稱表 " + Object.keys(securities).length + " 檔已載入" +
        (secFetchedDate ? "（產業分類資料 " + secFetchedDate + "）" : "") + "；" +
        (secStaleNote ? secStaleNote + "；" : "")
      : "名稱表載入中；";
    if (priceMeta) {
      setStatus(namePart + "顯示快取行情，資料日期 " + priceMeta.dataDate + "（" +
        (priceMeta.sources || []).join("＋") + " 盤後）。按「更新行情」將逐檔抓自選＋持股共 " +
        n + " 檔（約 " + (n + 1) + " 個 FinMind 請求，免費額度有限，檔數多時較慢）。");
    } else {
      setStatus(namePart + "價格尚未載入：按右上「更新行情」逐檔抓自選＋持股共 " + n +
        " 檔盤後價（約 " + (n + 1) + " 個 FinMind 請求，免費額度有限）。未更新前價格顯示「無資料」是預期行為。");
    }
  }
  renderAll();
  statusHint();
  try { renderPrediction(); } catch (e) { predShowError(e); }
  maybeAutoPrediction();
  // 開啟 app 自動抓一次名稱表（當日快取有效則不重抓）；失敗退回代號顯示，不卡其他功能
  if (!(secFetchedDate === todayStr() && Object.keys(securities).length)) {
    fetchSecurities().then(function () {
      renderAll();
      if (analysis.code) renderAnalysisShell();
      statusHint();
    }).catch(function (e) {
      setStatus((secStaleNote || ("名稱表載入失敗（" + e.message + "）")) + "，目前" +
        (Object.keys(securities).length ? "顯示快取名稱與產業分類" : "僅顯示代號") +
        "；按右上「更新行情」可重試。價格需按「更新行情」逐檔抓取。", true);
    });
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(function () { /* 離線殼註冊失敗不影響使用 */ });
  }
})();
