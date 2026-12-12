# Backup dan uji pemulihan TAGTOG

Skrip mengenali host lewat kombinasi nama container aktif dan path data di `tagtog_clone_check.py`. Hanya satu konfigurasi boleh cocok. Tinjau lagi daftar sumber jika ada pergantian database, nama container, lokasi media, atau versi PostgreSQL.

| Host | Database | Berkas |
| --- | --- | --- |
| Aplikasi | IAM, CRM, PMS | State Direktori, unggahan CRM dan PMS |
| EMS clone | EMS | Gambar branding, unggahan lokal, aturan sync event |

Snapshot berada di `/var/backups/tagtog-clone-v1` pada host masing-masing, khusus root. Arsip mengandung data sensitif. Jangan masukkan ke Git, log, atau lampiran. Snapshot lokal ini belum melindungi dari kehilangan seluruh disk. Objek di luar server, secret deployment, definisi role global PostgreSQL dan konfigurasi host dikelola terpisah.

## Uji dan penjadwalan

Jalankan dari folder ops. Tes Python bisa dijalankan tanpa server.

```sh
python3 -B test_tagtog_clone_check.py
```

Untuk penempatan yang sudah disetujui di host clone, jalankan sebagai root. Pastikan file skrip dan unit memakai LF. Periksa hasil setiap langkah sebelum melanjutkan. Backup pertama dapat dilewati apabila sudah dibuat dalam pengujian.

```sh
install -m 0700 tagtog_clone_check.py /usr/local/sbin/tagtog-clone-check.py
install -m 0644 tagtog-clone-check@.service tagtog-clone-check@*.timer /etc/systemd/system/
systemd-analyze verify tagtog-clone-check@health.service tagtog-clone-check@health.timer tagtog-clone-check@backup.timer tagtog-clone-check@verify.timer
systemctl daemon-reload
systemctl start tagtog-clone-check@backup.service
systemctl start tagtog-clone-check@verify.service
systemctl start tagtog-clone-check@health.service
```

Setelah pengujian lulus, aktifkan timer jika disetujui.

```sh
systemctl enable --now tagtog-clone-check@health.timer tagtog-clone-check@backup.timer tagtog-clone-check@verify.timer
systemctl list-timers 'tagtog-clone-check@*'
journalctl -u 'tagtog-clone-check@*.service' --since today
```

Untuk menghentikan jadwal, jalankan `systemctl disable --now tagtog-clone-check@health.timer tagtog-clone-check@backup.timer tagtog-clone-check@verify.timer`. Arsip tetap tersedia.

## Cakupan dan batas

- Setiap 5 menit, cek status layanan, SELECT 1, HTTPS loopback dengan TLS, kapasitas, usia backup dan restore. Peringatan muncul sebagai kegagalan unit di journal. Tidak ada pengiriman ke layanan eksternal. Hitungan 5xx mencakup maksimal 10.000 baris terakhir per log khusus selama 5 menit. PMS diperiksa lewat container, DB dan HTTP karena tidak ada access log khusus. DNS publik dan login pengguna perlu diuji terpisah.
- Setiap hari sekitar 01.30 WIB, pg_dump membuat salinan konsisten per DB. Berkas disalin kemudian, jadi tiap sumber bisa punya waktu snapshot berbeda. Rsync memeriksa checksum dan memakai hard link antararsip untuk file yang tidak berubah. Jangan ubah berkas dalam snapshot. Tidak ada penghapusan otomatis.
- Setiap Minggu sekitar 03.30 WIB, cek checksum arsip terbaru. Tiap DB dipulihkan ke PostgreSQL sementara menggunakan image lokal, tanpa jaringan dan tanpa mount data aktif. Role target kebijakan dibuat NOLOGIN di instance sementara. pg_restore dijalankan dengan --exit-on-error --no-owner --no-privileges. Tes menghitung tabel dan memeriksa SHA-256 seluruh hasil salinan berkas di folder sementara. Sebelum pemulihan produksi, izin, role, kepemilikan, integritas bisnis dan konfigurasi aplikasi masih harus diverifikasi di lingkungan pemulihan terpisah.
- Verifikasi dan backup saling mengunci. Kapasitas minimum sebelum mulai mencakup satu salinan penuh file, 512 MiB cadangan, dan sisa 8 GiB untuk host aplikasi atau 3 GiB untuk EMS. Sebelum dump, tambahkan seluruh ukuran database dari pg_database_size. Setelah dump, periksa ulang sisa ruang. Koneksi ke sumber memakai transaksi baca saja dan batas tunggu lock 4 detik. RAM tersedia harus melebihi 1 GiB. Batas per container uji 384 MiB, tmpfs PostgreSQL 192 MiB dan CPU 0,6 inti.
- Jika muncul peringatan, periksa journal dan sisa disk. Tinjau ulang bila disk mencapai 92%, usia backup melewati 26 jam atau verifikasi lebih dari 8 hari. Pastikan arsip terakhir yang terverifikasi tetap utuh. Koreksi penyebabnya lalu jalankan ulang unit terkait. Bila host mati mendadak saat pengujian, tinjau folder sementara dan container uji yang mungkin tertinggal.
