-- Initial workspace permissions only. Never seed business data, users or an EMS super admin.
BEGIN;
INSERT INTO iam.roles(code,name) VALUES
    ('WORKSPACE_READER','Workspace reader'),
    ('OFFICE_EVENT_EDITOR','Office event editor'),
    ('OFFICE_EVENT_MANAGER','Office event manager');
INSERT INTO iam.role_system_access(role_id,system_id)
SELECT r.id,s.id FROM iam.roles r CROSS JOIN ems.systems s
WHERE r.code IN ('WORKSPACE_READER','OFFICE_EVENT_EDITOR','OFFICE_EVENT_MANAGER') AND s.code='EVENT_ADMIN';
INSERT INTO iam.role_feature_permissions(role_id,feature_id,can_view,can_create,can_edit,can_delete)
SELECT r.id,f.id,true,
    r.code <> 'WORKSPACE_READER' AND f.code='events',
    (r.code <> 'WORKSPACE_READER' AND f.code='events') OR (r.code='OFFICE_EVENT_MANAGER' AND f.code='crm_sync'),
    false
FROM iam.roles r JOIN iam.role_system_access a ON a.role_id=r.id JOIN ems.features f ON f.system_id=a.system_id
WHERE r.code IN ('WORKSPACE_READER','OFFICE_EVENT_EDITOR','OFFICE_EVENT_MANAGER') AND
  (f.code IN ('events','overview','finished_events') OR
   (r.code <> 'WORKSPACE_READER' AND f.code IN ('registrations','participants')) OR
   (r.code='OFFICE_EVENT_MANAGER' AND f.code='crm_sync'));
COMMIT;
