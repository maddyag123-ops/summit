// ─── Games tab ───
// Finger games driven by the Tindeq. Each game runs in its own page (public/games/)
// inside an iframe; this view sets targets from the user's max pull, streams live
// Tindeq force into the game, and saves results into that day's log.
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, Bluetooth, Play, Gamepad2, Lock } from "lucide-react";
import { PullCheck } from "./safety";
import { ridgeBests } from "./stats";
import { bluetoothAvailable, connectTindeq, isConnected, startStream, stopStream, tare, subscribe, analysePull } from "./tindeq";

const KG2LB = 2.20462;
// Warm-up builds from easy to firm: each bird's target as a share of max pull.
export const BIRD_LEVELS = {
  easy:   { label: "Easy",   pcts: [15, 22, 30, 37, 45] },
  medium: { label: "Medium", pcts: [20, 30, 40, 50, 60] },
  hard:   { label: "Hard",   pcts: [25, 37, 50, 62, 75] },
};
export const BIRD_PCTS = BIRD_LEVELS.medium.pcts;
const BIRD_NAMES = ["Sparrow", "Kingfisher", "Crow", "Hawk", "Eagle"];

const GAMES = [
  { id: "five-birds", name: "Five Birds Warm-Up", blurb: "Five sets, five birds. Pull to fly and keep your bird in the green band.", src: "/games/five-birds.html", ready: true, needsMax: true },
  { id: "ridge-runner", name: "Ridge Runner", blurb: "Help the goat over the rocks. Pull fast: the quicker you build force, the higher she jumps. Starts with two warm-up levels, then gets harder as you clear them.", src: "/games/ridge-runner.html", ready: true, needsMax: false },
  { id: "soon-1", name: "More finger games", blurb: "Coming soon.", ready: false },
];

const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

