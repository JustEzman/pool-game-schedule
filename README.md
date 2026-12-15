# 🎱 撞球賽事管理與即時記分系統

支援最多 **64 人單淘汰賽制**（可自動切換 `8 / 16 / 32 / 64` 人賽程表），具備 **參賽者模式** 與 **裁判管理模式**，並透過 SQLite + SSE 即時同步桌號、雙方確認開賽、記分與結果核准。

## 功能特色

- **參賽者登入與專屬賽程**：使用裁判預先設定的「姓名 + 學號」登入，防止他人冒名報到或修改比分。
- **桌號通知與雙確認開賽**：裁判指派球桌後，雙方選手皆按下「確認開始比賽」才解鎖記分板。
- **結果雙向核對**：一方送出比分後，對手須點選「確認無誤」才會回傳給裁判；若點選「比分有誤」，則退回記分板重新核對。
- **裁判管理後台（4 位數密碼鎖，預設 `8888`）**：
  - 一鍵自動派桌 / 手動調度球桌
  - 待審核回傳結果佇列（核准晉級 / 修改 / 退回）
  - 選手名單管理（支援 `姓名,學號` 批次匯入、單筆新增、編輯、隨時刪除並自動讓對手晉級）
  - 16 / 32 / 64 人測試賽程一鍵產生（預設範例學號 `1001`–`1064`）

---

## 本機啟動（Windows / macOS / Linux）

```bash
python server.py 8000
```

啟動後開啟 `http://localhost:8000`，同區網手機可連線終端機顯示的區網 IP 網址。

---

## ☁️ 透過 GitHub 架設公開網址（讓其他人連線使用）

> **注意**：GitHub Pages 僅支援純靜態網頁，無法執行本專案的 Python 後端（`server.py`）與 SQLite 資料庫。若要讓所有參賽者透過公開網址連線，建議將此 GitHub 專案直接部署到支援 Python 的免費雲端平台（每次 `git push` 都會自動更新網站）：

### 方法一：使用 Render（免費、免設定）
1. 前往 [Render](https://render.com/) 並使用 **GitHub 帳號登入**。
2. 點擊 **New + → Blueprint**（或 **Web Service**），選擇你的 GitHub 倉庫 `JustEzman/pool-game-schedule`。
3. 專案已內建 `render.yaml`：
   - **Build Command**: 留空（無外部套件相依）
   - **Start Command**: `python server.py`
4. 點擊 **Deploy**，約 1 分鐘後即可取得公開 HTTPS 網址（例如 `https://pool-game-schedule.onrender.com`），將網址分享給選手與裁判即可直接連線使用！

### 方法二：使用 Railway / Zeabur
1. 登入 [Zeabur](https://zeabur.com/) 或 [Railway](https://railway.app/) 並連結 GitHub。
2. 匯入 `JustEzman/pool-game-schedule`，系統會自動讀取 `Procfile`（`web: python server.py`）啟動服務並提供公開網域。
