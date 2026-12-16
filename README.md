# TAGTOG Dashboard

Portal workspace KIM Communication untuk membuka CRM, PMS, dan EMS lewat satu akun TAGTOG.

Untuk menyiapkan checkout atau memperbarui satu aplikasi dari branch `tagtog`, ikuti [panduan GitHub Portal, CRM, PMS, dan EMS](docs/UPDATE-DARI-GITHUB.md).

- Portal memakai IAM untuk login, sesi SSO, dan akses aplikasi. Setiap aplikasi tetap menggunakan izin internalnya.
- Admin portal dapat mengelompokkan akun per kantor dan mengatur aplikasi serta masa aktif paket kantor.
- Pengguna dapat kembali ke portal saat keluar dari aplikasi atau memilih **Keluar dari semua aplikasi** untuk mengakhiri sesi TAGTOG.

## Menjalankan portal

Gunakan Node.js 20 atau lebih baru. Portal tidak memerlukan dependensi npm tambahan. Siapkan layanan IAM dan aplikasi beserta [konfigurasi portal](docs/RUNNING-PORTAL.md), lalu jalankan

```bash
npm start
```

Buka origin portal yang ditetapkan dalam konfigurasi. Buka halaman login melalui server Node agar sesi dan SSO berfungsi. Untuk konfigurasi lokal yang sudah ada, gunakan ID perusahaan yang terdaftar di IAM pada `portal.companyId`.

Untuk mencoba **Tambah kantor** dengan akun admin, paket, dan database aplikasi terpisah, ikuti [panduan kantor uji lokal](ops/local-office/README.md). Fitur ini hanya aktif lewat perintah khusus di panduan tersebut.

## Pengujian

```bash
npm test
```

Pengujian menggunakan data sintetis dan layanan IAM tiruan. Suite ini berjalan tanpa database atau kredensial produksi.

## Struktur

| File atau folder | Isi |
| --- | --- |
| `login.html`, `auth.css`, `login.js` | Halaman masuk TAGTOG |
| `index.html`, `styles.css`, `app.js` | Dashboard dan akses aplikasi |
| `admin.html`, `admin.css`, `admin.js` | Pengelolaan akun, perusahaan, akses dan paket |
| `server.cjs` | Server portal, sesi SSO dan API |
| `assets/` | Logo, ilustrasi dan font portal |
| `docs/` | Konfigurasi dan rujukan integrasi |
| `test/` | Pengujian portal |
