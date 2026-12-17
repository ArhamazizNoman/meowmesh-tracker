-- Once-a-day cache of Steadfast delivery statuses for the dashboard.
--
-- The dashboard normally calls Steadfast's status_by_cid endpoint once per
-- consignment on every refresh. This table lets the Edge Function do that
-- heavy per-parcel loop only the FIRST time the dashboard is loaded on a
-- given BDT day: it saves each consignment's latest delivery status here and
-- records the sync date in app_settings (key = 'sf_status_sync_date'). For
-- the rest of that day the dashboard reads the saved statuses instead of
-- hitting the Steadfast API again.
--
-- Written only by the Edge Function (service role, bypasses RLS). RLS is
-- enabled with a read policy so the anon key could inspect it if ever needed.
CREATE TABLE IF NOT EXISTS steadfast_status_cache (
  consignment_id  TEXT PRIMARY KEY,
  delivery_status TEXT,
  synced_date     DATE,
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sf_status_synced ON steadfast_status_cache(synced_date);

ALTER TABLE steadfast_status_cache ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "anon read" ON steadfast_status_cache;
CREATE POLICY "anon read" ON steadfast_status_cache FOR SELECT USING (true);
