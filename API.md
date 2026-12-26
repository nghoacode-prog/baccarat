Nối tool HTML ngoài vào server

Trên Render đặt ALLOW_ORIGIN = địa chỉ web của tool (vd https://ten-tool.vercel.app, nhiều trang cách nhau dấu phẩy).

1. Đăng nhập

POST /api/login, body {"key":"XVH-...","dev":"<mã máy đã lưu, lần đầu để trống>"}
Trả {"sid","dev","exp"}. Lưu dev vào localStorage và gửi lại mọi lần đăng nhập, mất dev là bị coi như máy khác.
Lỗi: {"error":"..."} kèm mã 400, 401, 403, 429.

2. Lấy dữ liệu (4 giây một lần)

GET /api/data, header Authorization: Bearer <sid>
Trả {"exp", "games": {"Sunwin TX": {...}}}. Mỗi game:

• ok: false là nguồn tạm ngưng
• phien, xx (3 viên), tong, kq: phiên vừa ra
• cau: chuỗi T/X, mới nhất ở cuối; log: 1 đúng, 0 sai
• dd: null nếu chưa đủ dữ liệu, hoặc du_doan, phien, dong_thuan ("5/6"), manh, phan_tich, vi (chỉ Sicbo)

Nếu tool có CSP thì thêm link Render vào connect-src.
