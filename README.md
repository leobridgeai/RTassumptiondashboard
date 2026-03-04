# Thesis Monitor v2 — Multi-Company, Excel-Driven

Agentic investment thesis monitoring across multiple companies.
One Excel tab per company on Google Drive → one dashboard tab per ticker.
No code changes needed to add a new stock. Just add a tab and sync.

## How it works

1. Maintain one Excel file on Google Drive (one tab per ticker, e.g. GRAB, CRM, MDB)
2. Each tab has a "3 PREDICTIONS TO TRACK" section (Col A = label, Col B = analysis)
3. Sync worker parses Excel → upserts predictions to Supabase (7am UTC daily or on-demand)
4. Ingestion cron (8am + 8pm UTC) fetches NewsAPI + Grok signals per ticker
5. Claude Sonnet evaluates each signal against each prediction → updates confidence scores
6. Dashboard renders one tab per company with live confidence updates via Supabase Realtime

## Adding a new company

1. Add a tab to the Excel file — tab name = ticker symbol (e.g. "AAPL")
2. Row 1: "AAPL - Apple Inc."
3. Add "3 PREDICTIONS TO TRACK" section with Col A = prediction, Col B = context
4. Click "↻ Sync Excel" in the dashboard header
5. New company tab appears automatically. Done.

## Setup

### 1. Supabase
- Create project at supabase.com
- SQL Editor → paste + run supabase/schema.sql
- Copy: Project URL, anon key, service_role key

### 2. Google Drive
Option A (quickest): Share Excel → "Anyone with link can view" → copy file ID from URL
Option B (private): Create Google Cloud service account, share file with service account email

### 3. Vercel
```bash
npm install
npx vercel
```
Add all env vars from .env.example in Vercel dashboard.
Update SUPABASE_URL + SUPABASE_ANON constants in src/ThesisMonitor.jsx.

### 4. First sync
Click "↻ Sync Excel" in dashboard, or: POST /api/sync-excel with header x-sync-secret

### 5. Grok (optional)
Get API key at x.ai/api ($25 free credits). Add XAI_API_KEY env var → activates automatically.

## Cron schedule
- 7:00 AM UTC — Excel sync (picks up any changes to the spreadsheet)
- 8:00 AM UTC — Signal ingestion (NewsAPI + Grok per ticker)
- 8:00 PM UTC — Signal ingestion again

## Manual triggers
- Sync Excel: POST /api/sync-excel (header: x-sync-secret: YOUR_SYNC_SECRET)
- Run ingest: GET /api/ingest (header: Authorization: Bearer YOUR_CRON_SECRET)
- Single ticker: GET /api/ingest?ticker=GRAB
