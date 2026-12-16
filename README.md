# Taiwan Stock Tracer

台股與 ETF 盤後分析的獨立 PWA 版：自選股（多組合）、個人持股、匯出／匯入、個股查詢與「預測進場時機點」規則分數。純靜態網站，可放 GitHub Pages，手機可加到主畫面當 app 用。

目前版本：**v0.1.0**

## 功能

- **自選股**：多個組合，可新增／改名／刪除／排序組合；以代號或部分名稱自動完成加入；組合內可上移／下移／移除。
- **個人持股**：新增／編輯／刪除持股（代號、股數、平均成本可空）；總市值、權重、未實現損益（有填成本時）。
- **匯出／匯入**：自選組合＋持股匯出為 JSON 或 CSV 檔下載；匯入時先預覽筆數，再選「合併」或「覆蓋」。也支援簡單 CSV（`code,shares,avgCost` 或每行一個代號）。
- **個股查詢**：代號／名稱查詢最新盤後收盤、漲跌與進場時機分數。
- **預測進場時機點分數**：透明規則（均線趨勢 30／月線乖離 20／RSI 20／KD 15／量能 15／追高扣分），歷史資料來自 FinMind。僅供參考、非買賣建議。
- **離線殼**：service worker 快取 app 本體，離線可開啟看本機資料；行情不快取冒充，抓不到就標示快取日期或「無資料」。

## 隱私

自選股與持股**只存在你的瀏覽器（localStorage）與你自己匯出的檔案**，不會寫入程式碼、repo 或任何伺服器。換裝置或清瀏覽器資料前，先用「匯出 JSON」備份，再到新裝置匯入。

## 資料來源與限制

| 資料 | 來源 | 說明 |
|---|---|---|
| 名稱表（自動完成） | FinMind `TaiwanStockInfo` | 上市＋上櫃約 4,400 筆，含 ETF |
| 盤後行情＋個股歷史（分數） | FinMind `TaiwanStockPrice` | 逐檔抓取；免費額度有請求上限，自選＋持股檔數多時更新較慢、可能被限流 |

- 盤後資料，非即時行情；每個價格都標示資料日期與來源，抓不到顯示「無資料」。
- 興櫃股票不在行情表內（與 Muse 版相同限制）。
- 本版為 v0.1 精簡版：沒有 ETF 分類牆／比較、配息行事曆、大盤風險溫度計、定期定額、伺服器排程與訊號通知。這些在 Muse 版「股海明燈」裡；PWA 版路線圖見下。

### CORS 說明（重要）

瀏覽器直接抓跨域資料需要來源回 `Access-Control-Allow-Origin` 標頭。實測結果（2026-12-16，`curl -H "Origin: https://example.github.io"`）：

- **證交所 TWSE openapi**：回 200 與 JSON，但**沒有** `Access-Control-Allow-Origin` → 瀏覽器 `fetch` 會被 CORS 擋下。
- **櫃買中心 TPEx openapi**：回 200 與 JSON，但同樣**沒有** `Access-Control-Allow-Origin` → 瀏覽器會被擋。
- **FinMind**：回 `Access-Control-Allow-Origin: *` → 瀏覽器可直接抓。

因此 v0.1 行情改走 FinMind（名稱表＋逐檔盤後歷史），證交所／櫃買直連不採用。抓不到時 app 顯示錯誤並保留上次快取（標示日期），不冒充今日資料。未來若要全市場一次更新，可用 GitHub Actions 每日抓證交所／櫃買存成 repo 內 JSON，PWA 讀同源檔案（見路線圖）。

## 本機執行

```bash
cd gu-hai-ming-deng-pwa
python3 -m http.server 8000
# 開 http://localhost:8000
```

## GitHub Pages 部署

1. 把本資料夾內容推到 GitHub repo（例如 `gu-hai-ming-deng`）。
2. Repo → Settings → Pages → Source 選 `Deploy from a branch`，Branch 選 `main`、資料夾 `/ (root)`。
3. 等一兩分鐘，固定連結為 `https://<你的帳號>.github.io/<repo 名>/`。
4. 手機開啟連結 → 瀏覽器選單「加入主畫面」即可當 app 用。

所有路徑都是相對路徑，放在 Pages 子路徑下可正常運作。注意：repo 若設為 public，任何人都能看到程式碼（不含你的持股，持股只在本機）；不想公開就用 private repo（Pages 需付費方案或改用其他託管）。

## 匯入格式

JSON（本 app 匯出格式，範例見 `sample/sample-import.json`）：

```json
{
  "app": "gu-hai-ming-deng-pwa",
  "schemaVersion": 1,
  "groups": [{ "name": "我的自選", "items": ["2330", "0050"] }],
  "portfolio": [{ "code": "2330", "shares": 1000, "avgCost": 2050 }]
}
```

CSV（範例見 `sample/sample-import.csv`）：`type,group,code,shares,avgCost`，`type` 為 `watch` 或 `portfolio`。簡單格式 `code,shares,avgCost`（持股）或每行一個代號（自選）也可匯入。

## 路線圖

- GitHub Actions 每日盤後抓行情存 JSON（解決 CORS、加速載入）
- ETF 清單與配息行事曆
- 大盤風險溫度計（簡化版）
- 訊號跳升檢查（需後端或 Actions＋通知管道）

## Changelog

- v0.1.0（2026-12-16）：首版。自選多組合、個人持股、JSON／CSV 匯出匯入（合併／覆蓋預覽）、個股查詢、進場時機規則分數、PWA 安裝與離線殼。

唯讀分析，不構成投資建議。
