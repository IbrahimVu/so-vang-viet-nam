# Lịch quét giá trên Supabase Free

## Quản trị bằng Access Token, không cần `supabase login`

Quy trình quản trị dùng trực tiếp Management API và Node 24, không cần cài CLI, Docker, mật khẩu database hay đăng nhập tương tác. Website tiếp tục dùng Publishable key; bộ quét tiếp tục dùng danh tính dịch vụ và khóa quét hiện có. Personal Access Token chỉ dành cho quản trị, không đặt vào HTML, biến frontend, Edge Function Secrets hoặc Vault của ứng dụng.

1. Tạo **Scoped token** tại [Supabase Access Tokens](https://supabase.com/dashboard/account/tokens), giới hạn **Resource access** vào dự án `xvidjruphgeuxuylyvms`. Chọn quyền **Database: Read** (`database_read`) và **Edge Functions: Read and write** (`edge_functions_read`, `edge_functions_write`); các mục khác để **No access**. Tài khoản tạo token cần vai trò Developer trở lên để triển khai hàm. Chọn hạn dùng ngắn, ví dụ 7 ngày. Classic token có phạm vi toàn tài khoản nên ưu tiên Scoped token.
2. Lưu token tại [GitHub Actions Secrets](https://github.com/IbrahimVu/so-vang-viet-nam/settings/secrets/actions), loại **Repository secret**, tên `SUPABASE_ACCESS_TOKEN`. Không đặt token trong Actions Variables. Giữ biến công khai `GOLD_SUPABASE_REF=xvidjruphgeuxuylyvms` đã dùng cho website.
3. Mở [workflow Supabase administration](https://github.com/IbrahimVu/so-vang-viet-nam/actions/workflows/supabase.yml), chọn **Run workflow**, nhánh `main`, thao tác `check`. Workflow kiểm tra quyền API, schema riêng, RLS, `SECURITY DEFINER` và `search_path`. Chỉ in nhãn kiểm tra và PASS/FAIL; không in phản hồi SQL, khóa hay token.
4. Sau khi kiểm tra đạt, chạy cùng workflow với thao tác `deploy`. Quy trình kiểm tra lại quyền trước khi gửi bundle mới của `gold-scan`, giữ đúng `verify_jwt` đang chạy và xác nhận lại sau triển khai. Nếu không xác định được cấu hình hiện có, quy trình dừng. Quy trình không tạo dự án/hàm mới, sửa migration, thay khóa, chỉnh Cron hoặc quyền database.

Workflow chỉ chạy thủ công trên `main`, gắn rõ dự án `xvidjruphgeuxuylyvms`; secret chỉ được cấp cho bước quản trị. Các bước kiểm thử và dựng website không nhận secret này. Thu hồi token trong Supabase và thay GitHub Secret khi hết hạn hoặc không còn sử dụng.

Để chạy từ máy hoặc Cloud có secret được cấp qua môi trường bảo mật:

```sh
export SUPABASE_PROJECT_REF=xvidjruphgeuxuylyvms
# SUPABASE_ACCESS_TOKEN đã được cấp qua secret của môi trường.
npm run supabase:check
npm run supabase:deploy
```

Không truyền token qua đối số lệnh hoặc ghi trực tiếp vào lịch sử shell. Môi trường cần truy cập HTTPS `api.supabase.com`. Trong Cloud có proxy quản lý, dùng cấu hình proxy/CA của môi trường; Node hỗ trợ `NODE_USE_ENV_PROXY=1 NODE_USE_SYSTEM_CA=1`. GitHub Actions dùng kết nối của runner và không phụ thuộc quyền mạng Cloud.

Lệnh `check` dùng endpoint `/database/query/read-only` với vai trò chỉ đọc, chỉ lấy metadata từ ba truy vấn đầu của `security-check.sql`. Hai truy vấn Cron/Vault còn lại dành cho kiểm tra riêng bằng vai trò đủ quyền: các hàng có thể bị RLS ẩn khỏi vai trò chỉ đọc. PASS không xác nhận giá trị khóa, lịch quét thực tế, khả năng lấy giá từ nhà cung cấp hay toàn bộ an toàn của backend. Các endpoint SQL Management API hiện ở giai đoạn Beta; khi API lỗi, quy trình dừng và không chuyển sang endpoint có quyền ghi.

## Thiết lập dự án ban đầu

1. Dùng một dự án Supabase Free riêng cho Sổ Vàng. Giữ Data API bật và chỉ mở các hàm đọc bảng giá, yêu cầu làm mới trong migration. Áp dụng migration trong `supabase/migrations`.
2. Chạy `node build-supabase.mjs` để tạo `supabase/functions/gold-scan/index.ts` rồi triển khai hàm `gold-scan` từ tệp này. Hàm xác thực bằng khóa lịch quét riêng và mã dùng một lần.
3. Tạo khóa ngẫu nhiên ít nhất 32 byte. Lưu cùng giá trị dưới tên `GOLD_SCAN_SECRET` trong Edge Functions Secrets và `gold_scan_secret` trong Vault. Tạo mục `gold_scan_url` trong Vault có giá trị là URL HTTPS của hàm đã triển khai. Nếu bật kiểm tra JWT ở gateway, lưu khóa JWT công khai cũ của vai trò `anon` dưới tên `gold_scan_gateway_jwt` trong Vault. Tạo các mục trong giao diện quản trị, giữ khóa ngoài mã nguồn, lịch sử SQL và GitHub.
4. Gọi `gold_refresh` bằng Publishable key, đợi `gold_prices` trả về dữ liệu rồi kiểm tra từng nguồn. Xác nhận hàm quét trả về HTTP 401 khi thiếu khóa và vai trò công khai không gọi được `gold_publish` hay `gold_scan_context`. Xác minh SJC và BTMC trước khi chuyển nguồn.
5. Chạy `supabase/schedule.sql` và xác nhận ít nhất một lần chạy từ Cron đã cập nhật `gold_prices`. Kiểm tra cả `cron.job_run_details` và kết quả HTTP trong `net._http_response` vì Cron chỉ ghi kết quả đưa yêu cầu vào hàng đợi.
6. Đặt hai biến GitHub Actions `GOLD_SUPABASE_REF` và `GOLD_SUPABASE_PUBLISHABLE_KEY`. Chạy workflow Pages trên `main`, kiểm tra bảng giá và nút Làm mới trên website. Biến `PRICE_SNAPSHOT_URL` cần để trống khi dùng Supabase.

Lịch chạy 145 lượt mỗi ngày vào các mốc 5 phút từ 08:30 đến hết 20:30 giờ Việt Nam. Làm mới theo yêu cầu dùng giới hạn chung 100 lượt/ngày theo giờ Việt Nam, tối đa một lượt mỗi phút. Nếu một lượt quét theo yêu cầu vừa chạy, lịch có thể dùng kết quả của lượt đó. Khi toàn bộ nguồn lỗi, lượt quét trả về lỗi và bảng giá hợp lệ gần nhất vẫn đọc được.

Để quay về lịch GitHub, xóa cả hai biến Supabase và chạy lại workflow Pages. Có thể tắt ba job `gold-scan-morning`, `gold-scan-day` và `gold-scan-evening` trong Supabase Cron sau khi đã xác nhận trang quay về nguồn cũ.

## Cập nhật bảo mật 13/12/2026

Chạy lại `node build-supabase.mjs` và triển khai bundle mới của `gold-scan` để áp dụng kiểm tra kích thước, cấu trúc dữ liệu, UUID và nơi gửi khóa dịch vụ. Giữ cấu hình gateway JWT của dự án khi triển khai; khóa lịch quét và token dùng một lần vẫn bắt buộc.

Chạy `supabase/security-check.sql` trong SQL editor để kiểm chứng quyền đang áp dụng. Đây là các truy vấn chỉ đọc, không lấy giá trị khóa hay token. `anon` và `authenticated` phải không có quyền `USAGE` trên `gold_private` và không được thực thi `gold_publish` hoặc `gold_scan_context`. `service_role` cần quyền thực thi hai hàm này. Bảng `scan_state` cần bật RLS, và các hàm `SECURITY DEFINER` cần đặt `search_path` rỗng.

Việc đưa bản vá frontend lên GitHub Pages không triển khai lại Edge Function hoặc thay đổi quyền trong cơ sở dữ liệu. Cần kiểm tra riêng hai phần sau khi cập nhật.
