# Running the TAGTOG portal

## Office staff roles

With `nativePermissionOwner` set to `application` and `packageAccessPolicy` enabled, an office admin can open **Pengguna Kantor → Kelola** to change access and staff roles together. The same fields appear on **Tambah staf** when IAM supports choosing apps at creation. The Portal resolves app backends from the signed-in office's catalog and uses the caller's own IAM token. Configure `nativeApplicationProfiles` for launch-only entries.

Use compatible PMS, CRM and EMS clone builds exposing `GET` and `PUT /api/tagtog/office/staff/{subject}/role` and `POST /api/tagtog/office/staff/{subject}/provision`. Reads may precede an app grant. Writes require active app access, an eligible staff account and a matching office. The application determines assignable roles. Admin and protected profiles remain outside this flow.

The Portal checks the staff roster and current roles again before saving. IAM grants and native role writes are separate operations. For a partial save, reopen **Kelola**, check the reported application and retry that role. Avoid creating the staff account again.

### EMS on a separate clone host

1. Use the dedicated clone's IAM bridge on both hosts with staff entitlements enabled. Set `TAGTOG_EMS_OFFICE_STAFF_LOOKUP=true` for this pair only. EMS supplies the office and staff IDs on both reads. IAM verifies the session and the bridge returns only the selected employee and EMS grant.
2. Use `ops/ems_staff_transport.py <original-private-bridge.py> <pms|ems>` as the drop-in entry point for the matching private transport. The adapter verifies the original file digest and retains its mutual TLS, peer and CRM source checks. Test it with `python -B -m unittest test_ems_staff_transport` from `ops`.
3. On the Portal host pass a single systemd listening Unix socket at `/var/lib/tagtog-portal-staff/ems.sock` to that service. Restrict it to the Portal service UID with mode 0600. Mount its parent read-only at `/run/tagtog-staff` in the Portal container. Keep the CRM client on its original signed route.
4. Use `ops/live-portal-runner.cjs`. Add one `nativeApplicationProfiles` entry for the matching office with `app` set to `ems`, `baseUrl` set to `http://127.0.0.1:18061` and `provisioningOnly` set to true. Keep launch and scanner URLs unchanged.
5. Check both staff role reads, rejection of mismatched offices and unchanged CRM sync. To revert, restore Portal and its configuration first, then remove the transport overrides and restart the previous bridge pair. Keep the original credentials and database connections.

## Configuration

Run the Node server with the already provisioned IAM, CRM, PMS, and EMS services. The portal uses its configured IAM catalog to decide which applications each account and company package can open.

Copy the following structure to a private JSON file outside the repository. Replace the example addresses and company ID with the values assigned in your installation. Use the exact frontend origins, client IDs and callback URLs registered in IAM.

```json
{
  "portal": {
    "companyId": 101,
    "portalOrigin": "https://portal.example.test",
    "iamBaseUrl": "https://iam.example.test",
    "ssoClientId": "pms-example",
    "pmsBaseUrl": "https://pms-api.example.test",
    "pmsFrontendUrl": "https://pms.example.test",
    "pmsCallbackUri": "https://pms.example.test/api/tagtog/callback",
    "crmEnabled": true,
    "crmSsoClientId": "crm-example",
    "crmBaseUrl": "https://crm-api.example.test",
    "crmFrontendUrl": "https://crm.example.test",
    "crmCallbackUri": "https://crm.example.test/api/tagtog/callback",
    "emsEnabled": true,
    "emsSsoClientId": "ems-example",
    "emsBaseUrl": "https://ems-api.example.test",
    "emsFrontendUrl": "https://ems.example.test",
    "emsCallbackUri": "https://ems.example.test/api/tagtog/callback"
  }
}
```

Set `TAGTOG_CONFIG_FILE` to the absolute path of that file and `TAGTOG_PORT` to the private HTTP port, then run `npm start`. The portal listens on loopback. Configure the reverse proxy to terminate TLS at the configured public portal origin and preserve its Host header.

For additional offices, define `portal.companyInstances` as an array of entries with `companyId` and an `apps` map keyed by `crm`, `pms`, or `ems`. Each app entry contains `clientId`, `baseUrl`, `frontendUrl`, and `callbackUri`. Each instance uses its own registered client, frontend and backend origin.

The existing `TAGTOG_LOCAL_CONFIG` override and default `.local/local-config.json` path also accept this JSON shape. If an older configuration uses `companyIsolation.enabled` for automatic app startup, start those services independently and configure their registered instances in the portal catalog. CRM, PMS and EMS still launch through TAGTOG SSO using that catalog.

