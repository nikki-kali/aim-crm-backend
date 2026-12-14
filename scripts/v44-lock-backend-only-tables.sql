-- v44: tables only the backend uses must not be reachable with the public
-- (anon) key. Row level security with no policies blocks the anon and
-- authenticated roles; the backend's postgres role and the service role
-- bypass it. Undo one table with: ALTER TABLE <name> DISABLE ROW LEVEL SECURITY;
-- Every new table in the public schema needs this line too.
ALTER TABLE campaign_settings          ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE case_status_events         ENABLE ROW LEVEL SECURITY;
ALTER TABLE case_status_subscriptions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE cc_connect_tokens          ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_approval_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_link_in_bio        ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_posts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_settings           ENABLE ROW LEVEL SECURITY;
ALTER TABLE cron_job_runs              ENABLE ROW LEVEL SECURITY;
ALTER TABLE dashboard_layouts          ENABLE ROW LEVEL SECURITY;
ALTER TABLE evident_customers          ENABLE ROW LEVEL SECURITY;
ALTER TABLE evident_invoice_days       ENABLE ROW LEVEL SECURITY;
ALTER TABLE evident_report_log         ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_approval_tokens     ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_request_cases     ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_requests          ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_enrollments       ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_runs              ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflows                  ENABLE ROW LEVEL SECURITY;

-- Two views from the first version of the CRM ran with their owner's rights,
-- so the public key could read leads (names, phones, emails) through them.
-- Nothing uses them now; the backend and service role can still read them.
ALTER VIEW cold_leads  SET (security_invoker = true);
ALTER VIEW kpi_summary SET (security_invoker = true);
REVOKE ALL ON cold_leads, kpi_summary FROM anon, authenticated;

-- The first CRM let any signed-in Supabase user read and change leads and
-- clients. Team Pulse shares this project's sign-ins, so its users had that
-- access too. The CRM has its own sign-in and reads through the backend, and
-- Team Pulse only uses its own team_pulse schema. Undo with:
--   CREATE POLICY "Authenticated users can manage leads" ON leads
--     FOR ALL USING (auth.role() = 'authenticated');   (same for clients)
DROP POLICY IF EXISTS "Authenticated users can manage leads" ON leads;
DROP POLICY IF EXISTS "Authenticated users can manage clients" ON clients;