export function GamesView({ profile, setProfile, settings, dailyData, setDailyData, assessData }) {
  const [screen, setScreen] = useState("list");
  const [game, setGame] = useState(null);
  const unit = settings?.unit === "kg" ? "kg" : "lbs";
  const maxBoth = profile?.gameMax || null; // { kg, source, date }
  // One hand has its own max. A max taken from an assessment was already one-handed.
  const maxOne = profile?.gameMaxOne || (maxBoth?.source === "assessment" ? maxBoth : null);
  const oneHand = game?.id === "five-birds" && profile?.gamePrefs?.["five-birds"]?.hands === "one";
  const max = oneHand ? maxOne : maxBoth;

  const history = Object.entries(dailyData || {})
    .flatMap(([date, d]) => (d?.games || []).map(g => ({ ...g, day: date })))
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  const prefs = profile?.gamePrefs || {};
  const setPrefs = (gameId, patch) => setProfile(p => ({ ...p, gamePrefs: { ...(p.gamePrefs || {}), [gameId]: { ...((p.gamePrefs || {})[gameId] || {}), ...patch } } }));
  if (screen === "setup") return <MaxSetup key={oneHand ? "one" : "both"} oneHand={oneHand} unit={unit} max={max} assessData={assessData}
    onBack={() => setScreen("list")} onBoth={() => { setPrefs("five-birds", { hands: "both" }); setScreen(maxBoth ? "play" : "setup"); }}
    onSave={(kg, source) => { setProfile(p => ({ ...p, [oneHand ? "gameMaxOne" : "gameMax"]: { kg, source, date: todayStr() } })); setScreen(game ? "play" : "list"); }} />;

  if (screen === "play" && game) return <PullCheck key={game.id} warmup={game.id === "five-birds"} onBack={() => setScreen("list")}><GamePlayer game={game} bestScores={ridgeBests(dailyData)} unit={unit} maxKg={max?.kg || 0} bestRFD={profile?.gameBestRFD || {}} bestSource={profile?.gameBestRFDSource || {}}
    prefs={prefs[game.id] || {}} onPrefs={(patch) => { setPrefs(game.id, patch); if (patch.hands === "one" && !maxOne) setScreen("setup"); if (patch.hands === "both" && !maxBoth) setScreen("setup"); }}
    onSaveBest={(best, source) => setProfile(p => ({ ...p, gameBestRFD: { ...(p.gameBestRFD || {}), ...best }, gameBestRFDSource: { ...(p.gameBestRFDSource || {}), ...source } }))}
    onBack={() => setScreen("list")} onChangeMax={() => setScreen("setup")}
    onResult={(r) => {
      setDailyData(prev => {
        const day = todayStr(), d = prev[day] || {};
        return { ...prev, [day]: { ...d, games: [...(d.games || []), r] } };
      });
      // Ridge Runner (handBest is only set by a Tindeq or a typed value): keep each hand's best pull speed, which sizes the rocks next time.
      if (r.game === "ridge-runner" && r.handBest > 0) setProfile(p => {
        const cur = p.gameBestRFD || {};
        return r.handBest > (cur[r.hand] || 0) ? { ...p, gameBestRFD: { ...cur, [r.hand]: r.handBest } } : p;
      });
    }} /></PullCheck>;

  const fmt = (kg) => `${(unit === "lbs" ? kg * KG2LB : kg).toFixed(0)} ${unit}`;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2"><Gamepad2 size={20} className="text-sky-400" /><h2 className="text-lg font-bold">Games</h2></div>
      <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3 flex items-center justify-between">
        <div>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider">Your max pull, both hands</div>
          <div className="text-sm font-semibold text-slate-200">{max ? `${fmt(max.kg)} · ${max.source === "tested" ? "tested" : "entered"} ${max.date}` : "Not set yet"}</div>
        </div>
        <button onClick={() => { setGame(null); setScreen("setup"); }} className="text-xs text-sky-300 font-semibold">{max ? "Change" : "Set it"}</button>
      </div>
      {GAMES.map(g => (
        <button key={g.id} disabled={!g.ready} onClick={() => { setGame(g); setScreen((prefs[g.id]?.hands === "one" ? maxOne : maxBoth) || !g.needsMax ? "play" : "setup"); }}
          className={`w-full text-left rounded-2xl p-4 border flex items-center justify-between ${g.ready ? "bg-gradient-to-r from-sky-500/15 to-emerald-500/10 border-sky-500/30" : "bg-slate-900/40 border-slate-800 opacity-60"}`}>
          <div>
            <div className="font-bold text-slate-100">{g.name}</div>
            <div className="text-xs text-slate-400 mt-0.5">{g.blurb}</div>
          </div>
          {g.ready ? <Play size={20} className="text-sky-300 shrink-0" /> : <Lock size={18} className="text-slate-600 shrink-0" />}
        </button>
      ))}
      {history.length > 0 && (
        <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3">
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Recent games</div>
          {history.slice(0, 8).map((h, i) => (
            <div key={i} className="flex items-center justify-between py-1.5 border-b border-slate-800 last:border-0 text-sm">
              <span className="text-slate-400">{new Date(h.date).toLocaleDateString("en-US", { month: "short", day: "numeric" })} · {h.game === "ridge-runner" ? `Ridge Runner${RIDGE_LEVELS[h.difficulty] ? ` · ${RIDGE_LEVELS[h.difficulty]}` : ""}${h.hand && h.hand !== "B" ? ` (${h.hand})` : ""}` : `Five Birds${h.hands === "one" ? " · one hand" : ""}`}{h.live ? "" : " · simulated"}</span>
              {h.game === "ridge-runner"
                ? <span className="font-mono font-bold text-slate-200">{h.cleared}/{h.total} · {h.bestRFD} N/s</span>
                : <span className={`font-mono font-bold ${h.band >= 0.6 ? "text-emerald-400" : h.band >= 0.35 ? "text-amber-400" : "text-red-400"}`}>{Math.round(h.band * 100)}% in band</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Ask for the max: type it in, or test it on the Tindeq.
function MaxSetup({ oneHand, onBoth, unit, max, assessData, onBack, onSave }) {
  const [mode, setMode] = useState(null);
  const [val, setVal] = useState(max ? String(Math.round(unit === "lbs" ? max.kg * KG2LB : max.kg)) : "");
  // Best Tindeq try-hard peak from assessments, as a suggestion (stored in the user's unit).
  const best = Math.max(0, ...(assessData || []).flatMap(a => [a.tindeqHCTHL, a.tindeqHCTHR, a.tindeqOHTHL, a.tindeqOHTHR].map(Number).filter(n => n > 0)));
  const toKg = (v) => unit === "lbs" ? v / KG2LB : v;
  return (
    <div className="space-y-4">
      <button onClick={onBack} className="flex items-center gap-1.5 text-xs text-sky-400"><ChevronLeft size={14} /> Games</button>
      <div>
        <h2 className="text-lg font-bold">Set your {oneHand ? "one-hand" : "both-hands"} max</h2>
        <p className="text-sm text-slate-400 mt-1">Bird targets are a share of your max: sparrow {BIRD_PCTS[0]}% up to eagle {BIRD_PCTS[4]}%. {oneHand ? "Both hands share this target, so use your weaker hand's best pull." : "Use the grip you'll warm up with, pulling with both hands."}</p>
      </div>
      {!mode && (
        <div className="space-y-2">
          <button onClick={() => setMode("enter")} className="w-full py-3.5 rounded-2xl bg-slate-800 border border-slate-700 font-semibold">I know my max: enter it</button>
          <button onClick={() => setMode("test")} className="w-full py-3.5 rounded-2xl bg-sky-500 text-slate-950 font-bold flex items-center justify-center gap-2"><Bluetooth size={16} /> Test it with my Tindeq</button>
          {oneHand && best > 0 && <button onClick={() => onSave(toKg(best), "assessment")} className="w-full py-2.5 text-xs text-sky-300 font-semibold">Use my best assessment pull ({Math.round(best)} {unit}, one hand)</button>}
          {oneHand && <button onClick={onBoth} className="w-full py-2.5 text-xs text-slate-400 font-semibold">Use both hands instead</button>}
        </div>
      )}
      {mode === "enter" && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <input autoFocus value={val} inputMode="decimal" onChange={e => setVal(e.target.value.replace(/[^\d.]/g, "").slice(0, 5))}
              className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-3 font-mono text-2xl focus:outline-none focus:border-sky-500" placeholder="0" />
            <span className="text-slate-400">{unit}</span>
          </div>
          <button disabled={!(parseFloat(val) > 0)} onClick={() => onSave(toKg(parseFloat(val)), "entered")} className="w-full py-3 rounded-2xl bg-emerald-400 text-slate-950 font-bold disabled:opacity-40">Save max</button>
          <button onClick={() => setMode(null)} className="w-full text-xs text-slate-500">Back</button>
        </div>
      )}
      {mode === "test" && <PullCheck onBack={() => setMode(null)}><MaxTest unit={unit} onDone={(kg) => onSave(kg, "tested")} onCancel={() => setMode(null)} /></PullCheck>}
    </div>
  );
}

// Two to three hard pulls; the best one is the max.
function MaxTest({ unit, onDone, onCancel }) {
  const [stage, setStage] = useState(isConnected() ? "ready" : "connect");
  const [err, setErr] = useState("");
  const [live, setLive] = useState(0);
  const [pulls, setPulls] = useState([]);
  const p = useRef({ active: false, samples: [], below: 0 });
  const du = (kg) => unit === "lbs" ? kg * KG2LB : kg;

  const connect = async () => {
    setErr("");
    try { setStage("connecting"); await connectTindeq(); await zero(); }
    catch (e) { setStage("connect"); setErr(e?.name === "NotFoundError" ? "No Tindeq picked. Switch it on and try again." : `Couldn't connect: ${e?.message || e}`); }
  };
  const zero = async () => { await startStream(); setStage("zeroing"); await new Promise(r => setTimeout(r, 700)); await tare(); setStage("ready"); };

  useEffect(() => {
    if (stage === "ready") startStream().catch(() => {});
    const unsub = subscribe((kg, us) => {
      setLive(kg);
      const s = p.current;
      if (!s.active && kg >= 3) { s.active = true; s.samples = []; s.below = 0; }
      if (s.active) {
        s.samples.push({ kg, us });
        s.below = kg < 1.5 ? s.below + 1 : 0;
        if (s.below >= 8) { s.active = false; const a = analysePull(s.samples); if (a && a.durationS >= 0.8) setPulls(x => [...x, a.peakKg]); }
      }
    });
    return () => unsub();
  }, [stage]);
  useEffect(() => () => { stopStream(); }, []);

  if (!bluetoothAvailable()) return (
    <div className="rounded-2xl bg-slate-900 border border-slate-700 p-4 text-sm text-slate-300 space-y-2">
      <p>This browser can't use Bluetooth. On iPhone, open Summit in the Bluefy app, or enter your max by hand.</p>
      <button onClick={onCancel} className="text-xs text-sky-300">Back</button>
    </div>
  );
  const best = pulls.length ? Math.max(...pulls) : 0;
  return (
    <div className="rounded-2xl bg-slate-900 border border-slate-700 p-4 space-y-3">
      {(stage === "connect" || stage === "connecting") ? <>
        <p className="text-sm text-slate-400">Switch the Tindeq on. Nothing should hang on it while it zeroes.</p>
        <button onClick={connect} disabled={stage === "connecting"} className="w-full py-3 rounded-2xl bg-sky-500 text-slate-950 font-bold disabled:opacity-50">{stage === "connecting" ? "Connecting…" : "Connect Tindeq"}</button>
        {err && <p className="text-xs text-red-300">{err}</p>}
      </> : <>
        <p className="text-sm text-slate-300">{stage === "zeroing" ? "Zeroing. Hands off…" : `Pull as hard as you can for 3 seconds. Rest, then do it again. ${pulls.length ? `${pulls.length} done.` : ""}`}</p>
        <div className="text-center">
          <div className="font-mono text-5xl font-black tabular-nums">{du(Math.max(0, live)).toFixed(1)}</div>
          <div className="text-[12px] text-slate-500">{unit} live</div>
        </div>
        {pulls.length > 0 && <div className="flex gap-2 justify-center">{pulls.map((k, i) => <span key={i} className={`px-2.5 py-1 rounded-lg font-mono text-sm ${k === best ? "bg-emerald-400/20 text-emerald-200" : "bg-slate-800 text-slate-400"}`}>{du(k).toFixed(1)}</span>)}</div>}
        <button disabled={!best} onClick={() => onDone(best)} className="w-full py-3 rounded-2xl bg-emerald-400 text-slate-950 font-bold disabled:opacity-40">{best ? `Use ${du(best).toFixed(1)} ${unit} as my max` : "Waiting for a pull…"}</button>
      </>}
      <button onClick={onCancel} className="w-full text-xs text-slate-500">Back</button>
    </div>
  );
}

const RIDGE_LEVELS = { warmup1: "Warm-up 1", warmup2: "Warm-up 2", easy: "Easy", medium: "Medium", hard: "Hard" };
// Runs a game page and feeds it targets and live force.
function GamePlayer({ game, bestScores, unit, maxKg, bestRFD, bestSource, prefs, onPrefs, onSaveBest, onBack, onChangeMax, onResult }) {
  const level = BIRD_LEVELS[prefs.difficulty] ? prefs.difficulty : "medium";
  const hands = prefs.hands === "one" ? "one" : "both";
  const pcts = BIRD_LEVELS[level].pcts;
  const frame = useRef(null);
  const [live, setLive] = useState(isConnected());
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(null);
  const targets = pcts.map(p => Math.round(maxKg * p) / 100);
  const post = (m) => frame.current?.contentWindow?.postMessage(m, window.location.origin);
  const sendConfig = () => {
    post({ type: "config", targets, pcts, unit, maxKg, hands, bestRFD, bestSource, bestScores, prefs, note: `${BIRD_LEVELS[level].label}: targets are ${pcts.join(", ")}% of your max pull (${(unit === "lbs" ? maxKg * KG2LB : maxKg).toFixed(0)} ${unit}).` });
    post({ type: "source", live: isConnected() });
  };

  useEffect(() => {
    const onMsg = (e) => {
      if (e.origin !== window.location.origin || e.source !== frame.current?.contentWindow) return;
      if (e.data?.type === "ready") sendConfig();
      if (e.data?.type === "result") { onResult(e.data); setSaved(e.data); }
      // Choices and typed or tested values are saved as soon as they change.
      if (e.data?.type === "savePrefs") {
        if (e.data.prefs) onPrefs(e.data.prefs);
        if (e.data.bestRFD) onSaveBest(e.data.bestRFD, e.data.bestSource || {});
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  // Five Birds: re-send targets when the level changes (the game ignores it mid-warm-up).
  useEffect(() => { if (game.id === "five-birds") sendConfig(); }, [level, hands, maxKg]);

  useEffect(() => {
    if (!live) return;
    startStream().catch(() => {});
    post({ type: "source", live: true });
    const unsub = subscribe((kg, us) => post({ type: "force", kg, us }));
    return () => { unsub(); stopStream(); };
  }, [live]);

  const connect = async () => {
    setErr("");
    try { await connectTindeq(); await startStream(); await new Promise(r => setTimeout(r, 700)); await tare(); setLive(true); }
    catch (e) { setErr(e?.name === "NotFoundError" ? "No Tindeq picked." : `Couldn't connect: ${e?.message || e}`); }
  };

  return (
    <div className="space-y-3 -mx-2">
      <div className="flex items-center justify-between px-2">
        <button onClick={onBack} className="flex items-center gap-1.5 text-xs text-sky-400"><ChevronLeft size={14} /> Games</button>
        <div className="flex items-center gap-2">
          {game.needsMax && <button onClick={onChangeMax} className="text-[12px] text-slate-400">Max {(unit === "lbs" ? maxKg * KG2LB : maxKg).toFixed(0)} {unit}</button>}
          {bluetoothAvailable()
            ? <button onClick={connect} disabled={live} className={`text-[12px] font-semibold px-2.5 py-1 rounded-lg flex items-center gap-1 ${live ? "bg-emerald-500/15 text-emerald-300" : "bg-sky-500/15 text-sky-300 border border-sky-500/30"}`}><Bluetooth size={11} />{live ? "Tindeq connected" : "Connect Tindeq"}</button>
            : <span className="text-[12px] text-slate-500">No Bluetooth here: simulated</span>}
        </div>
      </div>
      {game.id === "five-birds" && (
        <div className="flex gap-1 mx-2 bg-slate-900/50 rounded-lg p-0.5">
          {[["both", "Both hands · 4 min"], ["one", "One hand at a time · 7 min"]].map(([k, l]) => (
            <button key={k} onClick={() => onPrefs({ hands: k })} aria-pressed={hands === k} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${hands === k ? "bg-slate-700 text-white" : "text-slate-400"}`}>{l}</button>
          ))}
        </div>
      )}
      {game.id === "five-birds" && (
        <div className="flex gap-1 mx-2 bg-slate-900/50 rounded-lg p-0.5">
          {Object.entries(BIRD_LEVELS).map(([k, v]) => (
            <button key={k} onClick={() => onPrefs({ difficulty: k })} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${level === k ? "bg-slate-700 text-white" : "text-slate-500"}`}>{v.label} · {v.pcts[0]}–{v.pcts[4]}%</button>
          ))}
        </div>
      )}
      {err && <p className="text-xs text-red-300 px-2">{err}</p>}
      {saved && <div className="mx-2 text-xs text-emerald-200 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2">Saved: {saved.game === "ridge-runner" ? `${RIDGE_LEVELS[saved.difficulty] || ""} ${saved.cleared}/${saved.total} jumps, fastest pull ${saved.bestRFD} N/s` : `${Math.round(saved.band * 100)}% in band`}{saved.live ? "" : " (simulated)"}.</div>}
      <iframe ref={frame} src={game.src} title={game.name} onLoad={sendConfig}
        className="w-full rounded-2xl border border-slate-800 bg-slate-950" style={{ height: "calc(100vh - 170px)", minHeight: 560 }} />
    </div>
  );
}
