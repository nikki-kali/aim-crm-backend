-- v45: the same old rule as leads/clients (v44) on 15 more tables: any
-- signed-in Supabase user, so any Team Pulse user, could read and change
-- them. The CRM backend and the Scheduler's own backend connect as postgres,
-- which row level security doesn't limit. Undo one table with:
--   CREATE POLICY "Authenticated users can manage <table>" ON <table>
--     FOR ALL USING (auth.role() = 'authenticated');
-- "profiles" keeps its own rules: it belongs to the shared sign-in system.
DROP POLICY IF EXISTS "Authenticated users can manage alerts"                    ON alerts;
DROP POLICY IF EXISTS "Authenticated users can manage automations"               ON automations;
DROP POLICY IF EXISTS "Authenticated users can manage feedback"                  ON feedback;
DROP POLICY IF EXISTS "Authenticated users can manage cc_availability"           ON cc_availability;
DROP POLICY IF EXISTS "Authenticated users can manage cc_availability_overrides" ON cc_availability_overrides;
DROP POLICY IF EXISTS "Authenticated users can manage cc_booking_answers"        ON cc_booking_answers;
DROP POLICY IF EXISTS "Authenticated users can manage cc_bookings"               ON cc_bookings;
DROP POLICY IF EXISTS "Authenticated users can manage cc_custom_fields"          ON cc_custom_fields;
DROP POLICY IF EXISTS "Authenticated users can manage cc_event_types"            ON cc_event_types;
DROP POLICY IF EXISTS "Authenticated users can manage cc_integrations"           ON cc_integrations;
DROP POLICY IF EXISTS "Authenticated users can manage cc_invitees"               ON cc_invitees;
DROP POLICY IF EXISTS "Authenticated users can manage cc_single_use_links"       ON cc_single_use_links;
DROP POLICY IF EXISTS "Authenticated users can manage cc_users"                  ON cc_users;
DROP POLICY IF EXISTS "Authenticated users can manage cc_workflow_sends"         ON cc_workflow_sends;
DROP POLICY IF EXISTS "Authenticated users can manage cc_workflows"              ON cc_workflows;
