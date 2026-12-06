#!/bin/sh
set -eu
for name in pilot_iam pilot_crm_kim_portal pilot_pms_kim_suite; do
  test -s "/seed/$name.dump"
  createdb --username "$POSTGRES_USER" "$name"
  pg_restore --exit-on-error --no-owner --no-privileges --username "$POSTGRES_USER" --dbname "$name" "/seed/$name.dump"
done
