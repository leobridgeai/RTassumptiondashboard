// ============================================================
// THESIS MONITOR — Multi-Company Dashboard
// src/ThesisMonitor.jsx
//
// Reads all tickers + predictions from Supabase.
// Renders one company tab per ticker.
// Live updates via Supabase Realtime.
//
// Replace these two constants:
//   SUPABASE_URL  → Settings > API > Project URL
//   SUPABASE_ANON → Settings > API > anon/public key
// ============================================================

import { useState, useEffect, useRef } from "react";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL  = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const SUPABASE_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

const supabase = SUPABASE_URL && SUPABASE_ANON
  ? createClient(SUPABASE_URL, SUPABASE_ANON)
  : null;

// ── Helpers ───────────────────────────────────────────────────
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const confColor  = s => s >= 65 ? "#4ade80" : s >= 45 ? "#facc15" : "#f87171";
const trendIcon  = t => t === "up" ? "↑" : t === "down" ? "↓" : "→";
const trendColor = t => t === "up" ? "#4ade80" : t === "down" ? "#f87171" : "#94a3b8";
const dirColor   = d => d === "confirms" ? "#4ade80" : d === "disconfirms" ? "#f87171" : "#94a3b8";
const srcLabel   = s => ({ newsapi: "NEWS", grok: "X/GROK", manual: "MANUAL" })[s] || s?.toUpperCase();
const fmt        = d => d ? new Date(d).toLocaleString() : "—";

const INFERENCE_SYSTEM = (pred, score) =>
`You are a precision investment thesis monitor.
Evaluate whether this signal confirms or disconfirms this prediction.

PREDICTION: ${pred.commitment}
CONTEXT: ${pred.context}
CURRENT CONFIDENCE: ${score}%

Respond ONLY with valid JSON:
{"relevance":"high|medium|low|none","direction":"confirms|disconfirms|neutral","confidence_delta":<-20 to 20>,"reasoning":"<2-3 sentences>","action_signal":"add|trim|watch|ignore"}`;