To create a company and its first owner in one action, set `portal.officeOwnerOnCreate` to `true` in the private configuration or set `TAGTOG_OFFICE_OWNER_ON_CREATE=true`. Enable it with an IAM deployment that supports company creation with an owner, office admin grants, and staff creation limits. TAGTOG platform administrators can set the limit per company. The owner manages accounts and package access for their own company in **Pengguna Kantor**. Application roles are managed in PMS, CRM, and EMS.

### Keep Portal sessions through a restart

On Node.js 22.13 or later, configure `portal.sessionStore` with absolute paths for the encrypted SQLite database and its encryption key.

```json
{
  "sessionStore": {
    "file": "/state/portal-auth/sessions.sqlite",
    "keyFile": "/private/portal-session.key"
  }
}
```

Provision the database directory on a persistent volume owned by the Portal process with mode `0700`. Store a randomly generated 32-byte hex key in the separate private key file, readable by that process with mode `0400` or `0600`. Keep the same volume and key when replacing the Portal process. Run one Portal process per SQLite database.

With this setting, a valid session keeps its original expiry and IAM still checks current access. Plan the first activation around the sessions already in memory, which require a new sign-in when that process stops.

### Shared application pilot

For local deployments where multiple offices use the same native backend and database per product, set `portal.sharedOfficeApps` to the enabled product IDs (for example, `["pms","crm","ems"]`). The corresponding confidential clients in IAM use `sharedOffices: true` and the native backends must enforce the office returned by IAM. The portal checks the member's current office, product entitlement, client ID and callback at launch.

Manual sync can be enabled for selected pilot offices through `portal.sharedOfficeSync` in the private configuration. Set its `owner` to `tagtog-data-sync-20261104`, specify a private writable `stateDirectory` for job history, and add one `companies` entry per enabled office. Each entry has a numeric `companyId` and an `apps` object keyed by `pms`, `ems` and `crm`. Each app supplies its registered `clientId`, `secret`, `callbackUri`, `frontendUrl`, `apiUrl` and the office-specific `datasetId` from its native database. EMS and CRM each require their own `connectorSecret` per office. Keep these credentials outside Git. Members with access to all three products can start this workflow from the portal integration page at `/integrations`.

### Sync PMS projects to CRM on a local clone

Save the **Add-on** in PMS. Clicking **CRM → Events → Sync PMS Events** starts one run for all accessible projects with an Add-on. Keep the dialog open until the counts appear. The counts refer to projects examined. Several legacy copies may already correspond to a single event. CRM keeps existing event types and reports ambiguous matches for review. Check the names, dates and Add-ons in PMS if an entry needs review. Rerunning the sync checks previous results before creating or updating anything.

This action only syncs event details. To import participants, open the CRM event, click **Pilih event EMS** and select a source. Set the event type if empty and save. Use **Preview & Sync EMS** to preview participants and confirm. For rollout, use a CRM API supporting the signed `AUTO` import mode, the Portal batch endpoint and the matching CRM web dialog together. A direct visit to the embedded page never starts an import.

Use PMS and CRM builds that expose `/api/integrations/tagtog/project-import`. Add `projectImport` under `portal` in the private configuration loaded at startup. Each enrolled office has its own native dataset UUIDs and CRM signing key. Replace every placeholder in this example with the values from the local office's native configuration.

```json
{
  "projectImport": {
    "companies": [{
      "companyId": 101,
      "apps": {
        "pms": {
          "clientId": "pms-example",
          "apiUrl": "http://127.0.0.1:8182",
          "datasetId": "<office PMS dataset UUID>",
          "connectorSecret": "<office PMS read signing key>"
        },
        "crm": {
          "clientId": "crm-example",
          "apiUrl": "http://127.0.0.1:8186",
          "datasetId": "<office CRM dataset UUID>",
          "connectorSecret": "<office CRM connector signing key>"
        }
      }
    }]
  }
}
```

Each `clientId` must match the application's IAM registration in the portal catalog. Use the loopback HTTP backend origin registered for that client, including its port. For a launch-only client with a separate private backend, register that origin under `portal.nativeApplicationProfiles`. With the office's PMS read signing key configured, an active CRM admin can import eligible projects across that office. Portal checks the signed-in member's CRM access, native CRM role and the office's active CRM and PMS package before reading projects. The PMS key must match the office's private native reader configuration. Members using personal PMS access continue to see projects permitted by PMS. CRM checks event-management access on preview and save.
