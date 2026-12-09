# Running the TAGTOG portal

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

Set `TAGTOG_CONFIG_FILE` to the absolute path of that file and `TAGTOG_PORT` to the private HTTP port, then run `npm start`. The portal listens on loopback. Configure the reverse proxy to terminate TLS at the configured public portal origin and preserve its Host header. The standalone portal keeps sessions in memory, so restarting the Node process requires users to sign in again.

For additional offices, define `portal.companyInstances` as an array of entries with `companyId` and an `apps` map keyed by `crm`, `pms`, or `ems`. Each app entry contains `clientId`, `baseUrl`, `frontendUrl`, and `callbackUri`. Each instance uses its own registered client, frontend and backend origin.

The existing `TAGTOG_LOCAL_CONFIG` override and default `.local/local-config.json` path also accept this JSON shape. If an older configuration uses `companyIsolation.enabled` for automatic app startup, start those services independently and configure their registered instances in the portal catalog. CRM, PMS and EMS still launch through TAGTOG SSO using that catalog.

To create a company and its first owner in one action, set `portal.officeOwnerOnCreate` to `true` in the private configuration or set `TAGTOG_OFFICE_OWNER_ON_CREATE=true`. Enable it with an IAM deployment that supports company creation with an owner, office admin grants, and staff creation limits. TAGTOG platform administrators can set the limit per company. The owner manages accounts and package access for their own company in **Pengguna Kantor**. Application roles are managed in PMS, CRM, and EMS.

### Shared application pilot

For local deployments where multiple offices use the same native backend and database per product, set `portal.sharedOfficeApps` to the enabled product IDs (for example, `["pms","crm","ems"]`). The corresponding confidential clients in IAM use `sharedOffices: true` and the native backends must enforce the office returned by IAM. The portal checks the member's current office, product entitlement, client ID and callback at launch.

Manual sync can be enabled for selected pilot offices through `portal.sharedOfficeSync` in the private configuration. Set its `owner` to `tagtog-data-sync-20261104`, specify a private writable `stateDirectory` for job history, and add one `companies` entry per enabled office. Each entry has a numeric `companyId` and an `apps` object keyed by `pms`, `ems` and `crm`. Each app supplies its registered `clientId`, `secret`, `callbackUri`, `frontendUrl`, `apiUrl` and the office-specific `datasetId` from its native database. EMS and CRM each require their own `connectorSecret` per office. Keep these credentials outside Git. Owners can start manual sync from **Events → Sync PMS Events** in CRM.
