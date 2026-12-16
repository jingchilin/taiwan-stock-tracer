"use strict";
/* Taiwan Stock Tracer v0.1.0 — 純前端，個人資料只存 localStorage。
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

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    emptyState: emptyState, validateState: validateState,
    exportJSON: exportJSON, parseImportJSON: parseImportJSON,
    exportCSV: exportCSV, parseImportCSV: parseImportCSV,
    mergeStates: mergeStates, computeScore: computeScore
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
        '<button class="btn small danger" data-act="remove" data-i="' + i + '">移除</button>' +
        "</div></div>";
    }).join("");
    Array.prototype.forEach.call(el.querySelectorAll("button[data-act]"), function (b) {
      b.addEventListener("click", function () {
        var act = b.getAttribute("data-act"), i = Number(b.getAttribute("data-i"));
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
        '<div class="actions"><button class="btn small" data-edit="' + i + '">編輯</button>' +
        '<button class="btn small danger" data-del="' + i + '">刪除</button></div></div>';
    }).join("");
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

  /* ---------- 事件綁定 ---------- */
  function renderAll() { renderWatch(); renderPortfolio(); }

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
    t.addEventListener("click", function () {
      Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.remove("active"); });
      Array.prototype.forEach.call(document.querySelectorAll(".panel"), function (x) { x.classList.remove("active"); });
      t.classList.add("active");
      $("tab-" + t.getAttribute("data-tab")).classList.add("active");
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
  attachAutocomplete($("searchInput"), $("searchSuggest"));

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
      $("searchResult").innerHTML = '<p class="empty">名稱符合多檔：' + r.ambiguous.map(function (c) {
        return esc(c) + " " + esc(nameOf(c));
      }).join("、") + "。請改輸入代號。</p>";
      return;
    }
    renderSearch(r);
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
