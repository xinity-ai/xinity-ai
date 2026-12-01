-- Custom SQL migration file, put your code below! --
DROP TRIGGER IF EXISTS deployment_change_trigger ON "deployment";
CREATE TRIGGER deployment_change_trigger
AFTER INSERT OR UPDATE OR DELETE ON "deployment"
FOR EACH ROW EXECUTE FUNCTION notify_row_change('id');

DROP TRIGGER IF EXISTS deployment_managed_change_trigger ON "deployment_managed";
CREATE TRIGGER deployment_managed_change_trigger
AFTER INSERT OR UPDATE OR DELETE ON "deployment_managed"
FOR EACH ROW EXECUTE FUNCTION notify_row_change('id');

DROP TRIGGER IF EXISTS deployment_canary_change_trigger ON "deployment_canary";
CREATE TRIGGER deployment_canary_change_trigger
AFTER INSERT OR UPDATE OR DELETE ON "deployment_canary"
FOR EACH ROW EXECUTE FUNCTION notify_row_change('id');

DROP TRIGGER IF EXISTS deployment_external_change_trigger ON "deployment_external";
CREATE TRIGGER deployment_external_change_trigger
AFTER INSERT OR UPDATE OR DELETE ON "deployment_external"
FOR EACH ROW EXECUTE FUNCTION notify_row_change('id');

-- A key's last failure is written for the dashboard, the gateway reads rests from its cache.
DROP TRIGGER IF EXISTS deployment_external_credential_change_trigger ON "deployment_external_credential";
CREATE TRIGGER deployment_external_credential_change_trigger
AFTER INSERT OR UPDATE OF label, sealed_key, deleted_at, external_id OR DELETE ON "deployment_external_credential"
FOR EACH ROW EXECUTE FUNCTION notify_row_change('external_id');
