# MedCare Expo Radar｜智慧醫療與長照輔具展覽雷達

專為**僅呈現國內外展覽公告**而設計的網站，採淺藍紫色系夢幻玻璃擬態風格（Pastel Periwinkle & Lavender Aurora），聚焦四大領域：

- 🦾 **輔具（Assistive Technology）**
- 🏡 **長照（Long-term Care）**
- 📡 **遠距醫療（Telemedicine / Telehealth）**
- 🧠 **智慧醫療（Smart Healthcare / Digital Health）**

---

## 核心功能

1. **僅收錄展覽資訊（國內外）**：嚴格過濾非展覽一般新聞，只保留展會檔期、展館、城市國家、開放時間與官網連結。
2. **每 3 天自動抓取更新（免手動）**：
   - 雲端排程：內建 `.github/workflows/auto-fetch.yml`（`cron: '0 0 */3 * *'`），搭配 `scripts/fetch_exhibitions.py` 每 3 天自動抓取、去重分類並更新 `data/exhibitions.json` 與 `data/exhibitions.js`。
   - 本機 Windows 排程：亦附 `scripts/update_local.ps1` 與 `scripts/register_windows_task.ps1`，免安裝 Python 即可在本機每 3 天自動更新。
3. **多維度篩選**：主題領域多選、國內／國外地區、時間範圍（即將開展／90 天內／半年內）、月份、排序與已收藏篩選。
4. **站內即時搜尋 ＋ 線上自搜尋**：
   - 首頁即時搜尋框支援多關鍵字匹配與螢光標記（`<mark>`），並附熱門快搜標籤。
   - 點擊「**✨ 線上自搜尋展覽**」可直接連網檢索最新展會情報，並一鍵加入站內看板。
5. **實用工具**：支援一鍵匯出 `.ics` 行事曆檔、卡片／時程表雙檢視模式、收藏清單（`localStorage`）。

---

## 快速預覽與部署

### 1. 本機立即開啟
直接用瀏覽器雙擊開啟 `index.html` 即可完整使用（已內建 `data/exhibitions.js` 本地相容封裝，不需額外架設伺服器）。

### 2. 全自動免維護部署（GitHub Pages + GitHub Actions）
1. 在 GitHub 建立新 Repository 並將本資料夾所有檔案推送上去（需包含 `.github/workflows/auto-fetch.yml`）。
2. 到 Repository 的 **Settings → Pages**，選擇 `Deploy from a branch` → `main` / `/ (root)`。
3. 前往 **Settings → Actions → General → Workflow permissions**，確認勾選 **Read and write permissions**。
4. 之後每 3 天 GitHub Actions 會自動執行抓取並更新網頁，完全不需手動更新！

### 3. 本機立即測試抓取（Windows PowerShell）
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\update_local.ps1
```
若要在本機設定每 3 天自動執行一次：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\register_windows_task.ps1
```
