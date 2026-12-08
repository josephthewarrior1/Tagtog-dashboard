# Onboarding Kantor Baru

> Gunakan Superpowers Writing Plans dan Executing Plans untuk menyelesaikan langkah dan memeriksa hasilnya.

**Tujuan**  
Uji dari kantor kosong sampai owner dapat masuk ke PMS dan EMS dengan satu akun TAGTOG.

**Arsitektur**  
Portal membuat kantor serta owner melalui IAM. PMS dan EMS masing-masing memakai database kosong, registrasi SSO khusus kantor dan profil admin native. Paket serta batas akun ditetapkan dari Portal setelah kantor mendapat ID.

**Teknologi**  
Docker Desktop, PostgreSQL, IAM TAGTOG, Portal Node.js, PMS, dan EMS clone.

## Ketentuan

- Pakai project Docker lokal terpisah dengan database sintetis.
- Portal pengujian memakai port 19820. Workspace PMS memakai port 19847 dan EMS port 19849.
- Aktifkan PMS dan EMS untuk kantor uji. Gunakan satu akun owner yang dibuat dari awal.
- Gunakan alur bawaan Portal untuk membuat owner, mengatur paket, batas akun, dan peran aplikasi.
- Perubahan aplikasi tetap di source dan runtime lokal.

## Yang perlu dibuktikan

- Akun owner bisa login setelah dibuat. Kartu aplikasi muncul setelah paket dan registrasi workspace siap.
- Owner mendapat izin kelola akun kantornya. Pengaturan PMS dan EMS mengikuti role native masing-masing.
- Pengulangan proses mempertahankan akun dan profil yang sudah dibuat.
- Staf yang diberi akses PMS mendapat profil biasa. Akses EMS dan CRM ditolak untuk akun tersebut.
- Batas akun dijalankan oleh IAM.
- Database baru berisi data kerja sintetis. Registrasi SSO ditolak bila kantor atau aplikasi berbeda.

## Pelaksanaan

### 1. Buat kantor dan owner di Portal

- [x] Siapkan Portal dan IAM lokal dari database IAM baru.
- [x] Buat kantor dan owner lewat menu Kantor & Pengguna.
- [x] Cek login owner dan status akun sebelum ada paket.

### 2. Hubungkan PMS dan EMS

- [x] Siapkan database PMS dan EMS kosong lewat inisialisasi masing-masing.
- [x] Daftarkan SSO dan workspace dengan ID kantor hasil langkah pertama.
- [x] Simpan paket PMS dan EMS serta batas akun di Portal.
- [x] Siapkan Admin PMS dan Super Admin EMS pertama melalui alur peran yang ada.

### 3. Verifikasi dari browser

- [x] Login sekali sebagai owner dan buka PMS serta EMS.
- [x] Buat satu peran demo di masing-masing tab Pengaturan dan cek tampil di daftar.
- [x] Buat staf dengan pilihan akses PMS, cek role dan batas akun.
- [x] Uji owner dari kantor pembanding ditolak oleh SSO workspace Lintas.
- [x] Uji duplikat email owner ditolak dan tidak meninggalkan kantor baru.

## Hasil lokal

Kantor Demo Lintas memiliki paket PMS + EMS dan dua slot akun, termasuk owner. Owner berhasil membuat staf lewat formulir Pengguna Kantor, dan IAM menolak akun ketiga saat slot habis. Staf masuk ke PMS dengan role User serta ditolak saat membuka EMS atau Pengaturan aplikasi.

Pembuatan kantor dan owner sudah tersedia dari Portal. Operator menyiapkan workspace dan registrasi SSO lokal setelah kantor mendapat ID.

Pengujian lanjutan memastikan Admin Kantor bisa membuat staf dan memilih PMS dari formulir Pengguna Kantor. Portal menyiapkan profil User PMS saat akun disimpan. Staf uji langsung membuka PMS dari kartu TAGTOG tanpa bantuan Super Admin TAGTOG. Saat penyiapan gagal sementara, Admin Kantor bisa mencoba lagi dengan menyimpan akses pada akun yang sama.
