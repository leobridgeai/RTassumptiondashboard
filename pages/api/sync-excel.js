// ============================================================
// EXCEL SYNC WORKER — api/sync-excel.js
//
// Fetches Excel from Google Drive, parses each tab as a ticker,
// extracts "3 PREDICTIONS TO TRACK" section, upserts to Supabase.
//
// Call this endpoint to trigger a sync:
//   POST /api/sync-excel
//
// Set up a Vercel cron to run daily, or call manually after
// editing the Excel.
//
// Required env vars:
//   GOOGLE_DRIVE_FILE_ID     — from the shareable Drive link
//   GOOGLE_SERVICE_ACCOUNT   — JSON string of service account credentials
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
//   SYNC_SECRET              — any random string for auth
// ============================================================

import { createClient } from '@supabase/supabase-js';
import * as XLSX from 'xlsx';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── Section headers to detect in Column A ────────────────────
const SECTION_HEADERS = {
  KEY_NUMBERS:  'KEY NUMBERS TO VERIFY',
  THREE_THINGS: '3 THINGS THAT MATTER',
  PREDICTIONS:  '3 PREDICTIONS TO TRACK',
  TEST_NEXT:    'THE TEST NEXT QUARTER',
};

// ── Fetch Excel file from Google Drive ───────────────────────
async function fetchExcelFromDrive(fileId) {
  // Try service account first (private files)
  try {
    const token = await getServiceAccountToken();
    const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      return Buffer.from(buffer);
    }
    console.warn('Service account fetch failed:', res.status);
  } catch (e) {
    console.warn('Service account auth failed:', e.message);
  }

  // Fallback: try multiple public URL patterns
  const urls = [
    `https://docs.google.com/spreadsheets/d/${fileId}/export?format=xlsx`,
    `https://drive.google.com/uc?export=download&confirm=t&id=${fileId}`,
    `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
  ];

  const errors = [];
  for (const url of urls) {
    try {
      console.log('Trying:', url);
      const res = await fetch(url, { redirect: 'follow' });
      const ct = res.headers.get('content-type') || '';
      console.log(`  Status: ${res.status}, Content-Type: ${ct}, Final URL: ${res.url}`);

      if (!res.ok) {
        const body = await res.text();
        console.warn(`  FAILED: ${body.slice(0, 300)}`);
        errors.push(`${res.status} from ${new URL(url).hostname}`);
        continue;
      }

      const buffer = await res.arrayBuffer();
      console.log(`  Got ${buffer.byteLength} bytes`);

      // Check magic bytes: PK = ZIP/XLSX
      const magic = new Uint8Array(buffer.slice(0, 4));
      const isZip = magic[0] === 0x50 && magic[1] === 0x4B;
      const startsWithHTML = new TextDecoder().decode(buffer.slice(0, 20)).trim().toLowerCase().startsWith('<!doctype');

      if (startsWithHTML) {
        console.warn('  SKIP: response is HTML, not XLSX');
        errors.push(`HTML page from ${new URL(url).hostname}`);
        continue;
      }

      if (isZip || buffer.byteLength > 500) {
        console.log(`  SUCCESS: valid file (${buffer.byteLength} bytes, zip=${isZip})`);
        return Buffer.from(buffer);
      }

      console.warn(`  SKIP: too small (${buffer.byteLength}b) and not ZIP`);
      errors.push(`tiny response from ${new URL(url).hostname}`);
    } catch (e) {
      console.warn(`  ERROR: ${e.message}`);
      errors.push(e.message);
    }
  }

  throw new Error(`All Drive download methods failed: ${errors.join(' | ')}`);
}

// ── Google Service Account token ─────────────────────────────
async function getServiceAccountToken() {
  const creds = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT || '{}');
  if (!creds.client_email) throw new Error('No service account credentials');

  // JWT for Google OAuth
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  // Sign JWT with private key (using Web Crypto API in Edge runtime)
  const privateKey = creds.private_key.replace(/\\n/g, '\n');
  const token = await signJWT(payload, privateKey);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: token,
    }),
  });

  const data = await res.json();
  if (!data.access_token) throw new Error('Failed to get access token');
  return data.access_token;
}

async function signJWT(payload, privateKeyPem) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const enc = (obj) => btoa(JSON.stringify(obj)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const signingInput = `${enc(header)}.${enc(payload)}`;

  const keyData = privateKeyPem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s/g, '');

  const binaryKey = Uint8Array.from(atob(keyData), c => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  return `${signingInput}.${sigB64}`;
}

// ── Parse one sheet tab ───────────────────────────────────────
function parseSheet(sheet, sheetName) {
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,        // return as arrays
    defval: '',       // empty cells = ''
    blankrows: false
  });

  if (!rows.length) return null;

  // Row 0: company name e.g. "GRAB - Grab Holdings Limited"
  const headerRow = (rows[0]?.[0] || '').toString().trim();
  const ticker = sheetName.trim().toUpperCase();

  // Extract company name (everything after the dash)
  const dashIdx = headerRow.indexOf(' - ');
  const company = dashIdx > -1
    ? headerRow.slice(dashIdx + 3).trim()
    : headerRow || ticker;

  // Find metadata rows (report date, quarter, next catalyst)
  let reportDate = '';
  let quarter = '';
  let nextCatalyst = '';
  let testNextQuarter = '';

  // Find section positions
  let predictionsStart = -1;
  let testNextStart = -1;

  for (let i = 0; i < rows.length; i++) {
    const cellA = (rows[i]?.[0] || '').toString().trim().toUpperCase();

    // Look for quarter header row (contains | like "Q4 FY2025 | Feb 11, 2026")
    if (cellA.includes('FY') && cellA.includes('|')) {
      const parts = cellA.split('|').map(s => s.trim());
      quarter = parts[0] || '';
      reportDate = parts[1] || '';
    }

    if (cellA === SECTION_HEADERS.PREDICTIONS.toUpperCase()) {
      predictionsStart = i + 1;
    }
    if (cellA === SECTION_HEADERS.TEST_NEXT.toUpperCase()) {
      testNextStart = i;
    }
  }

  // Extract "THE TEST NEXT QUARTER" content (column B of that row or next row)
  if (testNextStart > -1) {
    const testRow = rows[testNextStart];
    const nextRow = rows[testNextStart + 1];
    testNextQuarter = (
      (testRow?.[1] || '') ||
      (nextRow?.[0] || '') ||
      (nextRow?.[1] || '')
    ).toString().trim();
  }

  // Extract predictions rows
  const predictions = [];
  if (predictionsStart > -1) {
    const endIdx = testNextStart > -1 ? testNextStart : rows.length;

    for (let i = predictionsStart; i < endIdx; i++) {
      const colA = (rows[i]?.[0] || '').toString().trim();
      const colB = (rows[i]?.[1] || '').toString().trim();

      // Skip empty rows or section headers
      if (!colA || !colB) continue;
      const upperA = colA.toUpperCase();
      if (Object.values(SECTION_HEADERS).some(h => upperA.includes(h.toUpperCase()))) continue;

      predictions.push({
        row_index: predictions.length,
        commitment: colA,
        context: colB,
        base_confidence: 50,  // default — user can override in Supabase
      });
    }
  }

  return {
    ticker,
    company,
    report_date: reportDate,
    quarter,
    next_catalyst: nextCatalyst,
    test_next_quarter: testNextQuarter,
    predictions,
  };
}

// ── Upsert ticker + predictions to Supabase ───────────────────
async function upsertTicker(parsed) {
  const { ticker, predictions, ...tickerData } = parsed;

  // Upsert ticker row
  const { error: tickerErr } = await supabase
    .from('tickers')
    .upsert({ id: ticker, ...tickerData, synced_at: new Date().toISOString() });

  if (tickerErr) throw new Error(`Ticker upsert failed (${ticker}): ${tickerErr.message}`);

  // Auto-create catalyst entries from report_date and next_catalyst
  if (tickerData.report_date) {
    const parsed = new Date(tickerData.report_date);
    if (!isNaN(parsed)) {
      await supabase.from('catalysts').upsert({
        ticker, label: `${tickerData.quarter || ''} Earnings`.trim(),
        catalyst_date: parsed.toISOString().split('T')[0],
        catalyst_type: 'earnings', source: 'excel_sync',
      }, { onConflict: 'ticker,label,catalyst_date' }).then(() => {});
    }
  }
  if (tickerData.next_catalyst) {
    const dateMatch = tickerData.next_catalyst.match(/~?\s*(\w+ \d{1,2},?\s*\d{4}|\w+ \d{4})/);
    if (dateMatch) {
      const parsed = new Date(dateMatch[1]);
      if (!isNaN(parsed)) {
        await supabase.from('catalysts').upsert({
          ticker, label: tickerData.next_catalyst.replace(/\s*\(.*\)/, '').trim(),
          catalyst_date: parsed.toISOString().split('T')[0],
          catalyst_type: 'earnings', source: 'excel_sync',
        }, { onConflict: 'ticker,label,catalyst_date' }).then(() => {});
      }
    }
  }

  // Upsert predictions
  for (const pred of predictions) {
    const { data: existing } = await supabase
      .from('predictions')
      .select('id, base_confidence')
      .eq('ticker', ticker)
      .eq('row_index', pred.row_index)
      .single();

    if (existing) {
      // Update text but preserve manually-set confidence
      await supabase.from('predictions').update({
        commitment: pred.commitment,
        context: pred.context,
      }).eq('id', existing.id);
    } else {
      // Insert new prediction + seed confidence score
      const { data: inserted } = await supabase
        .from('predictions')
        .insert({ ticker, ...pred })
        .select('id')
        .single();

      if (inserted) {
        await supabase.from('confidence_scores').insert({
          prediction_id: inserted.id,
          ticker,
          score: pred.base_confidence,
          trend: 'neutral',
        });
      }
    }
  }

  // Remove predictions that no longer exist in Excel
  const { data: existingPreds } = await supabase
    .from('predictions')
    .select('id, row_index')
    .eq('ticker', ticker);

  const activeIndexes = new Set(predictions.map(p => p.row_index));
  const toDelete = (existingPreds || []).filter(p => !activeIndexes.has(p.row_index));

  if (toDelete.length) {
    await supabase.from('predictions')
      .delete()
      .in('id', toDelete.map(p => p.id));
  }

  return predictions.length;
}

// ── MAIN HANDLER ──────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const isVercelCron = req.headers['x-vercel-cron'] === '1';
  const secret = req.headers['x-sync-secret'];
  const isFromDashboard = req.headers.referer?.includes(req.headers.host);
  if (!isVercelCron && !isFromDashboard && secret !== process.env.SYNC_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let fileId = (process.env.GOOGLE_DRIVE_FILE_ID || '').trim();
  // Auto-extract file ID if user pasted a full Google Drive/Sheets URL
  const urlMatch = fileId.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (urlMatch) fileId = urlMatch[1];
  // Strip query params if present
  fileId = fileId.split('?')[0].split('#')[0];
  if (!fileId) return res.status(500).json({ error: 'GOOGLE_DRIVE_FILE_ID not set' });
  console.log('Using file ID:', fileId);

  const syncStart = Date.now();
  let tickersFound = 0;
  let predictionsFound = 0;

  try {
    // 1. Fetch Excel from Drive
    console.log('Fetching Excel from Drive...');
    const buffer = await fetchExcelFromDrive(fileId);

    // 2. Parse workbook
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetNames = workbook.SheetNames.filter(n =>
      // Skip sheets that are clearly not tickers (e.g. "README", "Legend")
      n.length <= 10 && !['README', 'LEGEND', 'NOTES', 'TEMPLATE'].includes(n.toUpperCase())
    );

    console.log(`Found ${sheetNames.length} sheets:`, sheetNames);

    // 3. Parse + upsert each sheet
    for (const sheetName of sheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const parsed = parseSheet(sheet, sheetName);

      if (!parsed || !parsed.predictions.length) {
        console.log(`Skipping ${sheetName} — no predictions found`);
        continue;
      }

      console.log(`Upserting ${sheetName}: ${parsed.predictions.length} predictions`);
      const count = await upsertTicker(parsed);
      tickersFound++;
      predictionsFound += count;
    }

    // 4. Log the sync
    await supabase.from('excel_sync_log').insert({
      file_id: fileId,
      tickers_found: tickersFound,
      predictions_found: predictionsFound,
      status: 'success',
    });

    return res.status(200).json({
      tickers: tickersFound,
      predictions: predictionsFound,
      duration_ms: Date.now() - syncStart,
    });

  } catch (e) {
    console.error('Sync error:', e);
    await supabase.from('excel_sync_log').insert({
      file_id: fileId,
      tickers_found: tickersFound,
      predictions_found: predictionsFound,
      status: 'error',
      error: e.message,
    });
    return res.status(500).json({ error: e.message });
  }
}
