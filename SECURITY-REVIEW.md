# Rà soát bảo mật Sổ Vàng — 13/12/2026

Phạm vi gồm mã nguồn, luồng dữ liệu giá và lịch sử, giao diện trình duyệt, bộ quét Supabase/Cloud Run, Cloud Storage và quy trình GitHub Pages. Website công khai bảng giá; ứng dụng hiện không có tài khoản người dùng, thanh toán, biểu mẫu thu thập thông tin cá nhân hay mã phân tích truy cập của bên thứ ba. Nội dung tìm kiếm được xử lý trong bộ nhớ trình duyệt.

## Các bản sửa

| Điểm kiểm tra | Bảo vệ được bổ sung |
| --- | --- |
| JSON từ API, bản lưu và lịch sử chỉ được kiểm tra sơ bộ | Bộ kiểm tra dùng chung tại các nơi đọc và xuất dữ liệu. Chỉ nhận thương hiệu trong danh mục; tên nguồn và liên kết lấy từ cấu hình ứng dụng. Các trường ngoài cấu trúc công khai bị loại bỏ. |
| Số tiền, thời gian và số lượng bản ghi chưa được kiểm tra đầy đủ ở frontend | Chỉ nhận số nguyên VNĐ/chỉ trong khoảng 500.000–40.000.000, kiểm tra mua/bán, ngày lịch hợp lệ, thời gian tương lai và kiểu dữ liệu. Bản ghi sai không được dùng làm giá mới. Giới hạn 32 nguồn, 1.000 dòng/nguồn; dữ liệu lịch sử tối đa 30 ngày và 1.000 dòng/ngày. |
| Nhiều đường đọc JSON chưa có giới hạn dung lượng | Giới hạn theo số byte thực tế của luồng, kể cả khi thiếu hoặc khai sai `Content-Length`. Bản giá tối đa 2 MiB, lịch sử tối đa 4 MiB, yêu cầu quét tối đa 1 KiB. Từ chối JSON sai loại nội dung và UTF-8 không hợp lệ. |
| Tệp web chưa có kiểm tra toàn vẹn | JavaScript/CSS có SRI SHA-256 và URL gắn fingerprint. CSP chỉ cho phép đúng hash JavaScript của bản build, giới hạn kết nối và bật Trusted Types trên trình duyệt hỗ trợ. |
| Có thể lẫn tệp ngoài ý muốn trong đầu ra triển khai | Build từ chối xuất bản nếu `dist/pages` chứa mục ngoài 5 tệp `index.html`, `style.css`, `app.js`, `history.json`, `prices.json`, hoặc có thư mục/liên kết tượng trưng thay cho tệp. |
| Yêu cầu trùng có thể đồng thời gọi các nhà cung cấp | Worker gộp các lần đọc đang chạy theo nguồn và chờ ngắn sau lỗi. Đây là giới hạn trong từng tiến trình, không thay thế giới hạn phân tán của nền tảng. |
| Cần kiểm tra chặt trước khi ghi dữ liệu | Bộ quét kiểm tra khóa, UUID, hạn mức body và hostname Supabase trước khi gửi khóa dịch vụ. Cloud Storage kiểm tra generation, dữ liệu và từ chối ghi khi không còn giá mới hợp lệ. Các luồng giữ lại giá hợp lệ trước đó khi nguồn lỗi. |
| Cần ngăn lỗi quay lại | Thêm kiểm thử bảo mật vào bộ kiểm thử chạy trước khi triển khai. Workflow kiểm tra PR có quyền `contents: read`, không có khóa triển khai và không xuất bản website. Bổ sung mẫu loại trừ tệp khóa/thông tin xác thực khỏi Git. |

## Bằng chứng kiểm tra

- 44 kiểm thử Node đạt, gồm dữ liệu giá giả mạo/sai kiểu, ngày sai, JSON quá lớn, trường nội bộ, nguồn lạ, quyền gọi bộ quét, token hết hiệu lực theo phản hồi RPC giả lập, yêu cầu trùng, ghi Cloud Storage có điều kiện và quy trình Access Token. Kiểm thử quản trị xác nhận chỉ gửi token đến Management API HTTPS cố định, không theo redirect, không in nội dung lỗi nhạy cảm, dừng trước khi triển khai nếu quyền không đạt, và giữ cả hai trạng thái gateway JWT.
- Kiểm thử trình duyệt Chromium xác nhận dữ liệu có HTML chỉ được hiển thị như văn bản, không tạo phần tử HTML hoặc tải URL của người gửi; Trusted Types chặn gán HTML trực tiếp; script bị sửa không thực thi do CSP/SRI.
- Bản cập nhật chứa giá âm không thay thế giá hợp lệ trước đó; giao diện desktop/tablet/mobile vẫn tìm kiếm và hiển thị dữ liệu được.
- So sánh dữ liệu công khai trước/sau chuẩn hóa: giữ nguyên số dòng của từng nguồn và các ngày lịch sử hợp lệ trong mẫu đã tải.
- Kiểm thử build xác nhận tệp ngoài danh sách cho phép làm dừng xuất bản; hash trong HTML trùng tệp JavaScript/CSS thực tế.
- Rà mẫu khóa riêng, token GitHub, khóa Google, khóa truy cập AWS và Supabase secret key trong 22 commit trước bản vá và các tệp làm việc của bản vá không thấy kết quả khớp. Đây là kiểm tra theo mẫu, không phải bằng chứng rằng mọi loại thông tin nhạy cảm đều đã được loại trừ.
- `package.json` không khai báo thư viện npm chạy ứng dụng. Các GitHub Actions hiện dùng được ghim bằng SHA commit, và job triển khai tách quyền `pages: write`/`id-token: write` khỏi job build chỉ đọc.

