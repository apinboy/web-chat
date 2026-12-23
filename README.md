# Supabase 群聊（原生 HTML / CSS / JavaScript）

功能：電子郵件註冊 / 登入、公開聊天室建立與切換、文字與附件訊息、圖片縮圖及放大預覽、附件下載、訊息紀錄（每房最近 100 則）、Realtime 即時新增訊息、登出。

## 準備
1. 在 [Supabase Dashboard](https://supabase.com/dashboard) 建立專案。
2. 開啟 SQL Editor：
   - **全新專案**執行 `schema.sql`。
   - **現有 web-chat 專案**只執行 `migrations/add_attachments.sql`。此遷移會保留 `rooms`、`messages` 及既有訊息，不要在既有資料庫重新執行初始 schema。
3. 部署附件驗證 Edge Function：`supabase functions deploy upload-chat-attachment`。它使用 Supabase Edge Functions 提供的 server-side secrets；不要把 service_role key 放進前端。
4. 在 `js/supabase.js` 將 `YOUR_SUPABASE_URL` 與 `YOUR_SUPABASE_PUBLISHABLE_KEY` 換成專案 URL、publishable key（或 legacy anon key）。**切勿使用 secret 或 service_role key。**
5. Authentication → Providers → Email 確認 Email 登入已啟用。若有啟用「Confirm email」，註冊後須先驗證；也要設定 Site URL / Redirect URLs 為部署網址。
6. 不要直接雙擊 HTML，請用本機 HTTP server。

安全測試（需 Node.js）：
```sh
node --test tests/attachment-security.test.mjs
```

在 `web-chat` 目錄開啟 PowerShell：
```powershell
py -m http.server 5500
```
瀏覽器開啟 http://localhost:5500 。可以用兩個不同帳號、兩個瀏覽器測試。

## 設計說明
- 任何已登入帳號可檢視所有房間與訊息，這是**公開群聊**，不是私密聊天室。
- RLS 控制登入使用者讀取及發送訊息，防止冒用 `user_id`；`sender_name` 為顯示用資料，不是可信身分驗證欄位。
- 使用 Postgres Changes，適合此入門版；大量流量需額外規劃效能、分頁與訊息管理。
- 附件儲存在私有 `chat-attachments` bucket；登入使用者只能讀取已送出的附件及自己的待發附件，並只能清除自己的附件。上傳只透過驗證使用者與檔案內容的 Edge Function，Storage 不允許前端直接上傳。下載及圖片預覽使用 60 秒 Signed URL，不建立公開 URL。
- Edge Function 透過 supabase-js v2 的 Storage `metadata` upload option 寫入 `storage.objects.user_metadata`（`uploader_id`、`room_id`）；`contentType` 則寫入系統 `storage.objects.metadata->>'mimetype'`。RLS helpers 對應讀取各自正確欄位。
- 支援 JPG、PNG、WebP、PDF、DOCX、XLSX、ZIP；上傳時檢查副檔名、MIME 與檔案簽章，Office 文件也檢查 ZIP 目錄項目；單檔上限 10 MiB。資料庫及 Storage 均限制檔案大小、類型和 UUID 路徑。
- 未提供私密房間、管理員權限、刪除/編輯訊息及垃圾訊息防護。
- 網頁依賴 `esm.sh` CDN，因此需網路連線。
# web-chat
