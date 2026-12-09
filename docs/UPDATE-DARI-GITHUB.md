# Update TAGTOG dari GitHub

Setiap checkout mengikuti branch `tagtog`. Portal punya satu repo, CRM dan PMS masing-masing punya repo backend dan frontend. Satu checkout EMS memuat IAM, API, serta web Admin, Scan, dan Games.

| Aplikasi | Folder | Repo GitHub |
| --- | --- | --- |
| Portal | `portal` | [Tagtog-dashboard](https://github.com/josephthewarrior1/Tagtog-dashboard/tree/tagtog) |
| CRM | `crm-be`, `crm-fe` | [Backend](https://github.com/josephthewarrior1/Crm_Kimcommunication_be/tree/tagtog) · [Frontend](https://github.com/josephthewarrior1/Crm_Kimcommunication_fe/tree/tagtog) |
| PMS | `pms-be`, `pms-fe` | [Backend](https://github.com/juanemael/pms_be/tree/tagtog) · [Frontend](https://github.com/juanemael/pms_fe/tree/tagtog) |
| EMS clone dan IAM | `ems` | [ems-v2, branch tagtog](https://github.com/josephthewarrior1/ems-v2/tree/tagtog) |

## Pertama kali

Dari folder kerja yang dipilih, jalankan perintah berikut dengan Git, Python 3, dan akun GitHub yang punya akses ke keenam repo privat.

```sh
git clone --single-branch --branch tagtog https://github.com/josephthewarrior1/Tagtog-dashboard.git portal
python3 portal/ops/github_update.py all
```

Di Windows, gunakan `python` untuk `python3`. Secara default PMS memakai SSH dan yang lain memakai HTTPS. Gunakan `--transport ssh` atau `--transport https` untuk memilih protokol seluruh checkout baru. Kalau repo sudah ada di folder dengan nama pada tabel, skrip memeriksa origin, branch, upstream, dan perubahan lokal sebelum menarik update. Simpan konfigurasi host, kredensial, dan volume database di lokasi runtime terpisah.

## Saat ada update

Untuk satu repo, dari dalam foldernya cukup jalankan

```sh
git pull --ff-only
```

Untuk menarik frontend dan backend satu aplikasi sekaligus, dari folder induk jalankan salah satu perintah berikut.

```sh
python3 portal/ops/github_update.py crm
python3 portal/ops/github_update.py pms
python3 portal/ops/github_update.py ems
python3 portal/ops/github_update.py portal
```

## Membangun image dari source

Tambahkan `--build` untuk menarik update dan membangun image Docker lokal. Contoh untuk EMS clone

```sh
python3 portal/ops/github_update.py ems --build
```

Skrip menampilkan tag image yang menyertakan commit Git masing-masing repo. Profil shared-office digunakan untuk backend dan frontend yang memerlukannya. Satu image EMS web melayani Admin, Scan, dan Games.

Untuk menu Pengaturan yang ditampilkan di dalam Portal, isi URL publik frontend di environment shell sebelum build dan di environment runtime. CRM memakai `TAGTOG_PORTAL_URL`, `CRM_TAGTOG_CALLBACK_URL`, dan `CRM_TAGTOG_SETTINGS_EMBED_ORIGIN`. PMS memakai `TAGTOG_PORTAL_URL`, `PMS_TAGTOG_CALLBACK_URL`, dan `PMS_TAGTOG_SETTINGS_EMBED_ORIGIN`. Frontend PMS juga membaca `NEXT_PUBLIC_API_BASE_URL` dan, bila digunakan, `NEXT_PUBLIC_ONLYOFFICE_URL` saat build. Isi kredensial SSO dan koneksi database saat runtime melalui konfigurasi host.

Selesainya build berarti image siap diuji. Container yang sedang melayani pengguna tetap menggunakan image sebelumnya sampai operator memilih tag baru di konfigurasi deployment dan membuat ulang service terkait. Untuk Portal, berikan konfigurasi lewat `TAGTOG_CONFIG_FILE` dan pasang port container `19720` pada jaringan reverse proxy.

Pada pilot shared-office EMS, lookup Direktori di Booths dinonaktifkan. Konektor Direktori yang tersedia memakai satu identitas kantor tetap. Untuk clone yang khusus melayani satu kantor, gunakan build API default tanpa flag shared-office dan berikan URL serta kredensial Direktori milik kantor tersebut.

[Konfigurasi Portal](RUNNING-PORTAL.md) · [Profil web EMS clone](https://github.com/josephthewarrior1/ems-v2/tree/tagtog/EMS-Source/TAGTOG-Web)
