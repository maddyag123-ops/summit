// ─── Live climb session ───
// Full-screen in-session tracker: climb / rest clocks, quick per-climb logging,
// end-of-session summary with comparison to the last session of the same type.
//
// All times are stored as epoch-ms timestamps, so clocks stay correct through
// screen lock, app switching and page reloads. The in-progress session is kept
// in localStorage until it is saved or discarded.
import { useState, useEffect, useMemo, useRef } from "react";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts";
import { X, Play, Pause, Square, RotateCcw, Check, ChevronDown, ChevronUp, Zap, Flame, Timer } from "lucide-react";

const STORAGE_KEY = "summit_live_session_v1";
export const AUTOSAVED_KEY = "summit_live_autosaved_id";

export const LIVE_SESSION_TYPES = [
  { type: "Bouldering — Power", short: "Boulder · Power", emoji: "🪨" },
  { type: "Bouldering — Power Endurance", short: "Boulder · Power Endurance", emoji: "🔥" },
  { type: "Sport Climbing — Rope", short: "Rope", emoji: "🧗" },
  { type: "Sport Climbing — Circuit", short: "Circuit", emoji: "🔁" },
];

const SET_LABELS = ["Limit", "Volume", "4x4", "Up-down-ups", "Circuit", "30/30", "Projecting", "Warm-up"];

// ── storage ──
// The running session belongs to whoever started it: another account on the same phone
// never sees it.
let owner = null;
export const setLiveOwner = (id) => { owner = id || null; };
export function clearActiveLiveSession() { writeActive(null); }
export function readActiveLiveSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || s.v !== 1) return null;
    return s.owner && s.owner !== owner ? null : s;
  } catch { return null; }
}
function writeActive(s) {
  try { if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(owner ? { ...s, owner } : s)); else localStorage.removeItem(STORAGE_KEY); } catch { /* storage unavailable: session still works in memory */ }
}

