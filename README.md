# AI Factory Series 03｜LINE → Orca → Agent 萬能小幫手（高鐵快車道 × Muse 研究 × 家庭群組）

> **📚 AI Factory 開源系列導覽**  
> [Series 00｜多鏡頭腦力激盪](https://github.com/TaylorShiehUSI/ai-factory-multi-lens-brainstorm) → [Series 01｜5 分鐘雙 Agent 起手式](https://github.com/TaylorShiehUSI/orca-dual-agent-quickstart) → [Series 02｜軟體開發閉環手冊](https://github.com/TaylorShiehUSI/dual-ai-worktree-loop-playbook) → **📍 本篇：Series 03｜LINE + GAS + Muse 生活實戰** → [Series 04｜本機唯讀複核工具](https://github.com/TaylorShiehUSI/ai-factory-local-reviewer) → [Core｜總架構與治理藍圖](https://github.com/TaylorShiehUSI/local-ai-factory)  
> **目前位置**：`Series 03`（生活交易實戰範本，對應六大場景 S6：LINE 私聊／家庭群組 → GAS/Sheet 私有佇列 → 本機 Pull → 雙路分流 ＋ T-EX 手動斷路器）｜**建議下一步**：[Series 04｜本機唯讀複核工具](https://github.com/TaylorShiehUSI/ai-factory-local-reviewer) 或 [Core｜總架構與治理藍圖](https://github.com/TaylorShiehUSI/local-ai-factory)

一個**免開外網 Tunnel、零主機費用、零第三方伺服器、嚴守交易合規紅線**的 LINE 萬能小幫手：
- **路由 A（高鐵快車道｜0 Token、1 秒回覆）**：丟一句「`12/28 早上十點 台中出發直達 台北`」，精準回傳 **3 班推薦車次、票價與早鳥試算**，確認後由本人於 **T-EX App** 親自付款取票。
- **路由 B（Muse 萬用研究車道｜隔離無頭 Chrome）**：丟一句「`問 左營高鐵站附近走路10分鐘商務旅館推薦`」或任何開放式問題，自動透過物理隔離的無頭版 `muse-browser` 查完重點推回手機 LINE。
- **家庭群組安全支援**：支援拉進家庭 LINE 群組，內建**點名觸發防洗版**（平常聊天完全不干擾）與 **Owner 一鍵綁定群組白名單**（`小幫手 綁定群組`）。

## 為什麼這個架構與眾不同？（三大突破 × 三層資源論）

> **「教科書說『不行』的地方，就是創新發生的地方。」**

1. **Muse 說：「LINE 不能直接串進這個 Muse 聊天室」** → **我們**：用本機物理隔離的無頭 Chrome ＋ CDP，真的把 LINE 即時訊息（含圖片、遠端 `Allow/Deny`、生賀卡圖片回傳）雙向打通進 Muse！
2. **Muse 說：「要租雲端伺服器或開 Tunnel 把電腦暴露出去」** → **我們**：用 GAS ＋ Google Sheet 當私人信箱，本機「由內向外」主動 Pull，**NT$0 主機費、免開 ngrok、家裡電腦完全不開外網 Port**！
3. **Muse 說：「還要接付費 AI API 來理解與回答」** → **我們**：**三層資源論**（高鐵／台股走 GAS 公開 API 1 秒秒回 ＋ 失智照護／SOP 走無狀態 NotebookLM ＋ 看圖／生圖／填表才動用隔離 Muse），**整套月費 NT$0**！

![三層資源論與三大架構突破海報](docs/evidence/three-tier-breakthrough.jpg)

---

## 架構設計

```text
手機 LINE（私聊 ／ 家庭群組點名觸發）
   │  (1) 傳送「高鐵 12/28 早上10點 台中到台北」或「問 左營站附近咖啡廳」
   ▼
LINE Messaging API Webhook
   │  (2) HTTPS POST（白名單驗證：ALLOWED_USER_IDS / ALLOWED_GROUP_IDS）
   ▼
Google Apps Script (gas/Code.gs) ──► Google Sheet 私有佇列 (PENDING)
   ▲                                       │
   │  (5) 回報結果 + LINE Push 推播         │  (3) 本機每 4 秒主動 Pull (需 POLL_SECRET)
   └──────────── 本機 poller.mjs（雙路分流）◄┘
                 ┌────────────┴────────────┐
                 │ (4A) 路由 A：高鐵快車道   │ (4B) 路由 B：萬用研究車道
                 ▼                         ▼
         thsr-query.mjs            muse-query.mjs
   （高鐵官方公開時刻表，0 Token）  （強制鎖定隔離無頭 Chrome 連 muse.ai，
                 │                  含 3 分鐘防斷線重整＋舊回覆攔截）
                 ▼                         ▼
      3 班推薦清單 → T-EX App       精簡重點回答 → 直接推播回 LINE
        由本人親自付款取票               （私聊或家庭群組共享）
```

### 核心安全與合規原則
- **免開防火牆／免 ngrok**：本機只採「由內向外」主動向自己的 Google Apps Script Pull 任務，電腦不對外暴露任何 Port。
- **三重隔離與權限控管**：
  - `POLL_SECRET`：保護本機 Pull 與回報端點。
  - `ALLOWED_USER_IDS`：將 LINE Bot 鎖定為僅限您本人的 LINE `userId` 可觸發。
  - 所有機敏值皆存放於 GAS 指令碼屬性與本機 `.env`（已列入 `.gitignore`）。
- **交易斷路器（Circuit Breaker）**：本專案**僅執行唯讀公開時刻表查詢**，絕不繞過驗證碼（CAPTCHA）、絕不自動下單、絕不接觸信用卡資訊；最終訂票與付款一律交由使用者於官方 **T-EX App** 親自完成。

---

## 檔案結構

- `thsr-query.mjs`：**路由 A（高鐵快車道）**— 自然語言時間／站名解析（支援國字數字、簡繁體與 `O/0` 手誤自動糾錯）＋ 高鐵公開時刻表查詢 ＋ 直達／早鳥排序。
- `muse-query.mjs`：**路由 B（Muse 萬用研究車道）**— 強制鎖定 `enginePref: 'headless'` 呼叫隔離無頭版 `muse-bridge.mjs`（絕不碰日常 Chrome）。
- `twse-query.mjs`：**路由 C（台股官方行情快車道）**— 證交所 MIS 即時行情 ＋ 近 2,915 交易日精準實算均線（0 Token）。
- `nlm-query.mjs`：**路由 D（本機隔離 NotebookLM 知識庫）**— 純 Node.js 透過本機 `127.0.0.1` CDP 直連隔離 Chrome Profile（不經第三方雲端、零額外套件），支援長照／失智照護手冊與工廠 SOP 嚴格依來源問答（附醫療／1966 斷路器）。
- `poller.mjs`：本機多路分流 Pull Worker（Node.js 20+ 原生 `fetch`，零第三方 npm 套件）。
- `gas/Code.gs`：Google Apps Script 私有佇列、私聊／家庭群組白名單與點名觸發橋接腳本。
- `.env.example`：本機環境變數範本。
- `start-thsr-poller.cmd`：Windows 一鍵啟動腳本。

---

## 快速測試（本機 CLI，無需 LINE／GAS）

需要 **Node.js 20+**（零相依套件，直接執行）：

```bash
node thsr-query.mjs "12/28 早上九點 台中到台北"
node thsr-query.mjs "明天下午2點半 台北到左營"
```

---

## 3 分鐘部署 LINE + Google Sheet 私有佇列

### 1. 建立 LINE Messaging API Channel
1. 前往 [LINE Developers Console](https://developers.line.biz/console/) 建立一個全新的 Provider 與 Messaging API Channel。
2. 於 **Messaging API** 分頁最下方簽發 **Channel access token (long-lived)**。
3. 於 LINE Official Account Manager 關閉「自動回應訊息」、開啟「Webhook」，並掃描 QR Code 加好友。

### 2. 建立 Google Sheet 與部署 GAS
1. 開啟一份新的 Google 試算表 → 點選「**擴充功能 → Apps Script**」。
2. 貼上 [`gas/Code.gs`](gas/Code.gs) 並儲存。
3. 點選左側「**專案設定 → 指令碼屬性**」，新增：
   - `LINE_CHANNEL_ACCESS_TOKEN`：您的 LINE Channel Access Token
   - `POLL_SECRET`：自訂一組 32 字元以上的隨機密鑰
   - `ALLOWED_USER_IDS`：（強烈建議）您的 LINE `userId`（可先留空發送第一則訊息，從試算表 `Queue` 分頁 `C2` 複製後回填）
4. 點選右上角「**部署 → 新增部署作業 → 網頁應用程式**」：
   - 執行身分：**我**
   - 誰可以存取：**所有人**
   - 完成授權後，複製結尾為 `/exec` 的網頁應用程式網址。
5. 回到 LINE Developers Console → **Messaging API** 分頁貼上 Webhook URL 並開啟 **Use webhook**（註：LINE Console 按 `Verify` 顯示 `302 Found` 為 GAS 轉址正常行為，實際傳送訊息即可正常運作）。

### 3. 啟動本機 Pull Worker
1. 複製 `.env.example` 為 `.env`，填入 `GAS_WEBAPP_URL` 與 `POLL_SECRET`。
2. 啟動本機輪詢：
   ```bash
   node poller.mjs
   ```
   （Windows 可直接雙擊 `start-thsr-poller.cmd`）

---

### 4. 加入家庭 LINE 群組（防洗版＋群組白名單）
1. 在 LINE Official Account Manager → 帳號設定 → 開啟「**接受邀請加入群組或多人聊天室**」。
2. 將 Bot 邀進您的家庭群組後，由本人（在 `ALLOWED_USER_IDS` 內的帳號）在群組傳送**純文字**（**不要加 `@Bot名稱`**）：
   ```text
   小幫手 綁定群組
   ```
   GAS 會自動驗證您的 Owner 身分並將該群組寫入 `ALLOWED_GROUP_IDS` 白名單。
3. 之後家人在群組裡只要**開頭點名**就能呼叫，平常聊天與早安圖完全不會誤觸發：
   - `高鐵 12/28 早上10點 台中到台北`（走路由 A，1 秒回）
   - `問 左營高鐵站附近推薦咖啡廳` / `小幫手 幫我排台南一日遊`（走路由 B，Muse 聯網研究）
   - **看圖＋意圖（v4）**：先傳一張商品／菜單照片（機器人不回覆、不洗版），10 分鐘內再補一句 `小幫手 看圖 比價`、`小幫手 看圖 找一下保存日期天數？` 或 `小幫手 看圖 翻譯菜單`（圖片全程記憶體傳遞、不落盤！）。
   - **一句話生賀卡／生圖直傳 LINE（v5 新功能）**：傳送 `小幫手 生一張生日賀卡 給XXX` 或 `小幫手 畫一張中秋節賀卡`，隔離無頭 Muse 生成圖片後於記憶體轉成 JPEG，經由 GAS 存入您專屬 Google Drive 資料夾並以免費 `Reply` 直接回傳圖片進群組！
   - **v6 資源分層與多群組紅綠燈（最新）**：
     - ⚡ **外部快資源（高鐵時刻表＋台股大盤／個股）**：已直接內建於 GAS 1～2 秒免費 `Reply` 秒回，**就算家裡電腦關機也能 24 小時同時服務多個授權群組**！
     - 🚦 **稀缺 Muse 資源（看圖比價／生賀卡／深度研究）**：由 GAS `MUSE_LOCK` 紅綠燈狀態機（`IDLE`／`BUSY`，90 秒自動釋放防死鎖）控管，撞時間發問時 1 秒回覆忙線提示，杜絕排隊超時；遠端 `允許／拒絕` 亦嚴格鎖定僅限管理員本人可操作。
   - **遠端審批**：若背景 Muse 遇到陌生網站跳出核准提示，由管理員回覆 `小幫手 允許` 或 `小幫手 拒絕` 即可從手機解鎖並自動取回結果。

### 5. LINE 免費方案額度小提醒
- LINE 官方帳號免費輕用量方案提供每月 **200 則免費 Push 推播**（在群組推播 1 則僅計 1 則，非依人數倍增），而使用 `replyToken` 的 **`Reply` 回覆則為完全免費不限次**。
- 本版（v2）採「即時 `Reply` 確認收到 ＋ 結果 `Push` 回傳」，個人與小家庭日常查詢（約 6～7 次／天）已相當夠用；若未來高頻使用，可將高鐵查詢直接改為 GAS `Reply` 回覆以達到 0 Push 消耗。

---

## 實戰驗收截圖（Live Evidence）

以下為家庭 LINE 群組實測「**點名觸發 → GAS 私有佇列 → 本機 Pull → 路由 B（隔離無頭 Muse）→ LINE 群組推播**」的完整現場截圖（零外網 Tunnel、零機敏外洩）：

![家庭群組萬能小幫手實測截圖](docs/evidence/family-group-muse-live.png)

---

## 免責聲明
本專案為個人研究與日常效率工具，與台灣高速鐵路股份有限公司（THSR）無任何官方關聯。時刻表、票價與早鳥餘位請一律以台灣高鐵官方網站與 T-EX App 顯示為準。
