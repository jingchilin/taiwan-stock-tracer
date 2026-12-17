"use strict";
/* Taiwan Stock Tracer v0.2.0 — 純前端，個人資料只存 localStorage。
   純函式（匯出/匯入/分數）與 DOM 分離，方便 node 測試 round-trip。 */

/* ================= 純函式區（可被 node require 測試） ================= */

var SCHEMA_VERSION = 1;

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
  var verdict = score >= 65 ? "偏多" : score >= 45 ? "觀望" : "偏弱";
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
   訊號日 = 分數 >=65（偏多）；正確 = 之後 20 個交易日報酬 > 0。
   對照組 = 任一天買入（同期間所有可評估日）。 */
function backtestScore(rows) {
  if (!rows || rows.length < 90) return null;
  var sig = [], ctrl = [];
  for (var i = 64; i < rows.length; i++) {
    if (i + 20 >= rows.length) break;
    var s = computeScore(rows.slice(0, i + 1));
    if (!s) continue;
    var r5 = rows[i + 5].close / rows[i].close - 1;
    var r10 = rows[i + 10].close / rows[i].close - 1;
    var r20 = rows[i + 20].close / rows[i].close - 1;
    ctrl.push(r20);
    if (s.score >= 65) sig.push({ date: rows[i].date, score: s.score, r5: r5, r10: r10, r20: r20 });
  }
  if (!ctrl.length) return null;
  function avg(a, k) { return a.length ? a.reduce(function (x, y) { return x + (k ? y[k] : y); }, 0) / a.length : null; }
  var correct = sig.filter(function (x) { return x.r20 > 0; }).length;
  var ctrlCorrect = ctrl.filter(function (x) { return x > 0; }).length;
  return {
    signals: sig.length, correct: correct, wrong: sig.length - correct,
    hitRate: sig.length ? correct / sig.length * 100 : null,
    avg5: avg(sig, "r5"), avg10: avg(sig, "r10"), avg20: avg(sig, "r20"),
    controlDays: ctrl.length, controlHitRate: ctrlCorrect / ctrl.length * 100,
    controlAvg20: avg(ctrl),
    from: rows[64].date, to: rows[rows.length - 21].date,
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
    backtestScore: backtestScore, dividendAdjustedReturn: dividendAdjustedReturn
  };
}

