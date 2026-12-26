Bảo mật XVH (rà theo 8 lớp)

Lớp 	Đã làm 	Còn hở
1 Đăng nhập 	Key 96 bit, lưu dạng băm; 1 phiên; giới hạn thử; admin hết hạn 4 giờ, có đăng xuất 	Admin chưa có 2FA; key vẫn chuyền tay được
2 Đầu vào 	Giới hạn 4 KB; không SQL ghép chuỗi (tham số); giao diện chỉ dùng textContent 	Tin dữ liệu từ nguồn lịch sử
3 Phân quyền 	Mọi API dữ liệu và admin đều kiểm tra token; không mở CORS 	Chỉ có 1 tài khoản admin
4 Bí mật 	Mật khẩu, DB nằm trong biến môi trường; .gitignore 	Tự đổi token cutools cũ, xóa khỏi lịch sử git
5 Header 	CSP theo mã băm, HSTS, nosniff, chặn nhúng khung
6 Chống spam 	Giới hạn theo IP và đăng nhập 	Bộ đếm mất khi restart
7 Render 	/health, lưu DB, lưu khi tắt 	Gói free ngủ sau 15 phút; Postgres free hết hạn sau 30 ngày
8 Thư viện 	Chỉ dùng pg, khóa phiên bản 	Chưa chạy npm audit, chưa có package-lock
