# Architecture

## Data Flow

Excel (Google Drive)
  → POST /api/sync-excel
  → SheetJS parses each tab as a ticker
  → Extracts "3 PREDICTIONS TO TRACK" rows
  → Upserts tickers + predictions to Supabase
  → Supabase Realtime notifies dashboard → new ticker tabs appear

Vercel Cron (8am + 8pm UTC)
  → GET /api/ingest
  → Loads all active tickers from Supabase
  → Per ticker: fetches NewsAPI articles + Grok X posts
  → Deduplicates against last 7 days of seen headlines
  → Per signal × per prediction: Claude evaluates relevance + direction
  → Writes signal record + updates confidence_scores in Supabase
  → Supabase Realtime pushes confidence updates to all dashboards

## Excel Parser Logic (sync-excel.js)

1. Fetch file from Google Drive (service account or public export URL)
2. Parse workbook with SheetJS
3. For each sheet tab:
   - Tab name → ticker ID
   - Row 1, Col A → "TICKER - Company Name"
   - Scan for "3 PREDICTIONS TO TRACK" header
   - Collect rows until "THE TEST NEXT QUARTER" header
   - Each row: Col A = commitment, Col B = context
4. Upsert ticker row, upsert/update predictions
5. Delete predictions that no longer exist in Excel
6. Preserve existing confidence scores (never reset)

## Confidence Score Logic

- Base confidence: 50 (default for new predictions)
- Each signal returns confidence_delta (-20 to +20)
- Score clamped to 5–95
- Ticker overall = average of all prediction scores
- Trend: 'up' | 'down' | 'neutral' based on last delta

## Ticker Search Queries

Defined in TICKER_QUERIES in api/ingest.js.
If ticker not listed → falls back to DEFAULT generic queries.
Add per-ticker queries for better signal quality.

## Adding a New Ticker (no code needed)
1. Add Excel tab (name = ticker symbol)
2. Follow format: Row 1 = "TICKER - Company", section headers, predictions
3. Click Sync Excel or wait for 7am UTC cron
4. Optionally add custom search queries to TICKER_QUERIES in ingest.js

## Tables
- tickers: static company metadata (source: Excel)
- predictions: trackable predictions (source: Excel, 3 per ticker)
- confidence_scores: mutable current score per prediction
- signals: immutable log of every evaluated signal
- scan_log: cron run audit trail
- excel_sync_log: sync operation history
