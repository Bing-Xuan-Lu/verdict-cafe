# AI 網咖（AI Meet Room）— 讓好幾個 AI 一起開會的會議室

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-2.1.260+-D97757?logo=claude&logoColor=white)](https://code.claude.com/)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![Codex](https://img.shields.io/badge/Codex-選用-412991)](#前置條件)
[![agy](https://img.shields.io/badge/agy-選用-4285F4)](#前置條件)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6)](#前置條件)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

把你電腦上好幾個專案的 AI 對話拉進同一個網頁開會。你當主持人發問，各專案的 AI 看著自己的程式碼回答，彼此也能互相問。要你決定的事會排上「決議桌」，你一件一件拍板。開完會，每個專案會拿到一份跟自己有關的決議。

討論完要動手改程式，可以接著用 Pair：一位 AI 改檔，另一位檢查，一次一小步。由 AI 主持時，做完還有第三位照驗收表開頁面測。能改哪些檔要你先同意，每一步都能還原。用法見 [Pair 寫程式](docs/使用說明.md#pair-寫程式)。

```mermaid
flowchart LR
  A["拉各專案的<br/>AI 進來"] --> B["你發問<br/>AI 討論"]
  B --> C["你在決議桌<br/>拍板"]
  C --> D["寫成決議檔"]
  C --> E["用 Pair 改程式<br/>一位改、一位檢查"]
  E --> F["你跑測試、<br/>自己 commit"]
```

會議室只在你自己的電腦上跑，用的是你電腦上的 AI 帳號和專案，別人連不進來。

![操作示範：拉 AI 進來、發問、在決議桌拍板、用 Pair 改程式](docs/images/demo.gif)

示範用的是假專案，AI 的回答是事先寫好的，等待時間也縮短了；實際要等多久，看題目和選的模型。

---

## 前置條件

| 工具 | 版本 | 說明 |
|------|------|------|
| [Node.js](https://nodejs.org/) | 18+ | 執行會議室必需；要帶入 agy 舊對話時需要 22.5+ |
| [Git](https://git-scm.com/) | 任意版 | Clone 專案 |
| `claude`、`codex`、`agy` | 至少一個 | AI 命令列工具，要先登入。Claude Code 要裝命令列版，只裝 VS Code 擴充套件不夠 |
| Chrome 或 Edge | 任意版 | 由 AI 主持、要開網頁測試和比對版面時才需要 |

會議室啟動時會實際執行每一家的 CLI，確認跑得起來、也已經登入。跑不起來或沒登入的，選單上會變灰並寫出原因和登入方法；處理好後重新啟動會議室。

---

## 帳號與 API Key

作者不會取得你的 API Key、帳號或密碼，也收不到你的會議內容。

```mermaid
flowchart LR
  subgraph PC["你的電腦"]
    Room["會議室<br/>127.0.0.1"] -- 提問 --> CLI["Claude Code、Codex、agy"]
    Key["API Key、登入資料"] --- CLI
    Room --> Data["data/<br/>紀錄、決議、戰績"]
  end
  CLI -- 提問和讀到的檔案 --> Cloud["Anthropic、OpenAI、Google"]
```

- API Key 和登入資料由 Claude Code、Codex、agy 各自存在你的電腦上。會議室不會要你輸入，也不會讀取或另外存一份，只會問這些工具「有沒有登入」。
- 會議室只在你自己的電腦上執行（`127.0.0.1`），沒有作者的伺服器，也不會回傳使用紀錄。
- 會議紀錄、決議檔和戰績都存在會議室資料夾的 `data/`，不會進 Git。
- AI 發言時，提問、會議內容和它讀到的專案檔案，會由該家的 CLI 送到 Anthropic、OpenAI 或 Google，跟你平常直接用這些工具一樣，用的是你自己的帳號和額度。

---

## 快速開始（首次安裝）

```bash
git clone https://github.com/Bing-Xuan-Lu/verdict-cafe.git
cd verdict-cafe
node room.js install-skill     # 選用：讓 AI 會主持會議
node room.js start --open      # 啟動並打開網頁，也可以雙擊 start.bat
```

不用 `npm install`，會議室沒有外部套件。

打開後按右上角「＋ 拉 AI 進來」，照三步加入：

1. 選專案。
2. 點這場要做什麼，例如「找出哪裡壞了」，會選好建議的角色。角色和這些按鈕可以在同一個視窗按「修改按鈕和角色」自己改，每台電腦各有一份。
3. 選用哪家 AI，按「3 位一起加入」，就能在下方發問。

![拉 AI 進來](docs/images/join.png)

AI 答完後，要你決定的事會排在「決議桌」。每一件都寫好現在的狀況和可以選的做法，按「選這個」就定案。

![決議桌](docs/images/meeting.png)

---

## 開會議室的方式

### 方式 A：自己開、自己關

- **開**：雙擊 `start.bat`，瀏覽器會打開 `http://127.0.0.1:3939`。會議室已經開著時，只會打開網頁。
- **關**：按網頁右上角「⚙ 管理」裡的「關閉會議室」只關那一間；雙擊 `stop.bat` 關掉全部。不管會議室是你開的還是 AI 開的都能關。

只關瀏覽器分頁，會議室還會繼續跑。關掉會議室後，這場會議就不能接著開；大家講過的話會留 14 天，可以在「歷史決議與待辦」重看，要留更久先按「匯出會議紀錄」。當機或被強制結束時，用同一個號碼重開就會接回來。「清空會議」和「關閉會議室」用紅框標出來，按下去會先列出什麼會消失、什麼會留下。

### 方式 B：讓 AI 主持

執行一次 `node room.js install-skill`，之後在 Claude Code、Codex 或 agy 的對話裡講「你來主持會議」，它就會自己開會議室、挑角色、發問，要你決定的事再問你。用法見 [讓 AI 主持會議](docs/讓AI主持會議.md)。

### 命令列指令

在會議室資料夾執行（或寫完整路徑 `node <會議室資料夾>\room.js …`）：

| 指令 | 做什麼 |
| --- | --- |
| `node room.js start --open` | 沒開就在背景啟動，已經開著就沿用；並打開網頁讓使用者看。不加 `--open` 就不開網頁 |
| `node room.js start --new --open` | 另外再開一間，自動挑沒人用的號碼（3940、3941…），回傳網址 |
| `node room.js status` | 列出開著的每一間：網址、議題、與會者、幾則訊息、誰在講話 |
| `node room.js wait --since N` | 等這一輪講完或有權限申請，只印出第 N 則之後的新訊息，不用反覆抓整場內容。有權限申請時先留 40 秒給你在網頁上按，`--grace 0` 是不留 |
| `node room.js api GET roles` | 呼叫會議室的介面，名稱不用寫 `/api/`。`POST` 的 JSON 用 `--file 檔案` 或標準輸入給 |
| `node room.js install-skill` | 把主持會議的 Skill 裝進這台電腦的 Claude Code、Codex、agy；會議室換資料夾或更新後要重跑 |
| `node room.js stop` | 關閉會議室。裡面還有會議時會拒絕：已經結案、決議檔和回放都在，就直接加 `--force`；還沒結案要先問過使用者。`--all` 關掉全部 |

開了不只一間時，`status`、`wait`、`stop` 都加 `--port 號碼` 指定哪一間；不加就是 3939（`status` 不加會全部列出）。

---

## 開會時要知道的事

| 項目 | 說明 |
|------|------|
| AI 的權限 | 平常只能讀程式和文件，不能改程式；用 Pair 寫程式時，才能改你同意的檔。要寫 `.md` 檔時由會議室代寫；寫進專案會先跳權限框問你 |
| 決議 | 要你決定的事會排上「決議桌」。結束會議後會寫成決議檔，放在 `data/meetings/`：直接結束是一個專案一份，請 AI 整理是每位與會者一份 |
| 額度 | 用你自己的訂閱額度。每輪、整場都有 token 上限，到了就暫停 |
| 會議內容 | 關掉會議室後不能接著開。整場發言會留 14 天，可以在「歷史決議與待辦」重看；要留更久，先按「匯出會議紀錄」 |
| 上限 | 最多同時開 2 間，全部合計最多 5 個 AI 同時講話，可以調整 |

### 詳細文件

| 文件 | 內容 |
|------|------|
| [使用說明](docs/使用說明.md) | 每個步驟、決議桌、權限、選項、額度、已知限制 |
| [讓 AI 主持會議](docs/讓AI主持會議.md) | 叫 AI 主持時怎麼說、結案後去哪看 |
| [運作原理](docs/運作原理.md) | 會議室怎麼呼叫各家 AI，改程式前先看 |

---

## 環境變數

都是選用，設好後重新啟動會議室。

| 環境變數 | 用途 |
| --- | --- |
| `PORT` | 換 port，預設 3939 |
| `CLAUDE_BIN`、`AGY_BIN`、`CODEX_BIN` | AI 指令不在 PATH 裡時，指定路徑 |
| `CODEX_HOME` | Codex 資料不在 `~/.codex` 時，指定位置 |
| `MEET_MAX_ROOMS` | 最多同時開幾間會議室，預設 2 |
| `MEET_MAX_SPEAKING` | 全部會議室合計最多幾個 AI 同時講話，預設 5 |
| `MEET_COMPACT_AT` | 一般會議中 Claude 的對話約到幾個 token 就自動壓縮，預設 120000 |
| `MEET_PAIR_RENEW_AT` | Pair 中一位 AI 的對話用到幾個 token 就換新的，預設 120000 |
| `MEET_ALLOWED_DIRS` | 常駐白名單，資料夾用分號分隔；和畫面上存的清單合併 |
| `MEET_BROWSER` | 測網頁用的 Chrome 或 Edge 找不到時，指定執行檔的位置 |

---

## 目錄結構

```mermaid
flowchart TD
  Web["public/<br/>網頁"] <--> Server["server.js<br/>網頁伺服器與 API"]
  Cmd["room.js<br/>命令列、主持的 AI"] <--> Server
  Server --> Meeting["lib/meeting/<br/>會議、決議桌、Pair"]
  Meeting --> Ai["lib/ai/<br/>用量、額度、摘要"]
  Meeting --> Prov["lib/providers/<br/>各家 AI 的接法"]
  Meeting --> Infra["lib/infra/<br/>檔案、權限、存檔"]
  Prov --> Cli["claude、codex、agy"]
```

```text
verdict-cafe/
├── server.js            ← 網頁伺服器與 API
├── room.js              ← 從命令列開、關、查會議室，等一輪講完
├── start.bat、stop.bat  ← 雙擊開、關會議室
├── lib/
│   ├── meeting/         ← 會議核心
│   │   ├── meeting.js       ← 會議狀態與對外入口
│   │   ├── runner.js        ← 誰先講、何時停、各自作答、token 上限與附和偵測
│   │   ├── prompt.js        ← 組給 AI 的提問與文件規則
│   │   ├── permissions.js   ← 資料夾權限與讀寫申請
│   │   ├── casting.js       ← 把入座的人對到角色名單，列出各角色的成績
│   │   ├── pair.js          ← Pair 寫程式的流程：下一步、改檔、檢查、換新對話
│   │   ├── pair-test.js     ← Pair 的驗收表、給測試的人的提問、核對判定有沒有證據
│   │   ├── pair-prompt.js   ← 組給 Driver 和 Navigator 的提問，讀回他們的結論
│   │   ├── source.js        ← 使用者的原話與提案：核對出處、結案時逐條寫下落
│   │   ├── looks.js         ← 網站和提案的並排圖，記住使用者看過哪些版面
│   │   ├── desk.js          ← 決議桌：整理各方主張、記錄主持人的決定、寫進決議檔
│   │   ├── kpi.js           ← 審查意見與回應配對、決議檔開頭的「會議成效」表
│   │   ├── minutes.js       ← 會議紀錄與決議檔內容
│   │   ├── scoring.js       ← 評分公式：每場分數、扣分明細與戰績榜排行
│   │   └── ai-sessions.js   ← 呼叫 AI、記用量與作答時間、清暫時對話
│   ├── providers/       ← 各家 AI：claude.js、agy.js、codex.js，共用的在 shared.js；claude-sessions.js 列出 Claude 的專案與對話。新增一家只要加一支，並在 index.js 登記
│   ├── ai/              ← 各家共用的能力
│   │   ├── engines.js       ← 檢查裝了哪些 AI、有沒有登入、有哪些模型
│   │   ├── mcp.js           ← 檢查勾選的 MCP
│   │   ├── summary.js       ← 舊對話摘要：請原本那家 AI 整理、存檔重用
│   │   ├── usage.js         ← 用量加總與字數換算
│   │   ├── quota.js         ← 各家帳號的剩餘額度
│   │   └── activity.js      ← 看 AI 正在做什麼，顯示在機台上
│   └── infra/           ← 底層系統資源
│       ├── paths.js         ← 資料夾位置
│       ├── proc.js          ← 啟動與結束外部指令
│       ├── access.js        ← 常駐白名單、從主持人訊息抓路徑、解析讀寫申請、代寫 .md 並備份
│       ├── rooms.js         ← 登記開著的會議室、檢查間數上限、會議紀錄、已結束會議的清單與刪除
│       ├── code-edits.js    ← Pair 改檔、刪檔，擋掉密碼和金鑰檔
│       ├── step-diff.js     ← 記下 Pair 每一步改了什麼，用來還原
│       ├── step-check.js    ← Pair 每一步改完跑靜態檢查
│       ├── page-run.js      ← Pair 做完後，照測試的人寫的在瀏覽器操作
│       ├── page-steps.js    ← 開頁面照步驟操作、讀值、截圖的指令
│       ├── browser.js       ← 找到並控制這台電腦的 Chrome 或 Edge
│       ├── unit-names.js    ← 新檔案的名字有沒有照同一層的舊單元
│       ├── slots.js         ← 全部會議室共用的發言名額，滿了就排隊
│       ├── skill.js         ← 把 skill/ 裡的 Skill 裝進各家 AI
│       ├── roles.js         ← 這台電腦的角色名單存讀
│       ├── records.js       ← 戰績與計分方式存檔
│       ├── decisions.js     ← 唯讀讀取歷史決議與待辦
│       ├── remove.js        ← 刪檔案與資料夾，路徑含中文也不會讓程式當掉
│       ├── drafts.js        ← 開會中自動存檔，沒正常關閉時用來接回會議
│       └── origin.js        ← 擋掉別的網站送來的請求
├── public/              ← 網頁，不用打包，由 index.html 依序載入
│   ├── css/             ← style.css 主畫面、pair.css Pair、motion.css 微互動、records.css 戰績榜、history.css 歷史決議
│   ├── js/
│   │   ├── app.js           ← 會議狀態、跟會議室連線、重畫整頁
│   │   ├── seats.js         ← 左邊的機台
│   │   ├── messages.js      ← 對話
│   │   ├── composer.js      ← 發問與停止
│   │   ├── limits.js        ← 額度與更多設定
│   │   ├── quota.js         ← 左邊的剩餘額度
│   │   ├── permission.js    ← 同意讀檔、改檔的視窗與允許的資料夾
│   │   ├── lifecycle.js     ← 清空、結束、關閉會議室
│   │   ├── ui-mode.js       ← 精簡／完整模式，記住上次的設定
│   │   ├── format.js        ← 時間與用量的寫法
│   │   ├── pair.js          ← Pair 的進度、步驟清單與開始視窗
│   │   ├── join.js          ← 加入會議的表單
│   │   ├── roles.js         ← 顯示與修改角色名單
│   │   ├── settings.js      ← 議題與需求檔自動套用
│   │   ├── desk.js          ← 決議桌
│   │   ├── item-names.js    ← 把內部編號換成看得懂的內容
│   │   ├── records.js       ← 戰績榜與計分設定
│   │   ├── history.js       ← 歷史決議與待辦抽屜
│   │   ├── markdown.js      ← 表格、程式碼與流程圖
│   │   ├── ui.js            ← 通知、確認框、「?」說明
│   │   ├── tour.js          ← 新手引導
│   │   ├── shop.js、avatar.js ← 店名與燈色、頭像
│   │   ├── motion.js        ← 進場動畫、滑到發言時機台亮起
│   │   ├── api.js           ← 呼叫後端
│   │   └── boot.js          ← 啟動，最後載入
│   └── vendor/          ← mermaid.min.js（12.4.1，畫流程圖）與它的授權全文
├── templates/roles.json ← 角色名單範本，第一次開會議室時複製到 data/roles.json
├── skill/ai-meeting-host/ ← 主持會議的 Skill，{MEET_ROOM} 安裝時會換成會議室的位置
├── docs/                ← 使用說明、讓 AI 主持會議、運作原理
├── test/                ← 自動測試，不會叫真的 AI
└── data/                ← 會議紀錄、決議檔、角色名單、戰績（不進 Git）
```

跑測試：`npm test`。

---

## 第三方依賴與授權

沒有 npm 套件。隨專案附上的只有一個：

| 套件 | 授權 | 用途 |
|------|------|------|
| [Mermaid](https://github.com/mermaid-js/mermaid) 12.4.1 | MIT（[全文](public/vendor/mermaid.LICENSE.txt)） | 在網頁上畫流程圖 |

---

## License

MIT License © 2026 Bing-Xuan Lu

詳見 [LICENSE](LICENSE)。
