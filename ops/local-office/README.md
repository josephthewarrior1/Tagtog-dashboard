# Tambah kantor di Portal lokal

Super Admin TAGTOG dapat membuat kantor, Admin Kantor pertama, dan paket di satu formulir. Setelah masuk, Admin Kantor menambah staf di **Pengguna Kantor**. Setiap aplikasi yang dicentang mendapat database PostgreSQL dan akun database sendiri. IAM menyimpan identitas, paket, dan informasi login untuk semua kantor.

| Centang | Peran admin pertama | Koneksi yang tersedia |
| --- | --- | --- |
| PMS | Admin PMS | Daftar proyek ber-Add-on untuk CRM bila CRM dipilih |
| CRM | Admin CRM | Impor proyek PMS dan peserta EMS sesuai aplikasi yang dipilih |
| EMS | Editor Event EMS | Buat dan ubah event di kantor ini |

Pengaturan ini hanya untuk data sintetis di laptop. Proses Java, frontend, file akses, dan pendaftaran klien SSO diatur oleh satu Portal lokal. Tidak ada perubahan otomatis pada server, DNS, atau database lama. `npm start` tetap memakai konfigurasi biasa.

## Persiapan

1. Siapkan satu klaster PostgreSQL uji yang hanya mendengarkan di `127.0.0.1`, login lokal dengan autentikasi password, dan database IAM uji. Akun penyiapan harus dapat membaca lokasi data, membuat akun dan database, serta mengatur hak koneksi. Simpan password akun itu dalam file privat.
2. Jalankan IAM lokal dengan satu Super Admin TAGTOG dan satu ID kantor yang sudah ada. Atur issuer ke alamat IAM lokal, izinkan origin Portal lokal, lalu arahkan `IAM_SSO_CLIENTS_FILE` ke file JSON privat yang sama dengan `clientsFile`. Gunakan array kosong untuk lingkungan kosong. Untuk data uji yang sudah ada, pertahankan isi lama dan gunakan salinan file khusus demo.
3. Siapkan JAR hasil build PMS, CRM, dan EMS clone beserta Java yang sesuai. CRM perlu mendukung konteks Liquibase `tagtog-empty-office` agar akun admin contoh tidak dibuat. EMS clone perlu mendukung `TAGTOG_CRM_ADMIN_READ_ENABLED` untuk paket CRM + EMS tanpa PMS. Siapkan source PMS dan CRM dengan dependensi Next.js terpasang, folder TAGTOG-Web dengan `office-ems-bff.cjs`, dan hasil build antarmuka EMS.
4. Buat file JSON di luar repository. Batasi izin baca folder tersebut ke pengguna lokal yang menjalankan demo. Ganti path absolut dan nomor port sesuai laptop. Contoh ini mengasumsikan kantor awal tidak menjalankan aplikasi. Untuk aplikasi kantor awal yang sudah tersedia, sertakan alamat dan klien lokal pada bagian `portal` seperti konfigurasi Portal biasa.

```json
{
  "portal": { "companyId": 1, "officeStaffPasswordEnabled": true },
  "localOffice": {
    "portalOrigin": "http://127.0.0.1:24120",
    "iamBaseUrl": "http://127.0.0.1:24101",
    "directory": "C:/qa/state",
    "clientsFile": "C:/qa/clients.json",
    "portBase": 26000,
    "pg": {
      "port": 24100,
      "user": "qauser",
      "database": "iam_qa",
      "dataDir": "C:/qa/pg",
      "passwordFile": "C:/qa/pgpw",
      "psql": "C:/tools/pgsql/bin/psql.exe"
    },
    "java": {
      "PMS": "C:/tools/jdk17/bin/java.exe",
      "CRM": "C:/tools/jdk17/bin/java.exe",
      "EMS": "C:/tools/jdk21/bin/java.exe"
    },
    "jars": {
      "PMS": "C:/build/pms.jar",
      "CRM": "C:/build/crm.jar",
      "EMS": "C:/build/ems-api.jar"
    },
    "frontends": {
      "PMS": "C:/src/pms-fe",
      "CRM": "C:/src/crm-fe",
      "EMS": "C:/src/ems/EMS-Source/TAGTOG-Web"
    },
    "emsDist": "C:/build/ems-ui",
    "iamMigrations": "C:/src/ems/EMS-Source/EMS-IAM/src/main/resources/db/migration"
  }
}
```

