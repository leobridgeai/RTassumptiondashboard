-- ============================================================
-- THESIS MONITORING AGENT v2 — Multi-ticker, Excel-driven
-- Run this in: Supabase Dashboard > SQL Editor > New Query
-- ============================================================

-- 1. TICKERS — one row per company/tab in the Excel
create table if not exists tickers (
  id          text primary key,           -- tab name, e.g. "GRAB"
  company     text not null,              -- e.g. "Grab Holdings Limited"
  report_date text,                       -- e.g. "Feb 11, 2026"
  quarter     text,                       -- e.g. "Q4 FY2025"
  next_catalyst text,                     -- e.g. "Q1 2026 Results (~May 14)"
  test_next_quarter text,                 -- THE TEST NEXT QUARTER row content
  active      boolean default true,
  synced_at   timestamptz default now(),
  created_at  timestamptz default now()
);

-- 2. PREDICTIONS — rows from "3 PREDICTIONS TO TRACK" per ticker
create table if not exists predictions (
  id            uuid primary key default gen_random_uuid(),
  ticker        text references tickers(id) on delete cascade,
  row_index     integer not null,         -- order in the Excel sheet
  commitment    text not null,            -- Column A: short label
  context       text not null,            -- Column B: analysis note
  base_confidence integer default 50,
  created_at    timestamptz default now(),
  unique(ticker, row_index)
);

-- 3. CONFIDENCE SCORES — current score per prediction (mutable)
create table if not exists confidence_scores (
  id              uuid primary key default gen_random_uuid(),
  prediction_id   uuid references predictions(id) on delete cascade unique,
  ticker          text not null,
  score           integer not null check (score between 0 and 100),
  trend           text check (trend in ('up','down','neutral')) default 'neutral',
  updated_at      timestamptz default now()
);

-- 4. SIGNALS — every evaluated news/social item
create table if not exists signals (
  id              uuid primary key default gen_random_uuid(),
  prediction_id   uuid references predictions(id) on delete cascade,
  ticker          text not null,
  source          text not null check (source in ('newsapi','grok','manual')),
  raw_text        text not null,
  headline        text,
  url             text,
  published_at    timestamptz,
  direction       text check (direction in ('confirms','disconfirms','neutral')),
  confidence_delta integer,
  relevance       text check (relevance in ('high','medium','low','none')),
  action_signal   text check (action_signal in ('add','trim','watch','ignore')),
  reasoning       text,
  evaluated_at    timestamptz default now()
);

-- 5. SCAN LOG — track ingestion runs
create table if not exists scan_log (
  id              uuid primary key default gen_random_uuid(),
  ticker          text,
  source          text,
  articles_fetched integer default 0,
  signals_evaluated integer default 0,
  errors          text,
  ran_at          timestamptz default now()
);

-- 6. EXCEL SYNC LOG — track when Excel was last parsed
create table if not exists excel_sync_log (
  id          uuid primary key default gen_random_uuid(),
  file_id     text,                       -- Google Drive file ID
  tickers_found integer,
  predictions_found integer,
  status      text,
  error       text,
  synced_at   timestamptz default now()
);

-- Indexes
create index if not exists predictions_ticker_idx on predictions(ticker);
create index if not exists signals_prediction_idx on signals(prediction_id);
create index if not exists signals_ticker_idx on signals(ticker);
create index if not exists signals_evaluated_at_idx on signals(evaluated_at desc);
create index if not exists confidence_scores_ticker_idx on confidence_scores(ticker);

-- 7. RESOLUTIONS — prediction outcome tracking (HIT / MISS / PARTIAL)
create table if not exists resolutions (
  id              uuid primary key default gen_random_uuid(),
  prediction_id   uuid references predictions(id) on delete cascade unique,
  ticker          text not null,
  outcome         text not null check (outcome in ('hit','miss','partial')),
  actual_result   text,
  notes           text,
  resolved_by     text default 'manual',
  quarter         text,
  final_confidence integer,
  resolved_at     timestamptz default now(),
  created_at      timestamptz default now()
);
create index if not exists resolutions_ticker_idx on resolutions(ticker);

-- 8. CATALYSTS — key dates per ticker (earnings, conferences, launches)
create table if not exists catalysts (
  id              uuid primary key default gen_random_uuid(),
  ticker          text references tickers(id) on delete cascade,
  label           text not null,
  catalyst_date   date not null,
  catalyst_type   text not null check (catalyst_type in (
    'earnings','analyst_day','conference','product_launch','regulatory','other'
  )),
  description     text,
  source          text default 'manual',
  created_at      timestamptz default now(),
  unique(ticker, label, catalyst_date)
);
create index if not exists catalysts_ticker_idx on catalysts(ticker);
create index if not exists catalysts_date_idx on catalysts(catalyst_date);

-- Enable Realtime
alter publication supabase_realtime add table signals;
alter publication supabase_realtime add table confidence_scores;
alter publication supabase_realtime add table tickers;
alter publication supabase_realtime add table resolutions;
alter publication supabase_realtime add table catalysts;
