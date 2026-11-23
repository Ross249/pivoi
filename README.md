# peek

peek 是網站冷啟動的視覺注意力審計 CLI。它用 Chromium 拍下首屏載入過程，將畫面變化、版面位移與可見 DOM 對齊，估計每個關鍵幀的視線焦點。報告保留截圖、CSS 選擇器、指標來源及降級原因，可在離線環境開啟。視線落點是模型估計，人工審核集可用來衡量其準確度。

## Install a release tarball

Version tags matching `package.json` publish the verified tarball and its SHA-256 checksum to [GitHub Releases](https://github.com/Ross249/lighthouse/releases). The public npm package named `peek` belongs to a different project. Run these commands in an empty directory with Bun 1.4.4 or later:

```sh
gh release download v0.2.1 --repo Ross249/lighthouse --pattern 'peek-0.2.1.tgz*'
shasum -a 256 -c peek-0.2.1.tgz.sha256 # Linux: sha256sum -c peek-0.2.1.tgz.sha256
echo '{"private":true}' > package.json
ONNXRUNTIME_NODE_INSTALL=skip bun add ./peek-0.2.1.tgz
bun --bun run playwright-core install chromium
bun --bun run peek run https://example.org/
```

## 在原始碼目錄執行

需要 Bun 1.4.4 與 Chromium。在 repo 根目錄安裝一次，即可連結 `packages/*` 下的八個 workspace。

```sh
bun install --frozen-lockfile
bun --bun run playwright-core install chromium
bun run setup:hooks
bun run build
bun peek.mjs run https://example.org/
```

互動終端預設開啟報告。CI 或腳本可指定 `--no-open`。每次執行預設使用新的 `artifacts/audit/` 子目錄，`--out` 可指定尚未使用的目的地。從 npm tarball 安裝後，執行檔名稱為 `peek`。

`peek run <url>` 預設依序審計 Desktop（1440×900）與 Mobile（Pixel 7 Chromium 模擬，412×839，手機 UA、DPR 與觸控）。兩次冷啟動使用獨立瀏覽器，等待條件和指標預算逐裝置套用。只需一份時可指定 `--device desktop` 或 `--device mobile`。單傳 `--viewport` 沿用舊版的單一桌面 viewport；搭配 `--device both` 時只改桌面尺寸。

```sh
bun peek.mjs run https://example.org/ --viewport 1440x900 --throttle 4g --max-pcls 0.08 --out ./audit-4g
bun peek.mjs diff ./audit-baseline/report.json ./audit-4g/report.json
bun peek.mjs self-verify --suite fast
```

| 退出碼 | 意義 |
| --- | --- |
| 0 | 執行成功，指定的預算均通過 |
| 1 | 輸入、執行、回放或驗證失敗 |
| 2 | 報告已寫入，至少一個指定指標超過預算，或設定 TTFA 預算時未觀察到焦點 |

`--max-ttfa` 的單位為毫秒。`--max-pcls`、`--max-hijacks`、`--max-churn` 可獨立使用。`peek --help` 列出所有參數。

peek 等到首次內容繪製（FCP）、主文件 `load`、網路與 CPU 靜默，且沒有全螢幕載入遮罩，才鎖定 `readyAtMs`。網路靜默允許一至兩條背景連線（獨立 Web Worker 不計入主頁連線數），但仍會等待 `.wasm`、`.glb`、`.data` 等大型場景下載（含 CDN）；CPU 靜默期間不能有超過 50 ms 的主執行緒任務。兩者預設各需 1150 ms，可用 `--quiet-window MS` 修改。`load` 後若沒有原生 FCP，已繪出的非白畫面也可作為證據。若圖片等資源卡住 `load`，`DOMContentLoaded`、FCP 和其餘條件已連續通過 3 秒即可放行；仍在下載的文件、樣式、腳本或字型不適用此兜底。若無頭軟體 WebGL 等連續繪圖迴圈在 `load`、無遮罩與網路靜默皆成立後持續交錯產出畫面與有界長任務達 3 秒，亦自動鎖定就緒並進入尾窗。

已靜止的普通頁面直接以 `QUIET` 收尾。仍在播放動畫，或曾等待載入遮罩、場景資產或手動選擇器的頁面，最多再觀察 3 秒：靜止滿 `--quiet-window` 時以 `QUIET` 提前結束，持續變動則以 `READY_WINDOW` 結束。預設不開啟尾窗微噪過濾；傳入 `--filter-tail-noise` 可於就緒後忽略極微幅像素變化（平均差低於 0.025% 且單格峰值低於 4%），避免無實質變動的重複幀延長尾窗並擠掉冷啟動載入幀。像素動畫不會重設前面的瀏覽器靜默條件；就緒後的懶載入也不會重開等待。

`--wait-hidden '.loading-screen'` 要求至少看見一次匹配元素，再等到所有匹配都隱藏或移除；`--wait-for '#hud'` 則等到任一匹配可見。手動條件取代自動遮罩判定，不會略過其他就緒條件。

| 參數 | 預設與作用 |
| --- | --- |
| `--max-wait-for-fcp MS` | 15000 ms；4G 且未傳 `--timeout` 時為 20000 ms。可設 100–120000 ms，總是受總上限截斷。 |
| `--max-wait-for-load MS` | 60000 ms；可設 500–120000 ms，含最後的觀察尾窗。 |
| `--timeout MS` | 500–120000 ms；明確指定時優先於 `--max-wait-for-load`。 |

任一上限先到且尚未完成時，以 `HARD_TIMEOUT` 收尾。例：`peek run https://example.org/ --max-wait-for-load 45000 --max-wait-for-fcp 12000`。

進入 ready 後，若曾等待載入遮罩、場景資產或手動選擇器，15 個幀位中只留最多 4 張就緒前的里程碑（空白、接近首繪、中段、轉場前），其餘留給場景與 HUD；一般頁面直接以 `QUIET` 收尾時保留全部最多 15 張冷啟動關鍵幀，有動畫尾窗時僅在超過 15 幀預算後逐步壓縮就緒前幀數至最多 4 張。時間戳保留實際觀察時間；安靜收尾不因就緒時間而補出重複的畫面。在有尾窗的採集中，可於 HTML、filmstrip 與 `frames[].phase` 辨識階段。

CLI 在 stderr 顯示目前等待原因、場景下載數、經過秒數／上限、ready 觀察視窗與評分幀數；長時間等待時每 4 秒更新一次。

## 視覺模型與離線模式

本機預設尋找 SUM 的 ONNX 圖，以 256 × 256 RGB 影像及 UI condition 3 推論。從原始碼可用 Python 3.11 匯出固定版本的上游權重，並比對 PyTorch 與 ONNX 的數值輸出。macOS 可透過 `PEEK_PYTHON` 選擇原生架構的 Python。

```sh
bun run setup:sum
bun run verify:sum
bun peek.mjs run https://example.org/ --saliency sum
```

SUM 模型位於 `.cache/peek-models/sum-ui.onnx`。已安裝的 CLI 可用 `--model /path/to/sum-ui.onnx` 或 `PEEK_SUM_ONNX` 指定同一檔案。

UMSI++ 使用自備 ONNX 模型：`--saliency umsi --model /path/to/umsi.onnx`，或設定 `PEEK_UMSI_ONNX` 後使用 `--saliency umsi`。模型可只接受一個 `float32 [1,3,H,W]` 影像輸入（固定尺寸、RGB、ImageNet 均值與標準差正規化），並輸出單張 `float32` 顯著圖，最後兩維為高與寬。`setup:sum` 與 `verify:sum` 的權重匯出及數值比對只適用於 SUM。

若模型無法載入或推論，報告會記錄 `SALIENCY_MODEL_UNAVAILABLE`，並使用像素對比、動態差圖及位移通道。也可明確指定 `--saliency heuristic`。本版 ONNX Runtime 的 macOS CPU 套件僅提供 arm64；Intel Mac 可使用 heuristic。

每次審計最多保留 15 個關鍵幀。對齊 DOM 的容許誤差為 50 毫秒。SUM 與 UMSI++ 於多核心機器上以工作執行緒並行推論不重複的靜態關鍵幀。靜態畫面相對上次模型幀的平均像素差不超過 1.2%、最高區塊差不超過 35%，且區間內沒有 layout shift 時，可以沿用上一張靜態圖。`frames[].staticReferenceFrame` 指向實際推論幀，動態差圖與幾何歸因逐幀重算。預設不啟用靜態區域時間衰減；傳入 `--attention-decay` 後，顯著性引擎在 350 ms 凝視寬限期後套用有下界的時間衰減（Inhibition of Return，單步時間差上限 1.5 s、底限 0.25），讓長時間靜止的熱點自然降溫並提升次要區域權重，一旦區域出現像素變化或版面位移即重設衰減。SUM 的原始模型、權重來源與授權可見上游專案。[SUM](https://github.com/Arhosseini77/SUM) · [模型權重](https://huggingface.co/safe-models/SUM)

## Jev 仲裁與回放

預設 `--jev-mode offline` 使用可重現的封閉選項規則。選擇 `live` 時，將 `JEV_API_KEY` 放在環境變數或工作目錄的 `.env`。Jev 收到的是候選標籤、角色與量化後的顯著性、位置、動態等欄位。截圖留在本機報告。即時請求失敗或逾時會留下錯誤碼並採用規則仲裁。[TypeSafe System One API](https://docs.typesafe.ai/api/system-one)

```sh
bun peek.mjs run https://example.org/ --jev-mode live --record --cassettes ./recordings
bun peek.mjs run https://example.org/ --jev-mode replay --cassettes ./recordings
```

`--record` 也會把截圖、對齊的 DOM 和採集事件保存在錄製目錄的 `captures/`（未指定 `--cassettes` 時用 `artifacts/cassettes/`）。同一採集設定保留最近一次採集；想保留獨立跑次請分開目錄。這些是本機證據，不應公開含敏感內容的錄製目錄。`replay` 預設不開 Chromium，也不呼叫 Jev；以相同 URL、viewport、throttle、quiet window、期限、等待選擇器與顯著性模型重播。若找不到採集或相同狀態／schema／模型 ID 的 Jev 錄製（例如 live 曾降級），會以退出碼 1 失敗，不會改連網路。

若只有 Jev 錄製檔，可用 `--jev-mode replay --recapture` 重新連網站採集，但仍不呼叫 Jev。頁面或載入序列改變可能造成 Jev cassette miss。

回放舊版錄製時，不要加入新的 `--max-wait-for-*` 參數；若當時有明確的 `--timeout`、`--viewport` 或等待選擇器，請沿用原值。

## 指標與報告

| 指標 | 定義 |
| --- | --- |
| pCLS | 對可見位移依先前焦點的重疊與顯著性加權，採用 CLS 的 session window |
| TTFA | 冷啟動後第一個有焦點關鍵幀的時間，無觀測時為 `null` |
| AHI | 劫持次數除以有焦點幀之間的可用轉場數，值域為 0–1 |
| Churn | 視線總路徑長除以首尾直線距離。閉合路徑另附 `closedLoopDistance` |
| H(t) | 各幀顯著性機率分布的 Shannon entropy，單位為 bits |
| Focal Dead-Gaze | 從首次注視互動元素到觀察到水合的等待時間，以焦點離開或採集截止為上限 |

水合證據來自直接綁到已連入頁面按鈕的互動監聽器，或頁面提供的 `performance.mark("peek:hydrated:#selector")`。尚待水合的元素可標記 `data-peek-unhydrated`。框架委派到根節點的事件無法單靠直接監聽器探針定位到某一個按鈕。資源錯誤、逾時與過期 DOM 都列入 `degradations`。

每份報告包含可播放並切換視圖的 `report.html`、機器可讀的 `report.json`、`scanpath-filmstrip.png`、`statechart.mmd` 與 `state-trace.jsonl`。

雙裝置的 `report.html` 內嵌兩份結果，可離線切換裝置、播放、熱圖和指標。根目錄的 JSON、filmstrip 與 trace 對應桌面，手機的完整證據在 `mobile/`；`devices.json` 指向各自的報告或失敗診斷。任一裝置超預算即退出 2；若任一裝置執行失敗則退出 1，另一份已完成的證據仍會保存。

## 驗證

完整原始碼驗證需要 Java 17+。首次設定會取得固定版本的 TLC、Lean 與 Mathlib。完成依賴安裝後，日常驗證使用回放與本機伺服器。

```sh
bun run setup:formal
bun run verify:full
```

總驗證涵蓋靜態約束、schema 往返、TLA+、Lean、fast-check、Jev 回放、本機 Chromium 情境、待審樣本完整性，以及報告的 50 步離線互動。每次產物位於 `artifacts/verify/<id>/`，認證檔為 `verification-manifest.json`。各門禁與 fixture 的對照列在專案功能圖。[功能圖](docs/feature-map.json)

原始碼內的 `self-verify --suite full` 會執行完整門禁。從 tarball 安裝時，同一指令會以已安裝的 CLI 執行全部瀏覽器情境、回放與故障注入，並產生標有 `scope: installed-cli` 的獨立認證檔。`--suite fast` 會即時採集前三個情境，另以隨包的 F01 固定畫面、DOM 與 Jev cassette 驗證無瀏覽器回放。每個 PR 在 Linux 分別執行原始碼完整門禁與 tarball 安裝版 fast 自檢。

## 人工審核與線上校準

題庫以 40 組真實首頁轉場為目標，至少 30 個網站、12 種類型與 5 個語系，每站最多 2 題。桌面與手機均納入；近乎相同的畫面、破圖、未渲染主內容、攔截頁與不同步 DOM 會隔離。每筆正式樣本的後幀保留同次採集、誤差不超過 50 ms 的可見 DOM 快照。至少 30 題有效人工答案才能正式校準，備用題容許部分圖片被標記為無法判讀。

```bash
bun run build
bun peek.mjs review --no-open
bun peek.mjs review --bundle --out ~/Downloads/peek-review.html
```

**標註的是後一幀當下最吸引注意的區域。即使前後沒有變化，畫面仍可能有焦點。** 填入審核者代號，按住畫筆圈選，可圈多處、復原、放大。只有後幀本身無明確焦點（例如全白／純雜訊）才按「畫面無明確焦點」；壞圖另外標記。像素差異是選用輔助，不能代替對焦點的判斷。

若突發變化把視線拉走，按「標記視線轉移」，點前幀起點及後幀終點，再按「完成本題」。未標記轉移則記為無劫持；前幀空白記為不適用。原始 Δt 與慢速重播時長分開顯示。B 畫筆、Z 復原、D 差異圖、空白鍵閃切、Enter 完成、方向鍵換題；輸入備註時不會觸發快捷鍵。

`peek-review/4` 保存正規化輪廓、截圖雜湊、視線起終點、是否看過差異圖、用時及備註，不包含模型候選或預測。幾何採 even-odd 填色規則，允許自交筆畫。完成後補寫備註保留完成狀態；幾何變更會退回草稿。進度按題目與審核者保存；受限瀏覽器仍可留在本頁匯出。使用 `--annotations FILE` 可續標，同一題已完成的較新答案優先於舊草稿。舊版「沒有明顯變化」語義不明確，因此不自動轉換舊版匯出；先前檔案保留作歷史資料。

```bash
bun run review:synthesize --annotations verification/golden-eval/annotations.jsonl --out ./painted-ground-truth
bun run verify:jev-eval --mode offline
bun run verify:jev-eval --mode live --concurrency 1
bun run verify:jev-eval --mode replay
```

預設評估讀取 repo 內的 `verification/golden-eval/annotations.jsonl`，與待審題目分開保存。重播預設使用同目錄的 `cassettes/`，任一門檻不過即非零退出。用 `--dataset FILE` 換人工答案；若換 `--corpus DIRECTORY`，重播時也要指定 `--cassettes DIRECTORY`。線上評估一律重新呼叫 API，錄到新的目錄，不覆寫舊錄製。

DOM 合成會列出每個圈選的節點、重疊比例及來源，保留多個元素、部分重疊、未匹配與過期狀態。跨域 iframe 只能對應實際取得的外層節點，不推測內部 DOM。原始 JSONL 與合成結果分開保存；重複輸出到非空目錄會提示選新目錄。自訂題庫加上 `--corpus DIRECTORY`。

計分以模型注視點落在人工輪廓內為基本規則。圈選被跨域遮罩包含 ≥50%，或被有同幀 DOM 佐證的最內層大型語義單位包含 ≥60%，也算該候選命中；整頁容器不適用。這些規則在收集新答案前固定，不改寫人工輪廓。報告分開列出候選覆蓋率、覆蓋後 Top-1 一致率與整體一致率。

劫持指標涵蓋 CLS、周邊動態及骨架結構突變；白屏起點與壞圖不計入正負例。門檻為一致率 ≥82%、召回率 ≥90%、10-bin ECE ≤0.12、每 15 幀 ≤14,000 tokens（比 15,000 的預算保留至少 1,000 tokens）、單次 p95 ≤1,800 ms；另加精準率 ≥80%、誤報率 ≤10% 防止一律報劫持通過。沒有正例或負例均不能宣告通過。溫度縮放按網站留一驗證。

離線模式不需要 API key，提供規則基線與候選覆蓋診斷，不能充當 Jev 驗收。線上模式最多 3 個並發請求，留存原始 provider cassettes、狀態雜湊與延遲；比較延遲時使用相同並發數。重播不呼叫網路，也不視為新的線上實測。`peek-jev/5` 仍傳送場景、位移、遮罩與量化的像素變化等級；候選標籤最多為 42 個 UTF-16 code units、48 個 UTF-8 bytes，不截斷 Unicode code point。Jev 以 `choice`（視線落點）和 `noul`（視線劫持程度）一次回應。Cassette key 納入原始狀態、版本和完整的 API request body（含模型及問題指令），避免換 prompt 後重播舊結果。F01–F08 cassettes 隨新 prompt 重新錄製。

入庫的 `peek-jev/5` 錄製來自三輪獨立線上驗證的第一輪，可離線重現 7/7。三輪均連續 7/7 通過：Top-1 90.0%–92.5%、劫持召回率 100%、精準率 85.7%、誤報率 3.03%、10-bin ECE 0.0652–0.0961、每 15 幀推估 13,665 tokens、p95 294–332 ms。CLI 預設校準溫度為 `0.65`，可透過 `PEEK_JEV_TEMPERATURE` 覆寫。

### 從採集報告建置題庫

JSON 清單指定連續兩幀、網站、裝置及採樣分類。建置器保留原始截圖與 WebP 預覽雜湊、截圖綁定的 `dom/*.json`，並將低品質樣本及原因放入 `quarantine.jsonl`。原始截圖不改動。

```json
[{"id":"S01","report":"audit/report.json","beforeId":2,"afterId":3,"pageGroup":"example","context":"reading","device":"desktop","category":"education","language":"en","homepage":true}]
```

```bash
bun run corpus:build manifest.json ./review-corpus
bun peek.mjs review --corpus ./review-corpus
```

人工圈選評估保留原始多邊形與截圖雜湊，DOM 合成不會把未匹配區域改成無焦點。候選清單可使用剩餘的第八個名額補上未覆蓋區域的變化內容，保留原先排序。`priorFocus` 是前幀顯著性估計（並非實測眼動），只供本地連續性檢查：相同語義單元、實際焦點位置差不超過 1px，且量化位移為零時，不把該單元的像素更新算作視線跳躍。原始 Jev 歸因仍保存在 cassette 與評估的 `rawChoice`，`choice` 記錄實際採用結果。溫度校準按網站留一驗證，以已選答案是否正確作二元損失，包含候選未涵蓋的錯誤。

### 每週 Jev 校準

在 GitHub repo 的 Actions secrets 設定 `JEV_API_KEY`（也可執行 `gh secret set JEV_API_KEY`）。[`Jev live calibration`](.github/workflows/jev-eval.yml) 於每週一 03:23 UTC 從預設分支執行；也可在 Actions 頁面按 **Run workflow** 手動觸發。它以 `--mode live --concurrency 1` 量測，每輪重新呼叫 API，門檻未過會標為失敗並仍上傳 `jev-calibration` 內的 `calibration.json`。日常 PR 驗證不使用金鑰，也不呼叫 Jev API。