// ── formatting ──
export const fmtClock = (sec) => {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const buzz = (ms = 25) => { try { navigator.vibrate?.(ms); } catch { /* not supported */ } };

// ── pauses ──
// Milliseconds of pause (finished pauses plus one still running) inside [a, b].
export function pausedWithin(s, a, b) {
  const list = [...(s.pauses || [])];
  if (s.pausedAt) list.push({ start: s.pausedAt, end: Date.now() });
  return list.reduce((sum, pz) => sum + Math.max(0, Math.min(b, pz.end) - Math.max(a, pz.start)), 0);
}
export const activeSessionSec = (s, now) => {
  // A user-entered total (e.g. forgot to start the timer) wins once the session has ended.
  if (s.endedAt && s.durationOverrideSec > 0) return s.durationOverrideSec;
  const end = s.endedAt || now || Date.now();
  return Math.max(0, (end - s.startedAt - pausedWithin(s, s.startedAt, end)) / 1000);
};

// ── stats ──
export function summarizeLiveSession(s, grades) {
  const end = s.endedAt || Date.now();
  const climbs = s.climbs || [];
  const rests = s.rests || [];
  const totalSec = activeSessionSec(s, end);
  const climbSec = climbs.reduce((a, c) => a + (c.end - c.start) / 1000, 0);
  const restSec = rests.reduce((a, r) => a + (r.end - r.start) / 1000, 0);
  const sends = climbs.filter(c => c.sent).length;
  const rpes = climbs.map(c => Number(c.rpe)).filter(v => v > 0);
  const moves = climbs.map(c => Number(c.moves)).filter(v => v > 0);
  const typeMin = typeMinutes(s, end);
  const primaryType = Object.entries(typeMin).sort((a, b) => b[1] - a[1])[0]?.[0] || s.sessionType;
  const isBoulder = (primaryType || "").includes("Bouldering");
  const list = grades ? (isBoulder ? grades.boulder : grades.sport) : [];
  let hardestIdx = -1;
  climbs.forEach(c => { if (c.sent && (c.sessionType || primaryType).includes("Bouldering") === isBoulder) { const i = list.indexOf(c.grade); if (i > hardestIdx) hardestIdx = i; } });
  return {
    totalSec, climbSec, restSec,
    // Exact minutes to one decimal (30 s = 0.5 min), not rounded to whole minutes.
    totalMin: Math.max(0.1, Math.round((totalSec / 60) * 10) / 10),
    typeMin, primaryType,
    climbs: climbs.length, sends,
    sendRate: climbs.length ? Math.round((sends / climbs.length) * 100) : 0,
    avgRestSec: rests.length ? restSec / rests.length : 0,
    avgClimbSec: climbs.length ? climbSec / climbs.length : 0,
    avgRpe: rpes.length ? Math.round((rpes.reduce((a, b) => a + b, 0) / rpes.length) * 10) / 10 : null,
    totalMoves: moves.length ? moves.reduce((a, b) => a + b, 0) : null,
    hardestSend: hardestIdx >= 0 ? list[hardestIdx] : null,
    hardestIdx,
  };
}

// Minutes spent in each climbing type, from the log of mid-session type switches.
export function typeMinutes(s, end) {
  const log = (s.typeLog && s.typeLog.length) ? s.typeLog : [{ type: s.sessionType, at: s.startedAt }];
  const out = {};
  log.forEach((seg, i) => {
    const segEnd = i + 1 < log.length ? log[i + 1].at : (end || s.endedAt || Date.now());
    const min = Math.max(0, (segEnd - seg.at - pausedWithin(s, seg.at, segEnd)) / 60000);
    out[seg.type] = (out[seg.type] || 0) + min;
  });
  // If the total was edited by hand, scale each type's share to match it.
  const raw = Object.values(out).reduce((a, b) => a + b, 0);
  if (s.endedAt && s.durationOverrideSec > 0 && raw > 0) {
    const f = (s.durationOverrideSec / 60) / raw;
    Object.keys(out).forEach(k => { out[k] *= f; });
  }
  Object.keys(out).forEach(k => { out[k] = Math.round(out[k] * 10) / 10; if (!out[k]) delete out[k]; });
  return out;
}

const climbKind = (type) => ((type || "").includes("Bouldering") ? "boulder" : "sport");

// ── finishing a session ──
// Minutes with no activity before a running session is saved automatically.
export const IDLE_AUTOSAVE_MIN = 45;

// When the user last did something: started, finished a climb, started one, resumed.
export function lastActivityAt(s) {
  const t = [s.startedAt];
  (s.climbs || []).forEach(c => t.push(c.end || c.start));
  if (s.climbStart) t.push(s.climbStart);
  if (s.climbEnd) t.push(s.climbEnd);
  (s.pauses || []).forEach(p => t.push(p.end));
  return Math.max(...t.filter(Boolean));
}
export function isIdle(s, now = Date.now()) {
  if (!s || !s.startedAt) return false;
  if (s.phase === "summary") return now - (s.endedAt || now) > IDLE_AUTOSAVE_MIN * 60000;
  if (s.pausedAt) return now - s.pausedAt > 3 * 3600000; // a long pause: assume they forgot
  return now - lastActivityAt(s) > IDLE_AUTOSAVE_MIN * 60000;
}

// Turn a running session into a finished one. Rest after the last climb is not
// counted: the session ends when the last climb ended. trimmedEnd remembers the
// original end so the user can add that time back on the summary.
// auto: true when finishing a forgotten session; an open climb then gets a
// typical length instead of running until now.
export function finishSession(p0, grades, { auto = false } = {}) {
  const t0 = Date.now();
  const p = p0.pausedAt ? { ...p0, pausedAt: null, pauses: [...(p0.pauses || []), { start: p0.pausedAt, end: t0 }] } : p0;
  const t = p0.pausedAt || t0;
  const base = { setLabel: p.setLabel || "", sessionType: p.sessionType, name: (p.draft?.name || "").trim(), isProject: !!p.draft?.isProject };
  let climbs = p.climbs || [];
  if (p.phase === "climbing") {
    let end = t;
    if (auto) {
      const durs = climbs.map(c => c.end - c.start).filter(d => d > 0).sort((a, b) => a - b);
      const typical = durs.length ? durs[Math.floor(durs.length / 2)] : 60000;
      end = Math.min(t, p.climbStart + typical);
    }
    climbs = [...climbs, { ...base, start: p.climbStart, end, grade: p.draft?.grade || "", sent: false, rpe: "", moves: "" }];
  }
  if (p.phase === "logging") climbs = [...climbs, { ...base, start: p.climbStart, end: p.climbEnd, grade: p.draft?.grade || "", sent: false, rpe: p.draft?.rpe || "", moves: p.draft?.moves || "" }];
  const lastClimbEnd = climbs.length ? Math.max(...climbs.map(c => c.end || 0)) : null;
  const trim = lastClimbEnd && lastClimbEnd < t0 - 1000;
  const ended = { ...p, climbs, endedAt: trim ? lastClimbEnd : t0, trimmedEnd: trim ? t0 : null, phase: "summary", lastRestStart: null, autoSaved: auto || undefined };
  const sum = summarizeLiveSession(ended, grades);
  return { ...ended, sessionRPE: p0.phase === "summary" ? p0.sessionRPE : (sum.avgRpe ? String(Math.round(sum.avgRpe)) : "") };
}

// Flatten every saved live session out of climbData, oldest first.
export function allLiveSessions(climbData) {
  const out = [];
  Object.entries(climbData || {}).forEach(([date, dc]) => {
    (dc?.liveSessions || []).forEach(ls => out.push({ ...ls, date: ls.date || date }));
  });
  return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

// ── small UI pieces ──
function Ring({ progress, color, children, size = 248 }) {
  const r = size / 2 - 12, c = 2 * Math.PI * r;
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(148,163,184,0.12)" strokeWidth="12" fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} stroke={color} strokeWidth="12" fill="none" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - (progress % 1))} style={{ transition: "stroke-dashoffset 0.25s linear" }} />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">{children}</div>
    </div>
  );
}

function Burst({ show }) {
  if (!show) return null;
  const bits = ["🎉", "✨", "💥", "🔥", "⭐", "🙌", "✨", "🎉", "💪", "⭐", "✨", "🔥"];
  return (
    <div className="pointer-events-none fixed inset-0 z-[80] flex items-center justify-center">
      {bits.map((b, i) => {
        const angle = (i / bits.length) * 2 * Math.PI;
        return <span key={i} className="summit-burst absolute text-3xl"
          style={{ "--dx": `${Math.cos(angle) * 160}px`, "--dy": `${Math.sin(angle) * 160}px`, animationDelay: `${(i % 3) * 40}ms` }}>{b}</span>;
      })}
      <div className="summit-sent-badge absolute text-5xl font-black tracking-tight text-emerald-300 drop-shadow-lg">SENT!</div>
    </div>
  );
}

function Chip({ active, onClick, children, className = "" }) {
  return (
    <button type="button" onClick={onClick}
      className={`shrink-0 px-3.5 py-2 rounded-full text-sm font-semibold border transition-all active:scale-95 ${active ? "bg-sky-400 text-slate-950 border-sky-300 shadow-lg shadow-sky-500/30" : "bg-slate-800/70 text-slate-300 border-slate-700"} ${className}`}>
      {children}
    </button>
  );
}

// ── main screen ──
// The last climb, when "Same climb as last try" is on. Tries sharing a climbKey count
// as one climb in the dashboard.
const canRepeat = (p) => { const last = p.climbs[p.climbs.length - 1]; return last && climbKind(last.sessionType || p.sessionType) === climbKind(p.sessionType) ? last : null; };
const sameClimbAs = (p) => (p.draft.same && canRepeat(p)) || null;

export function LiveSessionScreen({ onClose, onSave, grades, lastGrade, history, todayStr, projectNames = [] }) {
  const [s, setS] = useState(() => readActiveLiveSession());
  const [now, setNow] = useState(Date.now());
  const [burst, setBurst] = useState(false);
  const [showSetPicker, setShowSetPicker] = useState(false);
  const [customSet, setCustomSet] = useState("");
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [editIdx, setEditIdx] = useState(null);
  const [showName, setShowName] = useState(false);
  const [timeSheet, setTimeSheet] = useState(null); // session or climb
  const wakeLock = useRef(null);
  // Ring scales with screen height so the big buttons and climb list always fit.
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => { const f = () => setVh(window.innerHeight); window.addEventListener("resize", f); return () => window.removeEventListener("resize", f); }, []);
  const ringSize = Math.round(Math.max(150, Math.min(248, vh * 0.27)));
  const bigNum = ringSize < 200 ? "text-5xl" : "text-6xl";
  const compact = vh < 700;

  // persist every change
  useEffect(() => { writeActive(s); }, [s]);

  // clock tick
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);
  // If the app saved this session automatically while the screen sat open,
  // close it without writing the old copy back.
  useEffect(() => {
    if (!s) return;
    let flag = null; try { flag = localStorage.getItem(AUTOSAVED_KEY); } catch { /* storage unavailable */ }
    if (flag && flag === s.id) { setS(null); onClose(); }
  }, [now]);

  // keep the screen awake while a session is running
  useEffect(() => {
    const active = s && s.phase !== "summary";
    const request = async () => {
      try { if (active && "wakeLock" in navigator && document.visibilityState === "visible") wakeLock.current = await navigator.wakeLock.request("screen"); } catch { /* denied or unsupported */ }
    };
    request();
    const onVis = () => { if (document.visibilityState === "visible") request(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { document.removeEventListener("visibilitychange", onVis); try { wakeLock.current?.release(); } catch { /* already released */ } wakeLock.current = null; };
  }, [s?.phase, !!s]);

  const isBoulder = (s?.sessionType || "").includes("Bouldering");
  const gradeList = isBoulder ? grades.boulder : grades.sport;

  const start = (sessionType, setLabel) => {
    buzz(40);
    const lg = lastGrade(sessionType.includes("Bouldering") ? "boulder" : "sport");
    setS({
      v: 1, id: `ls_${Date.now()}`, date: todayStr(), startedAt: Date.now(), endedAt: null,
      sessionType, setLabel: setLabel || "", phase: "ready",
      typeLog: [{ type: sessionType, at: Date.now() }],
      climbStart: null, climbEnd: null, lastRestStart: null,
      climbs: [], rests: [],
      draft: { grade: lg || "", rpe: "", moves: "", name: "", isProject: false },
      sessionRPE: "",
    });
  };

  const startClimb = () => {
    buzz(40);
    const t = Date.now();
    setS(p => ({
      ...p, phase: "climbing", climbStart: t,
      rests: p.lastRestStart ? [...p.rests, { start: p.lastRestStart, end: t }] : p.rests,
      lastRestStart: null,
    }));
  };

  const doneClimb = () => {
    buzz(25);
    const t = Date.now();
    setS(p => ({ ...p, phase: "logging", climbEnd: t, lastRestStart: t, draft: { ...p.draft, rpe: "", moves: "" } }));
  };

  const commitClimb = (sent) => {
    buzz(sent ? [30, 40, 60] : 25);
    if (sent) { setBurst(true); setTimeout(() => setBurst(false), 1100); }
    setS(p => ({
      ...p, phase: "ready",
      climbs: [...p.climbs, {
        start: p.climbStart, end: p.climbEnd, grade: p.draft.grade, sent,
        rpe: p.draft.rpe, moves: p.draft.moves, setLabel: p.setLabel || "",
        sessionType: p.sessionType, name: (p.draft.name || "").trim(), isProject: !!p.draft.isProject,
        climbKey: sameClimbAs(p)?.climbKey || String(p.climbStart),
      }],
      climbStart: null, climbEnd: null,
      // Keep the name for another go after a fall, but not after a send: the next climb is a new one.
      draft: { ...p.draft, same: false, ...(sent ? { name: "", isProject: false } : {}) },
    }));
  };

  const undoLast = () => {
    buzz(15);
    setS(p => {
      if (!p.climbs.length) return p;
      const last = p.climbs[p.climbs.length - 1];
      const restBefore = p.rests.length && p.rests[p.rests.length - 1].end === last.start ? p.rests[p.rests.length - 1] : null;
      return {
        ...p, phase: "ready",
        climbs: p.climbs.slice(0, -1),
        rests: restBefore ? p.rests.slice(0, -1) : p.rests,
        lastRestStart: restBefore ? restBefore.start : null,
        draft: { ...p.draft, grade: last.grade },
      };
    });
  };

  const setDraft = (f, v) => setS(p => ({ ...p, draft: { ...p.draft, [f]: v } }));
  const setLabel = (label) => { setS(p => ({ ...p, setLabel: label })); setShowSetPicker(false); setCustomSet(""); };
  // Switch climbing type mid-session. Time from here on counts toward the new type.
  const switchType = (type) => {
    buzz(15);
    setS(p => {
      if (p.sessionType === type) return p;
      const kind = climbKind(type);
      const lastSameKind = [...p.climbs].reverse().find(c => climbKind(c.sessionType || p.sessionType) === kind);
      const grade = climbKind(p.sessionType) === kind ? p.draft.grade : (lastSameKind?.grade || lastGrade(kind) || "");
      const base = p.typeLog && p.typeLog.length ? p.typeLog : [{ type: p.sessionType, at: p.startedAt }];
      return { ...p, sessionType: type, typeLog: [...base, { type, at: Date.now() }], draft: { ...p.draft, grade, name: "", isProject: false, moves: "" } };
    });
  };
  const updateClimb = (i, patch) => setS(p => ({ ...p, climbs: p.climbs.map((c, j) => j === i ? { ...c, ...patch } : c) }));
  const pause = () => { buzz(30); setS(p => p.pausedAt ? p : { ...p, pausedAt: Date.now() }); };
  // Resuming shifts the running climb / rest clocks forward by the pause, so the
  // paused time counts toward nothing: not session time, climbing, rest or workload.
  const resume = () => {
    buzz(30);
    setS(p => {
      if (!p.pausedAt) return p;
      const t = Date.now(), d = t - p.pausedAt;
      return {
        ...p, pausedAt: null, pauses: [...(p.pauses || []), { start: p.pausedAt, end: t }],
        climbStart: p.phase === "climbing" && p.climbStart ? p.climbStart + d : p.climbStart,
        lastRestStart: p.lastRestStart ? p.lastRestStart + d : null,
      };
    });
  };
  // Move the session start (forgot to press start). Never after the first climb or now.
  const shiftSessionStart = (deltaMs) => {
    buzz(10);
    setS(p => {
      const firstClimb = p.climbs.length ? p.climbs[0].start : (p.phase !== "ready" && p.climbStart) || Date.now();
      const startedAt = Math.min(p.startedAt + deltaMs, firstClimb, Date.now());
      const typeLog = (p.typeLog && p.typeLog.length ? p.typeLog : [{ type: p.sessionType, at: p.startedAt }]).map((t, i) => i === 0 ? { ...t, at: startedAt } : t);
      return { ...p, startedAt, typeLog };
    });
  };
  const setSessionStartClock = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    if (isNaN(h) || isNaN(m)) return;
    const d = new Date(s.startedAt); d.setHours(h, m, 0, 0);
    if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
    shiftSessionStart(d.getTime() - s.startedAt);
  };
  // Move the current climb's start (forgot to press Start climb). Stays after the
  // previous climb ended and before now; the rest before it shrinks to match.
  const shiftClimbStart = (deltaMs) => {
    buzz(10);
    setS(p => {
      if (p.phase !== "climbing" || !p.climbStart) return p;
      const lastRest = p.rests.length && p.rests[p.rests.length - 1].end === p.climbStart ? p.rests[p.rests.length - 1] : null;
      const floor = lastRest ? lastRest.start : p.startedAt;
      const climbStart = Math.max(floor, Math.min(Date.now(), p.climbStart + deltaMs));
      const rests = lastRest ? [...p.rests.slice(0, -1), { ...lastRest, end: climbStart }] : p.rests;
      return { ...p, climbStart, rests };
    });
  };
  const deleteClimb = (i) => { setS(p => ({ ...p, climbs: p.climbs.filter((_, j) => j !== i) })); setEditIdx(null); };

  const endSession = () => {
    buzz(50);
    setConfirmEnd(false);
    setS(p0 => finishSession(p0, grades));
  };

  const discard = () => { writeActive(null); setS(null); setConfirmDiscard(false); onClose(); };

  const save = () => {
    const sum = summarizeLiveSession(s, grades);
    onSave(s, sum);
    writeActive(null);
    setS(null);
    onClose();
  };

  // ── derived live numbers ──
  const sum = s ? summarizeLiveSession(s, grades) : null;
  const clockNow = s?.pausedAt || now;
  const sessionSec = s ? activeSessionSec(s, now) : 0;
  const climbSec = s?.phase === "climbing" ? (clockNow - s.climbStart) / 1000 : 0;
  const restSec = s?.lastRestStart ? (clockNow - s.lastRestStart) / 1000 : 0;
  let sendStreak = 0;
  if (s) for (let i = s.climbs.length - 1; i >= 0 && s.climbs[i].sent; i--) sendStreak++;

  const lastSameType = useMemo(() => {
    if (!s) return null;
    const type = s.phase === "summary" ? (sum?.primaryType || s.sessionType) : s.sessionType;
    const same = (history || []).filter(h => h.sessionType === type && h.id !== s.id);
    return same.length ? same[same.length - 1] : null;
  }, [history, s?.sessionType, s?.id, s?.phase, sum?.primaryType]);

  // ── setup screen ──
  if (!s) return <SetupScreen onStart={start} onClose={onClose} />;

  // ── summary screen ──
  if (s.phase === "summary") {
    return (
      <>
      <SummaryScreen s={s} sum={sum} last={lastSameType} grades={grades}
        setRPE={v => setS(p => ({ ...p, sessionRPE: v }))} setJournal={v => setS(p => ({ ...p, journal: v }))} onEditClimb={setEditIdx}
        setTotal={sec => setS(p => ({ ...p, durationOverrideSec: sec }))}
        onAddBackRest={() => setS(p => ({ ...p, endedAt: p.trimmedEnd, trimmedEnd: null }))}
        onSave={save} onResume={() => setS(p => ({ ...p, phase: "ready", endedAt: null, trimmedEnd: null, durationOverrideSec: null, lastRestStart: p.climbs.length ? Date.now() : null }))}
        confirmDiscard={confirmDiscard} setConfirmDiscard={setConfirmDiscard} onDiscard={discard} />
      {editIdx !== null && s.climbs[editIdx] && <ClimbEditor climb={s.climbs[editIdx]} index={editIdx} grades={grades} fallbackType={s.sessionType} projectNames={projectNames}
        onChange={patch => updateClimb(editIdx, patch)} onDelete={() => deleteClimb(editIdx)} onClose={() => setEditIdx(null)} />}
      </>
    );
  }

  const phaseBg = s.phase === "climbing"
    ? "from-emerald-950 via-slate-950 to-slate-950"
    : "from-indigo-950 via-slate-950 to-slate-950";

  return (
    <div className={`fixed inset-0 z-[70] bg-gradient-to-b ${phaseBg} text-white flex flex-col select-none transition-colors duration-500`} style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <Burst show={burst} />

      {/* header */}
      <div className="flex items-center justify-between px-4 pt-3">
        <button onClick={onClose} className="p-2 -ml-2 text-slate-400 active:scale-95" aria-label="Minimise"><ChevronDown size={24} /></button>
        <button onClick={() => setTimeSheet("session")} className="text-center active:scale-95">
          <div className="text-[12px] uppercase tracking-[0.2em] text-slate-500">Session ✎</div>
          <div className="font-mono text-xl font-bold tabular-nums">{fmtClock(sessionSec)}</div>
        </button>
        <div className="flex items-center gap-2">
          <button onClick={pause} className="px-3 py-1.5 rounded-full bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold active:scale-95 flex items-center gap-1"><Pause size={12} fill="currentColor" /> Pause</button>
          <button onClick={() => setConfirmEnd(true)} className="px-3 py-1.5 rounded-full bg-red-500/15 border border-red-500/30 text-red-300 text-xs font-bold active:scale-95">End</button>
        </div>
      </div>

      {s.pausedAt && (
        <div className="fixed inset-0 z-[85] bg-slate-950/90 backdrop-blur flex flex-col items-center justify-center px-6 text-center">
          <div className="text-6xl">⏸</div>
          <div className="text-3xl font-black mt-3">Paused</div>
          <div className="text-sm text-slate-400 mt-2">Clocks are stopped. Paused time won't count toward your session, rest or workload.</div>
          <div className="font-mono text-slate-500 mt-4">Paused for {fmtClock((now - s.pausedAt) / 1000)}</div>
          <div className="font-mono text-slate-300 mt-1">Session so far {fmtClock(sessionSec)}</div>
          <button onClick={resume} className="mt-8 w-full max-w-sm py-6 rounded-3xl bg-gradient-to-r from-emerald-400 to-teal-400 text-slate-950 text-2xl font-black shadow-2xl shadow-emerald-500/30 active:scale-[0.97] flex items-center justify-center gap-3"><Play size={26} fill="currentColor" /> Resume</button>
          <button onClick={() => setConfirmEnd(true)} className="mt-3 text-sm text-red-300 font-semibold">End session</button>
        </div>
      )}

      {/* type + set label */}
      <div className="flex items-center justify-center gap-2 mt-2 px-4">
        <button onClick={() => setShowSetPicker(v => !v)} className="text-xs font-semibold text-sky-300 flex items-center gap-1 active:scale-95">
          {LIVE_SESSION_TYPES.find(t => t.type === s.sessionType)?.emoji} {LIVE_SESSION_TYPES.find(t => t.type === s.sessionType)?.short || s.sessionType}
          <span className="text-slate-600">·</span>
          {s.setLabel ? s.setLabel : "+ set type"} {showSetPicker ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>
      {showSetPicker && (
        <div className="px-4 mt-2">
          <div className="text-[12px] uppercase tracking-wider text-slate-500 mb-1">Climbing type</div>
          <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
            {LIVE_SESSION_TYPES.map(t => <Chip key={t.type} active={s.sessionType === t.type} onClick={() => switchType(t.type)}>{t.emoji} {t.short}</Chip>)}
          </div>
          <div className="text-[12px] uppercase tracking-wider text-slate-500 mb-1 mt-1">Set type</div>
          <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
            <Chip active={!s.setLabel} onClick={() => setLabel("")}>None</Chip>
            {SET_LABELS.map(l => <Chip key={l} active={s.setLabel === l} onClick={() => setLabel(l)}>{l}</Chip>)}
          </div>
          <div className="flex gap-2 mt-1">
            <input value={customSet} onChange={e => setCustomSet(e.target.value.slice(0, 24))} placeholder="Custom, e.g. 5x5 linkups"
              className="flex-1 bg-slate-900/80 border border-slate-700 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-sky-500" />
            <button disabled={!customSet.trim()} onClick={() => setLabel(customSet.trim())} className="px-4 rounded-xl bg-sky-500 text-slate-950 text-sm font-bold disabled:opacity-30">Set</button>
          </div>
        </div>
      )}

      {/* live stats strip (hidden while logging on short screens, to keep Sent/Fell big) */}
      {!(compact && s.phase === "logging") && <div className="grid grid-cols-5 gap-1.5 px-4 mt-3">
        {[
          { l: "Tries", v: s.climbs.length },
          { l: "Sends", v: sum.sends },
          { l: "Send %", v: s.climbs.length ? `${sum.sendRate}` : "–" },
          { l: "Moves", v: sum.totalMoves || "–" },
          { l: "Avg rest", v: sum.avgRestSec ? fmtClock(sum.avgRestSec) : "–" },
        ].map(x => (
          <div key={x.l} className="rounded-2xl bg-slate-900/60 border border-slate-800 py-2 text-center">
            <div className="font-mono text-base font-bold tabular-nums">{x.v}</div>
            <div className="text-[11px] uppercase tracking-wider text-slate-500">{x.l}</div>
          </div>
        ))}
      </div>}

      {/* centre: scrolls rather than overlapping if a screen is very short */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 flex flex-col">
      <div className="my-auto flex flex-col items-center py-2 w-full">
        {s.phase === "climbing" && (
          <>
            <Ring size={ringSize} progress={climbSec / 60} color="#34d399">
              <div className="text-xs uppercase tracking-[0.3em] text-emerald-300/80 mb-1">Climbing</div>
              <div className={`font-mono ${bigNum} font-black tabular-nums`}>{fmtClock(climbSec)}</div>
              {s.draft.grade && <div className="mt-2 px-3 py-1 rounded-full bg-emerald-400/15 text-emerald-200 text-sm font-bold">{s.draft.grade}</div>}
            </Ring>
            <button onClick={() => setTimeSheet("climb")} className="mt-3 text-xs text-emerald-300/80 font-semibold active:scale-95">Started late? Adjust climb time</button>
            <button onClick={doneClimb} className="mt-6 w-full max-w-sm py-5 rounded-3xl bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950 text-2xl font-black shadow-2xl shadow-orange-500/30 active:scale-[0.97] transition-transform flex items-center justify-center gap-3">
              <Square size={26} fill="currentColor" /> Done
            </button>
          </>
        )}

        {s.phase === "ready" && (
          <>
            <Ring size={ringSize} progress={s.lastRestStart ? restSec / 180 : 0} color="#818cf8">
              {s.lastRestStart ? <>
                <div className="text-xs uppercase tracking-[0.3em] text-indigo-300/80 mb-1">Resting</div>
                <div className={`font-mono ${bigNum} font-black tabular-nums`}>{fmtClock(restSec)}</div>
                {sendStreak >= 2 && <div className="mt-2 text-sm font-bold text-orange-300 flex items-center gap-1"><Flame size={16} /> {sendStreak} sends in a row</div>}
              </> : <>
                <div className="text-3xl mb-1">{LIVE_SESSION_TYPES.find(t => t.type === s.sessionType)?.emoji || "🧗"}</div>
                <div className="text-lg font-bold">Ready when you are</div>
                <div className="text-xs text-slate-400 mt-1">Rest clock starts after each climb</div>
              </>}
            </Ring>
            <GradePicker list={gradeList} value={s.draft.grade} onChange={g => setDraft("grade", g)} />
            <button onClick={startClimb} className="mt-4 w-full max-w-sm py-5 rounded-3xl bg-gradient-to-r from-emerald-400 to-teal-400 text-slate-950 text-2xl font-black shadow-2xl shadow-emerald-500/30 active:scale-[0.97] transition-transform flex items-center justify-center gap-3">
              <Play size={26} fill="currentColor" /> Start climb
            </button>
          </>
        )}

        {s.phase === "logging" && (
          <div className="w-full max-w-sm">
            <div className="text-center mb-4">
              <div className="text-xs uppercase tracking-[0.3em] text-slate-500">That climb · {fmtClock((s.climbEnd - s.climbStart) / 1000)}</div>
              <div className="text-sm text-indigo-300 mt-1 flex items-center justify-center gap-1"><Timer size={14} /> Resting {fmtClock(restSec)}</div>
            </div>
            {canRepeat(s)?.climbKey && (
              <button onClick={() => { buzz(10); setS(p => { const last = canRepeat(p); const same = !p.draft.same; return { ...p, draft: { ...p.draft, same, ...(same ? { grade: last.grade, name: last.name || "", isProject: !!last.isProject } : {}) } }; }); }}
                aria-pressed={!!s.draft.same}
                className={`mx-auto block px-4 py-2.5 rounded-full text-sm font-bold border active:scale-95 ${s.draft.same ? "bg-sky-400 text-slate-950 border-sky-400" : "bg-slate-800/80 text-slate-300 border-slate-700"}`}>
                {s.draft.same ? "✓ Same climb as last try" : "↻ Same climb as last try?"}
              </button>
            )}
            <GradePicker list={gradeList} value={s.draft.grade} onChange={g => setDraft("grade", g)} />
            <div className="mt-4">
              <div className="text-[12px] uppercase tracking-wider text-slate-500 mb-1.5 text-center">RPE (optional)</div>
              <div className="grid grid-cols-10 gap-1">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
                  <button key={n} onClick={() => { buzz(10); setDraft("rpe", s.draft.rpe === String(n) ? "" : String(n)); }}
                    className={`py-2.5 rounded-lg text-sm font-bold active:scale-95 ${s.draft.rpe === String(n) ? (n >= 8 ? "bg-red-400 text-slate-950" : n >= 5 ? "bg-amber-300 text-slate-950" : "bg-emerald-300 text-slate-950") : "bg-slate-800/80 text-slate-400"}`}>{n}</button>
                ))}
              </div>
            </div>
            <MovesPicker label="Moves (optional)" value={s.draft.moves} onChange={v => setDraft("moves", v)} />
            <div className="text-center text-[12px] text-slate-500 mt-1">Session moves: {(sum.totalMoves || 0) + (Number(s.draft.moves) || 0)}</div>
            <NameRow draft={s.draft} setDraft={setDraft} open={showName || !!s.draft.name || ["Projecting", "Limit"].includes(s.setLabel)} onOpen={() => setShowName(true)} projectNames={projectNames} />
            <div className="grid grid-cols-2 gap-3 mt-5">
              <button onClick={() => commitClimb(false)} className="py-6 rounded-3xl bg-slate-800 border border-slate-700 text-xl font-black active:scale-[0.97]">Fell 🫠</button>
              <button onClick={() => commitClimb(true)} className="py-6 rounded-3xl bg-gradient-to-r from-emerald-400 to-lime-300 text-slate-950 text-xl font-black shadow-xl shadow-emerald-500/30 active:scale-[0.97] flex items-center justify-center gap-2"><Check size={24} strokeWidth={3} /> Sent</button>
            </div>
          </div>
        )}
      </div>

      </div>

      {/* climb ticker */}
      {!(compact && s.phase === "logging") && <div className="px-4 pb-4">
        <div className="flex items-center justify-between mb-1.5">
          <div className="text-[12px] uppercase tracking-wider text-slate-500">This session</div>
          {s.climbs.length > 0 && s.phase === "ready" && <button onClick={undoLast} className="text-[12px] text-slate-400 flex items-center gap-1 active:scale-95"><RotateCcw size={12} /> Undo last</button>}
        </div>
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar min-h-[32px]">
          {s.climbs.length === 0 && <span className="text-xs text-slate-600">Your climbs will stack up here</span>}
          {s.climbs.map((c, i) => (
            <button key={i} onClick={() => setEditIdx(i)} className={`shrink-0 px-2.5 py-1 rounded-lg text-xs font-bold font-mono active:scale-95 ${c.sent ? "bg-emerald-400/20 text-emerald-200 border border-emerald-400/30" : "bg-slate-800 text-slate-400 border border-slate-700"}`}>
              {c.isProject ? "★ " : ""}{c.grade || "?"}{c.sent ? " ✓" : ""}
            </button>
          ))}
        </div>
        {s.climbs.length > 0 && <div className="text-[12px] text-slate-600 mt-1">Tap a climb to edit it</div>}
      </div>}

      {editIdx !== null && s.climbs[editIdx] && <ClimbEditor climb={s.climbs[editIdx]} index={editIdx} grades={grades} fallbackType={s.sessionType} projectNames={projectNames}
        onChange={patch => updateClimb(editIdx, patch)} onDelete={() => deleteClimb(editIdx)} onClose={() => setEditIdx(null)} />}

      {timeSheet && (
        <div className="fixed inset-0 z-[96] bg-slate-950/80 backdrop-blur flex items-end sm:items-center justify-center" onClick={() => setTimeSheet(null)}>
          <div className="w-full max-w-sm rounded-t-3xl sm:rounded-3xl bg-slate-900 border border-slate-700 p-5" style={{ paddingBottom: "calc(1.25rem + env(safe-area-inset-bottom))" }} onClick={e => e.stopPropagation()}>
            {timeSheet === "session" ? <>
              <div className="text-lg font-bold">Forgot to start on time?</div>
              <div className="text-sm text-slate-400 mt-1">Move the session start back to when you started. A guess is fine.</div>
              <div className="flex items-center justify-between mt-4">
                <span className="text-sm text-slate-400">Started at</span>
                <input type="time" value={new Date(s.startedAt).toTimeString().slice(0, 5)} onChange={e => setSessionStartClock(e.target.value)}
                  className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 font-mono text-lg text-white focus:outline-none" />
              </div>
              <div className="grid grid-cols-4 gap-2 mt-3">
                {[[-15, "−15m"], [-5, "−5m"], [-1, "−1m"], [1, "+1m"]].map(([m, l]) => (
                  <button key={l} onClick={() => shiftSessionStart(m * 60000)} className="py-3 rounded-xl bg-slate-800 font-bold active:scale-95">{l}</button>
                ))}
              </div>
              <div className="text-center font-mono text-2xl font-black mt-4">{fmtClock(sessionSec)}</div>
              <div className="text-center text-[12px] text-slate-500">session time so far</div>
            </> : <>
              <div className="text-lg font-bold">Started the climb late?</div>
              <div className="text-sm text-slate-400 mt-1">Add the time you were already climbing. It comes out of the rest before it.</div>
              <div className="grid grid-cols-4 gap-2 mt-4">
                {[[-10, "−10s"], [10, "+10s"], [30, "+30s"], [60, "+1m"]].map(([sec, l]) => (
                  <button key={l} onClick={() => shiftClimbStart(-sec * 1000)} className="py-3 rounded-xl bg-slate-800 font-bold active:scale-95">{l}</button>
                ))}
              </div>
              <div className="text-center font-mono text-3xl font-black mt-4 text-emerald-300">{fmtClock(climbSec)}</div>
              <div className="text-center text-[12px] text-slate-500">on the wall</div>
            </>}
            <button onClick={() => setTimeSheet(null)} className="w-full mt-5 py-3.5 rounded-2xl bg-sky-400 text-slate-950 font-bold">Done</button>
          </div>
        </div>
      )}

      {confirmEnd && (
        <div className="fixed inset-0 z-[96] bg-slate-950/80 backdrop-blur flex items-end sm:items-center justify-center p-4" onClick={() => setConfirmEnd(false)}>
          <div className="w-full max-w-sm rounded-3xl bg-slate-900 border border-slate-700 p-5" onClick={e => e.stopPropagation()}>
            <div className="text-lg font-bold mb-1">Wrap up the session?</div>
            <div className="text-sm text-slate-400 mb-4">{s.climbs.length} tries in {fmtClock(sessionSec)}. You'll see your summary and rate the session next.</div>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setConfirmEnd(false)} className="py-3 rounded-2xl bg-slate-800 font-semibold">Keep going</button>
              <button onClick={endSession} className="py-3 rounded-2xl bg-sky-400 text-slate-950 font-bold">End session</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function NameRow({ draft, setDraft, open, onOpen, projectNames }) {
  if (!open) return (
    <div className="text-center mt-3">
      <button onClick={onOpen} className="text-xs text-sky-300 font-semibold active:scale-95">+ Name this climb / project</button>
    </div>
  );
  return (
    <div className="mt-3">
    {projectNames.length > 0 && (
      <select value="" onChange={e => { if (!e.target.value) return; setDraft("name", e.target.value); setDraft("isProject", true); }}
        className="w-full mb-2 bg-violet-500/10 border border-violet-400/30 text-violet-200 rounded-xl px-3 py-2.5 text-sm font-semibold focus:outline-none appearance-none">
        <option value="">★ Pick from your projects ▾</option>
        {projectNames.map(n => <option key={n} value={n}>{n}</option>)}
      </select>
    )}
    <div className="flex gap-2 items-center">
      <input list="summit-project-names" value={draft.name || ""} onChange={e => setDraft("name", e.target.value.slice(0, 40))} placeholder="Climb name (e.g. The Crimp Prow)"
        className="flex-1 min-w-0 bg-slate-900/80 border border-slate-700 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-sky-500" />
      <datalist id="summit-project-names">{projectNames.map(n => <option key={n} value={n} />)}</datalist>
      <button onClick={() => setDraft("isProject", !draft.isProject)} className={`shrink-0 px-3 py-2.5 rounded-xl text-xs font-bold border active:scale-95 ${draft.isProject ? "bg-violet-400/20 text-violet-200 border-violet-400/40" : "bg-slate-800 text-slate-400 border-slate-700"}`}>
        {draft.isProject ? "★ Project" : "☆ Project"}
      </button>
    </div>
    </div>
  );
}

// Moves: drag the slider, tap −/+, or type a number.
function MovesPicker({ label, value, onChange }) {
  const n = Number(value) || 0;
  const max = n <= 100 ? 100 : Math.ceil(n / 50) * 50;
  return (
    <div className="mt-4">
      <div className="flex items-center gap-3">
        <span className="text-[12px] uppercase tracking-wider text-slate-500 flex-1">{label}</span>
        <button onClick={() => { buzz(8); onChange(String(Math.max(0, n - 1))); }} className="w-10 h-10 rounded-full bg-slate-800 text-xl font-bold active:scale-95">−</button>
        <input value={value || ""} inputMode="numeric" onChange={e => onChange(e.target.value.replace(/\D/g, "").slice(0, 3))} placeholder="–"
          className="w-14 text-center bg-transparent font-mono text-2xl font-bold focus:outline-none border-b border-slate-700" />
        <button onClick={() => { buzz(8); onChange(String(n + 1)); }} className="w-10 h-10 rounded-full bg-slate-800 text-xl font-bold active:scale-95">+</button>
      </div>
      <input type="range" min="0" max={max} step="1" value={n} onChange={e => onChange(e.target.value === "0" ? "" : e.target.value)}
        className="summit-range w-full mt-3" aria-label={label} />
      <div className="flex justify-between text-[11px] text-slate-600 font-mono -mt-0.5"><span>0</span><span>{max / 2}</span><span>{max}</span></div>
    </div>
  );
}

// Edit any logged climb, during the session or on the summary.
function ClimbEditor({ climb, index, grades, fallbackType, projectNames, onChange, onDelete, onClose }) {
  const type = climb.sessionType || fallbackType;
  const list = climbKind(type) === "boulder" ? grades.boulder : grades.sport;
  const [confirmDel, setConfirmDel] = useState(false);
  return (
    <div className="fixed inset-0 z-[95] bg-slate-950/80 backdrop-blur flex items-end sm:items-center justify-center" onClick={onClose}>
      <div className="w-full max-w-md rounded-t-3xl sm:rounded-3xl bg-slate-900 border border-slate-700 p-5 max-h-[90vh] overflow-y-auto" style={{ paddingBottom: "calc(1.25rem + env(safe-area-inset-bottom))" }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-2">
          <div className="font-bold">Climb {index + 1} <span className="text-xs text-slate-500 font-normal">· {fmtClock((climb.end - climb.start) / 1000)} · {LIVE_SESSION_TYPES.find(t => t.type === type)?.short || type}</span></div>
          <button onClick={onClose} className="p-1 text-slate-400"><X size={20} /></button>
        </div>
        <div className="text-[12px] uppercase tracking-wider text-slate-500 mt-2 mb-1">Climbing type</div>
        <div className="flex gap-2 overflow-x-auto no-scrollbar pb-1">
          {LIVE_SESSION_TYPES.map(t => <Chip key={t.type} active={type === t.type} onClick={() => onChange({ sessionType: t.type })}>{t.short}</Chip>)}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <span className="text-[12px] uppercase tracking-wider text-slate-500 flex-1">Time on wall</span>
          <button onClick={() => onChange({ end: Math.max(climb.start + 1000, climb.end - 10000) })} className="px-3 h-10 rounded-full bg-slate-800 text-sm font-bold">−10s</button>
          <span className="w-16 text-center font-mono text-lg font-bold">{fmtClock((climb.end - climb.start) / 1000)}</span>
          <button onClick={() => onChange({ end: climb.end + 10000 })} className="px-3 h-10 rounded-full bg-slate-800 text-sm font-bold">+10s</button>
        </div>
        <GradePicker list={list} value={climb.grade} onChange={g => onChange({ grade: g })} />
        <div className="grid grid-cols-2 gap-2 mt-4">
          <button onClick={() => onChange({ sent: false })} className={`py-3 rounded-2xl font-bold ${!climb.sent ? "bg-slate-600 text-white" : "bg-slate-800 text-slate-500"}`}>Fell</button>
          <button onClick={() => onChange({ sent: true })} className={`py-3 rounded-2xl font-bold ${climb.sent ? "bg-emerald-400 text-slate-950" : "bg-slate-800 text-slate-500"}`}>Sent ✓</button>
        </div>
        <div className="text-[12px] uppercase tracking-wider text-slate-500 mt-4 mb-1.5">RPE</div>
        <div className="grid grid-cols-10 gap-1">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
            <button key={n} onClick={() => onChange({ rpe: climb.rpe === String(n) ? "" : String(n) })}
              className={`py-2.5 rounded-lg text-sm font-bold ${climb.rpe === String(n) ? (n >= 8 ? "bg-red-400 text-slate-950" : n >= 5 ? "bg-amber-300 text-slate-950" : "bg-emerald-300 text-slate-950") : "bg-slate-800 text-slate-400"}`}>{n}</button>
          ))}
        </div>
        <MovesPicker label="Moves" value={climb.moves || ""} onChange={v => onChange({ moves: v })} />
        <NameRow draft={climb} setDraft={(f, v) => onChange({ [f]: v })} open projectNames={projectNames} />
        <button onClick={onClose} className="w-full mt-5 py-3.5 rounded-2xl bg-sky-400 text-slate-950 font-bold">Done</button>
        {!confirmDel
          ? <button onClick={() => setConfirmDel(true)} className="w-full mt-2 py-2.5 text-sm text-red-300">Delete this climb</button>
          : <div className="grid grid-cols-2 gap-2 mt-2">
              <button onClick={() => setConfirmDel(false)} className="py-2.5 rounded-xl bg-slate-800 text-sm font-semibold">Keep</button>
              <button onClick={onDelete} className="py-2.5 rounded-xl bg-red-500 text-white text-sm font-bold">Delete</button>
            </div>}
      </div>
    </div>
  );
}

function GradePicker({ list, value, onChange }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current?.querySelector('[data-active="true"]');
    if (el) el.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [value]);
  return (
    <div className="w-full max-w-sm mt-4">
      <div className="text-[12px] uppercase tracking-wider text-slate-500 mb-1 text-center">Grade</div>
      <div ref={ref} className="flex gap-2 overflow-x-auto no-scrollbar px-1 py-1">
        {list.map(g => (
          <button key={g} data-active={value === g} onClick={() => { buzz(10); onChange(g); }}
            className={`shrink-0 min-w-[52px] px-3 py-2.5 rounded-xl font-mono text-sm font-bold transition-all active:scale-95 ${value === g ? "bg-sky-400 text-slate-950 scale-110 shadow-lg shadow-sky-500/40" : "bg-slate-800/80 text-slate-400"}`}>{g}</button>
        ))}
      </div>
    </div>
  );
}