## Jalankan dan periksa

```powershell
npm run start:local-offices -- "C:/qa/local.json"
```

- Masuk sebagai Super Admin TAGTOG di `/admin`. Buka **Kantor & Pengguna → Tambah kantor**, isi nama dan admin, tentukan paket dan tanggal berakhir dalam WIB, centang aplikasi, lalu klik **Buat kantor**.
- Kode kantor dibuat dari nama dan bisa disunting. Paket mulai pada waktu pembuatan. Jika jendela ditutup, buka **Lihat progres** dari daftar kantor. Saat siap, salin tautan login dan sampaikan kredensial uji secara terpisah.
- Masuk sebagai Admin Kantor di sesi browser lain. Cocokkan aplikasi yang tersedia dengan pilihan paket. Buka tiap aplikasi dan tambahkan staf lewat **Pengguna Kantor**.
- Jika terputus, gunakan **Lanjutkan** di baris kantor yang sama. Periksa layanan lokal, port, sesi admin, dan status paket sebelum mencoba lagi. Perubahan paket atau peran yang sudah dilakukan oleh admin lain tidak ditimpa.
- Hentikan Portal dengan Ctrl+C. Setelah itu, hentikan IAM dan PostgreSQL uji. Saat dibuka lagi, gunakan konfigurasi, file klien, dan direktori yang sama. Proses aplikasi mulai saat dibutuhkan. Kompilasi Next.js pertama bisa memakan waktu.

## Mengubah paket kantor

1. Masuk sebagai Super Admin TAGTOG. Buka **Kantor & Pengguna → Info → Atur paket** pada kantor yang sudah dibuat melalui Portal lokal.
2. Centang aplikasi yang baru dibeli. Pastikan paket aktif sekarang dan belum kedaluwarsa. Periksa ringkasan peran Admin Kantor pertama, lalu simpan. Untuk menambah aplikasi pertama kali, Portal harus dapat memeriksa Admin Kantor pertama yang masih aktif.
3. Portal menyiapkan database dan koneksi aplikasi tambahan. Kegagalan sebelum aktivasi mempertahankan paket lama. Jika koneksi terputus setelah aktivasi, cek progres dan peran yang sudah tersimpan. Klik **Lanjutkan** pada kantor yang sama setelah kendalanya selesai.
4. Pastikan Admin Kantor dapat membuka aplikasi. Admin Kantor dapat mengatur staf melalui **Pengguna Kantor**. Proses penyiapan tidak mengubah peran yang sudah ditetapkan pada aplikasi sebelumnya.

Melepas centang menutup akses melalui paket tanpa menghapus database. Centang kembali untuk memakai data dan peran yang tersimpan. Saat menambah aplikasi yang terhubung, layanan terkait di kantor itu mungkin memuat ulang koneksinya. Kantor lain tidak perlu dimulai ulang. Penambahan database otomatis hanya berlaku untuk kantor yang dibuat lewat penyiapan lokal ini.

## Mencadangkan dan memulihkan satu kantor uji

Cadangan meliputi seluruh database aplikasi yang sudah disiapkan untuk kantor itu, termasuk aplikasi yang aksesnya sedang dinonaktifkan, dan file biasa di folder `api/uploads` masing-masing. Sesi login yang dikecualikan dari ekspor perlu dibuat kembali. Identitas dan paket di IAM pusat, konfigurasi Portal, file klien, serta penyimpanan eksternal perlu dilindungi tersendiri. Cadangan ini hanya untuk pemulihan di lingkungan lokal yang sama.