export default function ThesisMonitor() {
  const [tickers,     setTickers]     = useState([]);
  const [activeTicker, setActiveTicker] = useState(null);
  const [predictions, setPredictions] = useState({});   // { ticker: [pred, ...] }
  const [scores,      setScores]      = useState({});   // { predictionId: scoreRow }
  const [signals,     setSignals]     = useState({});   // { predictionId: [signal, ...] }
  const [selectedPred, setSelectedPred] = useState(null);
  const [newsInput,   setNewsInput]   = useState("");
  const [loading,     setLoading]     = useState(false);
  const [lastResult,  setLastResult]  = useState(null);
  const [view,        setView]        = useState("predictions"); // predictions | feed | log
  const [connected,   setConnected]   = useState(false);
  const [syncLog,     setSyncLog]     = useState([]);
  const [syncStatus,  setSyncStatus]  = useState(null); // null | "syncing" | "success" | string (error)
  const channelRef = useRef(null);

  // ── Bootstrap ──────────────────────────────────────────────
  useEffect(() => {
    if (!supabase) return;
    loadAll();
    subscribeRealtime();
    return () => channelRef.current?.unsubscribe();
  }, []);

  // When ticker changes, select first prediction
  useEffect(() => {
    if (activeTicker && predictions[activeTicker]?.length) {
      setSelectedPred(predictions[activeTicker][0]);
      setLastResult(null);
    }
  }, [activeTicker]);

  async function loadAll() {
    const [
      { data: tix },
      { data: preds },
      { data: scrs },
      { data: sigs },
      { data: log },
    ] = await Promise.all([
      supabase.from("tickers").select("*").eq("active", true).order("id"),
      supabase.from("predictions").select("*").order("row_index"),
      supabase.from("confidence_scores").select("*"),
      supabase.from("signals").select("*").order("evaluated_at", { ascending: false }).limit(200),
      supabase.from("excel_sync_log").select("*").order("synced_at", { ascending: false }).limit(5),
    ]);

    if (tix?.length) {
      setTickers(tix);
      setActiveTicker(tix[0].id);
    }

    if (preds) {
      const map = {};
      preds.forEach(p => {
        if (!map[p.ticker]) map[p.ticker] = [];
        map[p.ticker].push(p);
      });
      setPredictions(map);
    }

    if (scrs) {
      const map = {};
      scrs.forEach(s => { map[s.prediction_id] = s; });
      setScores(map);
    }

    if (sigs) {
      const map = {};
      sigs.forEach(s => {
        if (!map[s.prediction_id]) map[s.prediction_id] = [];
        map[s.prediction_id].push(s);
      });
      setSignals(map);
    }

    if (log) setSyncLog(log);
    setConnected(true);
  }

  // ── Realtime subscriptions ─────────────────────────────────
  function subscribeRealtime() {
    channelRef.current = supabase.channel("thesis-live")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "signals" }, ({ new: sig }) => {
        setSignals(prev => ({
          ...prev,
          [sig.prediction_id]: [sig, ...(prev[sig.prediction_id] || [])].slice(0, 50)
        }));
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "confidence_scores" }, ({ new: sc }) => {
        setScores(prev => ({ ...prev, [sc.prediction_id]: sc }));
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "tickers" }, ({ new: t }) => {
        setTickers(prev => [...prev.filter(x => x.id !== t.id), t].sort((a,b) => a.id.localeCompare(b.id)));
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "predictions" }, ({ new: p }) => {
        setPredictions(prev => ({
          ...prev,
          [p.ticker]: [...(prev[p.ticker] || []), p].sort((a,b) => a.row_index - b.row_index)
        }));
      })
      .subscribe();
  }

  // ── Manual inference ───────────────────────────────────────
  async function runInference() {
    if (!newsInput.trim() || !selectedPred) return;
    setLoading(true);
    setLastResult(null);

    const currentScore = scores[selectedPred.id]?.score ?? selectedPred.base_confidence;

    try {
      const res = await fetch("/api/inference", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prediction: selectedPred,
          currentScore,
          signalText: newsInput,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Inference failed");
      const text = data.text || "{}";
      const result = JSON.parse(text.replace(/```json|```/g, "").trim());

      if (result.relevance !== "none") {
        await supabase.from("signals").insert({
          prediction_id: selectedPred.id,
          ticker: activeTicker,
          source: "manual",
          raw_text: newsInput,
          headline: newsInput.slice(0, 120),
          direction: result.direction,
          confidence_delta: result.confidence_delta,
          relevance: result.relevance,
          action_signal: result.action_signal,
          reasoning: result.reasoning,
        });

        const newScore = clamp(currentScore + result.confidence_delta, 5, 95);
        const trend = result.confidence_delta > 0 ? "up" : result.confidence_delta < 0 ? "down" : "neutral";
        await supabase.from("confidence_scores")
          .update({ score: newScore, trend, updated_at: new Date().toISOString() })
          .eq("prediction_id", selectedPred.id);
      }

      setLastResult(result);
      setNewsInput("");
    } catch (e) {
      setLastResult({ error: e.message });
    }
    setLoading(false);
  }

  // ── Trigger Excel sync ─────────────────────────────────────
  async function triggerSync() {
    setSyncStatus("syncing");
    try {
      const res = await fetch("/api/sync-excel", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Sync failed");
      setSyncStatus("success");
      await loadAll();
      setTimeout(() => setSyncStatus(null), 4000);
    } catch (e) {
      setSyncStatus(e.message);
      setTimeout(() => setSyncStatus(null), 8000);
    }
  }

  // ── Derived data ───────────────────────────────────────────
  const activeTix = tickers.find(t => t.id === activeTicker);
  const tickerPreds = activeTicker ? (predictions[activeTicker] || []) : [];
  const selScore = selectedPred ? (scores[selectedPred.id]?.score ?? selectedPred?.base_confidence ?? 50) : 50;
  const selTrend = selectedPred ? (scores[selectedPred.id]?.trend ?? "neutral") : "neutral";
  const selSignals = selectedPred ? (signals[selectedPred.id] || []) : [];

  const tickerOverall = (tix) => {
    const preds = predictions[tix.id] || [];
    if (!preds.length) return 50;
    const total = preds.reduce((acc, p) => acc + (scores[p.id]?.score ?? p.base_confidence), 0);
    return Math.round(total / preds.length);
  };

  const allSignalsForTicker = Object.entries(signals)
    .filter(([predId]) => tickerPreds.some(p => p.id === predId))
    .flatMap(([, sigs]) => sigs)
    .sort((a, b) => new Date(b.evaluated_at) - new Date(a.evaluated_at));

  // ── Styles ─────────────────────────────────────────────────
  const S = {
    root:   { minHeight: "100vh", background: "#080c14", color: "#e2e8f0", fontFamily: "'IBM Plex Mono', monospace", display: "flex", flexDirection: "column", fontSize: "12px" },
    header: { background: "linear-gradient(90deg,#0b1222,#111c35)", borderBottom: "1px solid #1a2e50", padding: "12px 20px", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 },
    tickerBar: { background: "#090d18", borderBottom: "1px solid #151f33", display: "flex", overflowX: "auto", flexShrink: 0 },
    tickerTab: (active) => ({ padding: "10px 18px", cursor: "pointer", borderBottom: active ? "2px solid #38bdf8" : "2px solid transparent", color: active ? "#38bdf8" : "#3d556e", whiteSpace: "nowrap", fontSize: "11px", fontWeight: active ? "700" : "400", userSelect: "none" }),
    body:   { display: "flex", flex: 1, overflow: "hidden" },
    sidebar: { width: "260px", background: "#090d18", borderRight: "1px solid #151f33", overflowY: "auto", flexShrink: 0 },
    main:   { flex: 1, overflowY: "auto", display: "flex", flexDirection: "column" },
    tabBar: { display: "flex", borderBottom: "1px solid #151f33", background: "#090d18", flexShrink: 0 },
    viewTab: (active) => ({ padding: "8px 16px", fontSize: "10px", letterSpacing: "0.1em", cursor: "pointer", background: "none", border: "none", borderBottom: active ? "2px solid #38bdf8" : "2px solid transparent", color: active ? "#38bdf8" : "#3d556e", fontFamily: "inherit" }),
    card:   (border) => ({ padding: "12px 20px", borderBottom: `1px solid ${border || "#151f33"}` }),
    label:  { fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", marginBottom: "4px", display: "block" },
    input:  { width: "100%", background: "#050a12", border: "1px solid #1a2e50", borderRadius: "4px", color: "#94a3b8", fontSize: "11px", padding: "8px 10px", fontFamily: "inherit", outline: "none", boxSizing: "border-box" },
    btn:    (dis) => ({ padding: "8px 18px", background: dis ? "#111927" : "linear-gradient(90deg,#0c4a6e,#0369a1)", color: dis ? "#2d4a6e" : "#e0f2fe", border: "none", borderRadius: "4px", fontSize: "10px", fontFamily: "inherit", letterSpacing: "0.1em", cursor: dis ? "not-allowed" : "pointer", fontWeight: "700" }),
    sigCard: (dir) => ({ padding: "10px 12px", marginBottom: "6px", background: "#050a12", border: "1px solid #111927", borderLeft: `3px solid ${dirColor(dir)}`, borderRadius: "4px" }),
  };

  return (
    <div style={S.root}>
      {/* Global header */}
      <div style={S.header}>
        <div>
          <div style={{ fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.15em", marginBottom: "2px" }}>
            THESIS MONITOR · MULTI-COMPANY · {connected ? <span style={{ color: "#4ade80" }}>● LIVE</span> : <span style={{ color: "#f87171" }}>○ CONNECTING</span>}
          </div>
          <div style={{ fontSize: "16px", fontWeight: "700", color: "#f1f5f9" }}>
            {activeTix ? <><span style={{ color: "#38bdf8" }}>{activeTix.id}</span> · {activeTix.company}</> : "Loading..."}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
          {activeTix && (
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: "9px", color: "#2d4a6e", marginBottom: "2px" }}>CONVICTION</div>
              <div style={{ fontSize: "26px", fontWeight: "700", color: confColor(tickerOverall(activeTix)), letterSpacing: "-0.03em" }}>
                {tickerOverall(activeTix)}%
              </div>
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {syncStatus && syncStatus !== "syncing" && syncStatus !== "success" && (
              <span style={{ fontSize: "9px", color: "#f87171", maxWidth: "200px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{syncStatus}</span>
            )}
            {syncStatus === "success" && (
              <span style={{ fontSize: "9px", color: "#4ade80" }}>Synced!</span>
            )}
            <button onClick={triggerSync} disabled={syncStatus === "syncing"} style={{ ...S.btn(syncStatus === "syncing"), fontSize: "9px", padding: "6px 12px" }}>
              {syncStatus === "syncing" ? "SYNCING..." : "↻ SYNC EXCEL"}
            </button>
          </div>
        </div>
      </div>

      {/* Company tabs */}
      <div style={S.tickerBar}>
        {tickers.map(t => {
          const ov = tickerOverall(t);
          return (
            <div key={t.id} onClick={() => { setActiveTicker(t.id); setView("predictions"); setLastResult(null); }} style={S.tickerTab(activeTicker === t.id)}>
              {t.id}
              <span style={{ marginLeft: "6px", color: confColor(ov), fontSize: "10px" }}>{ov}%</span>
            </div>
          );
        })}
        {tickers.length === 0 && (
          <div style={{ padding: "10px 18px", fontSize: "10px", color: "#2d4a6e" }}>
            No tickers loaded — sync your Excel file first
          </div>
        )}
      </div>

      {/* Subheader: company metadata */}
      {activeTix && (
        <div style={{ background: "#0a111e", borderBottom: "1px solid #1a2332", padding: "5px 20px", display: "flex", gap: "16px", fontSize: "10px", color: "#3d556e", flexShrink: 0 }}>
          <span>Quarter: <span style={{ color: "#64748b" }}>{activeTix.quarter || "—"}</span></span>
          <span>·</span>
          <span>Report: <span style={{ color: "#64748b" }}>{activeTix.report_date || "—"}</span></span>
          <span>·</span>
          <span>Next: <span style={{ color: "#facc15" }}>{activeTix.next_catalyst || "—"}</span></span>
          <span>·</span>
          <span>Predictions: <span style={{ color: "#64748b" }}>{tickerPreds.length}</span></span>
        </div>
      )}

      <div style={S.body}>
        {/* Sidebar — predictions list */}
        <div style={S.sidebar}>
          <div style={{ padding: "8px 14px", fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", borderBottom: "1px solid #111927" }}>
            3 PREDICTIONS TO TRACK
          </div>

          {tickerPreds.length === 0 && (
            <div style={{ padding: "16px 14px", fontSize: "10px", color: "#1e3050" }}>
              No predictions loaded.<br />Sync your Excel file.
            </div>
          )}

          {tickerPreds.map(p => {
            const sc = scores[p.id]?.score ?? p.base_confidence;
            const tr = scores[p.id]?.trend ?? "neutral";
            const sigCount = (signals[p.id] || []).length;
            const isActive = selectedPred?.id === p.id;
            return (
              <div key={p.id}
                onClick={() => { setSelectedPred(p); setView("predictions"); setLastResult(null); }}
                style={{ padding: "12px 14px", cursor: "pointer", borderBottom: "1px solid #0d1525", background: isActive ? "#0f1e36" : "transparent", borderLeft: `3px solid ${isActive ? "#38bdf8" : "transparent"}` }}>
                <div style={{ fontSize: "11px", color: "#94a3b8", lineHeight: "1.4", marginBottom: "7px" }}>{p.commitment}</div>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <div style={{ height: "3px", background: "#111927", borderRadius: "2px", flex: 1, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${sc}%`, background: confColor(sc), transition: "width 0.6s" }} />
                  </div>
                  <span style={{ fontSize: "10px", color: confColor(sc), fontWeight: "700", minWidth: "28px" }}>{sc}%</span>
                  <span style={{ color: trendColor(tr), fontSize: "12px" }}>{trendIcon(tr)}</span>
                </div>
                {sigCount > 0 && <div style={{ fontSize: "9px", color: "#2d4a6e", marginTop: "4px" }}>{sigCount} signal{sigCount > 1 ? "s" : ""}</div>}
              </div>
            );
          })}

          {/* TEST NEXT QUARTER */}
          {activeTix?.test_next_quarter && (
            <>
              <div style={{ padding: "8px 14px", fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", borderTop: "1px solid #111927", borderBottom: "1px solid #111927", marginTop: "8px" }}>
                THE TEST NEXT QUARTER
              </div>
              <div style={{ padding: "10px 14px", fontSize: "10px", color: "#64748b", lineHeight: "1.6", borderBottom: "1px solid #111927" }}>
                {activeTix.test_next_quarter}
              </div>
            </>
          )}

          {/* Sync log */}
          <div style={{ padding: "8px 14px", fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", borderTop: "1px solid #111927", marginTop: "8px" }}>
            LAST EXCEL SYNC
          </div>
          {syncLog[0] ? (
            <div style={{ padding: "8px 14px", fontSize: "10px", color: "#3d556e" }}>
              <div>{fmt(syncLog[0].synced_at)}</div>
              <div style={{ color: syncLog[0].status === "success" ? "#4ade80" : "#f87171" }}>
                {syncLog[0].status} · {syncLog[0].tickers_found} tickers · {syncLog[0].predictions_found} predictions
              </div>
            </div>
          ) : (
            <div style={{ padding: "8px 14px", fontSize: "10px", color: "#1e3050" }}>Never synced</div>
          )}
        </div>

        {/* Main panel */}
        <div style={S.main}>
          <div style={S.tabBar}>
            {["predictions", "feed", "log"].map(v => (
              <button key={v} onClick={() => setView(v)} style={S.viewTab(view === v)}>
                {v === "predictions" ? "PREDICTION DETAIL" : v === "feed" ? "LIVE FEED" : "SCAN LOG"}
              </button>
            ))}
          </div>

          {/* PREDICTION DETAIL */}
          {view === "predictions" && selectedPred && (
            <>
              <div style={{ ...S.card(), background: "#0a1120" }}>
                <div style={{ fontSize: "9px", color: "#2d4a6e", marginBottom: "4px" }}>PREDICTION</div>
                <div style={{ fontSize: "16px", fontWeight: "700", color: "#f1f5f9", marginBottom: "8px" }}>{selectedPred.commitment}</div>
                <div style={{ fontSize: "11px", color: "#4a6080", lineHeight: "1.6", maxWidth: "680px", marginBottom: "14px" }}>{selectedPred.context}</div>
                <div style={{ display: "flex", gap: "24px", alignItems: "center" }}>
                  <div>
                    <div style={{ fontSize: "9px", color: "#2d4a6e", marginBottom: "2px" }}>CONFIDENCE</div>
                    <div style={{ fontSize: "26px", fontWeight: "700", color: confColor(selScore), transition: "color 0.5s" }}>{selScore}%</div>
                  </div>
                  <div>
                    <div style={{ fontSize: "9px", color: "#2d4a6e", marginBottom: "2px" }}>TREND</div>
                    <div style={{ fontSize: "22px", color: trendColor(selTrend) }}>{trendIcon(selTrend)}</div>
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: "9px", color: "#2d4a6e", marginBottom: "5px" }}>CONFIDENCE BAR</div>
                    <div style={{ height: "6px", background: "#111927", borderRadius: "3px", overflow: "hidden" }}>
                      <div style={{ height: "100%", width: `${selScore}%`, background: `linear-gradient(90deg,${confColor(selScore)}66,${confColor(selScore)})`, borderRadius: "3px", transition: "width 0.7s" }} />
                    </div>
                  </div>
                </div>
              </div>

              {/* Manual signal input */}
              <div style={S.card()}>
                <div style={{ fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", marginBottom: "8px" }}>MANUAL SIGNAL INPUT</div>
                <textarea value={newsInput} onChange={e => setNewsInput(e.target.value)}
                  placeholder="Paste news article, filing excerpt, social post, or any market signal..."
                  style={{ ...S.input, height: "80px", resize: "vertical", display: "block", marginBottom: "8px" }} />
                <button onClick={runInference} disabled={loading || !newsInput.trim()} style={S.btn(loading || !newsInput.trim())}>
                  {loading ? "EVALUATING..." : "▶ RUN INFERENCE"}
                </button>

                {lastResult && !lastResult.error && (
                  <div style={{ marginTop: "12px", padding: "12px", background: "#050a12", border: `1px solid ${dirColor(lastResult.direction)}33`, borderRadius: "5px" }}>
                    <div style={{ display: "flex", gap: "14px", marginBottom: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "9px", color: "#2d4a6e" }}>VERDICT: <span style={{ color: dirColor(lastResult.direction), fontWeight: "700" }}>{lastResult.direction?.toUpperCase()}</span></span>
                      <span style={{ fontSize: "9px", color: "#2d4a6e" }}>Δ: <span style={{ color: lastResult.confidence_delta > 0 ? "#4ade80" : "#f87171", fontWeight: "700" }}>{lastResult.confidence_delta > 0 ? "+" : ""}{lastResult.confidence_delta}%</span></span>
                      <span style={{ fontSize: "9px", color: "#2d4a6e" }}>ACTION: <span style={{ color: "#facc15", fontWeight: "700" }}>{lastResult.action_signal?.toUpperCase()}</span></span>
                    </div>
                    <div style={{ fontSize: "11px", color: "#64748b", lineHeight: "1.6" }}>{lastResult.reasoning}</div>
                  </div>
                )}
                {lastResult?.error && <div style={{ marginTop: "8px", fontSize: "10px", color: "#f87171" }}>Error: {lastResult.error}</div>}
              </div>

              {/* Signal log for this prediction */}
              <div style={{ padding: "14px 20px", flex: 1 }}>
                <div style={{ fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", marginBottom: "10px" }}>
                  SIGNAL LOG — {selectedPred.commitment} ({selSignals.length})
                </div>
                {selSignals.length === 0 && <div style={{ fontSize: "11px", color: "#1e3050" }}>No signals yet. Auto-scan runs 8am/8pm UTC.</div>}
                {selSignals.map((s, i) => (
                  <div key={i} style={S.sigCard(s.direction)}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "4px", flexWrap: "wrap", gap: "4px" }}>
                      <span style={{ fontSize: "9px", color: dirColor(s.direction), fontWeight: "700" }}>
                        {s.direction?.toUpperCase()} · {s.confidence_delta > 0 ? "+" : ""}{s.confidence_delta}% · {s.action_signal?.toUpperCase()}
                      </span>
                      <span style={{ fontSize: "9px", color: "#1e3050" }}>[{srcLabel(s.source)}] {fmt(s.evaluated_at)}</span>
                    </div>
                    {s.headline && <div style={{ fontSize: "10px", color: "#3d556e", marginBottom: "3px" }}>{s.headline}</div>}
                    <div style={{ fontSize: "10px", color: "#64748b", lineHeight: "1.5" }}>{s.reasoning}</div>
                    {s.url && <a href={s.url} target="_blank" rel="noopener" style={{ fontSize: "9px", color: "#0369a1", display: "block", marginTop: "4px" }}>→ source</a>}
                  </div>
                ))}
              </div>
            </>
          )}

          {/* LIVE FEED */}
          {view === "feed" && (
            <div style={{ padding: "16px 20px" }}>
              <div style={{ fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", marginBottom: "12px" }}>
                LIVE SIGNAL FEED — {activeTicker} ({allSignalsForTicker.length} signals)
              </div>
              {allSignalsForTicker.length === 0 && <div style={{ fontSize: "11px", color: "#1e3050" }}>No signals yet for {activeTicker}.</div>}
              {allSignalsForTicker.slice(0, 50).map((s, i) => {
                const pred = tickerPreds.find(p => p.id === s.prediction_id);
                return (
                  <div key={i} style={S.sigCard(s.direction)}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "4px", flexWrap: "wrap", gap: "4px" }}>
                      <span style={{ fontSize: "9px", color: "#38bdf8" }}>{pred?.commitment || "—"}</span>
                      <span style={{ fontSize: "9px", color: "#1e3050" }}>[{srcLabel(s.source)}] {fmt(s.evaluated_at)}</span>
                    </div>
                    <div style={{ display: "flex", gap: "12px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "9px", color: dirColor(s.direction), fontWeight: "700" }}>{s.direction?.toUpperCase()}</span>
                      <span style={{ fontSize: "9px", color: s.confidence_delta > 0 ? "#4ade80" : "#f87171" }}>{s.confidence_delta > 0 ? "+" : ""}{s.confidence_delta}%</span>
                      <span style={{ fontSize: "9px", color: "#facc15" }}>{s.action_signal?.toUpperCase()}</span>
                    </div>
                    {s.headline && <div style={{ fontSize: "10px", color: "#3d556e", marginBottom: "3px" }}>{s.headline}</div>}
                    <div style={{ fontSize: "10px", color: "#64748b", lineHeight: "1.5" }}>{s.reasoning}</div>
                  </div>
                );
              })}
            </div>
          )}

          {/* SCAN LOG */}
          {view === "log" && (
            <div style={{ padding: "16px 20px" }}>
              <div style={{ fontSize: "9px", color: "#2d4a6e", letterSpacing: "0.1em", marginBottom: "12px" }}>SCAN LOG</div>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "10px" }}>
                <thead>
                  <tr>{["Ran At","Ticker","Source","Fetched","Relevant","Errors"].map(h => (
                    <th key={h} style={{ textAlign: "left", padding: "5px 10px", color: "#2d4a6e", borderBottom: "1px solid #111927", fontWeight: "400" }}>{h}</th>
                  ))}</tr>
                </thead>
                <tbody>
                  {/* scan log loaded separately if needed */}
                  <tr><td colSpan={6} style={{ padding: "10px", color: "#1e3050", fontSize: "10px" }}>Query scan_log table in Supabase for full history.</td></tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