function SetupScreen({ onStart, onClose }) {
  const [type, setType] = useState(LIVE_SESSION_TYPES[0].type);
  const [label, setLabel] = useState("");
  const [custom, setCustom] = useState("");
  return (
    <div className="fixed inset-0 z-[70] bg-gradient-to-b from-sky-950 via-slate-950 to-slate-950 text-white flex flex-col overflow-y-auto" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <div className="flex items-center justify-between px-4 pt-3">
        <button onClick={onClose} className="p-2 -ml-2 text-slate-400 active:scale-95" aria-label="Close"><X size={24} /></button>
        <div className="text-xs uppercase tracking-[0.25em] text-slate-500">Live session</div>
        <div className="w-8" />
      </div>
      <div className="px-5 mt-6">
        <div className="text-3xl font-black leading-tight">What are we<br />climbing today?</div>
        <div className="grid grid-cols-2 gap-3 mt-6">
          {LIVE_SESSION_TYPES.map(t => (
            <button key={t.type} onClick={() => { buzz(10); setType(t.type); }}
              className={`rounded-3xl p-4 text-left border transition-all active:scale-[0.97] ${type === t.type ? "bg-sky-400/15 border-sky-400 shadow-lg shadow-sky-500/20" : "bg-slate-900/70 border-slate-800"}`}>
              <div className="text-3xl">{t.emoji}</div>
              <div className="mt-2 text-sm font-bold">{t.short}</div>
            </button>
          ))}
        </div>
        <div className="mt-6 text-[12px] uppercase tracking-wider text-slate-500 mb-2">Set type (optional, change any time)</div>
        <div className="flex flex-wrap gap-2">
          {SET_LABELS.map(l => <Chip key={l} active={label === l} onClick={() => setLabel(label === l ? "" : l)}>{l}</Chip>)}
        </div>
        <input value={custom} onChange={e => { setCustom(e.target.value.slice(0, 24)); setLabel(e.target.value.trim()); }} placeholder="Or type your own (e.g. 5x5 linkups)"
          className="w-full mt-3 bg-slate-900/80 border border-slate-700 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-sky-500" />
      </div>
      <div className="mt-auto px-5 pb-6 pt-8">
        <button onClick={() => onStart(type, label)} className="w-full py-6 rounded-3xl bg-gradient-to-r from-sky-400 to-emerald-400 text-slate-950 text-2xl font-black shadow-2xl shadow-sky-500/30 active:scale-[0.97] flex items-center justify-center gap-3">
          <Zap size={26} fill="currentColor" /> Let's go
        </button>
        <div className="text-center text-[12px] text-slate-500 mt-3">The screen stays on while the session runs. Timers keep counting if you lock your phone.</div>
      </div>
    </div>
  );
}