## Phần đã có trong kiến trúc và được rà lại

Giao diện tạo nội dung bằng DOM và `textContent`, dùng `noopener noreferrer` cho liên kết ra ngoài, không dùng `eval`/`innerHTML` để hiển thị dữ liệu giá. Fetch nhà cung cấp dùng HTTPS, timeout, giới hạn dung lượng và không đi theo redirect. Khóa dùng để giải mã bảng giá DOJI được nhà cung cấp công bố trong ứng dụng của họ, không phải khóa quản trị của website.

Migration Supabase khai báo schema riêng, bật RLS, tước quyền công khai và đặt `search_path` rỗng cho các hàm `SECURITY DEFINER`. Chỉ `gold_prices` và `gold_refresh` được cấp cho `anon`; hai hàm lấy ngữ cảnh quét và ghi giá dành cho `service_role`, kết hợp token dùng một lần hết hạn sau một phút. [Kiểm tra trực tiếp bằng Access Token](https://github.com/IbrahimVu/so-vang-viet-nam/actions/runs/49113959701) ngày 13/12/2026 đã xác nhận quyền của ba vai trò, RLS bảng lưu giá và cấu hình các hàm trên. Kiểm tra này đọc metadata, chưa thử phát lại một token quét thật.

Cloud Run trong mẫu triển khai yêu cầu IAM, ingress nội bộ và giới hạn số instance/concurrency. Danh tính ghi Storage chỉ áp dụng lên bucket chuyên dụng. Chưa kiểm tra IAM hoặc bucket đang chạy. Bucket công khai, nếu sử dụng, phải chỉ chứa dữ liệu giá dự kiến công khai.

## Các phần còn cần quyền hoặc cấu hình nền tảng

1. **Backend Supabase đang chạy:** đã cấu hình [quy trình Access Token](supabase/README.md) và chạy thành công từ GitHub Actions, không cần phiên đăng nhập hoặc CLI. Workflow được gắn rõ dự án `xvidjruphgeuxuylyvms`, chỉ cần quyền đọc database và đọc/ghi Edge Functions. Token chỉ được cấp cho bước quản trị, ngoài bản dựng website. [Triển khai gold-scan](https://github.com/IbrahimVu/so-vang-viet-nam/actions/runs/49114120218) đã thành công và xác nhận giữ cấu hình gateway JWT. Lệnh kiểm tra chỉ đọc metadata quyền/RLS/SECURITY DEFINER; Cron/Vault và nhật ký quét thực tế cần kiểm chứng riêng bằng vai trò đủ quyền. Cloud vẫn chưa được cấp kết nối trực tiếp đến Supabase; quy trình GitHub Actions đã được kiểm chứng độc lập. Khóa `sb_publishable_…` nằm trong HTML là khóa công khai theo thiết kế; mức an toàn của nó phụ thuộc quyền API/RLS thực sự đang áp dụng.
2. **Bảo vệ nhánh GitHub:** API metadata cho biết `main` chưa được bảo vệ. Kết nối GitHub hiện không có quyền administration để cấu hình. Quản trị viên cần bổ sung chống force-push/xóa nhánh và lựa chọn quy tắc kiểm thử/phê duyệt phù hợp với cách phát hành. Các kiểm thử PR mới chưa tự tạo quy tắc bắt buộc trên nhánh.
3. **Cảnh báo bảo mật GitHub:** API secret scanning và code scanning trả HTTP 403 cho kết nối hiện tại, nên chưa xem được danh sách cảnh báo hoặc trạng thái bảo vệ đẩy mã của GitHub. Không coi thông tin metadata trống là tính năng đã bật hay đã tắt.
4. **HTTP security headers:** trang GitHub Pages được kiểm tra có CSP dạng meta. Không dùng CSP meta làm bằng chứng chống nhúng trang; `frame-ancestors` cần HTTP header. Mã Worker có CSP header, `X-Frame-Options`, `nosniff`, HSTS và các header hạn chế tính năng, nhưng đó không phải header do GitHub Pages phục vụ. Nếu cần các header này trên trang công khai, phải cấu hình ở lớp hosting/CDN có hỗ trợ. Kênh HTTP kiểm tra hiện tại không xác nhận đầy đủ các header đó trên Pages.
5. **Tính đúng của giá và nhật ký nền tảng:** HTTPS, allowlist và kiểm tra cấu trúc không chứng minh một nhà cung cấp luôn niêm yết đúng giá. Chưa kiểm tra tài khoản quản trị, bản sao lưu, nhật ký truy cập và chính sách lưu trữ của các nền tảng. Không kết luận website “an toàn tuyệt đối” hoặc đã được kiểm thử xâm nhập toàn bộ.

## Triển khai và kiểm tra lại

Chạy `node --test tests/*.test.mjs`, `node build-pages.mjs` và kiểm tra các hiện vật trước khi đẩy mã lên `main`. GitHub Pages áp dụng kiểm tra dữ liệu, CSP/SRI và chốt đầu ra trong bản cập nhật này. Các thay đổi trong mã bộ quét chỉ có hiệu lực trên Supabase/Cloud Run sau khi bộ quét tương ứng được triển khai lại.

Khi có quyền backend, cần xác nhận lời gọi đọc công khai hoạt động, lời gọi `gold_publish`/`gold_scan_context` của `anon` và `authenticated` bị từ chối, token không dùng lại được, nguồn lỗi giữ giá cũ và không có khóa dịch vụ trong dữ liệu công khai. Không đưa giá trị khóa hoặc token vào báo cáo kiểm tra.