Jalankan dari folder Portal. PostgreSQL uji harus aktif dengan `pg_dump` dan `pg_restore` di sebelah `psql`. Hentikan aplikasi kantor yang dituju dan semua koneksi ke database aplikasinya. Jika aplikasinya sudah dibuka di demo, mulai ulang demo tanpa membuka kantor tersebut. Kantor lain boleh digunakan selama proses. Ganti angka 4 dengan ID kantor uji yang dituju.

```powershell
npm run backup:local-office -- "C:/qa/local.json" save 4
```

Simpan nilai `reference` dari hasil perintah. Jaga `snapshot.key` di luar folder `snapshots` dan amankan kunci secara terpisah dari arsip. Jika kunci hilang, cadangan tidak bisa dibuka.

```powershell
$ref = "ganti-dengan-reference-hasil-save"
npm run backup:local-office -- "C:/qa/local.json" check 4 $ref
```

Perintah `check` memeriksa integritas arsip, identitas kantor, hak akses, dan isi melalui pemulihan ke database sementara. Database dan file aktif tidak berubah. Jika akun, hak akses, atau daftar database berbeda, hentikan proses dan periksa perubahan tersebut. Jangan menghapus penanda atau mengembalikan hak lama untuk memaksa pemulihan.

Hanya jika isi cadangan memang akan menggantikan data kantor ini, gunakan perintah berikut. Perubahan bisnis setelah waktu pencadangan akan keluar dari data aktif.

```powershell
npm run backup:local-office -- "C:/qa/local.json" restore 4 $ref --apply
```

Periksa `restored`, catatan `switch-*.json` dengan status `verified`, login, dan isi tiap aplikasi. Database sebelum pemulihan tersimpan tertutup dengan awalan `tt_prior_`. Folder unggahan sebelumnya bernama `prior-*`. Sediakan ruang untuk salinan tersebut dan database sementara. Jika pergantian terputus, kantor itu tetap terkunci. Periksa catatan pergantian, status transaksi PostgreSQL dan kedua folder unggahan sebelum melakukan pemulihan manual. Jangan langsung menghapus file `maintenance-*.json`.

## Batas uji lokal

- Port awal tiap kantor adalah `portBase + 6 × ID kantor`. PMS memakai dua port pertama, CRM dua berikutnya, dan EMS dua terakhir. Semua harus bebas dan berada di bawah 65536. Hanya aplikasi yang dipilih yang dibuat.
- Folder `directory` berisi progres, kunci SSO, password database, dan file proses per aplikasi. Jangan masukkan ke Git, lampiran laporan, atau folder umum. Pertahankan bersama file klien dan data PostgreSQL. Login pengguna tetap dikelola IAM.
- Saat proses berhenti setelah kantor tercatat di IAM, cek daftar kantor sebelum membuat ulang. Jika kantor ada tanpa tombol pemulihan, periksa catatan penyiapan dan konfigurasi uji. Jangan menghapus kantor atau menggabungkan database untuk mengulangi proses.
- Ketika pengaturan aplikasi terintegrasi dimatikan di demo, membuka beranda Portal dapat menunda pemeriksaan profil PMS dan CRM hingga aplikasi dipilih. Saat aplikasi dibuka, Portal memeriksa hak masuk dan profil yang diperlukan. Pembukaan pertama lebih lambat karena layanan dijalankan saat diperlukan.
- Proses yang sudah berjalan bertahan hingga Portal lokal ditutup. Membuka banyak frontend dan JVM sekaligus menambah beban RAM. Batas heap JVM lokal untuk data sintetis tidak mewakili kebutuhan server produksi. Penghapusan fisik database kantor dan penjadwalan pencadangan produksi berada di luar cakupan fitur ini.
- Uji cepat dengan `node --test test/office-setup.test.cjs test/local-office-archive.test.cjs`. Uji lengkap Portal dengan `npm test`.
