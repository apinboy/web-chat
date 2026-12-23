# Supabase 群聊（原生 HTML / CSS / JavaScript）

功能：電子郵件註冊 / 登入、會員審核、公開聊天室、私人群組與加入申請、文字及附件訊息、每房最近 100 則歷史訊息、Supabase Realtime、登出。

## 準備
1. 在 [Supabase Dashboard](https://supabase.com/dashboard) 建立專案。
2. 開啟 SQL Editor，依序執行必要的遷移：
   - **全新專案**先執行 `schema.sql`。
   - **尚未啟用附件的既有專案**先執行 `migrations/add_attachments.sql`；已經啟用附件則略過。
   - **所有專案**再執行 `migrations/member-approval-private-groups.sql`。這支獨立遷移會保留 `rooms`、`messages`、既有聊天紀錄及附件，不要在既有資料庫重新執行初始 schema。
3. 部署更新後的附件驗證 Edge Function：`supabase functions deploy upload-chat-attachment`。它使用 Supabase Edge Functions 提供的 server-side secrets；不要把 service_role key 放進前端。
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
- 所有新帳號註冊後預設等待審核；遷移前既有帳號會保留並設為已核准。只有已核准會員能使用聊天室；`apinboy@gmail.com`（Auth UUID `1256920b-010c-4792-b75e-25662ae95355`）會成為唯一 `super_admin`。
- 公開聊天室及既有聊天紀錄保留；已核准會員也能建立私人群組、申請加入，以及管理所屬群組。私人群組名稱列在已核准會員可見的目錄中，但訊息、Realtime 事件及附件只對群組成員開放。
- RLS 控制聊天室、訊息、會員、加入申請及附件權限。會員狀態與角色只能透過受限資料庫函式管理；一般使用者不能自行修改。群組擁有者可授予或撤銷管理員角色，擁有者及管理員可審核申請、移除成員、改名或刪除群組；成員可離開群組，擁有者需刪除群組以離開。
- RLS 控制登入使用者讀取及發送訊息，防止冒用 `user_id`；`sender_name` 為顯示用資料，不是可信身分驗證欄位。
- 使用 Postgres Changes，適合此入門版；大量流量需額外規劃效能、分頁與訊息管理。
- 附件儲存在私有 `chat-attachments` bucket；已核准會員只能讀取自己可存取聊天室的附件，並只能清除自己的未引用附件。上傳只透過同時驗證會員狀態、群組權限及檔案內容的 Edge Function，Storage 不允許前端直接上傳。下載及圖片預覽使用 60 秒 Signed URL，不建立公開 URL。
- Edge Function 透過 supabase-js v2 的 Storage `metadata` upload option 寫入 `storage.objects.user_metadata`（`uploader_id`、`room_id`）；`contentType` 則寫入系統 `storage.objects.metadata->>'mimetype'`。RLS helpers 對應讀取各自正確欄位。
- 支援 JPG、PNG、WebP、PDF、DOCX、XLSX、ZIP；上傳時檢查副檔名、MIME 與檔案簽章，Office 文件也檢查 ZIP 目錄項目；單檔上限 10 MiB。資料庫及 Storage 均限制檔案大小、類型和 UUID 路徑。
- 未提供訊息刪除/編輯及垃圾訊息防護。
- 網頁依賴 `esm.sh` CDN，因此需網路連線。
# web-chat
