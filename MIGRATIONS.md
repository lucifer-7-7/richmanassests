# Database Migrations

## Manual Migrations (Supabase SQL Editor)

Some migrations must be applied manually via the Supabase SQL Editor. Paste the entire migration SQL into the editor and run.

### 009 - Add video_on_request flag

**File:** `db/migrations/009_video_on_request.sql`

**Status:** Applied — verified against the live database on 2026-08-22.

If you ever restore from a backup taken before this date, re-apply it:
1. Open Supabase dashboard → SQL Editor
2. Copy all SQL from `db/migrations/009_video_on_request.sql`
3. Paste into editor and run

**What it does:** Adds `video_on_request BOOLEAN NOT NULL DEFAULT FALSE` column to `properties` table, with an index for efficient filtering.

---

## Notes

- Previous migrations (001–008) were applied via Supabase CLI or manual application.
- All new migrations should be documented here if they require manual steps.
