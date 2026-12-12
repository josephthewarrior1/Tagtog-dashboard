# Relay baca Direktori untuk Booth EMS

Relay ini menghubungkan pencarian perusahaan dan detail satu profil pada formulir Booth EMS ke Direktori TAGTOG di host lain. Setiap proses menerima satu `companyId`. Respons hanya memuat `id` dan `displayName`.

Jalankan `node ops/ems-booth-directory-relay.cjs <source|server|sidecar> <config.json>` dengan `CREDENTIALS_DIRECTORY` mengarah ke direktori kredensial baca-saja milik proses. Simpan konfigurasi per host, sertifikat, dan kunci di luar Git.

| Proses | Kolom JSON wajib | File kredensial |
| --- | --- | --- |
| `source` di host EMS | `companyId`, `listenPort` loopback EMS, `targetIp` privat dan `targetPort` proses server, `peerDns` SAN sertifikat server | `directory-settings` (JSON berisi `readKey` lokal EMS), `ca.pem`, `client.pem`, `client.key` |
| `server` di host Direktori | `companyId`, `listenIp` privat, `listenPort`, `sourceIp` privat host EMS, `peerDns` SAN klien, `targetIp` privat dan `targetPort` proses sidecar | `ca.pem`, `server.pem`, `server.key`, `local-secret` |
| `sidecar` dalam jaringan proses Direktori | `companyId`, `listenIp` privat, `listenPort`, `targetPort` listener Direktori pada loopback yang sama | `local-secret`, `directory-settings` (JSON berisi `readKey` lokal Direktori) |

Gunakan nomor port 1024–65535, alamat privat IPv4, dan satu nama DNS SAN persis untuk setiap peer. TLS 1.3 memverifikasi sertifikat kedua sisi. Nilai `local-secret` sepanjang 64 digit heksadesimal huruf kecil dibagi hanya oleh `server` dan `sidecar`. Kunci baca EMS dan Direktori masing-masing tetap di host asal.

Di Docker, jalankan sidecar dengan `--network container:<portal>` dan `--restart unless-stopped`. Saat antarmuka lama hilang dalam dua pemeriksaan berturut-turut (selang 10 detik), proses berhenti agar Docker menyambungkannya kembali. Jika container Portal diganti, buat ulang sidecar dengan ID Portal yang baru dan periksa IP tujuan proses server. Setelah rilis, pastikan kedua proses berbagi jaringan dan pencarian pada Booth → New booth menampilkan nama perusahaan.

Uji dengan `node --test test/ems-booth-directory-relay.test.cjs`. OpenSSL CLI digunakan untuk membuat identitas TLS sementara dalam uji tiga proses.