function Delta({ cur, prev, fmt = v => v, betterUp = true, unit = "" }) {
  if (prev === null || prev === undefined || cur === null || cur === undefined) return null;
  const d = cur - prev;
  if (Math.abs(d) < 0.001) return <span className="text-[12px] text-slate-500">same as last</span>;
  const good = betterUp ? d > 0 : d < 0;
  return <span className={`text-[12px] font-semibold ${good ? "text-emerald-400" : "text-amber-400"}`}>{d > 0 ? "▲" : "▼"} {fmt(Math.abs(d))}{unit} vs last</span>;
}

// Edit a finished session's total time, in minutes.
function TotalTimeEdit({ totalSec, onChange }) {
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState("");
  if (!open) return <button onClick={() => { setVal(String(Math.round(totalSec / 60))); setOpen(true); }} className="text-[12px] text-sky-400 font-semibold">Edit time</button>;
  const commit = () => { const m = parseFloat(val); if (m > 0) onChange(Math.round(m * 60)); setOpen(false); };
  return (
    <span className="inline-flex items-center gap-1">
      <input autoFocus value={val} inputMode="decimal" onChange={e => setVal(e.target.value.replace(/[^\d.]/g, "").slice(0, 5))} onKeyDown={e => e.key === "Enter" && commit()}
        className="w-16 bg-slate-800 border border-slate-600 rounded-lg px-2 py-1 font-mono text-sm text-right focus:outline-none" />
      <span className="text-xs text-slate-400">min</span>
      <button onClick={commit} className="px-2 py-1 rounded-lg bg-sky-400 text-slate-950 text-xs font-bold">OK</button>
    </span>
  );
}

