-- PostgreSQL applies SELECT policies to a DELETE whose WHERE clause reads the
-- table. The only one admits the security-response role, so for any other role
-- that row-level security binds, the retention job matched no row and kept
-- every Security Request Log past its 30 days. Let a transaction that names
-- the expiry purpose see rows that have already expired, and nothing else.
CREATE POLICY "security_request_logs_expiry_read"
  ON "security_request_logs"
  FOR SELECT
  USING (
    current_setting('dotrelay.security_request_log_access', true) = 'expiry'
    AND "expiresAt" <= now()
  );