/* ================= 瀏覽器 UI 區 ================= */
if (typeof document !== "undefined") (function () {
  var LS_STATE = "ghmd-pwa-state-v1";
  var LS_PRICES = "ghmd-pwa-prices-v1";
  var LS_SEC = "ghmd-pwa-securities-v1";
  var state = loadState();
  var prices = loadPrices(); // code -> {name,close,changeAmt,date,market,source}
  var priceMeta = prices.__meta || null;
  delete prices.__meta;
  var scoreCache = {}; // code -> scoreObj|null|'loading'
  var securities = loadSecurities(); // code -> {name, market}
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
    try { return JSON.parse(localStorage.getItem(LS_SEC) || "{}"); } catch (e) { return {}; }
  }
  function saveSecurities() {
    try { localStorage.setItem(LS_SEC, JSON.stringify(securities)); } catch (e) { /* quota */ }
  }

  /* ---------- 行情抓取 ----------
     實測（2026-12-16）：證交所/櫃買中心 openapi 無 CORS 標頭，瀏覽器 fetch 會被擋；
     FinMind 有 Access-Control-Allow-Origin: *，故 PWA 版行情走 FinMind：
     TaiwanStockInfo 建名稱表（自動完成），TaiwanStockPrice 逐檔抓盤後歷史
     （最新收盤＋漲跌＋進場時機分數一次取得）。抓不到保留上次快取並標示日期。 */
  function fetchJSON(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  var FINMIND = "https://api.finmindtrade.com/api/v4/data";
  function fetchSecurities() {
    return fetchJSON(FINMIND + "?dataset=TaiwanStockInfo").then(function (j) {
      var map = {};
      (j.data || []).forEach(function (r) {
        var code = normalizeCode(r.stock_id);
        if (!code || map[code]) return;
        map[code] = {
          name: r.stock_name || "",
          market: r.type === "tpex" ? "上櫃" : r.type === "twse" ? "上市" : (r.type || "")
        };
      });
      if (Object.keys(map).length) { securities = map; saveSecurities(); }
      return map;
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
    setStatus("正在抓取 FinMind 名稱表與自選／持股盤後行情…");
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
        '<div class="meta">' + (p ? esc(p.market) + "・" + esc(p.date) + "・" + esc(p.source) : "尚無行情，請更新行情") +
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
    return fetch(url, { cache: "no-store" }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || (j.status && j.status !== 200))
          throw new Error(finmindError(r.status, j.msg));
        return j.data || [];
      });
    }).catch(function (e) {
      if (/FinMind|額度/.test(e.message)) throw e;
      throw new Error("網路連線失敗（" + e.message + "），請確認網路後重試。");
    });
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

  var DATASETS = {
    price:    { ds: "TaiwanStockPrice", days: 900 },
    inst:     { ds: "TaiwanStockInstitutionalInvestorsBuySell", days: 60 },
    revenue:  { ds: "TaiwanStockMonthRevenue", days: 800 },
    fin:      { ds: "TaiwanStockFinancialStatements", days: 1100 },
    per:      { ds: "TaiwanStockPER", days: 400 },
    dividend: { ds: "TaiwanStockDividend", days: 900 }
  };
  function openAnalysis(code) {
    analysis = { code: code, sub: "overview", data: {}, errors: {}, loading: {}, newsDate: null };
    switchTab("search");
    renderAnalysisShell();
    var cached = loadAnalysisCache(code);
    if (cached) {
      analysis.data = cached;
      analysis.fromCache = true;
      renderAnalysisBody();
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

  var SUBS = [["overview", "總覽"], ["kline", "K線工作台"], ["inst", "法人動向"],
    ["fund", "基本面"], ["value", "財報估值"], ["ai", "AI研判"], ["news", "相關新聞"]];
  function renderAnalysisShell() {
    var el = $("searchResult"), code = analysis.code;
    el.innerHTML =
      '<div class="analysis-head"><span class="name">' + esc(code) + " " + esc(nameOf(code)) + "</span>" +
      '<span class="meta">' + esc(securities[code] ? securities[code].market : "") +
      "・盤後資料（FinMind）" + (analysis.fromCache ? "・今日快取 " + todayStr() : "") + "</span>" +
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
    var fn = { overview: renderOverview, kline: renderKline, inst: renderInst,
      fund: renderFund, value: renderValue, ai: renderAI, news: renderNews }[analysis.sub];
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
    var five = fiveFactorScore({
      entryScore: entry ? entry.score : null,
      perPercentile: perLast && Number(perLast.PER) > 0
        ? percentileRank(perRows.map(function (r) { return Number(r.PER) > 0 ? Number(r.PER) : null; }), Number(perLast.PER)) : null,
      yieldPercentile: perLast ? percentileRank(perRows.map(function (r) { return Number(r.dividend_yield); }), Number(perLast.dividend_yield)) : null,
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
        return '<div class="box"><span>' + k + "</span><b>" +
          (five.factors[k] == null ? "無資料" : five.factors[k]) + "</b></div>";
      }).join("") + "</div>" +
      srcNote("算法：五面向等權（各 20%）。技術面＝進場時機規則分數；估值面＝本益比近一年百分位（越低越高分，權重 0.7）＋殖利率百分位（0.3）；" +
        "法人面＝50＋近20日三大法人淨買超股數÷近20日總成交量×1000（夾 0–100）；基本面＝最新月營收年增率與最新季 EPS 年增率換算後平均；" +
        "籌碼面＝近20日上漲日成交量占比×100。缺資料的面向顯示「無資料」，綜合分改以有資料面向平均（本次 " +
        five.available + "/5 面向有資料）。此為規則模型，非買賣建議。") +
      (entry ? '<p>進場時機分數 <b>' + entry.score + " 分・" + entry.verdict + "</b>（" +
        esc(entry.date) + "），詳見「AI研判」分頁。</p>" : "<p>進場時機分數：無資料（歷史不足 65 個交易日）。</p>");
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
    if (!days.length) { body.innerHTML = '<p class="empty">無資料：FinMind 查無法人買賣超（ETF 或新上市股可能無此資料）。</p>'; return; }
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
      html += '<p class="empty">月營收：無資料（ETF 無月營收，或 FinMind 未收錄）。</p>';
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
      html += '<p class="empty">EPS：無資料（ETF 無 EPS，或 FinMind 未收錄）。</p>';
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
    var st = panelState(["per"]);
    if (st) { body.innerHTML = st; return; }
    var perRows = (analysis.data.per || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var last = perRows[perRows.length - 1];
    if (!last) { body.innerHTML = '<p class="empty">無資料：FinMind 查無本益比資料（ETF 無本益比）。</p>'; return; }
    var pers = perRows.map(function (r) { return Number(r.PER) > 0 ? Number(r.PER) : null; });
    var perPct = Number(last.PER) > 0 ? percentileRank(pers, Number(last.PER)) : null;
    var rows = priceRows(), yr = rows.slice(-240);
    var pricePos = null;
    if (yr.length > 20) {
      var hi = Math.max.apply(null, yr.map(function (r) { return r.close; }));
      var lo = Math.min.apply(null, yr.map(function (r) { return r.close; }));
      pricePos = hi > lo ? (yr[yr.length - 1].close - lo) / (hi - lo) * 100 : null;
      var rangeTxt = fmt(lo) + " – " + fmt(hi);
    }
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
      '<div class="box"><span>本益比 PER</span><b>' + (Number(last.PER) > 0 ? fmt(Number(last.PER), 2) : "無資料") + "</b></div>" +
      '<div class="box"><span>股價淨值比 PBR</span><b>' + fmt(Number(last.PBR), 2) + "</b></div>" +
      '<div class="box"><span>殖利率</span><b>' + fmt(Number(last.dividend_yield), 2) + "%</b></div>" +
      '<div class="box"><span>PER 近一年百分位</span><b>' + (perPct == null ? "無資料" : perPct.toFixed(0) + "%") + "</b></div>" +
      (pricePos != null ? '<div class="box"><span>股價近一年區間位置</span><b>' + pricePos.toFixed(0) +
        "%</b><span>區間 " + rangeTxt + "</span></div>" : "") +
      "</div>" +
      '<canvas class="chart" id="perChart"></canvas>' + legend([["本益比", "#0e6ba8"]]) +
      '<p><b>規則判讀：</b>' + esc(judge) + "。</p>" +
      srcNote("來源：FinMind TaiwanStockPER（本益比／股價淨值比／殖利率，可能較股價晚一至數日，以上標示其資料日期）。" +
        "判讀僅依百分位規則，不考慮成長性與同業比較，非買賣建議。");
    drawLineChart($("perChart"), [{ data: pers, color: "#0e6ba8" }],
      { height: 160, labels: [perRows[0].date, last.date] });
  }

  /* ---- AI研判 ---- */
  function renderAI(body) {
    var st = panelState(["price"]);
    if (st) { body.innerHTML = st; return; }
    var rows = priceRows();
    var entry = computeScore(rows);
    if (!entry) { body.innerHTML = '<p class="empty">無資料：歷史不足 65 個交易日，無法計算分數。</p>'; return; }
    var bt = backtestScore(rows);
    var partRows = Object.keys(entry.parts).map(function (k) {
      return "<tr><td>" + esc(k) + "</td><td>" + entry.parts[k] + "</td></tr>";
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
        "</div>" +
        '<p class="' + (beat ? "" : "warn") + '">' + (bt.signals === 0
          ? "期間內沒有出現偏多訊號，無法評估命中率。"
          : beat ? "訊號命中率高於對照組 " + (bt.hitRate - bt.controlHitRate).toFixed(1) +
              " 個百分點；但過去表現不保證未來，樣本 " + bt.signals + " 次仍有限。"
            : "<b>注意：訊號命中率未優於「任一天買入」對照組</b>（" + bt.hitRate.toFixed(1) + "% vs " +
              bt.controlHitRate.toFixed(1) + "%），此分數在此期間沒有展現預測優勢，請勿單獨依賴。") + "</p>" +
        '<div class="tablewrap"><table class="tbl"><thead><tr><th>訊號後</th><th>平均報酬（未含息）</th></tr></thead><tbody>' +
        [["5 個交易日", bt.avg5], ["10 個交易日", bt.avg10], ["20 個交易日", bt.avg20],
         ["對照組 20 日（任一天）", bt.controlAvg20]].map(function (x) {
          return "<tr><td>" + x[0] + "</td><td>" + (x[1] == null ? "無資料" :
            '<span class="' + (x[1] >= 0 ? "up" : "down") + '">' + (x[1] >= 0 ? "+" : "") +
            (x[1] * 100).toFixed(2) + "%</span>") + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        (bt.recent.length ? "<h3>最近訊號</h3><div class=\"tablewrap\"><table class=\"tbl\"><thead><tr><th>日期</th><th>分數</th><th>20日後報酬</th><th>判定</th></tr></thead><tbody>" +
          bt.recent.map(function (x) {
            return "<tr><td>" + esc(x.date) + "</td><td>" + x.score + '</td><td><span class="' +
              (x.r20 >= 0 ? "up" : "down") + '">' + (x.r20 >= 0 ? "+" : "") + (x.r20 * 100).toFixed(2) +
              "%</span></td><td>" + (x.r20 > 0 ? "正確" : "錯誤") + "</td></tr>";
          }).join("") + "</tbody></table></div>" : "");
    }
    body.innerHTML =
      "<h3>預測進場時機點（" + esc(entry.date) + "）</h3>" +
      '<div class="bigprice"><span class="price">' + entry.score + ' 分</span><span class="score ' +
      (entry.score >= 65 ? "good" : entry.score < 45 ? "weak" : "") + '">' + entry.verdict + "</span></div>" +
      '<div class="tablewrap"><table class="tbl"><thead><tr><th>項目</th><th>得分</th></tr></thead><tbody>' +
      partRows + "</tbody></table></div>" +
      srcNote("算法：均線趨勢 30／月線乖離 20／RSI 20／KD 15／量能 15／追高扣分（月線乖離 " +
        entry.bias.toFixed(1) + "%、RSI " + entry.rsi.toFixed(1) + "）。≥65 偏多、45–64 觀望、<45 偏弱。" +
        "回測每個交易日只用當日以前資料算分（無未來函數），正確定義為之後 20 個交易日報酬 > 0（未含息）。" +
        "此為透明規則模型，非買賣建議、不保證獲利。") + btHtml;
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


  /* ---------- 事件綁定 ---------- */
  function renderAll() { renderWatch(); renderPortfolio(); }

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
    t.addEventListener("click", function () { switchTab(t.getAttribute("data-tab")); });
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

  $("exportJson").addEventListener("click", function () {
    download("gu-hai-ming-deng-" + stamp() + ".json", exportJSON(state), "application/json");
  });
  $("exportCsv").addEventListener("click", function () {
    download("gu-hai-ming-deng-" + stamp() + ".csv", exportCSV(state), "text/csv;charset=utf-8");
  });
  $("importJsonFile").addEventListener("change", function () { readFile(this, parseImportJSON, "JSON"); });
  $("importCsvFile").addEventListener("change", function () { readFile(this, parseImportCSV, "CSV"); });

  if (priceMeta) {
    setStatus("顯示快取行情，資料日期 " + priceMeta.dataDate + "（" +
      (priceMeta.sources || []).join("＋") + " 盤後）。按「更新行情」抓最新。");
  }
  renderAll();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () { /* 離線殼註冊失敗不影響使用 */ });
  }
})();
