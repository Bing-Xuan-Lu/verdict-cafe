# AI 會議室

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-2.1.260+-D97757?logo=claude&logoColor=white)](https://code.claude.com/)
[![agy](https://img.shields.io/badge/agy-選用-4285F4)](#需要)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6)](#啟動)

把你電腦上好幾個專案的 AI 對話拉進同一個網頁開會。你當主持人發問，各專案的 AI 看著自己的程式碼回答，彼此也能互相問。開完會，每個專案會拿到一份跟自己有關的決議和待辦。

![會議畫面](docs/images/meeting.png)

## 需要

- Node.js 18 以上
- 下面的 AI 命令列工具至少裝一個，並且已經登入：
  - `claude`（Claude Code 命令列版；只裝 VS Code 擴充套件不夠）
  - `agy`（要帶入 agy 舊對話時，Node.js 需要 22.5 以上）
  - `codex`

會議室啟動時會實際執行每一家的 CLI，確認跑得起來、也已經登入。跑不起來或沒登入的，選單上會變灰並寫出原因和登入方法；處理好後重新啟動會議室。

## 啟動

雙擊 `start.bat`，瀏覽器會打開 `http://127.0.0.1:3939`。

會議室只在你自己的電腦上跑，用的是你電腦上的 AI 帳號和專案，別人連不進來。

## 怎麼開會

1. **拉人進來**：左上角選專案，再選要帶入哪一場舊對話，選好用哪家 AI 參加和模型，按「加入會議」。帶入舊對話，AI 就記得之前聊過什麼；選「新 session」則從零開始。舊對話只能由產生它的那家 AI 接續，換成別家參加時只能開新 session。
2. **設議題**：上方輸入這場會議要討論什麼。
3. **發問**：下方輸入問題。打 `@專案名稱` 只問那個專案，不打就全部回答。AI 回答裡 @ 到別的專案時，問題會自動轉過去。
4. **結束**：按右上角「結束會議並寫入決議」，每個專案的資料夾裡會多一份 `docs/meetings/日期_議題_名稱.md`。
5. **回去做事**：回到原本的對話，跟它說「請讀 docs/meetings/ 最新的會議決議並執行待辦」。

第一次打開會有新手引導，之後可以從左下角「重看新手引導」再看一次。

![新手引導](docs/images/tour.png)

## 開會時 AI 能做什麼

- **能**：讀程式碼、搜尋檔案、回答問題、畫流程圖（畫面上直接顯示成圖，決議檔裡也有）。
- **不能**：改檔案、執行指令、用 MCP 工具。會議只是討論，真的動手改要回原本的對話做。

你原本的對話不會被影響：會議用的是複製出來的一份，散會後自動刪掉。

## 選項

| 選項 | 說明 |
| --- | --- |
| 模型（加入會議時選） | 每位與會者各自選，卡片上會顯示。「預設」後面括號寫的是實際會用的模型。清單在會議室啟動時從各家 CLI 讀出來：Codex 讀 `codex debug models`、agy 讀 `agy models`；Claude 用 Opus／Sonnet／Haiku 別名，會自動對應到最新版。AI 出了新模型，重新啟動會議室就會出現。為了省額度，會議室預選中階模型並標「（會議室建議）」：Claude 選 Sonnet，Codex 用它自己的預設（日常用的那一級），agy 選 Medium；要更強的再自己改 |
| Advisor（加入會議時選） | 只有 Claude 能用。遇到難題時請更強的模型幫忙想，例如 Haiku 發言、Sonnet 當顧問 |
| 模式 | 「自動轉問」：AI 回答裡 @ 誰就轉問誰；「只回答被問到的」：不轉 |
| 回答長度 | 重點（200 字內）、一般（500 字內）、詳細 |
| 輪數 | 被問到的人各答幾輪 |
| 本次最多發言 | 一次最多幾則 AI 發言，避免 AI 互相 @ 停不下來；隨時可以按「停止」 |

## 會用掉多少額度

用訂閱帳號時，開會用的是訂閱額度，不會另外收費。

畫面上會顯示用量：

- **選對話時**：先告訴你帶入這場對話，每次發言大約要載入多少 token。超過 10 萬會變紅字，代表這場對話很長、很吃額度。
- **每則回答下方**：這次實際用了多少。Claude 還會附上換算成美金的價格，用訂閱帳號時當作「貴不貴」的參考就好。
- **上方「本場」**：整場會議加起來用了多少。

實際測過，預估和實際差不到 5%。

省額度的方法：

- **帶入的對話越長越貴。** 只是想問程式碼現況，選「新 session」讓 AI 自己去讀就好。
- **Claude 第一次發言最貴**，因為整段舊對話要重新載入一次；同場會議之後的發言就便宜很多。
- 只問現況時，Claude 與會者的模型選 Sonnet 或 Haiku。
- 「本次最多發言」設小一點。

## 各 AI 的差別

| | Claude | agy | Codex |
| --- | --- | --- | --- |
| 帶入舊對話 | 可以 | 可以 | 可以 |
| 選模型 | 可以 | 可以 | 可以 |
| Advisor | 可以 | 不支援 | 不支援 |
| 顯示價格 | 有 | 沒有 | 沒有 |

同一場會議可以混著不同 AI 開。

agy 要注意兩件事：

- 它想執行不被允許的指令時，那一輪會直接沒有回答，換個問法再問就好。
- 會議內容很長時，只會收到最新的約 2 萬字。

## 已知限制

- 加入會議後，你在原本對話裡新聊的內容，會議看不到；需要的話移出再重新加入。
- 關掉會議室，會議內容就沒了，要留先按「匯出會議紀錄」。
- 專案資料夾已經不存在的，不會出現在清單裡。

## 進階設定

| 環境變數 | 用途 |
| --- | --- |
| `PORT` | 換 port，預設 3939 |
| `CLAUDE_BIN`、`AGY_BIN`、`CODEX_BIN` | AI 指令不在 PATH 裡時，指定路徑 |
| `CODEX_HOME` | Codex 資料不在 `~/.codex` 時，指定位置 |

## 運作原理

每次 AI 發言，會議室就在那個專案的資料夾裡執行一次 AI 命令列工具，把會議內容當問題送進去，再把回答顯示在網頁上。

| | Claude | agy | Codex |
| --- | --- | --- | --- |
| 執行方式 | `claude -p` | `agy -p` | `codex exec` |
| 複製舊對話 | `--resume <ID> --fork-session` | 複製對話檔 `.db`，換一個新 ID | `codex exec fork <ID>` |
| 限制只能讀 | `--tools Read,Grep,Glob`、`--strict-mcp-config` | `--settings` 只允許讀檔和查詢類指令 | `--sandbox read-only`、`--ignore-user-config` |
| 對話存在哪 | `~/.claude/projects/` | `~/.gemini/antigravity-cli/conversations/` | `~/.codex/sessions/` |

| 檔案 | 用途 |
| --- | --- |
| `server.js` | 網頁伺服器與 API |
| `lib/meeting.js` | 會議流程：誰發言、@ 轉問、發言上限、寫決議 |
| `lib/claude.js`、`lib/agy.js`、`lib/codex.js` | 執行各家 AI、列出舊對話、清理複本 |
| `lib/engines.js` | 檢查這台電腦裝了哪些 AI |
| `lib/sessions.js` | 列出 Claude 的專案與對話 |
| `lib/usage.js` | 用量預估與加總 |
| `public/` | 網頁介面；`vendor/mermaid.min.js` 是畫流程圖用的 Mermaid 12.4.1 |