function SummaryScreen({ s, sum, last, grades, setRPE, setJournal, setTotal, onAddBackRest, onEditClimb, onSave, onResume, confirmDiscard, setConfirmDiscard, onDiscard }) {
  const rpe = Number(s.sessionRPE) || 0;
  const load = rpe ? sum.totalMin * rpe : null;
  const lastSum = last?.summary || null;
  const list = (sum.primaryType || s.sessionType).includes("Bouldering") ? grades.boulder : grades.sport;
  const typeEntries = Object.entries(sum.typeMin || {});
  const lastHardestIdx = lastSum?.hardestSend ? list.indexOf(lastSum.hardestSend) : -1;

  const highlights = [];
  if (!last) highlights.push("First session of this type. Next time you'll see how it compares.");
  else {
    if (sum.hardestIdx > lastHardestIdx && sum.hardestSend) highlights.push(`Hardest send went up: ${sum.hardestSend}${lastSum?.hardestSend ? ` (was ${lastSum.hardestSend})` : ""}.`);
    if (sum.climbs > (lastSum?.climbs || 0)) highlights.push(`${sum.climbs - (lastSum?.climbs || 0)} more tries than last time.`);
    if (sum.sendRate > (lastSum?.sendRate || 0)) highlights.push(`Send rate up to ${sum.sendRate}%.`);
    if (lastSum?.avgRestSec && sum.avgRestSec && Math.abs(sum.avgRestSec - lastSum.avgRestSec) >= 30) highlights.push(`Rests averaged ${fmtClock(sum.avgRestSec)}, ${sum.avgRestSec > lastSum.avgRestSec ? "longer" : "shorter"} than last time (${fmtClock(lastSum.avgRestSec)}).`);
  }

  const rows = [
    { l: "Total time", v: fmtClock(sum.totalSec), cur: sum.totalSec / 60, prev: lastSum ? lastSum.totalSec / 60 : null, fmt: v => `${Math.round(v)}`, unit: " min" },
    { l: "Time climbing", v: fmtClock(sum.climbSec), cur: sum.climbSec / 60, prev: lastSum ? lastSum.climbSec / 60 : null, fmt: v => `${Math.round(v)}`, unit: " min" },
    { l: "Tries", v: sum.climbs, cur: sum.climbs, prev: lastSum?.climbs },
    { l: "Sends", v: `${sum.sends} (${sum.sendRate}%)`, cur: sum.sendRate, prev: lastSum?.sendRate, unit: "%" },
    { l: "Avg rest", v: sum.avgRestSec ? fmtClock(sum.avgRestSec) : "–", cur: sum.avgRestSec || null, prev: lastSum?.avgRestSec || null, fmt: v => fmtClock(v), betterUp: null },
    { l: "Hardest send", v: sum.hardestSend || "–" },
    ...(sum.totalMoves ? [{ l: "Total moves", v: sum.totalMoves, cur: sum.totalMoves, prev: lastSum?.totalMoves }] : []),
    ...(sum.avgRpe ? [{ l: "Avg climb RPE", v: sum.avgRpe }] : []),
  ];

  return (
    <div className="fixed inset-0 z-[70] bg-gradient-to-b from-violet-950 via-slate-950 to-slate-950 text-white overflow-y-auto" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <div className="max-w-md mx-auto px-5 pb-10">
        <div className="pt-6 text-center">
          <div className="text-5xl">🏁</div>
          <div className="text-3xl font-black mt-2">Session done!</div>
          <div className="text-sm text-slate-400 mt-1">{typeEntries.map(([t]) => LIVE_SESSION_TYPES.find(x => x.type === t)?.short || t).join(" + ")}{s.setLabel ? ` · ${s.setLabel}` : ""}</div>
        </div>

        {s.trimmedEnd && (
          <div className="mt-5 rounded-2xl bg-slate-900/70 border border-slate-800 px-4 py-3 text-sm text-slate-300 flex items-center justify-between gap-3">
            <span>Rest after your last climb ({fmtClock((s.trimmedEnd - s.endedAt) / 1000)}) isn't counted.</span>
            <button onClick={onAddBackRest} className="shrink-0 text-sky-300 font-semibold text-xs">Add it back</button>
          </div>
        )}
        {highlights.length > 0 && (
          <div className="mt-5 rounded-3xl bg-gradient-to-br from-emerald-500/15 to-sky-500/10 border border-emerald-400/20 p-4 space-y-1.5">
            {highlights.map((h, i) => <div key={i} className="text-sm text-emerald-100 flex gap-2"><span>✨</span><span>{h}</span></div>)}
          </div>
        )}

        <div className="mt-4 rounded-3xl bg-slate-900/70 border border-slate-800 divide-y divide-slate-800">
          {rows.map(r => (
            <div key={r.l} className="flex items-center justify-between px-4 py-3">
              <span className="text-sm text-slate-400">{r.l}</span>
              <span className="text-right">
                <span className="font-mono font-bold">{r.v}</span>
                {r.l === "Total time" && <div><TotalTimeEdit totalSec={sum.totalSec} onChange={setTotal} /></div>}
                {r.prev !== undefined && r.betterUp !== null && <div><Delta cur={r.cur} prev={r.prev} fmt={r.fmt} unit={r.unit} /></div>}
                {r.betterUp === null && r.prev ? <div className="text-[12px] text-slate-500">last: {fmtClock(r.prev)}</div> : null}
              </span>
            </div>
          ))}
        </div>

        <div className="mt-4 rounded-3xl bg-slate-900/70 border border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2">
            <div className="font-bold">Your climbs</div>
            <div className="text-[12px] text-slate-500">Tap to edit</div>
          </div>
          {s.climbs.length === 0 && <div className="text-sm text-slate-500">No climbs logged.</div>}
          <div className="flex flex-wrap gap-1.5">
            {s.climbs.map((c, i) => (
              <button key={i} onClick={() => onEditClimb(i)} className={`px-2.5 py-1.5 rounded-lg text-xs font-bold active:scale-95 ${c.sent ? "bg-emerald-400/20 text-emerald-200 border border-emerald-400/30" : "bg-slate-800 text-slate-400 border border-slate-700"}`}>
                <span className="font-mono">{c.isProject ? "★ " : ""}{c.grade || "?"}{c.sent ? " ✓" : ""}</span>
                {(c.name || c.moves || c.rpe) && <span className="font-normal opacity-80"> · {[c.name, c.moves && `${c.moves}mv`, c.rpe && `RPE ${c.rpe}`].filter(Boolean).join(" · ")}</span>}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4 rounded-3xl bg-slate-900/70 border border-slate-800 p-4">
          <div className="font-bold">How hard was the whole session?</div>
          <div className="text-xs text-slate-400 mt-0.5 mb-3">
            {sum.avgRpe ? `Prefilled from your climbs (avg ${sum.avgRpe}). ` : ""}Rate the session as a whole. It's most accurate about 30 min after you finish, and you can change it later on Today.
          </div>
          <div className="grid grid-cols-10 gap-1">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
              <button key={n} onClick={() => { buzz(10); setRPE(String(n)); }}
                className={`py-3 rounded-lg text-sm font-bold active:scale-95 ${rpe === n ? (n >= 8 ? "bg-red-400 text-slate-950" : n >= 5 ? "bg-amber-300 text-slate-950" : "bg-emerald-300 text-slate-950") : "bg-slate-800 text-slate-400"}`}>{n}</button>
            ))}
          </div>
          <div className="mt-3 text-sm text-center text-slate-300">
            {load ? <>
              Load: <span className="font-mono font-bold text-sky-300">{sum.totalMin} min × {rpe} = {Math.round(load * 10) / 10}</span>
              {typeEntries.length > 1 && <div className="text-[12px] text-slate-500 mt-1">Split by type: {typeEntries.map(([t, m]) => `${LIVE_SESSION_TYPES.find(x => x.type === t)?.short || t} ${m} min`).join(", ")}</div>}
            </> : <span className="text-slate-500">Optional. Without a rating, the session time is saved but no workload is added. You can rate it later on Today or in Saved sessions.</span>}
          </div>
        </div>

        <label className="block mt-4 rounded-3xl bg-slate-900 border border-slate-800 p-4">
          <span className="font-bold">How did it go?</span>
          <textarea value={s.journal || ""} onChange={e => setJournal(e.target.value)} rows={3} maxLength={2000} placeholder="What felt hard, anything that hurt, sleep, food, what you were working on..."
            className="mt-2 w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-base text-slate-100 placeholder-slate-600 focus:outline-none focus:border-sky-500" />
          <span className="text-[12px] text-slate-500">Optional. Your coaches and Summit's admin can read this.</span>
        </label>

        <button onClick={onSave} className="w-full mt-5 py-5 rounded-3xl bg-gradient-to-r from-sky-400 to-emerald-400 text-slate-950 text-xl font-black shadow-2xl shadow-sky-500/30 active:scale-[0.97]">
          Save session
        </button>
        <div className="grid grid-cols-2 gap-2 mt-3">
          <button onClick={onResume} className="py-3 rounded-2xl bg-slate-800 text-sm font-semibold">Back to session</button>
          <button onClick={() => setConfirmDiscard(true)} className="py-3 rounded-2xl bg-slate-900 border border-red-500/30 text-red-300 text-sm font-semibold">Discard</button>
        </div>
        {confirmDiscard && (
          <div className="mt-3 rounded-2xl bg-red-500/10 border border-red-500/30 p-3 text-sm">
            <div className="text-red-200 mb-2">Discard this session? Nothing from it will be saved.</div>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setConfirmDiscard(false)} className="py-2 rounded-xl bg-slate-800 font-semibold">Keep it</button>
              <button onClick={onDiscard} className="py-2 rounded-xl bg-red-500 text-white font-bold">Discard</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Climb tab launcher ──
export function LiveSessionLauncher({ onOpen }) {
  const [active, setActive] = useState(() => readActiveLiveSession());
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => { setActive(readActiveLiveSession()); setNow(Date.now()); }, 1000);
    return () => clearInterval(t);
  }, []);
  if (active) {
    const running = active.phase !== "summary";
    return (
      <button onClick={onOpen} className="w-full rounded-2xl p-4 bg-gradient-to-r from-emerald-500/25 to-sky-500/20 border border-emerald-400/40 flex items-center justify-between active:scale-[0.99]">
        <div className="text-left">
          <div className="text-[12px] uppercase tracking-wider text-emerald-300 flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />{!running ? "Session ready to save" : active.pausedAt ? "Session paused" : "Session running"}</div>
          <div className="text-sm font-bold mt-0.5">{(active.climbs || []).length} tries · tap to {running ? "resume" : "finish"}</div>
        </div>
        <div className="font-mono text-2xl font-black tabular-nums">{fmtClock(activeSessionSec(active, now))}</div>
      </button>
    );
  }
  return (
    <button onClick={onOpen} className="w-full rounded-2xl p-4 bg-gradient-to-r from-sky-500 to-emerald-500 text-slate-950 flex items-center justify-between shadow-lg shadow-sky-500/20 active:scale-[0.99]">
      <div className="text-left">
        <div className="text-lg font-black">Start live session</div>
        <div className="text-xs font-semibold opacity-80">Timers, quick logging, auto workload</div>
      </div>
      <div className="w-12 h-12 rounded-full bg-slate-950/15 flex items-center justify-center"><Play size={22} fill="currentColor" /></div>
    </button>
  );
}

