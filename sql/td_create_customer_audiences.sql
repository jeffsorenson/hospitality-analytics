-- Run this in the Treasure Data Presto query console
-- Make sure the database is set to: td_consumption_layer

CREATE TABLE IF NOT EXISTS customer_audiences (
    time             bigint,
    cdp_customer_id  varchar,
    audience_name    varchar,
    audience_label   varchar
);


-- ════════════════════════════════════════════════════════════
-- POPULATING FROM A FORMAL TD AUDIENCE STUDIO AUDIENCE
--
-- "Mail - CA based non-club members in our database"
--
-- TD Audience Studio audiences live in the CDP Profile Store
-- and cannot be queried directly with Presto.
-- Choose ONE of the two methods below.
-- ════════════════════════════════════════════════════════════


-- ── METHOD 1: Audience Studio Activation (recommended) ──────
--
-- This is the cleanest approach. Set up a one-time or scheduled
-- "Activation" in TD Audience Studio that writes the segment
-- members directly to a TD table, then run the INSERT below.
--
-- Steps:
--   1. Open TD Audience Studio
--   2. Open "Mail - CA based non-club members in our database"
--   3. Click Activations → New Activation
--   4. Choose connector type: "Treasure Data Table"
--   5. Target database : td_consumption_layer
--      Target table    : audience_staging_ca_non_club  (new table, TD creates it)
--   6. Map the output field: cdp_customer_id → cdp_customer_id
--   7. Run the activation
--
-- Once the staging table is populated, run this INSERT:

INSERT INTO customer_audiences (time, cdp_customer_id, audience_name, audience_label)
SELECT
    CAST(TO_UNIXTIME(NOW()) AS BIGINT)  AS time,
    cdp_customer_id,
    'mail_ca_non_club'                  AS audience_name,
    'Mail - CA Based Non-Club Members'  AS audience_label
FROM audience_staging_ca_non_club
WHERE cdp_customer_id IS NOT NULL;


-- ── METHOD 2: CSV Bulk Import (no Activation setup needed) ──
--
-- If you can export the audience from TD Audience Studio as a CSV:
--   1. Audience Studio → segment → Export / Download members as CSV
--   2. The CSV will have a column for cdp_customer_id (or customer_id)
--   3. Add two columns to the CSV: audience_name, audience_label
--      (fill every row with the same values below)
--   4. Import via TD toolbelt:
--        td import:auto customer_audiences \
--          --column time:long \
--          --column cdp_customer_id:string \
--          --column audience_name:string \
--          --column audience_label:string \
--          your_export.csv
--
--   Or use the TD console bulk import UI under:
--   Data Management → Tables → customer_audiences → Import Data


-- ── Verify after population ──────────────────────────────────

SELECT
    audience_name,
    audience_label,
    COUNT(DISTINCT cdp_customer_id) AS member_count
FROM customer_audiences
GROUP BY 1, 2
ORDER BY 1;
