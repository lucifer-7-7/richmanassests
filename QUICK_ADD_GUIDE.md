# Quick Add Property Feature

Fast bulk property intake from unstructured WhatsApp broker messages using AI-powered text extraction.

## Setup

### 1. Get Gemini API Keys

1. Visit [ai.google.dev](https://ai.google.dev/)
2. Sign in with your Google account
3. Create a free API key (no credit card required)
4. Repeat for 2-3 keys (for key rotation when one hits quota)

### 2. Set GEMINI_API_KEYS in .env

```env
GEMINI_API_KEYS=key1,key2,key3
```

Keys are comma-separated. When one exhausts quota, the system auto-rotates to the next.

### 3. Database Migration — already applied

Migration `009_video_on_request.sql` (adds the `video_on_request` column) is already
live on the database; nothing to do. See [MIGRATIONS.md](./MIGRATIONS.md) if you ever
restore an older backup.

Adding the Gemini keys in step 2 is the only setup left.

## Usage

### Access Quick Add

From admin dashboard, click **Quick Add** in the left sidebar (or navigate to `/admin/quick-add`).

### Workflow

1. **Paste** — Paste the WhatsApp broker message or property listing text into the textarea
2. **Extract** — Click "Extract details →" button
3. **Review** — AI populates a form with extracted fields. Review & fix any misparses
4. **Photos** — Drag/select up to 10 images; the first becomes the cover (hero + thumbnail)
5. **Video checkbox** — Mark "Video available on request" if applicable
6. **Save** — Click "Save property →"
7. **Repeat** — Form clears; paste next message and repeat immediately

## What Gets Extracted

The AI extracts these fields from unstructured text:

- **name** — listing title
- **loc** — location/city
- **area** — locality within location
- **type** — Villa, House, Estate, Apartment, Plot, Commercial, or Agricultural
- **subtype** — optional subtype
- **listing** — sale, rent, or lease (defaults to sale)
- **price** — display price string (e.g., "₹38 Lac")
- **price_val** — numeric value in rupees
- **price_note** — suffix like "/month"
- **beds, baths, sqft** — property specs (field labels adapt per type)
- **amenities** — array of features/facilities extracted from text
- **setting_body** — landmarks/distance notes

## Field Labels Adapt by Type

When you select property type, field labels auto-update:

| Type | beds label | baths label | sqft label |
|------|-----------|-------------|-----------|
| Plot | Width / Road frontage | Depth / Dimensions | Total area |
| Agricultural | Irrigation | Soil type | Acres / Area |
| Commercial | Floor | Washrooms | Carpet area |
| Default (Villa, House, etc.) | Beds / BHK | Baths | Sqft / Area |

## AI Accuracy

- **Good at**: extracting structured fields (price, location, beds/baths, amenities from unstructured text)
- **Imperfect at**: parsing messy abbreviations, inconsistent formats
- **Always review**: extracted fields before saving — AI isn't perfect on garbled broker text
- **Never blocks you**: a partial or odd extraction still fills the form. Nothing is rejected
  for being incomplete — correct it in the form and save.

### Defaults applied on save

The database requires a few fields, so blanks are filled in rather than failing:

| Field | If left blank |
|-------|---------------|
| Type | `House` |
| Listing | `sale` |
| Price | `Price on request` |

Only **name** and **location** are truly required. Duplicate names get a numeric
suffix automatically (`sea-view-villa`, `sea-view-villa-2`), so repeat listings
never collide.

## Video Walkthrough Flag

The "📹 Video available on request" checkbox:
- Stores a boolean `video_on_request` flag in the database
- Public property page displays small inline note when true
- No file upload/storage — purely a placeholder flag

## Troubleshooting

### "No GEMINI_API_KEYS configured"
- Check `.env` has `GEMINI_API_KEYS=...` set
- Verify keys are valid and separated by commas
- Restart server (`npm run dev`)

### Extraction fails / gives wrong fields
- Paste cleaner text if possible (remove emoji, extra whitespace)
- Manually fix extracted fields in the review form
- Click "Clear & start over" to reset and try another property

### "All Gemini API keys exhausted"
- Free-tier keys have daily quotas (~60 reqs/min, ~1500/day per key)
- Add more keys to `GEMINI_API_KEYS` in .env
- Wait 24h for quota reset, or use paid API keys

### Photos don't upload
- Check file size (recommend <5 MB each)
- Verify `CLOUDINARY_*` env vars are set
- Ensure you selected .jpg, .png, or .webp

## Database Schema

New column added to `properties` table:

```sql
video_on_request BOOLEAN NOT NULL DEFAULT FALSE
```

Index created for efficient filtering:

```sql
CREATE INDEX idx_properties_video_on_request ON properties(video_on_request);
```

## Files

- `lib/geminiExtract.js` — Gemini API integration + key rotation
- `routes/admin.js` — Endpoints: GET/POST /admin/quick-add, POST /admin/quick-add/extract
- `views/admin/quick-add.ejs` — UI form + client-side logic
- `db/migrations/009_video_on_request.sql` — Schema change
- `MIGRATIONS.md` — Migration application guide
