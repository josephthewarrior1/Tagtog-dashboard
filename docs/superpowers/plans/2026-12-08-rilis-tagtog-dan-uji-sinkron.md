# Rilis TAGTOG dan Uji Sinkronisasi Clone

> Jalankan langkah dengan Superpowers Writing Plans dan verifikasi hasil nyata sebelum menandai selesai.

**Tujuan**  
Terbitkan perubahan akun dan Pengaturan yang sudah diuji dari branch tagtog, lalu uji alur kerja dan perpindahan data pada clone PMS, CRM, dan EMS.

## 1. Selesaikan bukti dengan salinan KIM

- [x] Baca izin Joseph dari IAM live dengan transaksi read-only.
- [x] Cari tautan dan calon profil Joseph pada database PMS dan CRM clone.
- [x] Buka PMS, CRM, dan EMS dari satu login QA pada salinan KIM. Verifikasi baca catatan bisnis di PMS dan CRM.
- [x] Jalankan simulasi akses Joseph dengan akun sintetis di salinan KIM. Buktikan kondisi sebelum dan sesudah profil disiapkan.
- [ ] Uji Admin Kantor membuat staf PMS pada salinan KIM dengan backend terbaru.

## 2. Rilis perubahan yang sudah diuji

- [ ] Catat commit remote, branch, host clone, proses aktif, dan sumber konfigurasi pengguna per layanan.
- [ ] Pilih perubahan dari Portal serta backend dan frontend yang diperlukan. Jalankan suite tiap repo dan periksa diff.
- [ ] Push ke branch tagtog di repository yang berwenang. Jika proyek memakai monorepo atau branch rilis lain, pastikan asal commit dan target deploy dicatat.
- [ ] Siapkan artefak dari perubahan tersebut serta jalan kembali ke versi aktif.
- [ ] Pasang backend clone sebelum mengaktifkan konfigurasi Portal yang memanggilnya.
- [ ] Uji login, halaman Pengaturan, batas kantor, disk dan RAM sesudah rilis.

## 3. Uji sinkronisasi dengan data sintetis

- [ ] Inventarisasi aksi yang tersedia untuk PMS ke CRM, CRM ke EMS, dan arah lain melalui kode, konfigurasi, serta UI.
- [ ] Buat kantor demo terisolasi dan registrasi workspace yang diperlukan pada infrastruktur clone yang sudah ada.
- [ ] Buat perusahaan, proyek/event, dan peserta demo sesuai alur yang memang didukung.
- [ ] Bandingkan data sumber dan hasil aplikasi berdasarkan ID atau penautan yang dicatat. Ulangi sinkronisasi untuk memeriksa duplikat.
- [ ] Verifikasi data dari kantor demo tidak muncul di workspace kantor lain.

## 4. Uji fitur yang terpasang

- [ ] Daftar menu dan fitur yang benar-benar tersedia sesuai role di ketiga aplikasi.
- [ ] Jalankan alur baca, buat, dan edit dengan data sintetis serta cek hasilnya per fitur.
- [ ] Uji fitur saling terkait, termasuk Pendaftaran, Booth, Badge, Scan, Games dan email yang bisa diuji dengan penerima uji. Gunakan ruang kerja sintetis untuk proyek, peran, tender, kalender, file, Companies, Contacts, Events dan akses CRM.
- [ ] Catat fitur yang lulus, gagal, atau membutuhkan input/layanan eksternal. Uji ulang setiap perbaikan sebelum menyatakan siap.

**Batas rilis**  
Gunakan infrastruktur clone yang sudah ada. Aktivitas produksi dibatasi pada rilis yang diminta dan data QA yang terisolasi. Pemeriksaan Joseph cukup membaca status sampai pemetaan profilnya dikonfirmasi. EMS v2 asli berada di luar scope.