// ── Saved sessions (Climb tab) ──
export function SavedLiveSessions({ climbData, grades, projectNames, onUpdate, onDelete }) {
  const sessions = useMemo(() => allLiveSessions(climbData).reverse(), [climbData]);
  const [showAll, setShowAll] = useState(false);
  const [openId, setOpenId] = useState(null);
  if (!sessions.length) return null;
  const shown = showAll ? sessions : sessions.slice(0, 3);
  const open = sessions.find(x => x.id === openId);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-1">
        <div className="text-[12px] text-slate-500 uppercase tracking-wider">Saved sessions</div>
        {sessions.length > 3 && <button onClick={() => setShowAll(v => !v)} className="text-[12px] text-sky-400">{showAll ? "Show less" : `All ${sessions.length}`}</button>}
      </div>
      {shown.map(ls => {
        const sm = ls.summary || {};
        return (
          <button key={ls.id} onClick={() => setOpenId(ls.id)} className="w-full text-left rounded-xl bg-slate-800/40 border border-slate-700/40 px-3 py-2.5 flex items-center justify-between active:scale-[0.99]">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-200 truncate">
                {new Date(ls.startedAt).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} · {LIVE_SESSION_TYPES.find(t => t.type === ls.sessionType)?.short || ls.sessionType}
              </div>
              <div className="text-[12px] text-slate-500">{sm.climbs || 0} tries · {sm.sends || 0} sent · {fmtClock(sm.totalSec)}{ls.sessionRPE ? ` · RPE ${ls.sessionRPE}` : ""}{sm.totalMoves ? ` · ${sm.totalMoves} moves` : ""}</div>
            </div>
            <span className="text-[12px] text-sky-400 shrink-0 ml-2">Edit</span>
          </button>
        );
      })}
      {open && <SavedSessionEditor ls={open} grades={grades} projectNames={projectNames}
        onClose={() => setOpenId(null)}
        onSave={(next, edited) => { onUpdate(open, next, edited); setOpenId(null); }}
        onDelete={() => { onDelete(open); setOpenId(null); }} />}
    </div>
  );
}

