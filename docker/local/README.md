# TAGTOG KIM di Docker Desktop

Project Compose `tagtog-kim-local` menjalankan Portal, IAM, Direktori, CRM, PMS, dan PostgreSQL untuk salinan data KIM. Semua port browser dipublikasikan ke loopback Windows. Service berbagi jaringan lokal agar callback SSO dan akses internal tetap memakai URL yang sama selama pengujian.

## Siapkan salinan lokal

Pakai checkout frontend CRM dan PMS dari branch `tagtog` yang memuat integrasi Direktori. Gunakan JAR backend dan snapshot database dari lingkungan uji lokal. Letakkan bahan berikut di folder privat suite yang berada di luar Git.

| Jalur di folder `docker-local` | Isi |
| --- | --- |
| `db/pilot_iam.dump` | Arsip PostgreSQL IAM lokal tanpa sesi aktif |
| `db/pilot_crm_kim_portal.dump` | Arsip salinan CRM KIM dengan tautan akun uji |
| `db/pilot_pms_kim_suite.dump` | Arsip salinan PMS KIM dengan tautan akun uji |
| `iam/api/app.jar`, `crm/api/app.jar`, `pms/api/app.jar` | JAR backend yang cocok dengan schema snapshot |

Folder `private` milik suite menyediakan manifest, akun uji KIM, konfigurasi dan SQLite Direktori KIM, serta kunci dan registrasi IAM lokal. Buat konfigurasi runtime dari root repo.

```powershell
node ./docker/local/prepare-runtime.cjs "<folder suite lokal>" "<checkout CRM FE>" "<checkout PMS FE>"
docker compose --env-file "<folder suite lokal>/docker-local/runtime.env" -f ./docker/local/compose.yaml up -d --build
```

PostgreSQL memulihkan arsip saat volume project pertama kali dibuat. Perubahan berikutnya tersimpan di volume PostgreSQL dan salinan SQLite di folder privat. Jika port 19720–19747 yang tercantum di Compose sedang dipakai, hentikan proses uji yang memakai port tersebut sebelum menjalankan Compose.

## Coba dari browser

1. Login sebagai Admin Uji KIM di [Portal TAGTOG lokal](http://127.0.0.1:19720/login).
2. Buka **Direktori Perusahaan** dan cari **Hewlett Packard Enterprise Indonesia**.
3. Buka **Companies** dari kartu CRM dan **Klien** dari kartu PMS. Detail CRM #1667 dan PMS #7 menampilkan ID profil TAGTOG yang sama.

## Uji Booths EMS dari direktori yang sama

Gunakan build EMS API dan EMS Admin dari branch `feat/tagtog`. Siapkan `ems/api/app.jar`, hasil build EMS Admin dengan SSO aktif di `ems/web/`, dan isi folder `tagtog-bff` di `ems/bff/`. Ketiga jalur tersebut berada di folder privat `docker-local` milik suite.

```powershell
node ./docker/local/prepare-runtime.cjs "<folder suite lokal>" "<checkout CRM FE>" "<checkout PMS FE>" --with-ems
$settings = @('--env-file', '<folder suite lokal>/docker-local/runtime.env', '-f', 'docker/local/compose.yaml', '-f', 'docker/local/compose.ems.yaml')
docker compose @settings up -d --build postgres portal directory iam crm-api crm-web pms-api pms-web
node ./docker/local/prepare-ems-fixture.cjs "<folder suite lokal>" database
docker compose @settings up -d --build ems-api ems-web
```

Setelah EMS API siap, jalankan `node ./docker/local/prepare-ems-fixture.cjs "<folder suite lokal>" access` untuk memberikan akses pada akun uji KIM. Masuk lewat [portal lokal](http://127.0.0.1:19720/login), buka EMS lalu **Event → Booths → New booth**. Cari `HPE Indonesia` di **Perusahaan dari Direktori TAGTOG**, pilih profil, dan simpan booth. Nama dan ID yang tersimpan berasal dari profil bersama.

Untuk melihat proses dan log, jalankan `docker compose` dengan file Compose dan env yang sama, lalu tambahkan `ps` atau `logs --tail 100`.

## Uji akses staf dan Pengaturan

Pakai build backend PMS, CRM, dan EMS clone yang mendukung penyiapan profil staf. Pada bagian `portal` di konfigurasi Docker lokal, isi `nativeApplicationProfiles` untuk instance yang sudah diperbarui. Ganti `3` dengan ID kantor uji lokal.

```json
{
  "nativeApplicationProfiles": [
    { "companyId": 3, "app": "pms" },
    { "companyId": 3, "app": "crm" },
    { "companyId": 3, "app": "ems" }
  ],
  "officeStaffPmsProvisioning": true,
  "crmSettingsEmbedEnabled": true,
  "emsSettingsEmbedEnabled": true
}
```

Portal memeriksa kesiapan profil dan hak Pengaturan PMS dan CRM melalui backend yang terdaftar di loopback. Jika alamat API publik digunakan untuk kartu, tentukan `baseUrl` internal yang terpisah di entri profil. Untuk tab CRM, frontend perlu konfigurasi `CRM_TAGTOG_SETTINGS_EMBED_ORIGIN` yang cocok dengan alamat Portal lokal. Compose EMS memasang registrasi SSO lokal agar Portal bisa membaca izin Pengaturan EMS.

Aktifkan `officeStaffPmsProvisioning` setelah backend PMS mendukung endpoint penyiapan staf kantor dan bisa membaca daftar staf dari IAM yang sama. Portal menyiapkan profil User PMS setelah Admin Kantor memberi akses. Simpan ulang akses pada akun yang sama jika penyiapan perlu dicoba lagi.