function SavedSessionEditor({ ls, grades, projectNames, onClose, onSave, onDelete }) {
  // Each climb remembers its original position so edits can be matched to the
  // copies already in the climb log.
  const [climbs, setClimbs] = useState(() => (ls.climbs || []).map((c, i) => ({ ...c, _orig: i })));
  const [rpe, setRpe] = useState(ls.sessionRPE || "");
  const [override, setOverride] = useState(ls.durationOverrideSec || null);
  const [editIdx, setEditIdx] = useState(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const draft = { ...ls, climbs, sessionRPE: rpe, durationOverrideSec: override };
  const sum = summarizeLiveSession(draft, grades);
  const save = () => {
    const clean = climbs.map(({ _orig, ...c }) => c);
    const next = { ...ls, climbs: clean, sessionRPE: rpe, durationOverrideSec: override, summary: summarizeLiveSession({ ...ls, climbs: clean, durationOverrideSec: override }, grades) };
    onSave(next, climbs);
  };
  return (
    <div className="fixed inset-0 z-[70] bg-slate-950 text-white overflow-y-auto" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <div className="max-w-md mx-auto px-5 pb-10">
        <div className="flex items-center justify-between pt-3">
          <button onClick={onClose} className="p-2 -ml-2 text-slate-400"><X size={24} /></button>
          <div className="text-xs uppercase tracking-[0.2em] text-slate-500">Edit session</div>
          <div className="w-8" />
        </div>
        <div className="mt-2 text-xl font-black">{new Date(ls.startedAt).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}</div>
        <div className="text-sm text-slate-400 flex items-center gap-2 flex-wrap">{Object.keys(sum.typeMin || {}).map(t => LIVE_SESSION_TYPES.find(x => x.type === t)?.short || t).join(" + ")} · {fmtClock(sum.totalSec)} <TotalTimeEdit totalSec={sum.totalSec} onChange={setOverride} /></div>
        <div className="grid grid-cols-4 gap-2 mt-4">
          {[{ l: "Tries", v: sum.climbs }, { l: "Sends", v: sum.sends }, { l: "Moves", v: sum.totalMoves || "–" }, { l: "Avg rest", v: sum.avgRestSec ? fmtClock(sum.avgRestSec) : "–" }].map(x => (
            <div key={x.l} className="rounded-2xl bg-slate-900 border border-slate-800 py-2 text-center">
              <div className="font-mono font-bold">{x.v}</div><div className="text-[11px] uppercase text-slate-500">{x.l}</div>
            </div>
          ))}
        </div>
        <div className="mt-4 rounded-3xl bg-slate-900 border border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><div className="font-bold">Climbs</div><div className="text-[12px] text-slate-500">Tap to edit</div></div>
          {climbs.length === 0 && <div className="text-sm text-slate-500">No climbs.</div>}
          <div className="flex flex-wrap gap-1.5">
            {climbs.map((c, i) => (
              <button key={i} onClick={() => setEditIdx(i)} className={`px-2.5 py-1.5 rounded-lg text-xs font-bold ${c.sent ? "bg-emerald-400/20 text-emerald-200 border border-emerald-400/30" : "bg-slate-800 text-slate-400 border border-slate-700"}`}>
                <span className="font-mono">{c.isProject ? "★ " : ""}{c.grade || "?"}{c.sent ? " ✓" : ""}</span>
                {(c.name || c.moves || c.rpe) && <span className="font-normal opacity-80"> · {[c.name, c.moves && `${c.moves}mv`, c.rpe && `RPE ${c.rpe}`].filter(Boolean).join(" · ")}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-4 rounded-3xl bg-slate-900 border border-slate-800 p-4">
          <div className="font-bold mb-2">Session RPE</div>
          <div className="grid grid-cols-10 gap-1">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
              <button key={n} onClick={() => setRpe(String(n))} className={`py-3 rounded-lg text-sm font-bold ${Number(rpe) === n ? (n >= 8 ? "bg-red-400 text-slate-950" : n >= 5 ? "bg-amber-300 text-slate-950" : "bg-emerald-300 text-slate-950") : "bg-slate-800 text-slate-400"}`}>{n}</button>
            ))}
          </div>
          {Number(rpe) > 0 && <div className="mt-2 text-sm text-center text-slate-300">Load: <span className="font-mono font-bold text-sky-300">{sum.totalMin} min × {rpe} = {Math.round(sum.totalMin * Number(rpe) * 10) / 10}</span></div>}
        </div>
        <button onClick={save} className="w-full mt-5 py-4 rounded-3xl bg-gradient-to-r from-sky-400 to-emerald-400 text-slate-950 text-lg font-black">Save changes</button>
        <div className="text-[12px] text-slate-500 text-center mt-2">Updates this session, its climbs in your Climb log, and its workload on Today.</div>
        {!confirmDel
          ? <button onClick={() => setConfirmDel(true)} className="w-full mt-4 py-2.5 text-sm text-red-300">Delete this session</button>
          : <div className="mt-3 rounded-2xl bg-red-500/10 border border-red-500/30 p-3 text-sm">
              <div className="text-red-200 mb-2">Delete this session? Its climbs and its workload entry will be removed too. This can't be undone.</div>
              <div className="grid grid-cols-2 gap-2">
                <button onClick={() => setConfirmDel(false)} className="py-2 rounded-xl bg-slate-800 font-semibold">Keep it</button>
                <button onClick={onDelete} className="py-2 rounded-xl bg-red-500 text-white font-bold">Delete</button>
              </div>
            </div>}
      </div>
      {editIdx !== null && climbs[editIdx] && <ClimbEditor climb={climbs[editIdx]} index={editIdx} grades={grades} fallbackType={ls.sessionType} projectNames={projectNames}
        onChange={patch => setClimbs(cs => cs.map((c, j) => j === editIdx ? { ...c, ...patch } : c))}
        onDelete={() => { setClimbs(cs => cs.filter((_, j) => j !== editIdx)); setEditIdx(null); }}
        onClose={() => setEditIdx(null)} />}
    </div>
  );
}

// ── Dashboard card ──
export function LiveSessionsCard({ climbData }) {
  const sessions = useMemo(() => allLiveSessions(climbData).filter(s => s.summary), [climbData]);
  if (!sessions.length) return null;
  const recent = sessions.slice(-10);
  const chart = recent.map(s => ({
    label: new Date(s.startedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
    Sends: s.summary.sends,
    Falls: s.summary.climbs - s.summary.sends,
    rest: s.summary.avgRestSec,
    type: s.sessionType,
  }));
  const last = sessions[sessions.length - 1];
  const prev = sessions.slice(0, -1);
  const mean = (f) => prev.length ? prev.reduce((a, s) => a + (f(s) || 0), 0) / prev.length : null;
  const stats = [
    { l: "Tries", v: last.summary.climbs, m: mean(s => s.summary.climbs), fmt: v => Math.round(v) },
    { l: "Send %", v: last.summary.sendRate, m: mean(s => s.summary.sendRate), fmt: v => `${Math.round(v)}%` },
    { l: "Avg rest", v: last.summary.avgRestSec, m: mean(s => s.summary.avgRestSec), fmt: v => fmtClock(v) },
    { l: "Climbing", v: last.summary.climbSec / 60, m: mean(s => s.summary.climbSec / 60), fmt: v => `${Math.round(v)}m` },
  ];
  const ttStyle = { background: "#1e293b", border: "1px solid #334155", borderRadius: 8, fontSize: 11 };
  return (
    <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[12px] text-slate-500 uppercase tracking-wider">Live sessions</div>
        <div className="text-[12px] text-slate-600">{sessions.length} logged</div>
      </div>
      <div className="text-[12px] text-slate-400 mb-3">
        Last: {new Date(last.startedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })} · {LIVE_SESSION_TYPES.find(t => t.type === last.sessionType)?.short || last.sessionType} · {fmtClock(last.summary.totalSec)}{last.sessionRPE ? ` · RPE ${last.sessionRPE}` : ""}
      </div>
      <div className="grid grid-cols-4 gap-2 mb-3">
        {stats.map(x => (
          <div key={x.l} className="text-center rounded-xl bg-slate-900/50 py-2">
            <div className="font-mono text-sm font-bold text-slate-200">{x.fmt(x.v || 0)}</div>
            <div className="text-[11px] text-slate-500 uppercase">{x.l}</div>
            {x.m !== null && <div className="text-[11px] text-slate-600">avg {x.fmt(x.m)}</div>}
          </div>
        ))}
      </div>
      {chart.length > 1 && (
        <ResponsiveContainer width="100%" height={170}>
          <BarChart data={chart} margin={{ top: 5, right: 5, bottom: 5, left: -20 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
            <XAxis dataKey="label" tick={{ fill: "#64748b", fontSize: 9 }} />
            <YAxis allowDecimals={false} tick={{ fill: "#64748b", fontSize: 9 }} />
            <Tooltip contentStyle={ttStyle} formatter={(v, n) => [v, n]} labelFormatter={(l, p) => `${l}${p?.[0]?.payload?.rest ? ` · avg rest ${fmtClock(p[0].payload.rest)}` : ""}`} />
            <Legend wrapperStyle={{ fontSize: 10 }} />
            <Bar dataKey="Sends" stackId="a" fill="#34d399" radius={[0, 0, 0, 0]} />
            <Bar dataKey="Falls" stackId="a" fill="#475569" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}
