import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { ReferenceLine, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, BarChart, Bar, Cell, ComposedChart, Area } from "recharts";
import { Activity, Bluetooth, Gamepad2, ChevronLeft, ChevronRight, Plus, Trash2, TrendingUp, AlertTriangle, CheckCircle, MinusCircle, Heart, BarChart3, Mountain, Settings, X, ChevronDown, ChevronUp, Check, Download, Upload, Loader, Users, Calendar, Home, Plus as LogIcon, Sun } from "lucide-react";
import { supabase } from './supabase';
import { exportAllAthletes } from './exportData';
import { TindeqCapture } from './tindeq';
import { GamesView } from './GamesView';
import { HomeView } from './HomeView';
import { dayLoad, withLoad, shiftDay, loggingStreak, datesInRange, timeSeries, uniqueClimbs, climbTotals, vsNormal, usualText, activeInjuries, withInjuries, boardStats } from './stats';
import { PullingInjuries } from './safety';
import { LiveSessionScreen, setLiveOwner, LiveSessionLauncher, LiveSessionsCard, SavedLiveSessions, allLiveSessions, readActiveLiveSession, clearActiveLiveSession, isIdle, finishSession, summarizeLiveSession, AUTOSAVED_KEY, IDLE_AUTOSAVE_MIN } from './LiveSession';

// ─── Supabase Storage Layer ───
async function dbGet(table, userId, fallback) {
  try {
    const { data, error } = await supabase.from(table).select('data').eq('user_id', userId).maybeSingle();
    if (error && error.code !== 'PGRST116') throw error;
    return { data: data?.data ?? fallback, failed: false };
  } catch (e) {
    console.error(`DB load error (${table}):`, e);
    return { data: fallback, failed: true };
  }
}

async function dbSet(table, userId, value, failedTables = []) {
  if (failedTables.includes(table)) return false;
  try {
    const { error } = await supabase.from(table).upsert({ user_id: userId, data: value }, { onConflict: 'user_id' });
    if (error) throw error;
    return true;
  } catch (e) {
    console.error(`DB save error (${table}):`, e);
    return false;
  }
}

// Save only the dates that changed in a date-keyed log (daily_logs, climb_logs).
// The server merges them into the stored object (merge_log function), so one
// edit sends one day instead of the whole history, and two devices editing
// different days no longer overwrite each other.
// Returns "ok", "missing" (merge function not installed) or "error".
async function dbMergeDays(table, prev, next) {
  const patch = {}; const removed = [];
  Object.keys(next || {}).forEach(k => { if (!prev || JSON.stringify(prev[k]) !== JSON.stringify(next[k])) patch[k] = next[k]; });
  Object.keys(prev || {}).forEach(k => { if (!(k in (next || {}))) removed.push(k); });
  if (!Object.keys(patch).length && !removed.length) return "ok";
  const { error } = await supabase.rpc('merge_log', { tbl: table, patch, removed });
  if (!error) return "ok";
  if (error.code === 'PGRST202' || /merge_log/.test(error.message || '')) return "missing";
  console.error(`DB merge error (${table}):`, error);
  return "error";
}

async function getProfile(userId) {
  const { data, error } = await supabase.from('profiles').select('username').eq('id', userId).maybeSingle();
  if (error) throw error; // a failed lookup is not the same as "no name yet"
  return data?.username ?? null;
}

async function upsertProfile(userId, username) {
  await supabase.from('profiles').upsert({ id: userId, username }, { onConflict: 'id' });
}

// Returns { id, username }[]
async function getAllUsers() {
  const { data } = await supabase.from('profiles').select('id, username').order('username');
  return data || [];
}

const emptyProfile = () => ({
  bodyweight: "", height: "", weightUnit: "", heightUnit: "", sex: "", dob: "", dominantHand: "",
  climbingYears: "", trainingYears: "", discipline: [], disciplinePct: {}, indoorOutdoorSplit: 50,
  onsightGradeSport: "", flashGradeBoulder: "", completed: false, onboardingComplete: false,
  nudgeState: {},
  deloadWeeks: [],
  lastGapResolvedDate: null,
  gapBaselineResetUntil: null,
  lastGapChoice: null,
  gapDecayRanges: [],
});

async function loadUserData(userId) {
  const TABLES = ['daily_logs', 'climb_logs', 'assessments', 'injury_logs', 'settings', 'athlete_data'];
  const results = await Promise.all([
    dbGet('daily_logs', userId, {}),
    dbGet('climb_logs', userId, {}),
    dbGet('assessments', userId, []),
    dbGet('injury_logs', userId, []),
    dbGet('settings', userId, { instrument: 'Tindeq', unit: 'lbs' }),
    dbGet('athlete_data', userId, emptyProfile()),
  ]);
  const [daily, climbs, assess, injury, sett, prof] = results.map(r => r.data);
  const failedTables = TABLES.filter((_, i) => results[i].failed);
  return { daily, climbs, assess, injury, settings: sett, profile: prof, failedTables };
}

// Stop waiting on a request that never answers (weak signal), so it can be retried.
const LOAD_TIMEOUT_MS = 15000;
const withTimeout = (promise, ms = LOAD_TIMEOUT_MS) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("timeout")), ms);
  Promise.resolve(promise).then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});
// Links from Supabase emails put their result in the URL hash. Read it before the client clears it.
const urlHash = typeof window !== "undefined" ? window.location.hash : "";
const OPENED_FROM_RESET_LINK = /type=recovery/.test(urlHash);
const RESET_LINK_FAILED = /error_code=otp_expired|error=access_denied/.test(urlHash);

// ─── Helpers ───
const lbsToKg = (lbs) => Number((lbs * 0.453592).toFixed(2));
const kgToLbs = (kg) => Number((kg / 0.453592).toFixed(2));
const inToCm = (inches) => Number((inches * 2.54).toFixed(2));
const cmToIn = (cm) => Number((cm / 2.54).toFixed(2));
const todayStr = () => {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const addDays = (dateStr, days) => {
  const d = new Date(dateStr + "T12:00:00");
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};
const fmtDate = (d) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const fmtShort = (d) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
const avg = (a, b) => { const na = Number(a) || 0, nb = Number(b) || 0; if (na && nb) return (na + nb) / 2; return na || nb || 0; };
const pctCalc = (post, bl) => (bl && post) ? Math.round((post / bl) * 100) : null;

function computeEWMA(data, dates, gapDecayRanges = []) {
  const lA = .25, lC = .069; let a = 0, c = 0, r = {};
  const inGapRange = (dateStr) => gapDecayRanges.some(({ start, end }) => dateStr > start && dateStr < end);
  let first = true;
  let prevDate = null;
  dates.forEach((d) => {
    // Apply real decay (load=0) for any calendar day between the previous logged day and this one
    // that falls inside a confirmed rest gap — all other gaps skip forward undisturbed, as before.
    if (prevDate) {
      const cursor = new Date(prevDate + 'T12:00:00');
      cursor.setDate(cursor.getDate() + 1);
      const endDate = new Date(d + 'T12:00:00');
      while (cursor < endDate) {
        const cursorStr = cursor.toISOString().slice(0, 10);
        if (inGapRange(cursorStr)) {
          a = (1 - lA) * a;
          c = (1 - lC) * c;
        }
        cursor.setDate(cursor.getDate() + 1);
      }
    }
    const l = dayLoad(data[d]);
    if (first) { a = l * lA; c = l * lC; first = false; } else { a = lA * l + (1 - lA) * a; c = lC * l + (1 - lC) * c; }
    r[d] = { acute: Math.round(a * 10) / 10, chronic: Math.round(c * 10) / 10, ratio: c > 0 ? Math.round(a / c * 100) / 100 : 0 };
    prevDate = d;
  });
  return r;
}

function computeFingerEWMA(data, dates) {
  const lA = .25, lC = .069; let a = 0, c = 0, r = {};
  dates.forEach((d, i) => {
    const sessions = data[d]?.sessions || [];
    const l = sessions.reduce((sum, s) => {
      if (!FINGER_SESSIONS.includes(s.sessionType) || !s.sessionDuration || !s.sessionRPE) return sum;
      return sum + (Number(s.sessionDuration) || 0) * (Number(s.sessionRPE) || 0);
    }, 0);
    if (i === 0) { a = l * lA; c = l * lC; }
    else { a = lA * l + (1 - lA) * a; c = lC * l + (1 - lC) * c; }
    r[d] = { acute: Math.round(a * 10) / 10, chronic: Math.round(c * 10) / 10, ratio: c > 0 ? Math.round(a / c * 100) / 100 : 0 };
  });
  return r;
}

function generateSampleData() {
  const sample = { daily: {}, climbs: {}, assess: [], injury: [] };
  const today = new Date();
  for (let i = 41; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const isRest = i % 7 === 0 || i % 7 === 4;
    const baseRPE = 6 + Math.sin(i / 5) * 2;
    sample.daily[dateStr] = {
      sleepDuration: (7 + Math.sin(i / 4) * 1.2).toFixed(2),
      sleepQuality: Math.round(6 + Math.sin(i / 5) * 2),
      motivation: Math.round(6 + Math.sin(i / 6) * 2),
      soreness: Math.round(6 + Math.cos(i / 5) * 2),
      fingerSoreness: Math.round(7 + Math.cos(i / 4) * 2),
      stress: Math.round(5 + Math.sin(i / 7) * 2),
      hydration: Math.round(6 + Math.cos(i / 6) * 2),
      sessions: isRest ? [{ sessionType: 'Rest', sessionDuration: '', sessionRPE: '' }] : [{
        sessionType: i % 3 === 0 ? 'Bouldering — Power' : i % 3 === 1 ? 'Sport Climbing — Rope' : 'Conditioning',
        sessionDuration: String(Math.round(60 + Math.sin(i / 3) * 20)),
        sessionRPE: String(Math.round(baseRPE)),
        outdoor: i % 5 === 0,
      }],
      tindeqGripType: 'Half Crimp',
      tindeqIntensity: 'Try Hard',
      tindeqHCTHL: (100 + Math.sin(i / 8) * 8).toFixed(1),
      tindeqHCTHR: (105 + Math.sin(i / 8) * 8).toFixed(1),
    };
    sample.climbs[dateStr] = {
      climbs: isRest ? [] : [{
        type: i % 2 === 0 ? 'Bouldering' : 'Sport',
        gradeBoulder: i % 2 === 0 ? 'V6' : '',
        gradeSport: i % 2 !== 0 ? '5.11c' : '',
        attempts: String(2 + (i % 4)),
        sent: i % 5 === 0,
        outdoor: i % 5 === 0,
      }],
      baselineL: (95 + Math.sin(i / 7) * 6).toFixed(1),
      baselineR: (98 + Math.sin(i / 7) * 6).toFixed(1),
      postSessionPeakL: isRest ? '' : (88 + Math.sin(i / 6) * 8).toFixed(1),
      postSessionPeakR: isRest ? '' : (91 + Math.sin(i / 6) * 8).toFixed(1),
    };
  }
  const sampleDates = Object.keys(sample.daily).sort();
  sample.assess = [
    { date: sampleDates[5], maxHang: '18', bodyweight: '68' },
    { date: sampleDates[19], maxHang: '19.5', bodyweight: '68' },
    { date: sampleDates[35], maxHang: '21', bodyweight: '67' },
  ];
  sample.injury = [
    {
      ...emptyInjury(),
      date: sampleDates[8],
      condition: 'Left ring A2 pulley',
      lRing: 6,
      pain: 6,
      site: { region: 'hand', side: 'L', finger: 'ring', structure: 'a2' },
      details: 'A2 pulley strain, ring finger',
      notes: 'Taping, reduced crimping intensity',
    },
    {
      ...emptyInjury(),
      date: sampleDates[22],
      condition: 'Left ring A2 pulley',
      lRing: 3,
      pain: 3,
      site: { region: 'hand', side: 'L', finger: 'ring', structure: 'a2' },
      details: 'A2 pulley strain, ring finger',
      notes: 'Improving, light crimping tolerated',
    },
    {
      ...emptyInjury(),
      date: sampleDates[30],
      condition: 'Right knee',
      legR: 4,
      pain: 4,
      site: { region: 'knee', side: 'R' },
      details: 'Knee soreness after a bouldering fall',
      notes: 'Icing, mobility work',
    },
  ];
  return sample;
}

const hoursToScore = (h) => { const n = Number(h); if (!n || n <= 0) return 0; if (n < 4) return 1; if (n < 5) return 2; if (n < 5.5) return 3; if (n < 6) return 4; if (n < 6.5) return 5; if (n < 7) return 6; if (n < 7.5) return 7; if (n < 8) return 8; if (n < 9) return 9; return 10; };

const dayMarkerAvg = (dd, type) => {
  if (!dd) return 0;
  if (type === "Tindeq") {
    const gf = gripFields("tindeq", dd.tindeqGripType, dd.tindeqIntensity);
    const l = Number(dd[gf.L]) || Number(dd.tindeqPeakL) || Number(dd.tindeqHCL) || 0;
    const r = Number(dd[gf.R]) || Number(dd.tindeqPeakR) || Number(dd.tindeqHCR) || 0;
    return avg(l, r);
  }
  if (type === "Dynamometer") return avg(dd.gripL, dd.gripR);
  return 0;
};

// ─── Z-Score Helpers ───
const BASELINE_DAYS = 21;
const rollingStats = (values, window = 28) => {
  const recent = values.slice(-window);
  if (recent.length < 14) return null; // not enough data
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const variance = recent.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / (recent.length - 1);
  const sd = Math.sqrt(variance);
  return { mean: Math.round(mean * 100) / 100, sd: Math.round(sd * 100) / 100 };
};

const zScore = (value, mean, sd) => {
  if (!sd || sd === 0) return 0;
  return Math.round(((value - mean) / sd) * 10) / 10;
};

const WELLNESS_ITEMS = [
  { key: "sleepQuality", label: "Sleep", invertArrow: false },
  { key: "sleepDuration", label: "Sleep hrs", invertArrow: false, isHours: true },
  { key: "soreness", label: "Soreness", invertArrow: true },
  { key: "fingerSoreness", label: "Finger soreness", invertArrow: true },
  { key: "stress", label: "Stress", invertArrow: true },
  { key: "motivation", label: "Motivation", invertArrow: false },
];

// ─── Defaults ───
const emptyDay = () => ({ sleepQuality: "", sleepDuration: "", soreness: "", fingerSoreness: "", stress: "", motivation: "", conditions: "", markerType: "Tindeq", tindeqGripType: "Half Crimp", tindeqIntensity: "Try Hard", gripL: "", gripR: "", tindeqHC50L: "", tindeqHC50R: "", tindeqHCTHL: "", tindeqHCTHR: "", tindeqOH50L: "", tindeqOH50R: "", tindeqOHTHL: "", tindeqOHTHR: "", sessions: [], notes: "" });
const emptySession = () => ({ sessionType: "", sessionDuration: "", sessionRPE: "", notes: "", journal: "", outdoor: false });
const emptyClimb = () => ({ route: "", type: "", gradeSport: "", gradeBoulder: "", styles: [], sendType: "", wallAngle: "", rpe: "", attempts: "", moves: "", sent: false, isProject: false, instrument: "Tindeq", tindeqGripType: "Half Crimp", tindeqIntensity: "Try Hard", postHC50L: "", postHC50R: "", postHCTHL: "", postHCTHR: "", postOH50L: "", postOH50R: "", postOHTHL: "", postOHTHR: "", postRFDL: "", postRFDR: "", postGripL: "", postGripR: "", notes: "" });
const emptyAssess = () => ({ date: "", bodyweight: "", maxHang: "", weightedPullup: "", tindeqGripType: "Half Crimp", tindeqIntensity: "Try Hard", tindeqHC50L: "", tindeqHC50R: "", tindeqHCTHL: "", tindeqHCTHR: "", tindeqOH50L: "", tindeqOH50R: "", tindeqOHTHL: "", tindeqOHTHR: "", tindeqRFDL: "", tindeqRFDR: "", criticalForce: "", gripL: "", gripR: "", shoulderRatio: "", notes: "" });
const emptyInjury = () => ({ date: "", condition: "", lThumb: 0, lIndex: 0, lMiddle: 0, lRing: 0, lPinky: 0, rThumb: 0, rIndex: 0, rMiddle: 0, rRing: 0, rPinky: 0, elbowL: 0, elbowR: 0, shoulderL: 0, shoulderR: 0, legL: 0, legR: 0, details: "", notes: "", site: null, pain: 0 });

// ─── Injury Body Map (Stage 1 — data layer) ───
const INJURY_REGIONS = [
  { key: "neck", label: "Neck", hasSide: false },
  { key: "shoulder", label: "Shoulder", hasSide: true },
  { key: "chest", label: "Chest (pec)", hasSide: true },
  { key: "upper_arm", label: "Upper Arm", hasSide: true },
  { key: "elbow_inner", label: "Elbow (Inner)", hasSide: true },
  { key: "elbow_outer", label: "Elbow (Outer)", hasSide: true },
  { key: "forearm_flexor", label: "Forearm (Flexor)", hasSide: true },
  { key: "forearm_extensor", label: "Forearm (Extensor)", hasSide: true },
  { key: "wrist", label: "Wrist", hasSide: true },
  { key: "hand", label: "Hand", hasSide: true },
  { key: "abdomen", label: "Abs", hasSide: false },
  { key: "upper_back", label: "Upper Back", hasSide: true },
  { key: "mid_back", label: "Mid back", hasSide: true },
  { key: "lower_back", label: "Lower Back", hasSide: true },
  { key: "hip", label: "Hip", hasSide: true },
  { key: "thigh", label: "Thigh", hasSide: true },
  { key: "knee", label: "Knee", hasSide: true },
  { key: "shin_calf", label: "Shin/Calf", hasSide: true },
  { key: "ankle", label: "Ankle", hasSide: true },
  { key: "foot", label: "Foot", hasSide: true },
  { key: "other", label: "Other", hasSide: false },
];

const HAND_FINGERS = [
  { key: "thumb", label: "Thumb" },
  { key: "index", label: "Index" },
  { key: "middle", label: "Middle" },
  { key: "ring", label: "Ring" },
  { key: "little", label: "Little" },
];

const FINGER_STRUCTURES = {
  thumb: [
    { key: "thumb_a1", label: "A1 Pulley", sentence: "A1 pulley" },
    { key: "oblique", label: "Oblique Pulley", sentence: "oblique pulley" },
    { key: "thumb_a2", label: "A2 Pulley", sentence: "A2 pulley" },
    { key: "mcp", label: "MCP", sentence: "MCP joint" },
    { key: "ip", label: "IP", sentence: "IP joint" },
    { key: "flexor_tendon", label: "Flexor Tendon", sentence: "flexor tendon" },
    { key: "collateral", label: "Collateral Ligament", sentence: "collateral ligament" },
    { key: "other", label: "Other", sentence: "other" },
  ],
  _default: [
    { key: "a1", label: "A1 Pulley", sentence: "A1 pulley" },
    { key: "a2", label: "A2 Pulley", sentence: "A2 pulley" },
    { key: "a3", label: "A3 Pulley", sentence: "A3 pulley" },
    { key: "a4", label: "A4 Pulley", sentence: "A4 pulley" },
    { key: "a5", label: "A5 Pulley", sentence: "A5 pulley" },
    { key: "flexor_tendon", label: "Flexor Tendon", sentence: "flexor tendon" },
    { key: "lumbrical", label: "Lumbrical", sentence: "lumbrical" },
    { key: "collateral", label: "Collateral Ligament", sentence: "collateral ligament" },
    { key: "pip", label: "PIP", sentence: "PIP joint" },
    { key: "dip", label: "DIP", sentence: "DIP joint" },
    { key: "mcp", label: "MCP", sentence: "MCP joint" },
    { key: "other", label: "Other", sentence: "other" },
  ],
};
const fingerStructuresFor = (fingerKey) => FINGER_STRUCTURES[fingerKey] || FINGER_STRUCTURES._default;

const siteLabel = (site) => {
  if (!site || !site.region) return null;
  const region = INJURY_REGIONS.find(r => r.key === site.region);
  if (!region) return null;
  if (site.region === "other") return site.other ? `Other: ${site.other}` : "Other";
  const sideLabel = site.side === "L" ? "Left" : site.side === "R" ? "Right" : "";
  if (site.region === "hand" && site.finger) {
    const finger = HAND_FINGERS.find(f => f.key === site.finger);
    const fingerLabel = finger ? `${finger.label.toLowerCase()} finger` : "finger";
    const structures = fingerStructuresFor(site.finger);
    const structure = site.structure ? structures.find(s => s.key === site.structure) : null;
    const base = [sideLabel, fingerLabel].filter(Boolean).join(" ");
    if (!structure) return base;
    if (structure.key === "other") return `${base}, ${site.other ? `Other: ${site.other}` : "Other"}`;
    return `${base}, ${structure.sentence}`;
  }
  return [sideLabel, region.label.toLowerCase()].filter(Boolean).join(" ")
    .replace(/^./, c => c.toUpperCase());
};

// ─── Injury Body Map (Stage 2 — map + list pickers) ───
// Shape geometry lives in a 200×410 viewBox. cx/cy mark the center of each
// region; ellipses use rx/ry, rects use w/h (drawn centered on cx/cy).
// Anatomical convention: in a FRONT view the subject faces the viewer, so
// the subject's right side renders on the viewer's left (smaller cx) — in a
// BACK view the subject has turned around, so the subject's right side
// renders on the viewer's right (larger cx). BODY_BACK_SHAPES is derived by
// mirroring the front shapes shared between both views (cx -> 200 - cx),
// which automatically keeps this convention correct without hand-copying
// coordinates twice.
const SHARED_BODY_REGIONS = new Set(["neck", "shoulder", "upper_arm", "wrist", "hand", "hip", "thigh", "knee", "shin_calf", "ankle", "foot"]);

const BODY_FRONT_SHAPES = [
  { region: "neck", side: null, kind: "rect", cx: 100, cy: 49, w: 24, h: 14 },
  { region: "shoulder", side: "R", kind: "ellipse", cx: 65, cy: 68, rx: 16, ry: 11 },
  { region: "shoulder", side: "L", kind: "ellipse", cx: 135, cy: 68, rx: 16, ry: 11 },
  // Front-only — chest and abdomen are never mirrored onto the back view because
  // their region keys are deliberately absent from SHARED_BODY_REGIONS below.
  { region: "chest", side: "R", kind: "polygon", cx: 90, cy: 91, points: "80,80 101,84 98,101 80,98" },
  { region: "chest", side: "L", kind: "polygon", cx: 110, cy: 91, points: "120,80 99,84 102,101 120,98" },
  { region: "abdomen", side: null, kind: "ellipse", cx: 100, cy: 175, rx: 22, ry: 28 },
  { region: "upper_arm", side: "R", kind: "rect", cx: 61, cy: 105, w: 18, h: 55 },
  { region: "upper_arm", side: "L", kind: "rect", cx: 139, cy: 105, w: 18, h: 55 },
  { region: "elbow_inner", side: "R", kind: "ellipse", cx: 61, cy: 138, rx: 10, ry: 9 },
  { region: "elbow_inner", side: "L", kind: "ellipse", cx: 139, cy: 138, rx: 10, ry: 9 },
  { region: "forearm_flexor", side: "R", kind: "rect", cx: 61, cy: 175, w: 16, h: 55 },
  { region: "forearm_flexor", side: "L", kind: "rect", cx: 139, cy: 175, w: 16, h: 55 },
  { region: "wrist", side: "R", kind: "ellipse", cx: 61, cy: 210, rx: 9, ry: 7 },
  { region: "wrist", side: "L", kind: "ellipse", cx: 139, cy: 210, rx: 9, ry: 7 },
  { region: "hand", side: "R", kind: "ellipse", cx: 61, cy: 233, rx: 11, ry: 16 },
  { region: "hand", side: "L", kind: "ellipse", cx: 139, cy: 233, rx: 11, ry: 16 },
  { region: "hip", side: "R", kind: "ellipse", cx: 82, cy: 248, rx: 13, ry: 10 },
  { region: "hip", side: "L", kind: "ellipse", cx: 118, cy: 248, rx: 13, ry: 10 },
  { region: "thigh", side: "R", kind: "rect", cx: 83, cy: 285, w: 26, h: 55 },
  { region: "thigh", side: "L", kind: "rect", cx: 117, cy: 285, w: 26, h: 55 },
  { region: "knee", side: "R", kind: "ellipse", cx: 83, cy: 320, rx: 11, ry: 9 },
  { region: "knee", side: "L", kind: "ellipse", cx: 117, cy: 320, rx: 11, ry: 9 },
  { region: "shin_calf", side: "R", kind: "rect", cx: 83, cy: 354, w: 20, h: 48 },
  { region: "shin_calf", side: "L", kind: "rect", cx: 117, cy: 354, w: 20, h: 48 },
  { region: "ankle", side: "R", kind: "ellipse", cx: 83, cy: 382, rx: 9, ry: 6 },
  { region: "ankle", side: "L", kind: "ellipse", cx: 117, cy: 382, rx: 9, ry: 6 },
  { region: "foot", side: "R", kind: "ellipse", cx: 83, cy: 395, rx: 13, ry: 7 },
  { region: "foot", side: "L", kind: "ellipse", cx: 117, cy: 395, rx: 13, ry: 7 },
];

const BODY_BACK_EXCLUSIVE_SHAPES = [
  { region: "upper_back", side: "L", kind: "rect", cx: 93, cy: 89, w: 16, h: 26 },
  { region: "upper_back", side: "R", kind: "rect", cx: 107, cy: 89, w: 16, h: 26 },
  { region: "mid_back", side: "L", kind: "rect", cx: 93, cy: 124, w: 16, h: 22 },
  { region: "mid_back", side: "R", kind: "rect", cx: 107, cy: 124, w: 16, h: 22 },
  { region: "lower_back", side: "L", kind: "rect", cx: 93, cy: 158, w: 14, h: 22 },
  { region: "lower_back", side: "R", kind: "rect", cx: 107, cy: 158, w: 14, h: 22 },
  { region: "elbow_outer", side: "R", kind: "ellipse", cx: 139, cy: 138, rx: 10, ry: 9 },
  { region: "elbow_outer", side: "L", kind: "ellipse", cx: 61, cy: 138, rx: 10, ry: 9 },
  { region: "forearm_extensor", side: "R", kind: "rect", cx: 139, cy: 175, w: 16, h: 55 },
  { region: "forearm_extensor", side: "L", kind: "rect", cx: 61, cy: 175, w: 16, h: 55 },
];

const BODY_BACK_SHAPES = [
  ...BODY_FRONT_SHAPES.filter(s => SHARED_BODY_REGIONS.has(s.region)).map(s => ({ ...s, cx: 200 - s.cx })),
  ...BODY_BACK_EXCLUSIVE_SHAPES,
];

// Which map view (front/back) to open on for a given region: regions that
// appear on both views default to "front" (arbitrary, stable); front-only or
// back-only regions open on the view where they're actually drawn.
const regionMapView = (region) => {
  if (!region) return "front";
  if (SHARED_BODY_REGIONS.has(region)) return "front";
  if (BODY_FRONT_SHAPES.some(s => s.region === region)) return "front";
  if (BODY_BACK_SHAPES.some(s => s.region === region)) return "back";
  return "front";
};

const HAIR_COLOR = "#f59e0b"; // amber — chosen to contrast against the dark slate head/background
const PAIN_COLOR = "#f472b6"; // pink — distinct from every existing per-part chart color

function InjuryBodyMap({ value, onChange }) {
  const [mapView, setMapView] = useState(() => regionMapView(value?.region));
  const shapes = mapView === "front" ? BODY_FRONT_SHAPES : BODY_BACK_SHAPES;
  // value.side === null with a shape whose own side isn't null means a "Both" selection
  // (or an old upper_back/lower_back entry from before these regions had sides) — highlight
  // every half for that region rather than none.
  const isSelected = (shape) => !!value && value.region === shape.region && (value.side === shape.side || (value.side === null && shape.side !== null));
  const handleTap = (shape) => onChange({ region: shape.region, side: shape.side, finger: null, structure: null });
  const leftLabel = mapView === "front" ? "R" : "L";
  const rightLabel = mapView === "front" ? "L" : "R";
  return (
    <div className="space-y-2">
      <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40 w-fit mx-auto">
        {["front", "back"].map(v => (
          <button key={v} type="button" onClick={() => setMapView(v)}
            className={`px-3 py-1 rounded-md text-[12px] font-semibold capitalize transition-all ${mapView === v ? "bg-sky-500/20 text-sky-300" : "text-slate-500 hover:text-slate-300"}`}>{v}</button>
        ))}
      </div>
      <svg viewBox="0 0 200 410" className="w-full max-w-[220px] mx-auto block select-none" style={{ touchAction: "manipulation" }}>
        <circle cx="100" cy="25" r="20" fill="#1e293b" stroke="#334155" strokeWidth="1.5" />
        <rect x="78" y="58" width="44" height="164" rx="12" fill="#1e293b" stroke="#334155" strokeWidth="1.5" />
        {/* Decorative face/hair — purely cosmetic, excluded from hit-testing and not
            part of BODY_FRONT_SHAPES/BODY_BACK_SHAPES, so it never mirrors or clicks. */}
        <g pointer-events="none" aria-hidden="true">
          {mapView === "front" ? (
            <>
              <path d="M 85 11 Q 100 1 115 11 Q 108 6 100 7 Q 92 6 85 11 Z" fill={HAIR_COLOR} />
              <circle cx="93" cy="23" r="1.6" fill="#e2e8f0" />
              <circle cx="107" cy="23" r="1.6" fill="#e2e8f0" />
              <circle cx="88" cy="29" r="2.4" fill="#fca5a5" opacity="0.55" />
              <circle cx="112" cy="29" r="2.4" fill="#fca5a5" opacity="0.55" />
              <path d="M 93 28 Q 100 31 107 28" stroke="#e2e8f0" strokeWidth="1.3" fill="none" strokeLinecap="round" />
            </>
          ) : (
            <path d="M 81 28 Q 78 3 100 2 Q 122 3 119 28 Q 119 9 100 8 Q 81 9 81 28 Z" fill={HAIR_COLOR} />
          )}
        </g>
        <text x="25" y="72" fontSize="15" fontWeight="700" fill="#64748b" textAnchor="middle">{leftLabel}</text>
        <text x="175" y="72" fontSize="15" fontWeight="700" fill="#64748b" textAnchor="middle">{rightLabel}</text>
        {shapes.map((s, i) => {
          const selected = isSelected(s);
          const fill = selected ? "#38bdf8" : "#475569";
          const stroke = selected ? "#0ea5e9" : "#334155";
          return (
            <g key={i} onClick={() => handleTap(s)} style={{ cursor: "pointer" }}>
              {/* Invisible hit area, radius 16 viewBox units — comfortably over a 44px tap
                  target once this SVG renders at its intended ~220-280px display width. */}
              <circle cx={s.cx} cy={s.cy} r={16} fill="transparent" />
              {s.kind === "ellipse"
                ? <ellipse cx={s.cx} cy={s.cy} rx={s.rx} ry={s.ry} fill={fill} stroke={stroke} strokeWidth="1.5" opacity={selected ? 1 : 0.85} />
                : s.kind === "polygon"
                  ? <polygon points={s.points} fill={fill} stroke={stroke} strokeWidth="1.5" opacity={selected ? 1 : 0.85} />
                  : <rect x={s.cx - s.w / 2} y={s.cy - s.h / 2} width={s.w} height={s.h} rx={4} fill={fill} stroke={stroke} strokeWidth="1.5" opacity={selected ? 1 : 0.85} />}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function InjurySiteList({ value, onChange }) {
  return (
    <div className="space-y-1 max-h-64 overflow-y-auto pr-1">
      {INJURY_REGIONS.map(region => {
        if (region.key === "other") return null; // handled by the shared control in InjurySitePicker
        if (!region.hasSide) {
          const selected = !!value && value.region === region.key;
          return (
            <button key={region.key} type="button"
              onClick={() => onChange({ region: region.key, side: null, finger: null, structure: null })}
              className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium transition-all ${selected ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "bg-slate-900/40 text-slate-400 border border-slate-700/30 hover:border-slate-600"}`}>
              {region.label}
            </button>
          );
        }
        const showBoth = region.key === "upper_back" || region.key === "mid_back" || region.key === "lower_back";
        return (
          <div key={region.key} className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-slate-900/40 border border-slate-700/30">
            <span className="text-xs text-slate-400">{region.label}</span>
            <div className="flex gap-1">
              {["L", "R"].map(side => {
                const selected = !!value && value.region === region.key && value.side === side;
                return (
                  <button key={side} type="button"
                    onClick={() => onChange({ region: region.key, side, finger: null, structure: null })}
                    className={`w-7 h-7 rounded-md text-[12px] font-bold transition-all ${selected ? "bg-sky-500 text-white" : "bg-slate-800 text-slate-500 hover:bg-slate-700"}`}>{side}</button>
                );
              })}
              {showBoth && (() => {
                const selected = !!value && value.region === region.key && value.side === null;
                return (
                  <button type="button"
                    onClick={() => onChange({ region: region.key, side: null, finger: null, structure: null })}
                    className={`px-2 h-7 rounded-md text-[11px] font-bold transition-all ${selected ? "bg-sky-500 text-white" : "bg-slate-800 text-slate-500 hover:bg-slate-700"}`}>Both</button>
                );
              })()}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Injury Body Map (Stage 3 — zoomed hand view) ───
// Hand SVG: palm facing the viewer, fingers up. Per the product spec, a right
// hand draws its thumb on the image's right, a left hand on the image's left
// (i.e. not mirrored relative to side the way the front/back body views are —
// this is a deliberate, explicitly-specified convention for this diagram only).
const HAND_FINGER_SLOTS = {
  R: [
    { key: "little", x: 66, topY: 85 },
    { key: "ring", x: 94, topY: 70 },
    { key: "middle", x: 122, topY: 60 },
    { key: "index", x: 150, topY: 72 },
  ],
  L: [
    { key: "index", x: 66, topY: 72 },
    { key: "middle", x: 94, topY: 60 },
    { key: "ring", x: 122, topY: 70 },
    { key: "little", x: 150, topY: 85 },
  ],
};
const HAND_THUMB_SHAPE = {
  R: { points: "150,165 165,178 190,115 172,100", hitCx: 172, hitCy: 135 },
  L: { points: "50,165 35,178 10,115 28,100", hitCx: 28, hitCy: 135 },
};

function InjuryHandDiagram({ side, finger, onSelectFinger }) {
  const slots = HAND_FINGER_SLOTS[side] || HAND_FINGER_SLOTS.R;
  const thumb = HAND_THUMB_SHAPE[side] || HAND_THUMB_SHAPE.R;
  const fingerFill = (key) => (finger === key ? "#38bdf8" : "#475569");
  const fingerStroke = (key) => (finger === key ? "#0ea5e9" : "#334155");
  return (
    <div className="space-y-1.5">
      <div className="text-[12px] text-slate-500 text-center">{side === "L" ? "Left hand, palm toward you" : "Right hand, palm toward you"}</div>
      <svg viewBox="0 0 200 230" className="w-full max-w-[340px] mx-auto block select-none" style={{ touchAction: "manipulation" }}>
        <rect x="45" y="120" width="110" height="95" rx="22" fill="#1e293b" stroke="#334155" strokeWidth="1.5" />
        <g onClick={() => onSelectFinger("thumb")} style={{ cursor: "pointer" }}>
          <circle cx={thumb.hitCx} cy={thumb.hitCy} r={22} fill="transparent" />
          <polygon points={thumb.points} fill={fingerFill("thumb")} stroke={fingerStroke("thumb")} strokeWidth="1.5" opacity={finger === "thumb" ? 1 : 0.85} />
        </g>
        {slots.map(s => {
          const h = 120 - s.topY;
          return (
            <g key={s.key} onClick={() => onSelectFinger(s.key)} style={{ cursor: "pointer" }}>
              <rect x={s.x - 14} y={s.topY - 6} width={28} height={h + 16} fill="transparent" />
              <rect x={s.x - 10} y={s.topY} width={20} height={h} rx={9} fill={fingerFill(s.key)} stroke={fingerStroke(s.key)} strokeWidth="1.5" opacity={finger === s.key ? 1 : 0.85} />
            </g>
          );
        })}
      </svg>
    </div>
  );
}


// Step 3 of the hand: a large finger, palm side, where each pulley, joint,
// tendon and ligament can be tapped directly. The list beside it does the same.
function TapFinger({ isThumb, structureKey, onSelect, sideLabel, fingerLabel }) {
  const sel = (k) => structureKey === k;
  const fill = (k, base) => sel(k) ? PAIN_COLOR : base;
  const tip = 20, x0 = 58, x1 = 102, cxm = 80;
  // y positions down the finger (tip at top, palm at bottom)
  const J = isThumb ? { ip: 95, mcp: 195, base: 250 } : { dip: 80, pip: 150, mcp: 235, base: 272 };
  const pulleys = isThumb
    ? [{ k: "thumb_a2", y: 72, h: 16, label: "A2" }, { k: "oblique", y: 125, h: 34, label: "Oblique", skew: true }, { k: "thumb_a1", y: 186, h: 18, label: "A1" }]
    : [{ k: "a5", y: 74, h: 12, label: "A5" }, { k: "a4", y: 100, h: 26, label: "A4" }, { k: "a3", y: 144, h: 12, label: "A3" }, { k: "a2", y: 166, h: 46, label: "A2" }, { k: "a1", y: 226, h: 18, label: "A1" }];
  const joints = isThumb ? [{ k: "ip", y: J.ip, label: "IP" }, { k: "mcp", y: J.mcp, label: "MCP" }] : [{ k: "dip", y: J.dip, label: "DIP" }, { k: "pip", y: J.pip, label: "PIP" }, { k: "mcp", y: J.mcp, label: "MCP" }];
  const collY = isThumb ? J.mcp : J.pip;
  const hit = { cursor: "pointer" };
  return (
    <div>
      <div className="text-[12px] text-slate-500 text-center mb-1">{sideLabel} {fingerLabel}, palm side. Tap where it hurts.</div>
      <svg viewBox="0 0 170 318" className="w-full max-w-[300px] mx-auto block select-none" style={{ touchAction: "manipulation" }}>
        {/* palm edge */}
        <rect x="30" y={J.base - 6} width="110" height="40" rx="14" fill="#16202b" />
        {/* finger */}
        <rect x={x0} y={tip} width={x1 - x0} height={J.base - tip} rx="21" fill="#1e293b" stroke="#334155" strokeWidth="1.5" />
        {/* flexor tendon: tap any visible part of the centre line */}
        <g onClick={() => onSelect("flexor_tendon")} style={hit}>
          <rect x={cxm - 7} y={tip + 8} width="14" height={J.base - tip - 8} fill="transparent" />
          <line x1={cxm} y1={tip + 10} x2={cxm} y2={J.base + 20} stroke={fill("flexor_tendon", "#64748b")} strokeWidth={sel("flexor_tendon") ? 5 : 2.5} strokeDasharray={sel("flexor_tendon") ? "0" : "4 3"} />
        </g>
        {/* joint creases */}
        {joints.map(j => <line key={j.k} x1={x0 + 2} y1={j.y} x2={x1 - 2} y2={j.y} stroke={sel(j.k) ? PAIN_COLOR : "#3b4a5e"} strokeWidth={sel(j.k) ? 3 : 1.2} pointerEvents="none" />)}
        {/* pulleys: bands across the finger */}
        {pulleys.map(p => (
          <g key={p.k} onClick={() => onSelect(p.k)} style={hit}>
            {p.skew
              ? <polygon points={`${x0},${p.y + p.h} ${x1},${p.y} ${x1},${p.y + 12} ${x0},${p.y + p.h + 12}`} fill={fill(p.k, "#2d4a63")} opacity={sel(p.k) ? 0.9 : 0.85} stroke={sel(p.k) ? "#fff" : "#3e6a8a"} strokeWidth="1" />
              : <rect x={x0 + 1} y={p.y} width={x1 - x0 - 2} height={p.h} rx="3" fill={fill(p.k, "#2d4a63")} opacity={sel(p.k) ? 0.9 : 0.85} stroke={sel(p.k) ? "#fff" : "#3e6a8a"} strokeWidth="1" />}
            <line x1={x1 + 2} y1={p.y + (p.skew ? 6 : p.h / 2)} x2={128} y2={p.y + (p.skew ? 6 : p.h / 2)} stroke="#475569" strokeWidth="0.8" />
            <text x={131} y={p.y + (p.skew ? 6 : p.h / 2) + 3.5} fontSize="10" fontWeight="700" fill={sel(p.k) ? PAIN_COLOR : "#cbd5e1"}>{p.label}</text>
          </g>
        ))}
        {/* joints: tap the dot or label on the left */}
        {joints.map(j => (
          <g key={j.k + "_hit"} onClick={() => onSelect(j.k)} style={hit}>
            <circle cx={x0 - 2} cy={j.y} r="9" fill="transparent" />
            <circle cx={x0 - 2} cy={j.y} r={sel(j.k) ? 5.5 : 4} fill={fill(j.k, "#64748b")} />
            <text x={x0 - 12} y={j.y + 3.5} fontSize="10" fontWeight="700" textAnchor="end" fill={sel(j.k) ? PAIN_COLOR : "#94a3b8"}>{j.label}</text>
          </g>
        ))}
        {/* collateral ligament: right side of the joint */}
        <g onClick={() => onSelect("collateral")} style={hit}>
          <circle cx={x1 + 2} cy={collY} r="9" fill="transparent" />
          <ellipse cx={x1 + 1} cy={collY} rx="3.5" ry="8" fill={fill("collateral", "#64748b")} />
          <text x={x1 + 12} y={collY + 22} fontSize="9" fill={sel("collateral") ? PAIN_COLOR : "#94a3b8"}>Collateral</text>
        </g>
        {/* lumbrical: in the palm beside the tendon (fingers only) */}
        {!isThumb && (
          <g onClick={() => onSelect("lumbrical")} style={hit}>
            <ellipse cx={cxm - 26} cy={J.base + 16} rx="13" ry="7" fill={fill("lumbrical", "#334155")} stroke={sel("lumbrical") ? "#fff" : "#475569"} strokeWidth="1" />
            <text x={cxm - 26} y={J.base + 32} fontSize="9" textAnchor="middle" fill={sel("lumbrical") ? PAIN_COLOR : "#94a3b8"}>Lumbrical</text>
          </g>
        )}
        <text x={cxm + 16} y={J.base + 32} fontSize="9" fill={sel("flexor_tendon") ? PAIN_COLOR : "#94a3b8"}>Flexor tendon</text>
      </svg>
    </div>
  );
}

export function InjuryHandPicker({ value, onChange }) {
  const selectFinger = (fingerKey) => {
    onChange({ ...value, finger: fingerKey, structure: null, other: "" });
  };
  const selectStructure = (structKey) => {
    onChange({ ...value, structure: structKey, other: structKey === "other" ? (value.other || "") : "" });
  };
  const structures = value.finger ? fingerStructuresFor(value.finger) : [];
  return (
    <div className="space-y-3">
      <div>
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Which finger?</div>
        <div className="grid grid-cols-5 gap-1 mb-2">
          {HAND_FINGERS.map(f => (
            <button key={f.key} type="button" onClick={() => selectFinger(f.key)}
              className={`min-h-[44px] rounded-lg text-[12px] font-semibold transition-all ${value.finger === f.key ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "bg-slate-900/40 text-slate-400 border border-slate-700/30 hover:border-slate-600"}`}>
              {f.label}
            </button>
          ))}
        </div>
        <InjuryHandDiagram side={value.side} finger={value.finger} onSelectFinger={selectFinger} />
      </div>
      {value.finger && (
        <div>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Which part?</div>
          <TapFinger isThumb={value.finger === "thumb"} structureKey={value.structure} onSelect={selectStructure}
            sideLabel={value.side === "L" ? "Left" : "Right"} fingerLabel={value.finger === "thumb" ? "thumb" : `${HAND_FINGERS.find(f => f.key === value.finger)?.label.toLowerCase()} finger`} />
          <div className="grid grid-cols-3 gap-1 mt-2">
            {structures.map(s => (
              <button key={s.key} type="button" onClick={() => selectStructure(s.key)}
                className={`min-h-[40px] px-1.5 rounded-lg text-[12px] font-medium transition-all ${value.structure === s.key ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "bg-slate-900/40 text-slate-400 border border-slate-700/30 hover:border-slate-600"}`}>
                {s.label.replace(" Ligament", "")}
              </button>
            ))}
          </div>
          {value.structure === "other" && (
            <input type="text" maxLength={40} value={value.other || ""}
              onChange={e => onChange({ ...value, other: e.target.value.slice(0, 40) })}
              placeholder="e.g. nerve, skin"
              className="w-full mt-2 bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50" />
          )}
        </div>
      )}
    </div>
  );
}

function InjurySitePicker({ value, onChange, children }) {
  const [tab, setTab] = useState("map");
  const label = siteLabel(value);
  const isOther = value?.region === "other";
  const isHandWithSide = value?.region === "hand" && !!value?.side;
  const toggleOther = () => {
    if (isOther) onChange(null);
    else onChange({ region: "other", side: null, finger: null, structure: null, other: "" });
  };
  return (
    <div className="space-y-2">
      <button type="button" onClick={toggleOther}
        className={`w-full py-2.5 rounded-lg text-xs font-semibold border transition-all ${isOther ? "bg-sky-500/20 text-sky-300 border-sky-500/30" : "bg-slate-900/40 text-slate-400 border-slate-700/30 hover:border-slate-600"}`}>
        Other / not on the map
      </button>
      {isOther && (
        <input type="text" maxLength={40} value={value.other || ""}
          onChange={e => onChange({ ...value, other: e.target.value.slice(0, 40) })}
          placeholder="e.g. ribs, jaw"
          className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50" />
      )}
      <div className="flex gap-1 bg-slate-900/50 rounded-lg p-0.5 border border-slate-700/40">
        {[{ id: "map", label: "Body Map" }, { id: "list", label: "List" }].map(t => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)}
            className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold transition-all ${tab === t.id ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300"}`}>{t.label}</button>
        ))}
      </div>
      {tab === "map" ? <InjuryBodyMap value={value} onChange={onChange} /> : <InjurySiteList value={value} onChange={onChange} />}
      {label && (
        <div className="flex items-center justify-between bg-sky-500/10 border border-sky-500/20 rounded-lg px-3 py-2">
          <span className="text-xs text-sky-300 font-medium">{label}</span>
          <button type="button" onClick={() => onChange(null)} className="text-[12px] text-slate-500 hover:text-red-400 font-semibold">Clear</button>
        </div>
      )}
      {isHandWithSide && <InjuryHandPicker value={value} onChange={onChange} />}
      {children}
      <p className="text-[12px] text-slate-600">Site is self-reported and is not a diagnosis.</p>
    </div>
  );
}

// ─── Constants ───
const SPORT_GRADES = ["5.6", "5.7", "5.8", "5.9", "5.10a", "5.10b", "5.10c", "5.10d", "5.11a", "5.11b", "5.11c", "5.11d", "5.12a", "5.12b", "5.12c", "5.12d", "5.13a", "5.13b", "5.13c", "5.13d", "5.14a", "5.14b", "5.14c", "5.14d", "5.15a", "5.15b", "5.15c"];
const SHOW_PLAN_TAB = false;
const BOULDER_GRADES = ["V0", "V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9", "V10", "V11", "V12", "V13", "V14", "V15", "V16"];
const STYLES = ["Crimpy", "Slopey", "Pinchy", "Overhang", "Vertical", "Slab", "Endurance", "Power", "Compression", "Dyno", "Campus", "One Foot"];
const SEND_TYPES = ["Redpoint", "Flash", "Onsight", "Attempt", "Hang", "Project", "Repeat"];
const CLIMB_TYPES = ["Bouldering — Power", "Bouldering — Power Endurance", "Sport Climbing — Rope", "Sport Climbing — Circuit", "Hangboard", "Conditioning", "Antagonist", "Cardio", "Other"];
const SESSION_TYPES = [...CLIMB_TYPES, "Rest"];
const OUTDOOR_SESSION_TYPES = new Set(["Bouldering — Power", "Bouldering — Power Endurance", "Sport Climbing — Rope"]);
const FINGER_SESSIONS = [
  "Bouldering — Power",
  "Bouldering — Power Endurance",
  "Sport Climbing — Rope",
  "Sport Climbing — Circuit",
  "Hangboard",
];
const CONDITION_COLORS = { Hot: "bg-amber-500/20 text-amber-300 border-amber-500/30", Warm: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30", Cool: "bg-sky-500/20 text-sky-300 border-sky-500/30", Cold: "bg-violet-500/20 text-violet-300 border-violet-500/30" };
const CLIMBING_SESSION_TYPES = new Set(["Bouldering — Power", "Bouldering — Power Endurance", "Sport Climbing — Rope", "Sport Climbing — Circuit"]);
const WALL_ANGLES = ["Slab", "Vertical", "Slight OH", "Steep OH", "Roof"];

// ─── UI Components ───
const Badge = ({ children, color = "gray" }) => {
  const c = { green: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30", yellow: "bg-amber-500/20 text-amber-300 border-amber-500/30", red: "bg-red-500/20 text-red-300 border-red-500/30", gray: "bg-slate-600/30 text-slate-400 border-slate-500/30", blue: "bg-sky-500/20 text-sky-300 border-sky-500/30" };
  return <span className={`px-2 py-0.5 rounded-full text-[12px] font-bold border ${c[color]}`}>{children}</span>;
};
const Card = ({ children, className = "", onClick }) => (
  <div className={`bg-slate-800/60 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-5 ${onClick ? "cursor-pointer hover:border-slate-600 transition-all" : ""} ${className}`} onClick={onClick}>{children}</div>
);
const Input = ({ label, value, onChange, onBlur, type = "text", inputMode, placeholder = "", min, max, step, className = "" }) => (
  <div className={`flex flex-col gap-1 ${className}`}>
    {label && <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">{label}</label>}
    <input type={type} inputMode={inputMode} value={value} onChange={e => onChange(e.target.value)} onBlur={onBlur ? e => onBlur(e.target.value) : undefined} placeholder={placeholder} min={min} max={max} step={step}
      className="w-full min-w-0 bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 focus:ring-1 focus:ring-sky-500/30 placeholder-slate-600 transition-all" />
  </div>
);
const Select = ({ label, value, onChange, options, placeholder = "Select...", className = "" }) => (
  <div className={`flex flex-col gap-1 ${className}`}>
    {label && <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">{label}</label>}
    <select value={value} onChange={e => onChange(e.target.value)}
      className="bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none transition-all">
      <option value="">{placeholder}</option>
      {options.map((o, i) => <option key={o} value={o} style={{ background: i % 2 === 0 ? "#1e293b" : "#0f172a" }}>{o}</option>)}
    </select>
  </div>
);
// Left/right force inputs. Tindeq pairs (peak force or RFD) also get a button
// that reads both hands straight from the Progressor over Bluetooth.
const ForcePair = ({ labelL, labelR, valueL, valueR, onChangeL, onChangeR, step = "0.1" }) => {
  const [capturing, setCapturing] = useState(false);
  const isRFD = /RFD/.test(labelL || "");
  const isTindeqPeak = /Peak/.test(labelL || "");
  const unit = (/\((lbs|kg)\)/.exec(labelL || "") || [])[1] || "lbs";
  return (
    <div>
      {(isRFD || isTindeqPeak) && (
        <div className="flex justify-end mb-2">
          <button type="button" onClick={() => setCapturing(true)} className="text-[12px] text-sky-300 font-semibold flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-500/10 border border-sky-500/20">
            <Bluetooth size={11} /> Read from Tindeq
          </button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Input label={labelL} value={valueL} onChange={onChangeL} type="number" step={step} />
        <Input label={labelR} value={valueR} onChange={onChangeR} type="number" step={step} />
      </div>
      {capturing && <TindeqCapture mode={isRFD ? "rfd" : "force"} unit={unit} title={isRFD ? "Tindeq RFD" : "Tindeq peak force"}
        onClose={() => setCapturing(false)}
        onDone={(l, r) => { if (l) onChangeL(l); if (r) onChangeR(r); setCapturing(false); }} />}
    </div>
  );
};
// A one-line card that opens to its full contents. Shows the reading once there is one.
const Fold = ({ title, hint, value, children }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="bg-slate-800/60 border border-slate-700/50 rounded-2xl">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} className="w-full px-5 py-3.5 flex items-center gap-3 text-left">
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-slate-200">{title}</div>
          <div className={`text-[12px] ${value ? "text-sky-300 font-mono" : "text-slate-500"}`}>{value || hint}</div>
        </div>
        {open ? <ChevronUp size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
      </button>
      {open && <div className="px-5 pb-5">{children}</div>}
    </div>
  );
};
const StylePicker = ({ selected = [], onChange }) => (
  <div className="flex flex-col gap-1">
    <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Styles (tap to toggle)</label>
    <div className="flex flex-wrap gap-1.5">
      {STYLES.map(s => {
        const active = selected.includes(s);
        return <button key={s} onClick={() => onChange(active ? selected.filter(x => x !== s) : [...selected, s])}
          className={`px-2.5 py-1 rounded-full text-[12px] font-semibold border transition-all ${active ? "bg-sky-500/25 text-sky-300 border-sky-500/40" : "bg-slate-800/60 text-slate-500 border-slate-700/40 hover:border-slate-600"}`}>{s}</button>;
      })}
    </div>
  </div>
);
const WellnessRow = ({ label, value, onChange, lowLabel = "", highLabel = "", displayReversed = false }) => (
  <div className="space-y-1.5">
    <div className="flex items-center justify-between">
      <span className="text-sm text-slate-300">{label}</span>
      <span className={`text-xs font-bold font-mono ${!value ? "text-slate-600" : value <= 3 ? "text-red-400" : value <= 5 ? "text-amber-400" : value <= 7 ? "text-sky-400" : "text-emerald-400"}`}>{value ? (displayReversed ? 11 - value : value) : "—"}/10</span>
    </div>
    <div className="flex gap-[3px]">
      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(v => (
        <button key={v} onClick={() => onChange(v)}
          className={`flex-1 h-8 rounded text-[12px] font-bold transition-all ${value === v ? (v <= 3 ? "bg-red-500 text-white shadow-lg shadow-red-500/30" : v <= 5 ? "bg-amber-500 text-white shadow-lg shadow-amber-500/30" : v <= 7 ? "bg-sky-500 text-white shadow-lg shadow-sky-500/30" : "bg-emerald-500 text-white shadow-lg shadow-emerald-500/30") : "bg-slate-800/80 text-slate-600 hover:bg-slate-700 border border-slate-700/40"}`}>{displayReversed ? 11 - v : v}</button>
      ))}
    </div>
    {(lowLabel || highLabel) && <div className="flex justify-between text-[11px] text-slate-600 px-0.5"><span>{lowLabel}</span><span>{highLabel}</span></div>}
  </div>
);
const SleepSlider = ({ value, onChange }) => {
  const hrs = Number(value) || 0; const score = hoursToScore(hrs);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[12px] text-slate-500 uppercase tracking-wider">Sleep Duration</span>
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold font-mono text-slate-200">{hrs > 0 ? `${hrs}h` : "—"}</span>
          <span className={`text-[12px] font-bold font-mono px-1.5 py-0.5 rounded ${score <= 3 ? "bg-red-500/20 text-red-400" : score <= 5 ? "bg-amber-500/20 text-amber-400" : score <= 7 ? "bg-sky-500/20 text-sky-400" : "bg-emerald-500/20 text-emerald-400"}`}>{score > 0 ? `${score}/10` : "—"}</span>
        </div>
      </div>
      <input type="range" min={0} max={12} step={0.25} value={hrs} onChange={e => onChange(e.target.value)}
        className="w-full accent-sky-400 cursor-pointer" />
      <div className="flex justify-between text-[12px] text-slate-600 mt-0.5">
        <span>0h</span><span>6h</span><span>12h</span>
      </div>
    </div>
  );
};
const PainSlider = ({ label, value, onChange, lowLabel = "", highLabel = "" }) => (
  <div className="space-y-1">
    <div className="flex items-center gap-2">
      <span className="text-xs text-slate-400 w-16 shrink-0">{label}</span>
      <input type="range" min={0} max={10} value={value} onChange={e => onChange(parseInt(e.target.value))}
        className="flex-1 h-1.5 rounded-full appearance-none cursor-pointer accent-red-500"
        style={{ background: `linear-gradient(to right, ${value === 0 ? '#334155' : value <= 3 ? '#22c55e' : value <= 6 ? '#eab308' : '#ef4444'} ${value * 10}%, #334155 ${value * 10}%)` }} />
      <span className={`text-xs font-bold w-5 text-right ${value === 0 ? "text-slate-600" : value <= 3 ? "text-emerald-400" : value <= 6 ? "text-amber-400" : "text-red-400"}`}>{value}</span>
    </div>
    {(lowLabel || highLabel) && <div className="flex justify-between text-[11px] text-slate-600 pl-[72px]"><span>{lowLabel}</span><span>{highLabel}</span></div>}
  </div>
);
const InstrumentToggle = ({ value, onChange }) => (
  <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
    {["Tindeq", "Dynamometer"].map(opt => (
      <button key={opt} onClick={() => onChange(opt)}
        className={`flex-1 py-1.5 px-2 rounded-md text-[12px] font-semibold transition-all ${value === opt ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "text-slate-500 hover:text-slate-300"}`}>{opt}</button>
    ))}
  </div>
);
const GripPositionToggle = ({ gripType, intensity, onChangeType, onChangeIntensity }) => (
  <div className="space-y-1.5">
    <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
      {["Half Crimp", "Open Hand"].map(opt => (
        <button key={opt} onClick={() => onChangeType(opt)}
          className={`flex-1 py-1.5 px-1.5 rounded-md text-[12px] font-semibold transition-all ${gripType === opt ? "bg-amber-500/20 text-amber-300 border border-amber-500/30" : "text-slate-500 hover:text-slate-300"}`}>{opt === "Half Crimp" ? "Half Crimp" : "Open Hand"}</button>
      ))}
    </div>
    <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
      {["50%", "Try Hard"].map(opt => (
        <button key={opt} onClick={() => onChangeIntensity(opt)}
          className={`flex-1 py-1.5 px-1.5 rounded-md text-[12px] font-semibold transition-all ${intensity === opt ? "bg-violet-500/20 text-violet-300 border border-violet-500/30" : "text-slate-500 hover:text-slate-300"}`}>{opt}</button>
      ))}
    </div>
  </div>
);
const gripKey = (type, int) => `${type === "Half Crimp" ? "HC" : "OH"}${int === "Try Hard" ? "TH" : "50"}`;
const gripFields = (prefix, type, int) => {
  const k = gripKey(type || "Half Crimp", int || "50%");
  return { L: `${prefix}${k}L`, R: `${prefix}${k}R` };
};
const SentToggle = ({ sent, onChange }) => (
  <div className="flex flex-col gap-1">
    <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Sent?</label>
    <button onClick={() => onChange(!sent)}
      className={`flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-semibold transition-all border ${sent ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40 shadow-lg shadow-emerald-500/10" : "bg-slate-900/60 text-slate-500 border-slate-600/50 hover:border-slate-500"}`}>
      {sent ? <><Check size={14} /> Sent</> : "Not yet"}
    </button>
  </div>
);

// ─── Profile Setup Screen ───
function ProfileSetupScreen({ profile, setProfile, settings, userId, onClose, onComplete, onSkip, isOnboarding }) {
  const initForm = (p) => ({
    ...p,
    discipline: Array.isArray(p.discipline) ? p.discipline : p.discipline ? [p.discipline] : [],
    disciplinePct: p.disciplinePct || {},
  });
  const [form, setForm] = useState(() => initForm(profile));
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const unit = settings?.unit || "lbs";
  const weightUnit = form.weightUnit || settings?.unit || "lbs";
  const heightUnit = form.heightUnit || "cm";
  const setWeightUnit = (newUnit) => {
    setForm(p => {
      const curUnit = p.weightUnit || settings?.unit || "lbs";
      if (curUnit === newUnit || !p.bodyweight) return { ...p, weightUnit: newUnit };
      const n = Number(p.bodyweight);
      const converted = newUnit === "kg" ? lbsToKg(n) : kgToLbs(n);
      return { ...p, weightUnit: newUnit, bodyweight: String(converted) };
    });
  };
  const setHeightUnit = (newUnit) => {
    setForm(p => {
      const curUnit = p.heightUnit || "cm";
      if (curUnit === newUnit || !p.height) return { ...p, heightUnit: newUnit };
      const n = Number(p.height);
      const converted = newUnit === "cm" ? inToCm(n) : cmToIn(n);
      return { ...p, heightUnit: newUnit, height: String(converted) };
    });
  };

  function save() {
    const saved = { ...form, completed: true, ...(isOnboarding ? { onboardingComplete: true } : {}) };
    setProfile(saved);
    if (userId) dbSet('athlete_data', userId, saved);
    if (onComplete) onComplete();
    else if (onClose) onClose();
  }
  function skip() {
    const saved = { ...profile, completed: true, ...(isOnboarding ? { onboardingComplete: true } : {}) };
    setProfile(saved);
    if (userId) dbSet('athlete_data', userId, saved);
    if (onSkip) onSkip();
    else if (onClose) onClose();
  }

  const Toggle = ({ field, options }) => (
    <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
      {options.map(opt => (
        <button key={opt} onClick={() => set(field, form[field] === opt ? "" : opt)}
          className={`flex-1 py-1.5 px-1 rounded-md text-[12px] font-semibold transition-all ${form[field] === opt ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "text-slate-500 hover:text-slate-300"}`}>{opt}</button>
      ))}
    </div>
  );

  const content = (
    <div className="space-y-6 px-4 py-6 max-w-md w-full mx-auto">
      <div className="text-center space-y-1">
        <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center mx-auto mb-3"><Mountain size={24} className="text-white" /></div>
        <h2 className="text-xl font-bold text-slate-200">Set up your profile</h2>
        <p className="text-xs text-slate-500">All fields optional — you can edit this anytime in Settings.</p>
      </div>

      <div className="space-y-4">
        <div className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Physical Stats</div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Bodyweight</label>
              <div className="flex gap-0.5 bg-slate-900/60 rounded-md p-0.5 border border-slate-700/40">
                {["lbs", "kg"].map(u => (
                  <button key={u} type="button" onClick={() => setWeightUnit(u)}
                    className={`px-1.5 py-0.5 rounded text-[11px] font-semibold transition-all ${weightUnit === u ? "bg-sky-500/20 text-sky-300" : "text-slate-500 hover:text-slate-300"}`}>{u}</button>
                ))}
              </div>
            </div>
            <p className="text-[12px] text-slate-600 mb-1.5">Used to personalise protein and hydration targets</p>
            <input type="number" value={form.bodyweight} onChange={e => set("bodyweight", e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" placeholder="—" />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Height</label>
              <div className="flex gap-0.5 bg-slate-900/60 rounded-md p-0.5 border border-slate-700/40">
                {["cm", "in"].map(u => (
                  <button key={u} type="button" onClick={() => setHeightUnit(u)}
                    className={`px-1.5 py-0.5 rounded text-[11px] font-semibold transition-all ${heightUnit === u ? "bg-sky-500/20 text-sky-300" : "text-slate-500 hover:text-slate-300"}`}>{u}</button>
                ))}
              </div>
            </div>
            <p className="text-[12px] text-slate-600 mb-1.5">Used for BMI context in recovery nudges</p>
            <input type="number" value={form.height} onChange={e => set("height", e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" placeholder="—" />
          </div>
        </div>
        <div>
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Biological Sex</label>
          <p className="text-[12px] text-slate-600 mb-1.5">Used only for hydration baseline calculation</p>
          <Toggle field="sex" options={["Male", "Female", "Non-binary", "Prefer not to say"]} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1.5">Date of Birth</label>
            <input type="date" value={form.dob} onChange={e => set("dob", e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" />
          </div>
          <div>
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Dominant Hand</label>
            <p className="text-[12px] text-slate-600 mb-1.5">Helps interpret left/right force asymmetries in your force marker</p>
            <Toggle field="dominantHand" options={["Left", "Right"]} />
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <div className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Climbing Background</div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1.5">Years Climbing</label>
            <input type="number" value={form.climbingYears} onChange={e => set("climbingYears", e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" placeholder="—" />
          </div>
          <div>
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Years of Structured Training</label>
            <p className="text-[12px] text-slate-600 mb-1.5">Years of structured training programs, separate from general climbing</p>
            <input type="number" value={form.trainingYears} onChange={e => set("trainingYears", e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" placeholder="—" />
          </div>
        </div>
        <div>
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1.5">Primary Discipline</label>
          <div className="flex flex-wrap gap-1.5">
            {["Bouldering", "Sport", "Trad", "Speed"].map(opt => {
              const active = (form.discipline || []).includes(opt);
              return <button key={opt} onClick={() => {
                setForm(p => {
                  const disc = Array.isArray(p.discipline) ? p.discipline : [];
                  const isActive = disc.includes(opt);
                  const newDisc = isActive ? disc.filter(x => x !== opt) : [...disc, opt];
                  const newPct = { ...(p.disciplinePct || {}) };
                  if (isActive) delete newPct[opt];
                  return { ...p, discipline: newDisc, disciplinePct: newPct };
                });
              }} className={`px-2.5 py-1 rounded-full text-[12px] font-semibold border transition-all ${active ? "bg-sky-500/25 text-sky-300 border-sky-500/40" : "bg-slate-800/60 text-slate-500 border-slate-700/40 hover:border-slate-600"}`}>{opt}</button>;
            })}
          </div>
          {(form.discipline || []).length >= 2 && (
            <div className="mt-2 space-y-1.5">
              <p className="text-[12px] text-slate-600">Approximate percentage of training time</p>
              {(form.discipline || []).map(disc => (
                <div key={disc} className="flex items-center gap-2">
                  <span className="text-[12px] text-slate-400 w-20 shrink-0">{disc}</span>
                  <input type="number" min="0" max="100"
                    value={(form.disciplinePct || {})[disc] ?? ""}
                    onChange={e => setForm(p => ({ ...p, disciplinePct: { ...(p.disciplinePct || {}), [disc]: Math.min(100, Math.max(0, Number(e.target.value))) } }))}
                    className="w-16 bg-slate-900/60 border border-slate-600/50 rounded-lg px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none" placeholder="%" />
                  <span className="text-[12px] text-slate-600">%</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div>
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1.5">Typical Training Split</label>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-[12px] text-slate-500 w-12 text-left">Indoor</span>
            <input type="range" min="0" max="100" step="10" value={form.indoorOutdoorSplit ?? 50}
              onChange={e => set("indoorOutdoorSplit", Number(e.target.value))}
              className="flex-1 h-1.5 rounded-full appearance-none bg-slate-700 accent-sky-500 cursor-pointer" />
            <span className="text-[12px] text-slate-500 w-12 text-right">Outdoor</span>
          </div>
          <div className="text-center text-[12px] text-slate-300">
            {(() => { const v = form.indoorOutdoorSplit ?? 50; return v === 50 ? '50% Indoor / 50% Outdoor' : v < 50 ? `${100 - v}% Indoor / ${v}% Outdoor` : `${v}% Outdoor / ${100 - v}% Indoor`; })()}
          </div>
        </div>
        <p className="text-[12px] text-slate-600">Grades are subjective interpretations of physical challenge, but let's track them 🙂</p>
        <div>
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Onsight Grade — Sport</label>
          <p className="text-[12px] text-slate-600 mb-1.5">Hardest grade you can climb first try with no beta</p>
          <select value={form.onsightGradeSport} onChange={e => set("onsightGradeSport", e.target.value)}
            className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none">
            <option value="">Select...</option>
            {SPORT_GRADES.map((g, i) => <option key={g} value={g} style={{ background: i % 2 === 0 ? "#1e293b" : "#0f172a" }}>{g}</option>)}
          </select>
        </div>
        <div>
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Flash Grade — Boulder</label>
          <p className="text-[12px] text-slate-600 mb-1.5">Hardest grade you can climb first try with no beta</p>
          <select value={form.flashGradeBoulder} onChange={e => set("flashGradeBoulder", e.target.value)}
            className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none">
            <option value="">Select...</option>
            {BOULDER_GRADES.map((g, i) => <option key={g} value={g} style={{ background: i % 2 === 0 ? "#1e293b" : "#0f172a" }}>{g}</option>)}
          </select>
        </div>
      </div>

      <div className="space-y-2 pt-2">
        <button onClick={save} className="w-full py-3 bg-sky-500 hover:bg-sky-600 text-white rounded-xl text-sm font-semibold transition-all">{isOnboarding ? "Save and start logging" : "Save Profile"}</button>
        {!onClose && <button onClick={skip} className="w-full py-2 text-slate-500 hover:text-slate-300 text-xs transition-all">Skip for now</button>}
      </div>
    </div>
  );

  if (isOnboarding) return content;

  if (onClose) return (
    <div className="fixed inset-0 z-[100] bg-slate-950/90 backdrop-blur-sm flex items-start justify-center overflow-y-auto" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <div className="w-full max-w-md mx-auto my-4">
        <div className="flex items-center justify-between px-4 pt-4 mb-2">
          <span className="text-sm font-semibold text-slate-300">Edit Profile</span>
          <button onClick={onClose}><X size={18} className="text-slate-500" /></button>
        </div>
        {content}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-950 overflow-y-auto" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700;1,9..40,400&display=swap" rel="stylesheet" />
      {content}
    </div>
  );
}

// ─── Main App ───
// Shown after opening a password reset link from an email.
function NewPasswordScreen({ onDone }) {
  const [pw, setPw] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const save = async () => {
    if (pw.length < 8) { setErr("Use at least 8 characters."); return; }
    setBusy(true); setErr("");
    const { error } = await withTimeout(supabase.auth.updateUser({ password: pw })).catch(error => ({ error }));
    setBusy(false);
    if (error) setErr(error.message === "timeout" ? "No reply from the server. Check your connection and try again." : error.message);
    else onDone();
  };
  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <div className="text-center space-y-4 px-8 max-w-sm w-full">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center mx-auto"><Mountain size={32} className="text-white" /></div>
        <h1 className="text-2xl font-bold text-slate-200">Choose a new password</h1>
        <input type={show ? "text" : "password"} autoComplete="new-password" value={pw} onChange={e => setPw(e.target.value)} onKeyDown={e => { if (e.key === "Enter") save(); }} placeholder="New password" aria-label="New password"
          className="w-full bg-slate-900/60 border border-slate-600/50 rounded-xl px-4 py-3 text-slate-200 focus:outline-none focus:border-sky-500/50 placeholder-slate-600" />
        <button onClick={() => setShow(v => !v)} className="text-xs text-sky-400 font-semibold">{show ? "Hide" : "Show"} password</button>
        {err && <p role="alert" className="text-xs text-red-400">{err}</p>}
        <button onClick={save} disabled={busy || !pw} className="w-full py-3 rounded-xl text-sm font-semibold bg-sky-500 text-white disabled:opacity-40">{busy ? "Saving..." : "Save and continue"}</button>
      </div>
    </div>
  );
}

export default function ClimbingTracker() {
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState(null);
  const [displayName, setDisplayName] = useState(null);
  // Auth form state
  const [authMode, setAuthMode] = useState(RESET_LINK_FAILED ? "forgot" : "signin"); // "signin" | "signup" | "forgot"
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authName, setAuthName] = useState("");
  const [authError, setAuthError] = useState(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [tab, setTab] = useState("home");
  const [tabOpts, setTabOpts] = useState({}); // where to land inside a tab, e.g. { section: "injury" }
  const go = (id, opts = {}) => {
    // The day you picked carries between pages. Tapping Home while on Home, or climbing live, goes back to today.
    if (opts.live || (id === "home" && tab === "home")) setSelectedDate(todayStr());
    setTabOpts(opts); setTab(id); window.scrollTo(0, 0);
  };
  const [selectedDate, setSelectedDate] = useState(todayStr());
  const [dailyData, setDailyData] = useState({});
  const [climbData, setClimbData] = useState({});
  const [assessData, setAssessData] = useState([]);
  const [injuryData, setInjuryData] = useState([]);
  const [settings, setSettings] = useState({ instrument: "Tindeq", unit: "lbs" });
  const [profile, setProfile] = useState(emptyProfile());
  const [showSettings, setShowSettings] = useState(false);
  const [showProfileEdit, setShowProfileEdit] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState(1);
  const [dataStatus, setDataStatus] = useState(null);
  const [failedTables, setFailedTables] = useState([]);
  const failedTablesRef = useRef([]);
  const initialized = useRef(false);
  const loadedUidRef = useRef(null); // uid whose data is currently loaded
  const saveTimers = useRef({});
  // Last version of each date-keyed log known to be on the server, for day-level saves.
  const lastSavedRef = useRef({});
  // Changes not yet confirmed by the server: { key: value }. Kept until a save succeeds.
  const pendingRef = useRef({});
  const savingRef = useRef({});
  const retryRef = useRef({ timer: null, delay: 0 });
  const loadedRef = useRef({}); // values exactly as loaded, so loading doesn't trigger a save
  const [unsaved, setUnsaved] = useState(false);
  const [dataReady, setDataReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const sessionRef = useRef(null);
  const [recovering, setRecovering] = useState(OPENED_FROM_RESET_LINK);
  const [authNote, setAuthNote] = useState(RESET_LINK_FAILED ? "That reset link has expired or was already used. Enter your email to get a new one." : "");

  // Coach View state — coachUsers is { id, username }[]
  const [coachUsers, setCoachUsers] = useState([]);
  const [coachViewUser, setCoachViewUser] = useState(null); // null | { id, username }
  const [coachData, setCoachData] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isFullAdmin, setIsFullAdmin] = useState(false);
  const [authReady, setAuthReady] = useState(false);

  // Work out who is signed in and load their data. Any failure or timeout shows the
  // "could not load" screen: never the empty profile form, which could be saved over
  // the athlete's stored profile.
  async function startUser(session) {
    const uid = session.user.id;
    setLiveOwner(uid);
    sessionRef.current = session;
    // Coach tab access comes from the database (admins / coach_access tables),
    // not user_metadata, which any user can edit for themselves.
    // Falls back to the old flag if the coach_role function isn't installed yet.
    const { data: role, error: roleErr } = await withTimeout(supabase.rpc('coach_role')).catch(error => ({ data: null, error }));
    const adminFlag = roleErr ? session.user.user_metadata?.isAdmin === true : !!role;
    setIsAdmin(adminFlag);
    setIsFullAdmin(roleErr ? adminFlag : role === 'admin');
    setAuthReady(true);
    // Supabase re-fires this callback (SIGNED_IN / TOKEN_REFRESHED) whenever the
    // tab regains focus. If this user's data is already loaded, treat it as a
    // session refresh only: no reload, no loading screen, no state reset.
    if (loadedUidRef.current === uid && initialized.current) return;
    setUserId(uid);
    setLoadError(false);
    setLoading(true);
    let name;
    try { name = await withTimeout(getProfile(uid)); }
    catch (e) { console.error("Profile lookup failed:", e); setLoadError(true); setLoading(false); return; }
    if (name) {
      setDisplayName(name);
      await loadDataForUser(uid);
    } else {
      // Authenticated but no profile yet: the display-name screen will show
      setLoading(false);
    }
  }

  // Listen to Supabase auth state changes
  useEffect(() => {
    let sawSession = false;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") setRecovering(true);
      if (session?.user) {
        sawSession = true;
        // Supabase holds its auth lock while this callback runs, so any request made
        // inside it can deadlock. Hand the work to the next tick instead.
        setTimeout(() => startUser(session), 0);
      } else {
        sessionRef.current = null;
        setUserId(null);
        setDisplayName(null);
        setIsAdmin(false);
        setAuthReady(true);
        initialized.current = false; lastSavedRef.current = {};
        loadedUidRef.current = null; loadedRef.current = {};
        Object.values(saveTimers.current).forEach(clearTimeout);
        clearTimeout(retryRef.current.timer);
        pendingRef.current = {}; setUnsaved(false);
        setDataReady(false); setLoadError(false);
        setFailedTables([]); failedTablesRef.current = [];
        setDailyData({});
        setClimbData({});
        setAssessData([]);
        setInjuryData([]);
        setSettings({ instrument: "Tindeq", unit: "lbs" });
        setProfile(emptyProfile());
        setLoading(false);
      }
    });
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!session) { setLoading(false); setAuthReady(true); }
    });
    // If sign-in status itself can't be worked out in 8 s, show the sign-in screen
    // rather than an endless spinner. Once a user is known, loading has its own timeout.
    const launchTimeout = setTimeout(() => { if (!sawSession) setLoading(false); }, 8000);
    return () => { subscription.unsubscribe(); clearTimeout(launchTimeout); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load data for a user, with a timeout so a slow network never leaves the app
  // stuck on the loading screen.
  async function loadDataForUser(uid) {
    setLoadError(false);
    setLoading(true);
    try {
      const data = await withTimeout(loadUserData(uid));
      const failed = data.failedTables || [];
      setFailedTables(failed);
      failedTablesRef.current = failed;
      // Clean up stale Rest sessions that have leftover duration/RPE from before the fix
      const cleanedDaily = {};
      for (const [date, dayVal] of Object.entries(data.daily || {})) {
        if (dayVal.sessions?.some(s => s.sessionType === 'Rest' && (s.sessionDuration || s.sessionRPE))) {
          cleanedDaily[date] = {
            ...dayVal,
            sessions: dayVal.sessions.map(s =>
              s.sessionType === 'Rest' ? { ...s, sessionDuration: '', sessionRPE: '' } : s
            ),
            sessionLoad: 0,
          };
        } else {
          cleanedDaily[date] = dayVal;
        }
      }
      setDailyData(cleanedDaily);
      // Persist cleaned data back so Supabase doesn't return stale Rest load values on next load
      const hadStaleData = Object.keys(cleanedDaily).some(
        date => data.daily[date] !== cleanedDaily[date]
      );
      if (hadStaleData) dbSet('daily_logs', uid, cleanedDaily, failed);
      setClimbData(data.climbs);
      lastSavedRef.current = { daily: cleanedDaily, climbs: data.climbs };
      setAssessData(data.assess);
      setInjuryData(data.injury);
      const sett = { instrument: 'Tindeq', unit: 'lbs', ...data.settings };
      setSettings(sett);
      let prof = data.profile;
      if (!failed.includes('athlete_data')) {
        // Strip stale _lastKey from nudgeState (written by an older version)
        if (prof.nudgeState && '_lastKey' in prof.nudgeState) {
          const { _lastKey, ...rest } = prof.nudgeState;
          prof = { ...prof, nudgeState: rest };
        }
        // Migrate discipline from old string format to array
        if (typeof prof.discipline === "string") {
          const d = prof.discipline;
          prof = { ...prof, discipline: d === "All" ? ["Bouldering", "Sport", "Trad", "Speed"] : d ? [d] : [] };
        }
        // Existing user who completed old profile setup — mark onboarding done, no overlay
        if (prof.completed && !prof.onboardingComplete) {
          prof = { ...prof, onboardingComplete: true };
        }
      }
      setProfile(prof);
      loadedRef.current = { daily: cleanedDaily, climbs: data.climbs, assess: data.assess, injury: data.injury, settings: sett, profile: prof };

      if (!failed.includes('athlete_data')) {
        if (prof !== data.profile) dbSet('athlete_data', uid, prof, failed);
        if (!prof.onboardingComplete) {
          setShowOnboarding(true);
          setOnboardingStep(1);
        }
      }
      // When athlete_data failed, the full-screen error state (rendered elsewhere) handles it —
      // no onboarding, no setup screen. Otherwise, warn if any other table failed to load.
      if (!failed.includes('athlete_data') && failed.length > 0) {
        showStatus("error", "Some of your data did not load. Refresh before logging.", true);
      }
      initialized.current = true;
      setDataReady(true);
      loadedUidRef.current = uid;
    } catch (e) {
      console.error("Load failed:", e);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }

  async function handleSignIn() {
    setAuthError(null); setAuthLoading(true);
    const { error } = await supabase.auth.signInWithPassword({ email: authEmail, password: authPassword });
    if (error) { setAuthError(error.message); setAuthLoading(false); }
  }

  async function handleSignUp() {
    if (!authName.trim()) { setAuthError("Display name is required"); return; }
    setAuthError(null); setAuthLoading(true);
    const { data, error } = await supabase.auth.signUp({ email: authEmail, password: authPassword });
    if (error) { setAuthError(error.message); setAuthLoading(false); return; }
    if (data.user) await upsertProfile(data.user.id, authName.trim());
    setAuthLoading(false);
  }

  // Email a reset link. The reply is the same whether or not the address has an
  // account, so it can't be used to find out who uses Summit.
  async function handleForgot() {
    setAuthError(null); setAuthNote(""); setAuthLoading(true);
    const { error } = await supabase.auth.resetPasswordForEmail(authEmail.trim(), { redirectTo: window.location.origin });
    setAuthLoading(false);
    if (error) setAuthError(/rate limit|seconds/i.test(error.message) ? "Too many reset emails just now. Wait a few minutes and try again." : error.message);
    else setAuthNote("If that email has an account, a reset link is on its way. Check your spam folder too.");
  }

  async function handleSignOut() {
    // A live session still running is saved first, so nothing is left on this phone.
    const running = !previewMode && initialized.current ? readActiveLiveSession() : null;
    if (running) {
      if (running.climbs?.length || running.journal?.trim()) {
        if (!window.confirm("You have a live session running. Save it and sign out?")) return;
        const grades = { boulder: BOULDER_GRADES, sport: SPORT_GRADES };
        const done = running.phase === "summary" ? running : finishSession(running, grades, { auto: true });
        saveLiveSession(done, summarizeLiveSession(done, grades));
        await new Promise(r => setTimeout(r, 100)); // let the change reach the save queue
      }
      clearActiveLiveSession();
    }
    // Don't drop changes that haven't reached the server.
    if (Object.keys(pendingRef.current).length) {
      await Promise.all(Object.keys(pendingRef.current).map(flushSave));
      if (Object.keys(pendingRef.current).length && !window.confirm("Some changes aren't saved yet. Sign out and lose them?")) return;
    }
    initialized.current = false;
    await supabase.auth.signOut();
    setTab("home");
  }

  // Debounced save: batches rapid edits into one request per table. A change stays in
  // pendingRef until the server confirms it, and failed saves retry on their own.
  const TABLE_MAP = { daily: "daily_logs", climbs: "climb_logs", assess: "assessments", injury: "injury_logs", settings: "settings", profile: "athlete_data" };
  const flushSave = useCallback(async (key) => {
    clearTimeout(saveTimers.current[key]);
    if (!initialized.current || !userId || !(key in pendingRef.current) || savingRef.current[key]) return;
    const table = TABLE_MAP[key];
    const value = pendingRef.current[key];
    if (failedTablesRef.current.includes(table)) {
      delete pendingRef.current[key];
      showStatus("error", "Not saved, because this data did not load. Refresh and try again.", true);
      return;
    }
    savingRef.current[key] = true;
    let ok = false;
    try {
      if (key === "daily" || key === "climbs") {
        const res = await withTimeout(dbMergeDays(table, lastSavedRef.current[key], value));
        ok = res === "ok" || (res === "missing" && await withTimeout(dbSet(table, userId, value, failedTablesRef.current)));
        if (ok) lastSavedRef.current[key] = value;
      } else {
        ok = await withTimeout(dbSet(table, userId, value, failedTablesRef.current));
      }
    } catch (e) { console.error(`Save failed (${table}):`, e); }
    savingRef.current[key] = false;
    if (!initialized.current) return; // signed out meanwhile
    if (ok) {
      const newer = pendingRef.current[key] !== value;
      if (!newer) delete pendingRef.current[key];
      if (!Object.keys(pendingRef.current).length) { clearTimeout(retryRef.current.timer); retryRef.current.delay = 0; setUnsaved(false); }
      if (newer) flushSave(key);
    } else {
      setUnsaved(true);
      // Retry after 5 s, then 10, 20... up to once a minute.
      const delay = Math.min(60000, (retryRef.current.delay || 2500) * 2);
      retryRef.current.delay = delay;
      clearTimeout(retryRef.current.timer);
      retryRef.current.timer = setTimeout(() => Object.keys(pendingRef.current).forEach(flushSave), delay);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);
  const saveAllNow = useCallback(() => Object.keys(pendingRef.current).forEach(flushSave), [flushSave]);
  const debouncedSave = useCallback((key, value) => {
    if (!initialized.current || !userId || !TABLE_MAP[key]) return;
    if (loadedRef.current[key] === value) return; // just loaded, nothing to save
    delete loadedRef.current[key];
    pendingRef.current[key] = value;
    clearTimeout(saveTimers.current[key]);
    saveTimers.current[key] = setTimeout(() => flushSave(key), 500);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, flushSave]);

  // Save straight away when signal returns or the app is put away, and warn before
  // closing the page with unsaved changes.
  useEffect(() => {
    const onHide = () => saveAllNow();
    const onLeave = (e) => { if (Object.keys(pendingRef.current).length) { saveAllNow(); e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("online", onHide);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onLeave);
    return () => { window.removeEventListener("online", onHide); document.removeEventListener("visibilitychange", onHide); window.removeEventListener("beforeunload", onLeave); };
  }, [saveAllNow]);

  useEffect(() => { debouncedSave("daily", dailyData); }, [dailyData, debouncedSave]);
  useEffect(() => { debouncedSave("climbs", climbData); }, [climbData, debouncedSave]);
  useEffect(() => { debouncedSave("assess", assessData); }, [assessData, debouncedSave]);
  useEffect(() => { debouncedSave("injury", injuryData); }, [injuryData, debouncedSave]);
  useEffect(() => { debouncedSave("settings", settings); }, [settings, debouncedSave]);
  useEffect(() => { debouncedSave("profile", profile); }, [profile, debouncedSave]);

  // Load Coach View user list
  useEffect(() => {
    if (tab !== "coach") return;
    const loadCoachUsers = async () => {
      if (isAdmin) {
        const { data, error } = await supabase
          .from('profiles')
          .select('id, username')
          .order('username');
        if (error) { console.error('Admin load error:', error); return; }
        setCoachUsers(data || []);
      } else {
        const users = await getAllUsers();
        setCoachUsers(users);
      }
    };
    loadCoachUsers();
  }, [tab, isAdmin]);

  const updateDay = useCallback((date, field, value) => {
    setDailyData(prev => ({ ...prev, [date]: { ...(prev[date] || emptyDay()), [field]: value } }));
  }, []);

  // Cross-populate: daily marker → climb baseline
  useEffect(() => {
    const dd = dailyData[selectedDate]; if (!dd) return;
    const dc = climbData[selectedDate]; if (!dc) return;
    const inst = dd.markerType || settings.instrument;
    if (inst === "Tindeq") {
      const gf = gripFields("tindeq", dd.tindeqGripType, dd.tindeqIntensity);
      const valL = dd[gf.L]; const valR = dd[gf.R];
      if ((valL || valR) && (dc.baselineL == null || dc.baselineL === "") && (dc.baselineR == null || dc.baselineR === "")) {
        setClimbData(prev => ({ ...prev, [selectedDate]: { ...prev[selectedDate], baselineL: valL || "", baselineR: valR || "", baselineInstrument: "Tindeq", baselineGripType: dd.tindeqGripType || "Half Crimp", baselineIntensity: dd.tindeqIntensity || "Try Hard" } }));
      }
    }
    if (inst === "Dynamometer" && (dd.gripL || dd.gripR) && (dc.baselineGripL == null || dc.baselineGripL === "") && (dc.baselineGripR == null || dc.baselineGripR === "")) {
      setClimbData(prev => ({ ...prev, [selectedDate]: { ...prev[selectedDate], baselineGripL: dd.gripL || "", baselineGripR: dd.gripR || "", baselineInstrument: "Dynamometer" } }));
    }
  }, [dailyData, selectedDate, climbData, settings.instrument]);

  const day = dailyData[selectedDate] || emptyDay();
  const sleepScore = hoursToScore(day.sleepDuration);
  const wf = [day.sleepQuality, sleepScore || "", day.soreness, day.fingerSoreness, day.stress, day.motivation];
  const wFilled = wf.filter(v => v !== "" && v !== 0);
  const wellnessTotal = wFilled.reduce((a, b) => a + Number(b), 0);
  const wellnessCount = wFilled.length;
  // Backward compat: migrate old single-session data into sessions array
  const daySessions = useMemo(() => {
    const d = dailyData[selectedDate] || emptyDay();
    if (d.sessions && d.sessions.length > 0) return d.sessions;
    // Old format: single session fields at top level
    if (d.sessionDuration || d.sessionRPE || d.sessionType) {
      return [{ sessionType: d.sessionType || "", sessionDuration: d.sessionDuration || "", sessionRPE: d.sessionRPE || "", notes: "" }];
    }
    return [];
  }, [dailyData, selectedDate]);

  const sessionLoad = dayLoad(dailyData[selectedDate]);
  // Keep the stored copy (used in exports) in step, including when it drops to 0.
  useEffect(() => {
    const d = dailyData[selectedDate];
    if (d && (Number(d.sessionLoad) || 0) !== sessionLoad)
      setDailyData(prev => prev[selectedDate] ? { ...prev, [selectedDate]: withLoad(prev[selectedDate]) } : prev);
  }, [sessionLoad, selectedDate, dailyData]);

  const datesSorted = useMemo(() => Object.keys(dailyData).sort(), [dailyData]);
  const ewmaData = useMemo(() => computeEWMA(dailyData, datesSorted, profile?.gapDecayRanges), [dailyData, datesSorted, profile?.gapDecayRanges]);
  const fingerEWMAData = useMemo(() => computeFingerEWMA(dailyData, datesSorted), [dailyData, datesSorted]);

  const [previewMode, setPreviewMode] = useState(false);
  const sampleData = useMemo(() => generateSampleData(), []);
  const displayDatesSorted = previewMode ? Object.keys(sampleData.daily).sort() : datesSorted;
  const displayDailyData = previewMode ? sampleData.daily : dailyData;
  const displayEwmaData = useMemo(() => previewMode ? computeEWMA(sampleData.daily, displayDatesSorted) : ewmaData, [previewMode, sampleData, displayDatesSorted, ewmaData]);
  const displayClimbData = previewMode ? sampleData.climbs : climbData;
  const displayFingerEWMAData = useMemo(() => previewMode
    ? computeFingerEWMA(sampleData.daily, Object.keys(sampleData.daily).sort())
    : fingerEWMAData, [previewMode, sampleData, fingerEWMAData]);
  const displayAssessData = previewMode ? sampleData.assess : assessData;

  const [gapPromptDismissed, setGapPromptDismissed] = useState(false);
  const daysSinceLastLog = useMemo(() => {
    if (!datesSorted.length) return 0;
    const lastLogged = new Date(datesSorted[datesSorted.length - 1]);
    const today = new Date(todayStr());
    return Math.round((today - lastLogged) / 86400000);
  }, [datesSorted]);
  // The "use my last 21 days" option needs at least 21 logged days to draw on.
  const canUseHistory = datesSorted.length >= BASELINE_DAYS;
  const showGapPrompt = daysSinceLastLog >= 5 &&
    (!profile?.lastGapResolvedDate || profile.lastGapResolvedDate < datesSorted[datesSorted.length - 1]) &&
    !gapPromptDismissed;
  const resolveGap = (choice) => {
    const gapStart = datesSorted[datesSorted.length - 1];
    const gapEnd = todayStr();
    setProfile(p => ({
      ...p,
      lastGapResolvedDate: todayStr(),
      gapBaselineResetUntil: addDays(todayStr(), 14),
      lastGapChoice: choice,
      // 'history': keep everything from the last 21+ days of logging. Load carries on
      // without decaying through the break, and the wellness baseline is used straight
      // away (no 14-day rebuild window).
      ...(choice === 'history' ? { gapBaselineResetUntil: null } : {}),
      ...(choice === 'rested' ? { gapDecayRanges: [...(p.gapDecayRanges || []), { start: gapStart, end: gapEnd }] } : {}),
    }));
    setGapPromptDismissed(true);
  };

  const loadTrajectory = useMemo(() => {
    const relevantDates = datesSorted.filter(d => d <= selectedDate);
    const recentAcute = relevantDates.slice(-7).map(d => ewmaData[d]?.acute || 0);
    if (recentAcute.filter(v => v > 0).length < 5) return null;

    const slope = (recentAcute[recentAcute.length - 1] - recentAcute[0]) / recentAcute.length;

    const historicalSlopes = [];
    for (let i = 7; i < relevantDates.length; i++) {
      const window = relevantDates.slice(i - 7, i).map(d => ewmaData[d]?.acute || 0);
      if (window.filter(v => v > 0).length >= 5) {
        historicalSlopes.push((window[window.length - 1] - window[0]) / 7);
      }
    }
    if (historicalSlopes.length < 10) return null;

    const stats = rollingStats(historicalSlopes);
    if (!stats || stats.sd === 0) return null;

    const z = zScore(slope, stats.mean, stats.sd);
    if (z < 1.5) return null;

    const arrow = z >= 2.0 ? "↑↑" : "↑";
    const label = z >= 2.5
      ? "building far faster than you usually do"
      : z >= 2.0
        ? "building much faster than you usually do"
        : "building faster than you usually do";

    return { z: Math.round(z * 10) / 10, arrow, label, isUnusual: true };
  }, [ewmaData, datesSorted, selectedDate]);

  const fingerLoad = useMemo(() => {
    const sessions = day.sessions?.length > 0 ? day.sessions : daySessions;
    return sessions.reduce((sum, s) => {
      if (!FINGER_SESSIONS.includes(s.sessionType) || !s.sessionDuration || !s.sessionRPE) return sum;
      return sum + (Number(s.sessionDuration) || 0) * (Number(s.sessionRPE) || 0);
    }, 0);
  }, [day, daySessions]);

  const morningMarker30DayAvg = useMemo(() => {
    const mt = day.markerType || 'Tindeq';
    const cutoff = new Date(selectedDate + 'T12:00:00');
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    const vals = datesSorted
      .filter(d => d >= cutoffStr && d < selectedDate)
      .map(d => {
        const dd = dailyData[d];
        if (!dd || (dd.markerType || 'Tindeq') !== mt) return null;
        return dayMarkerAvg(dd, mt);
      })
      .filter(v => v && v > 0);
    if (vals.length < 5) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10;
  }, [dailyData, datesSorted, selectedDate, day.markerType]);

  const weekOnOffSplit = useMemo(() => {
    const last7 = datesInRange(datesSorted, 7, todayStr());
    let onWall = 0, offWall = 0;
    last7.forEach(d => {
      const sessions = dailyData[d]?.sessions || [];
      sessions.forEach(s => {
        if (!s.sessionDuration || s.sessionType === "Rest") return;
        if (FINGER_SESSIONS.includes(s.sessionType)) onWall += Number(s.sessionDuration) || 0;
        else offWall += Number(s.sessionDuration) || 0;
      });
    });
    const total = onWall + offWall;
    return total > 0 ? { onWall: Math.round(onWall / total * 100), offWall: Math.round(offWall / total * 100) } : null;
  }, [dailyData, datesSorted]);
  const displayWeekOnOffSplit = useMemo(() => previewMode
    ? (() => {
        const last7 = datesInRange(Object.keys(sampleData.daily).sort(), 7, todayStr());
        let onWall = 0, offWall = 0;
        last7.forEach(d => {
          const sessions = sampleData.daily[d]?.sessions || [];
          sessions.forEach(s => {
            if (!s.sessionDuration || s.sessionType === 'Rest') return;
            if (FINGER_SESSIONS.includes(s.sessionType)) onWall += Number(s.sessionDuration) || 0;
            else offWall += Number(s.sessionDuration) || 0;
          });
        });
        const total = onWall + offWall;
        return total > 0 ? { onWall: Math.round(onWall / total * 100), offWall: Math.round(offWall / total * 100) } : null;
      })()
    : weekOnOffSplit, [previewMode, sampleData, weekOnOffSplit]);
  const todayEWMA = ewmaData[selectedDate] || { acute: 0, chronic: 0, ratio: 0 };

  const openInjuries = useMemo(() => activeInjuries(injuryData, selectedDate, injuryCondName, maxPainOfEntry), [injuryData, selectedDate]);
  // For the reminder before hard pulls: today's injuries, whichever day is on screen, and milder pain too.
  const pullingInjuries = useMemo(() => activeInjuries(injuryData, todayStr(), injuryCondName, maxPainOfEntry, { minPain: 1 }).filter(x => x.pulling), [injuryData]);
  const readiness = useMemo(() => {
  const getReadiness = () => {
    if (wellnessCount < 4) return { color: "gray", summary: "Not enough wellness data today", items: [], positiveItems: [], isBaseline: false, baselineDay: 0 };

    // Count days with data
    const daysWithData = datesSorted.filter(d => {
      const dd = dailyData[d];
      return dd && [dd.sleepQuality, dd.sleepDuration, dd.soreness, dd.fingerSoreness, dd.stress, dd.motivation].filter(v => v !== "").length >= 4;
    }).length;
    const isBaseline = daysWithData < BASELINE_DAYS;

    // Force marker deviation
    const mt = day.markerType || "Tindeq";
    const forceVals = datesSorted.filter(d => d < selectedDate).map(d => dayMarkerAvg(dailyData[d], mt)).filter(v => v > 0);
    const curForce = dayMarkerAvg(day, mt);
    let forceZFlag = null;
    if (forceVals.length >= 5 && curForce > 0) {
      const fStats = rollingStats(forceVals, 14);
      if (fStats && fStats.sd > 0) {
        const fz = zScore(curForce, fStats.mean, fStats.sd);
        if (fz < -1.5) forceZFlag = { label: "Force", arrow: "↓↓", z: fz, pct: Math.round(((curForce - fStats.mean) / fStats.mean) * 100) };
        else if (fz < -1) forceZFlag = { label: "Force", arrow: "↓", z: fz, pct: Math.round(((curForce - fStats.mean) / fStats.mean) * 100) };
      } else {
        const slice14 = forceVals.slice(-14);
        if (slice14.length) {
          const avg14 = slice14.reduce((a, b) => a + b, 0) / slice14.length;
          const pctDrop = (curForce - avg14) / avg14;
          if (pctDrop < -0.15) forceZFlag = { label: "Force", arrow: "↓↓", z: null, pct: Math.round(pctDrop * 100) };
          else if (pctDrop < -0.1) forceZFlag = { label: "Force", arrow: "↓", z: null, pct: Math.round(pctDrop * 100) };
        }
      }
    }

    // During baseline period, use simplified logic
    if (isBaseline) {
      const flagged = [];
      if (forceZFlag) flagged.push(forceZFlag);
      const allFlagged = wellnessTotal < 36 ? [{ label: "Wellness", arrow: wellnessTotal < 30 ? "↓↓" : "↓", z: null, pct: null }, ...flagged] : flagged;
      const fc = allFlagged.length;
      const bColor = fc >= 2 ? "red" : fc > 0 ? "yellow" : "gray";
      const bSummary = fc > 0
        ? `${fc} thing${fc > 1 ? "s" : ""} lower than expected`
        : "Looking good: everything is around your usual";
      return { color: bColor, summary: bSummary, items: allFlagged, positiveItems: [], isBaseline: true, baselineDay: daysWithData };
    }

    // Z-score per wellness item
    const flaggedItems = [];
    WELLNESS_ITEMS.forEach(item => {
      const vals = datesSorted.filter(d => d < selectedDate).map(d => {
        const dd = dailyData[d]; if (!dd) return null;
        const v = item.isHours ? hoursToScore(dd[item.key]) : Number(dd[item.key]);
        return (v && v > 0) ? v : null;
      }).filter(v => v !== null);

      const currentVal = item.isHours ? hoursToScore(day[item.key]) : Number(day[item.key]);
      if (!currentVal || vals.length < 7) return;

      const stats = rollingStats(vals);
      if (!stats || stats.sd === 0) return;

      const z = zScore(currentVal, stats.mean, stats.sd);
      if (z < -1) {
        const arrow = z < -1.5 ? (item.invertArrow ? "↑↑" : "↓↓") : (item.invertArrow ? "↑" : "↓");
        flaggedItems.push({ label: item.label, arrow, z });
      }
    });

    if (forceZFlag) flaggedItems.push(forceZFlag);
    if (loadTrajectory?.isUnusual) {
      flaggedItems.push({
        label: `Load is ${loadTrajectory.label}`,
        arrow: null,
        z: null,
        pct: null,
        fullLabel: true,
      });
    }

    // Positive markers detection
    const positiveItems = [];
    WELLNESS_ITEMS.forEach(item => {
      const vals = datesSorted.filter(d => d < selectedDate).map(d => {
        const dd = dailyData[d]; if (!dd) return null;
        const v = item.isHours ? hoursToScore(dd[item.key]) : Number(dd[item.key]);
        return (v && v > 0) ? v : null;
      }).filter(v => v !== null);
      const currentVal = item.isHours ? hoursToScore(day[item.key]) : Number(day[item.key]);
      if (!currentVal || vals.length < 7) return;
      const stats = rollingStats(vals);
      if (!stats || stats.sd === 0) return;
      const z = zScore(currentVal, stats.mean, stats.sd);
      if (z > 1.0) {
        const arrow = item.invertArrow ? "↓" : "↑";
        positiveItems.push({ label: item.label, arrow, z });
      }
    });

    const severeCount = flaggedItems.filter(i => i.arrow && i.arrow.length === 2).length
      + (loadTrajectory?.z >= 2.0 ? 1 : 0);
    const totalFlagged = flaggedItems.length;
    const flagCount = totalFlagged;
    const positiveCount = positiveItems.length;

    // Summary line — lead negative when severe, lead positive when minor flags
    const leadNegative = severeCount >= 2 || totalFlagged >= 3;
    let summary;
    if (leadNegative) {
      summary = `${totalFlagged} thing${totalFlagged > 1 ? "s" : ""} worse than your usual`;
    } else if (totalFlagged === 1) {
      summary = "Mostly around your usual, 1 thing to note";
    } else if (totalFlagged === 0 && positiveItems.length > 0) {
      summary = `${positiveItems.length} thing${positiveItems.length > 1 ? "s" : ""} better than your usual`;
    } else {
      summary = "Looking good: everything is around your usual";
    }

    // Color
    const color = severeCount >= 2 || (totalFlagged >= 3) || (severeCount >= 1 && totalFlagged >= 2)
      ? "red"
      : totalFlagged > 0
        ? "yellow"
        : positiveItems.length > 0
          ? "green"
          : "gray";

    return { color, summary, items: flaggedItems, positiveItems, isBaseline: false, baselineDay: daysWithData };
  };
  return withInjuries(getReadiness(), openInjuries);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openInjuries, dailyData, selectedDate, settings.instrument, wellnessCount, wellnessTotal, day, datesSorted]);

  const positiveCues = useMemo(() => {
    const getPositiveCues = () => {
      const cues = [];

      // Rest day yesterday
      const yesterday = shiftDay(selectedDate, -1); // the calendar day, not the last logged one
      if (dailyData[yesterday]) {
        const ySessions = dailyData[yesterday]?.sessions || [];
        const wasRest = ySessions.length > 0 && ySessions.every(s => s.sessionType === "Rest");
        const wasOffWall = ySessions.length > 0 && ySessions.every(s =>
          !["Bouldering — Power","Bouldering — Power Endurance","Sport Climbing — Rope","Sport Climbing — Circuit","Hangboard"].includes(s.sessionType)
        );
        if (wasRest) cues.push({ text: "Nice job resting yesterday" });
        else if (wasOffWall) cues.push({ text: "Nice job taking time away from the wall yesterday" });
      }

      // Sleep above norm 3+ consecutive days
      const sleepStreak = (() => {
        let streak = 0;
        for (let i = datesSorted.indexOf(selectedDate) - 1; i >= 0; i--) {
          const d = datesSorted[i];
          const dd = dailyData[d]; if (!dd) break;
          const v = hoursToScore(dd.sleepDuration);
          if (!v) break;
          const vals = datesSorted.slice(0, i).map(x => hoursToScore(dailyData[x]?.sleepDuration) || 0).filter(x => x > 0);
          const stats = rollingStats(vals);
          if (!stats) break;
          if (zScore(v, stats.mean, stats.sd) > 0.5) streak++;
          else break;
        }
        return streak;
      })();
      if (sleepStreak >= 3) cues.push({ text: `${sleepStreak} nights of solid sleep in a row` });

      // Finger soreness below norm 3+ consecutive days
      const fingerStreak = (() => {
        let streak = 0;
        for (let i = datesSorted.indexOf(selectedDate) - 1; i >= 0; i--) {
          const d = datesSorted[i];
          const dd = dailyData[d]; if (!dd) break;
          const v = Number(dd.fingerSoreness);
          if (!v) break;
          const vals = datesSorted.slice(0, i).map(x => Number(dailyData[x]?.fingerSoreness) || 0).filter(x => x > 0);
          const stats = rollingStats(vals);
          if (!stats) break;
          if (zScore(v, stats.mean, stats.sd) > 0.5) streak++;
          else break;
        }
        return streak;
      })();
      if (fingerStreak >= 3) cues.push({ text: `Fingers feeling fresh — ${fingerStreak} days below your usual soreness` });

      // Muscle soreness below norm 3+ consecutive days
      const sorenessStreak = (() => {
        let streak = 0;
        for (let i = datesSorted.indexOf(selectedDate) - 1; i >= 0; i--) {
          const d = datesSorted[i];
          const dd = dailyData[d]; if (!dd) break;
          const v = Number(dd.soreness);
          if (!v) break;
          const vals = datesSorted.slice(0, i).map(x => Number(dailyData[x]?.soreness) || 0).filter(x => x > 0);
          const stats = rollingStats(vals);
          if (!stats) break;
          if (zScore(v, stats.mean, stats.sd) > 0.5) streak++;
          else break;
        }
        return streak;
      })();
      if (sorenessStreak >= 3) cues.push({ text: `Body feeling recovered — ${sorenessStreak} days of low muscle soreness` });

      // Motivation above norm 3+ consecutive days
      const motivationStreak = (() => {
        let streak = 0;
        for (let i = datesSorted.indexOf(selectedDate) - 1; i >= 0; i--) {
          const d = datesSorted[i];
          const dd = dailyData[d]; if (!dd) break;
          const v = Number(dd.motivation);
          if (!v) break;
          const vals = datesSorted.slice(0, i).map(x => Number(dailyData[x]?.motivation) || 0).filter(x => x > 0);
          const stats = rollingStats(vals);
          if (!stats) break;
          if (zScore(v, stats.mean, stats.sd) > 0.5) streak++;
          else break;
        }
        return streak;
      })();
      if (motivationStreak >= 3) cues.push({ text: `Motivation above your norm ${motivationStreak} days running` });

      return cues;
    };
    return getPositiveCues();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dailyData, selectedDate, datesSorted]);

  const restPattern = useMemo(() => {
    const isFullRestDay = (d) => {
      const sessions = dailyData[d]?.sessions || [];
      return sessions.length > 0 && sessions.every(s => s.sessionType === "Rest");
    };

    const isActiveRecoveryDay = (d) => {
      const sessions = dailyData[d]?.sessions || [];
      const activeTypes = ["Mobility", "Cardio", "Conditioning", "Antagonist"];
      return sessions.length > 0 &&
        sessions.every(s => activeTypes.includes(s.sessionType)) &&
        !sessions.some(s => FINGER_SESSIONS.includes(s.sessionType));
    };

    const allDates = datesSorted.filter(d => d <= selectedDate);
    const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

    let lastFullRest = null, lastActiveRecovery = null;
    for (let i = allDates.length - 2; i >= 0; i--) {
      if (!lastFullRest && isFullRestDay(allDates[i])) lastFullRest = allDates[i];
      if (!lastActiveRecovery && isActiveRecoveryDay(allDates[i])) lastActiveRecovery = allDates[i];
      if (lastFullRest && lastActiveRecovery) break;
    }

    const daysSinceFullRest = lastFullRest ? daysBetween(lastFullRest, selectedDate) : null;
    const daysSinceActiveRecovery = lastActiveRecovery ? daysBetween(lastActiveRecovery, selectedDate) : null;

    const recentRestDays = datesSorted
      .filter(d => d <= selectedDate && isFullRestDay(d))
      .filter(d => daysBetween(d, selectedDate) <= 90);

    const gaps = [];
    for (let i = 1; i < recentRestDays.length; i++) {
      const gap = daysBetween(recentRestDays[i - 1], recentRestDays[i]);
      if (gap <= 14) gaps.push(gap);
    }
    const avgGap = gaps.length >= 3
      ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length)
      : 4;

    const deviation = daysSinceFullRest !== null ? daysSinceFullRest - avgGap : null;

    return { daysSinceFullRest, daysSinceActiveRecovery, avgGap, deviation };
  }, [dailyData, datesSorted, selectedDate]);

  const deloadStatus = useMemo(() => {
    const weeklyLoads = {};
    datesSorted.forEach(d => {
      const date = new Date(d + "T12:00:00");
      const day = date.getDay();
      const monday = new Date(date);
      monday.setDate(date.getDate() - (day === 0 ? 6 : day - 1));
      const weekKey = monday.toISOString().slice(0, 10);
      const sessions = dailyData[d]?.sessions || [];
      const load = sessions.reduce((sum, s) => {
        if (s.sessionType === "Rest" || !s.sessionDuration || !s.sessionRPE) return sum;
        return sum + (Number(s.sessionDuration) || 0) * (Number(s.sessionRPE) || 0);
      }, 0);
      weeklyLoads[weekKey] = (weeklyLoads[weekKey] || 0) + load;
    });

    const weeks = Object.entries(weeklyLoads).sort(([a], [b]) => a.localeCompare(b));
    if (weeks.length < 5) return { weeksSinceDeload: null, isCurrentDeload: false, deloadTargetLow: 0, deloadTargetHigh: 0, currentWeekKey: null };

    const today = new Date(selectedDate + "T12:00:00");
    const dayOfWeek = today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
    const currentWeekKey = monday.toISOString().slice(0, 10);

    const inDeloadWindow = (checkDate) =>
      (profile?.deloadWeeks || []).some(startDate => {
        const diff = Math.round((new Date(checkDate + 'T12:00:00') - new Date(startDate + 'T12:00:00')) / 86400000);
        return diff >= 0 && diff <= 6;
      });

    // Average weekly load from last 4 complete weeks — must be declared before isDeloadWeek
    const last4WeeksLoad = (() => {
      const todayD = new Date(selectedDate + 'T12:00:00');
      const weekTotals = [];
      for (let w = 1; w <= 4; w++) {
        const weekEnd = new Date(todayD);
        weekEnd.setDate(todayD.getDate() - w * 7);
        const weekStart = new Date(weekEnd);
        weekStart.setDate(weekEnd.getDate() - 7);
        const weekStartStr = weekStart.toISOString().slice(0, 10);
        const weekEndStr = weekEnd.toISOString().slice(0, 10);
        const weekLoad = datesSorted
          .filter(d => d >= weekStartStr && d < weekEndStr)
          .reduce((sum, d) => {
            const sessions = dailyData[d]?.sessions || [];
            return sum + sessions.reduce((s2, sess) => {
              if (sess.sessionType === 'Rest' || !sess.sessionDuration || !sess.sessionRPE) return s2;
              return s2 + (Number(sess.sessionDuration) || 0) * (Number(sess.sessionRPE) || 0);
            }, 0);
          }, 0);
        if (weekLoad > 0) weekTotals.push(weekLoad);
      }
      if (weekTotals.length === 0) return 0;
      return Math.round(weekTotals.reduce((a, b) => a + b, 0) / weekTotals.length);
    })();

    const deloadTargetLow = Math.round(last4WeeksLoad * 0.4);
    const deloadTargetHigh = Math.round(last4WeeksLoad * 0.6);

    const isDeloadWeek = (weekKey, weekLoad) => {
      const idx = weeks.findIndex(([k]) => k === weekKey);
      if (idx < 4) return false;
      const autoDetected = weekLoad > 0 && last4WeeksLoad > 0 && weekLoad < last4WeeksLoad * 0.6;
      const manuallyMarked = inDeloadWindow(weekKey);
      return autoDetected || manuallyMarked;
    };

    let weeksSinceDeload = 0;
    const currentIdx = weeks.findIndex(([k]) => k === currentWeekKey);
    const weeksToCheck = currentIdx >= 0 ? weeks.slice(0, currentIdx) : weeks;
    for (let i = weeksToCheck.length - 1; i >= 0; i--) {
      const [k, l] = weeksToCheck[i];
      if (isDeloadWeek(k, l)) break;
      weeksSinceDeload++;
    }

    const currentWeekLoad = weeklyLoads[currentWeekKey] || 0;
    const isCurrentDeload = isDeloadWeek(currentWeekKey, currentWeekLoad) || inDeloadWindow(selectedDate);

    const activeDeloadStart = (profile?.deloadWeeks || []).find(startDate => {
      const start = new Date(startDate + 'T12:00:00');
      const today = new Date(selectedDate + 'T12:00:00');
      const diffDays = Math.round((today - start) / 86400000);
      return diffDays >= 0 && diffDays <= 6;
    });

    const deloadDayNumber = activeDeloadStart
      ? Math.round((new Date(selectedDate + 'T12:00:00') - new Date(activeDeloadStart + 'T12:00:00')) / 86400000) + 1
      : null;

    const daysRemaining = deloadDayNumber ? 7 - deloadDayNumber : null;

    const deloadWeekLoad = (() => {
      if (!activeDeloadStart) return 0;
      return datesSorted
        .filter(d => d >= activeDeloadStart && d <= selectedDate)
        .reduce((sum, d) => {
          const sessions = dailyData[d]?.sessions || [];
          return sum + sessions.reduce((s2, sess) => {
            if (sess.sessionType === 'Rest' || !sess.sessionDuration || !sess.sessionRPE) return s2;
            return s2 + (Number(sess.sessionDuration) || 0) * (Number(sess.sessionRPE) || 0);
          }, 0);
        }, 0);
    })();

    const projectedWeekLoad = deloadDayNumber && deloadDayNumber > 0
      ? Math.round((deloadWeekLoad / deloadDayNumber) * 7)
      : 0;

    const onTrack = projectedWeekLoad >= deloadTargetLow && projectedWeekLoad <= deloadTargetHigh;
    const overTarget = projectedWeekLoad > deloadTargetHigh;

    const chronicLoad = ewmaData[selectedDate]?.chronic || 0;
    const ratio = ewmaData[selectedDate]?.ratio || 0;
    const deloadLabel = ratio < 0.6 ? 'Full deload'
      : ratio < 0.8 ? 'Moderate deload'
      : ratio <= 1.0 ? 'Light week'
      : null;
    const ratioNotReducedYet = ratio > 1.0;

    return {
      weeksSinceDeload,
      isCurrentDeload,
      deloadTargetLow,
      deloadTargetHigh,
      currentWeekKey,
      currentWeekLoad: deloadWeekLoad,
      deloadDayNumber,
      daysRemaining,
      projectedWeekLoad,
      onTrack,
      overTarget,
      activeDeloadStart,
      chronicLoad,
      ratio,
      deloadLabel,
      ratioNotReducedYet,
      last4WeeksAvg: Math.round(last4WeeksLoad),
    };
  }, [dailyData, datesSorted, selectedDate, ewmaData, profile]);
  const shiftDate = (days) => { const d = new Date(selectedDate + "T12:00:00"); d.setDate(d.getDate() + days); setSelectedDate(d.toISOString().slice(0, 10)); };

  const statusTimer = useRef(null);
  const showStatus = (type, msg, stay = false) => {
    setDataStatus({ type, msg });
    clearTimeout(statusTimer.current);
    if (!stay) statusTimer.current = setTimeout(() => setDataStatus(null), 4000);
  };

  const [autoSavedNote, setAutoSavedNote] = useState("");
  const emptyDCApp = () => ({ baselineInstrument: settings.instrument, baselineL: "", baselineR: "", baselineGripL: "", baselineGripR: "", climbs: [] });
  // Save a finished live session: its climbs go into the climb log, and one
  // workload session (total minutes × session RPE) goes into that day's sessions.
  const saveLiveSession = (ls, sum) => {
    const date = ls.date || todayStr();
    const mappedClimbs = ls.climbs.map(c => {
      const type = c.sessionType || ls.sessionType;
      const isBoulder = type.includes("Bouldering");
      return {
      ...emptyClimb(),
      instrument: settings.instrument,
      type,
      route: c.name || "", isProject: !!c.isProject,
      [isBoulder ? "gradeBoulder" : "gradeSport"]: c.grade || "",
      climbKey: c.climbKey ? `${ls.id}_${c.climbKey}` : "",
      sent: !!c.sent, attempts: "1", rpe: c.rpe || "", moves: c.moves || "",
      notes: c.setLabel ? `Set: ${c.setLabel}` : "",
      liveSessionId: ls.id, durationSec: Math.round((c.end - c.start) / 1000),
    }; });
    const record = { id: ls.id, date, startedAt: ls.startedAt, endedAt: ls.endedAt, sessionType: sum.primaryType || ls.sessionType, typeLog: ls.typeLog || [], pauses: ls.pauses || [], durationOverrideSec: ls.durationOverrideSec || null, setLabel: ls.setLabel || "", sessionRPE: ls.sessionRPE, climbs: ls.climbs, rests: ls.rests, summary: sum };
    setClimbData(prev => {
      const cur = prev[date] || emptyDCApp();
      return { ...prev, [date]: { ...cur, climbs: [...(cur.climbs || []), ...mappedClimbs], liveSessions: [...(cur.liveSessions || []), record] } };
    });
    // One workload entry per climbing type used, each with its own share of the
    // session time in exact minutes (one decimal), all at the session RPE.
    const typeMin = Object.keys(sum.typeMin || {}).length ? sum.typeMin : { [ls.sessionType]: sum.totalMin };
    const newSessions = Object.entries(typeMin).map(([type, min], i) => {
      const labels = [...new Set(ls.climbs.filter(c => (c.sessionType || ls.sessionType) === type).map(c => c.setLabel).filter(Boolean))];
      return { ...emptySession(), sessionType: type, sessionDuration: String(min), sessionRPE: String(ls.sessionRPE), notes: `Live session${labels.length ? ` · ${labels.join(", ")}` : ""}`, journal: i === 0 ? (ls.journal || "").trim() : "", liveSessionId: ls.id };
    });
    setDailyData(prev => {
      const d = prev[date] || emptyDay();
      const sessions = [...(d.sessions || [])];
      newSessions.forEach(ns => {
        // Fill an empty placeholder or a Rest entry rather than adding alongside it.
        const slot = sessions.findIndex(x => (!x.sessionType || x.sessionType === "Rest") && !x.sessionDuration);
        if (slot >= 0) sessions[slot] = { ...ns, journal: [sessions[slot].journal, ns.journal].filter(Boolean).join("\n") }; else sessions.push(ns);
      });
      return { ...prev, [date]: withLoad({ ...d, sessions }) };
    });
  };

  // A live session left running with no activity (or a finished one never saved)
  // is saved automatically once data has loaded, and every minute after.
  useEffect(() => {
    if (!userId || loading || previewMode) return;
    const check = () => {
      if (!initialized.current) return;
      const a = readActiveLiveSession();
      if (!a || !isIdle(a)) return;
      const grades = { boulder: BOULDER_GRADES, sport: SPORT_GRADES };
      const done = a.phase === "summary" ? a : finishSession(a, grades, { auto: true });
      saveLiveSession({ ...done, autoSaved: true }, summarizeLiveSession(done, grades));
      try { localStorage.setItem(AUTOSAVED_KEY, a.id); } catch { /* storage unavailable */ }
      clearActiveLiveSession();
      setAutoSavedNote(`Your live session from ${new Date(a.startedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} was saved automatically after ${IDLE_AUTOSAVE_MIN} min with no activity. Rest after your last climb wasn't counted. You can edit it under Saved sessions on the Climb tab.`);
    };
    check();
    const t = setInterval(check, 60000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, loading, previewMode]);

  // Export
  const handleExport = async () => {
    const data = { version: 7, user: displayName, exportDate: new Date().toISOString(), daily: dailyData, climbs: climbData, assess: assessData, injury: injuryData, settings };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `summit-${displayName}-${todayStr()}.json`; a.click();
    URL.revokeObjectURL(url);
    showStatus("success", "Exported successfully");
  };

  // Import
  const handleImport = (file) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = JSON.parse(e.target.result);
        if (data.daily) setDailyData(data.daily);
        if (data.climbs) setClimbData(data.climbs);
        if (data.assess) setAssessData(data.assess);
        if (data.injury) setInjuryData(data.injury);
        if (data.settings) setSettings(data.settings);
        showStatus("success", `Imported ${Object.keys(data.daily || {}).length} days`);
      } catch { showStatus("error", "Import failed — invalid file"); }
    };
    reader.readAsText(file);
  };

  const homeStats = {
    loadLine: datesInRange(datesSorted, 30, todayStr()).map(d => ({ d, acute: ewmaData[d]?.acute || 0, chronic: ewmaData[d]?.chronic || 0, ratio: ewmaData[d]?.ratio || 0 })),
    totals: climbTotals(climbData), streak: loggingStreak(dailyData, todayStr()),
    trained7: Array.from({ length: 7 }, (_, n) => shiftDay(todayStr(), -n)).filter(d => dayLoad(dailyData[d]) > 0).length,
    records: personalRecordsOf(climbData, dailyData, assessData),
  };
  const myBoardStats = boardStats({ daily: dailyData, assess: assessData, profile, unit: settings.unit, today: todayStr() });
  const navTabs = [
    { id: "home", label: "Home", icon: Home },
    { id: "today", label: "Log", icon: LogIcon },
    { id: "climbs", label: "Climbs", icon: Mountain },
    { id: "games", label: "Games", icon: Gamepad2 },
    // Check-in, Injuries, Strength tests and Coach open from Home.
    { id: "dashboard", label: "Charts", icon: BarChart3 },
    // Plan (block system) is hidden until it's built. Set SHOW_PLAN_TAB to true to bring it back.
    ...(SHOW_PLAN_TAB ? [{ id: "plan", label: "Plan", icon: Calendar }] : []),
  ];

  if (recovering && userId) return <NewPasswordScreen onDone={() => { setRecovering(false); window.history.replaceState(null, "", window.location.pathname); }} />;

  const loadFailed = loadError || failedTables.includes('athlete_data');
  // Loading screen
  if (loading || (userId && displayName && !dataReady && !loadFailed)) return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center">
      <div className="text-center space-y-3">
        <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center mx-auto"><Mountain size={24} className="text-white" /></div>
        <div className="text-lg font-bold text-slate-200">Summit</div>
        {displayName && <div className="text-sm text-slate-500">{displayName}</div>}
        <Loader size={18} className="text-sky-400 animate-spin mx-auto" />
      </div>
    </div>
  );

  const submitAuth = () => authMode === "forgot" ? handleForgot() : authMode === "signin" ? handleSignIn() : handleSignUp();
  const authFilled = !authLoading && authEmail.trim() && (authMode === "forgot" || authPassword.trim());
  // Auth screen: sign in, sign up, or ask for a password reset
  if (!userId) return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700;1,9..40,400&display=swap" rel="stylesheet" />
      <div className="text-center space-y-6 px-8 max-w-sm w-full">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center mx-auto"><Mountain size={32} className="text-white" /></div>
        <div><h1 className="text-2xl font-bold text-slate-200">Summit</h1><p className="text-sm text-slate-500 mt-1">Climbing Performance Tracker</p></div>
        <div className="flex gap-1 bg-slate-900/50 rounded-xl p-1">
          {["signin", "signup"].map(m => <button key={m} onClick={() => { setAuthMode(m); setAuthError(null); setAuthNote(""); }} className={`flex-1 py-2 rounded-lg text-xs font-semibold transition-all ${authMode === m ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300"}`}>{m === "signin" ? "Sign In" : "Create Account"}</button>)}
        </div>
        <div className="space-y-3">
          {authMode === "signup" && (
            <input type="text" value={authName} onChange={e => setAuthName(e.target.value)} placeholder="Display name" maxLength={40}
              className="w-full bg-slate-900/60 border border-slate-600/50 rounded-xl px-4 py-3 text-slate-200 focus:outline-none focus:border-sky-500/50 focus:ring-1 focus:ring-sky-500/30 placeholder-slate-600" />
          )}
          <input type="email" value={authEmail} onChange={e => setAuthEmail(e.target.value)} placeholder="Email"
            className="w-full bg-slate-900/60 border border-slate-600/50 rounded-xl px-4 py-3 text-slate-200 focus:outline-none focus:border-sky-500/50 focus:ring-1 focus:ring-sky-500/30 placeholder-slate-600"
            onKeyDown={e => { if (e.key === "Enter") submitAuth(); }} />
          {authMode !== "forgot" && <input type="password" value={authPassword} onChange={e => setAuthPassword(e.target.value)} placeholder="Password"
            className="w-full bg-slate-900/60 border border-slate-600/50 rounded-xl px-4 py-3 text-slate-200 focus:outline-none focus:border-sky-500/50 focus:ring-1 focus:ring-sky-500/30 placeholder-slate-600"
            onKeyDown={e => { if (e.key === "Enter") submitAuth(); }} />}
          {authError && <p role="alert" className="text-xs text-red-400 text-left">{authError}</p>}
          {authNote && <p role="status" className="text-xs text-sky-300 text-left">{authNote}</p>}
          <button onClick={submitAuth}
            disabled={!authFilled}
            className={`w-full py-3 rounded-xl text-sm font-semibold transition-all flex items-center justify-center gap-2 ${authFilled ? "bg-sky-500 text-white hover:bg-sky-600" : "bg-slate-800 text-slate-600 cursor-not-allowed"}`}>
            {authLoading ? <Loader size={14} className="animate-spin" /> : authMode === "forgot" ? "Email me a reset link" : authMode === "signin" ? "Sign In" : "Create Account"}
          </button>
          {authMode === "signin" && <button onClick={() => { setAuthMode("forgot"); setAuthError(null); }} className="text-xs text-sky-400 font-semibold py-1">Forgot your password?</button>}
          {authMode === "forgot" && <button onClick={() => { setAuthMode("signin"); setAuthError(null); setAuthNote(""); }} className="text-xs text-sky-400 font-semibold py-1">Back to sign in</button>}
          <p className="text-[12px] text-slate-600">Your data is securely stored in Supabase and tied to your account.</p>
        </div>
      </div>
    </div>
  );

  // Couldn't load: offer a retry. Must come before any screen that can save a profile.
  if (userId && loadFailed) return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-6" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <div className="text-center space-y-6 max-w-sm w-full">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-red-500 to-amber-500 flex items-center justify-center mx-auto"><AlertTriangle size={32} className="text-white" /></div>
        <div>
          <h1 className="text-xl font-bold text-slate-200">We could not load your data</h1>
          <p className="text-sm text-slate-500 mt-1">Your data is safe. Check your connection and try again.</p>
        </div>
        <div className="space-y-2">
          <button onClick={() => sessionRef.current ? startUser(sessionRef.current) : window.location.reload()}
            className="w-full py-3 rounded-xl text-sm font-semibold bg-sky-500 text-white hover:bg-sky-600 transition-all">Retry</button>
          <button onClick={handleSignOut}
            className="w-full py-2.5 rounded-xl text-sm font-semibold bg-slate-800 text-slate-300 hover:bg-slate-700 transition-all">Sign Out</button>
        </div>
      </div>
    </div>
  );

  // New user — authenticated but no profile yet
  if (userId && !displayName) return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      <div className="text-center space-y-6 px-8 max-w-sm w-full">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center mx-auto"><Mountain size={32} className="text-white" /></div>
        <div><h1 className="text-2xl font-bold text-slate-200">One more step</h1><p className="text-sm text-slate-500 mt-1">Choose a display name for your profile</p></div>
        <div className="space-y-3">
          <input type="text" value={authName} onChange={e => setAuthName(e.target.value)} placeholder="Display name" maxLength={40}
            className="w-full bg-slate-900/60 border border-slate-600/50 rounded-xl px-4 py-3 text-center text-slate-200 focus:outline-none focus:border-sky-500/50 focus:ring-1 focus:ring-sky-500/30 placeholder-slate-600"
            onKeyDown={async e => { if (e.key === "Enter" && authName.trim()) { await upsertProfile(userId, authName.trim()); setDisplayName(authName.trim()); loadDataForUser(userId); } }} />
          {authError && <p className="text-xs text-red-400">{authError}</p>}
          <button onClick={async () => { if (!authName.trim()) return; await upsertProfile(userId, authName.trim()); setDisplayName(authName.trim()); loadDataForUser(userId); }}
            disabled={!authName.trim()}
            className={`w-full py-3 rounded-xl text-sm font-semibold transition-all ${authName.trim() ? "bg-sky-500 text-white hover:bg-sky-600" : "bg-slate-800 text-slate-600 cursor-not-allowed"}`}>Start Tracking</button>
        </div>
      </div>
    </div>
  );

  if (!profile.completed) return <ProfileSetupScreen profile={profile} setProfile={setProfile} settings={settings} userId={userId} />;

  const completeOnboarding = () => {
    setShowOnboarding(false);
    setProfile(p => {
      const saved = { ...p, onboardingComplete: true };
      if (userId) dbSet('athlete_data', userId, saved);
      return saved;
    });
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-200" style={{ fontFamily: "'DM Sans', sans-serif" }}>
      {showOnboarding && (
        <div className="fixed inset-0 z-50 bg-slate-950 flex flex-col" style={{ fontFamily: "'DM Sans', sans-serif" }}>
          <div className="flex justify-center gap-2 pt-8 pb-4">
            {[1, 2].map(step => (
              <div key={step} className={`w-1.5 h-1.5 rounded-full transition-all ${onboardingStep === step ? 'bg-sky-400' : 'bg-slate-700'}`} />
            ))}
          </div>

          {onboardingStep === 1 && (
            <div className="flex-1 flex flex-col px-8 pt-8 overflow-y-auto">
              <div className="flex items-center justify-center gap-3 mb-10">
                {[
                  { icon: '📋', label: 'Today' },
                  { icon: '→', label: '' },
                  { icon: '🧗', label: 'Climbs' },
                  { icon: '→', label: '' },
                  { icon: '😴', label: 'Rest' },
                  { icon: '→', label: '' },
                  { icon: '🔁', label: 'Repeat' },
                ].map((item, i) => (
                  <div key={i} className="flex flex-col items-center gap-1">
                    <span className={item.label ? 'text-2xl' : 'text-slate-600 text-lg'}>{item.icon}</span>
                    {item.label && <span className="text-[12px] text-slate-500">{item.label}</span>}
                  </div>
                ))}
              </div>

              <h1 className="text-2xl font-bold text-slate-100 mb-4 font-serif">Train smarter over time</h1>
              <p className="text-slate-400 text-sm leading-relaxed mb-4">
                Summit tracks how your body responds to climbing: load, recovery, and readiness, so you can see patterns you would otherwise miss. Log your daily wellness and sessions, track injuries in context against your training load, and watch your readiness signal get more accurate over time.
              </p>
              <p className="text-slate-600 text-xs leading-relaxed">
                The more consistently you log, the more accurate your signal becomes. Most features improve meaningfully after 2 weeks.
              </p>

              <div className="mt-auto pb-10 space-y-3">
                <button onClick={() => setOnboardingStep(2)} className="w-full py-3 bg-sky-500 hover:bg-sky-400 text-white font-semibold rounded-xl transition-all text-sm">Get started</button>
                <button onClick={completeOnboarding} className="w-full py-2 text-slate-500 text-sm hover:text-slate-300 transition-all">Skip</button>
              </div>
            </div>
          )}

          {onboardingStep === 2 && (
            <div className="flex-1 flex flex-col px-8 pt-8 overflow-y-auto">
              <h1 className="text-2xl font-bold text-slate-100 mb-2 font-serif">Personalise your targets from day one</h1>
              <p className="text-slate-400 text-sm leading-relaxed mb-6">
                These are optional, but filling them in means Summit can calculate targets specific to you.
              </p>
              <ProfileSetupScreen
                profile={profile}
                setProfile={setProfile}
                settings={settings}
                userId={userId}
                onComplete={completeOnboarding}
                onSkip={completeOnboarding}
                isOnboarding={true}
              />
            </div>
          )}
        </div>
      )}
      <link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700;1,9..40,400&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet" />
      <header className="sticky top-0 z-50 bg-slate-950/90 backdrop-blur-xl border-b border-slate-800/50">
        <div className="max-w-2xl mx-auto px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2.5"><div className="w-8 h-8 rounded-lg bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center"><Mountain size={16} className="text-white" /></div><h1 className="text-lg font-bold tracking-tight">Summit</h1></div>
          <button onClick={() => setShowSettings(!showSettings)} className="p-2 rounded-lg hover:bg-slate-800"><Settings size={18} className="text-slate-400" /></button>
        </div>
        {(unsaved || dataStatus) && (
          <div role="status" className={`px-4 py-2 text-xs font-semibold ${unsaved || dataStatus?.type === "error" ? "bg-amber-400 text-slate-950" : "bg-emerald-500 text-slate-950"}`}>
            <div className="max-w-2xl mx-auto flex items-center justify-between gap-3">
              <span>{unsaved ? "Not saved yet. Keep Summit open, it will keep trying." : dataStatus.msg}</span>
              {unsaved ? <button onClick={saveAllNow} className="underline shrink-0">Try now</button> : <button onClick={() => setDataStatus(null)} aria-label="Dismiss" className="shrink-0"><X size={14} /></button>}
            </div>
          </div>
        )}
      </header>
      {showSettings && <div className="max-w-2xl mx-auto px-4 py-4 bg-slate-900/50 border-b border-slate-800/50 space-y-4">
        <div className="flex items-center justify-between"><span className="text-sm font-semibold text-slate-300">Settings</span><button onClick={() => setShowSettings(false)}><X size={16} className="text-slate-500" /></button></div>
        <div><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1.5">Logged in as</div><div className="flex items-center justify-between bg-slate-900/60 rounded-lg px-3 py-2 border border-slate-700/40"><span className="text-sm font-semibold text-slate-200">{displayName}</span><div className="flex gap-3"><button onClick={() => { setShowSettings(false); setShowProfileEdit(true); }} className="text-[12px] text-emerald-400 hover:text-emerald-300 font-semibold">Edit Profile</button><button onClick={handleSignOut} className="text-[12px] text-sky-400 hover:text-sky-300 font-semibold">Sign Out</button></div></div></div>
        <div><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1.5">Default Instrument</div><InstrumentToggle value={settings.instrument} onChange={v => setSettings(p => ({ ...p, instrument: v }))} /></div>
        <div><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1.5">Units</div><div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">{["lbs", "kg"].map(u => <button key={u} onClick={() => setSettings(p => ({ ...p, unit: u }))} className={`flex-1 py-1.5 px-2 rounded-md text-[12px] font-semibold transition-all ${settings.unit === u ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30" : "text-slate-500 hover:text-slate-300"}`}>{u}</button>)}</div></div>
        <div><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1.5">Data Management</div>
          <div className="flex gap-2">
            <button onClick={handleExport} className="flex-1 py-2 bg-sky-500/10 border border-sky-500/20 rounded-lg text-xs text-sky-400 hover:bg-sky-500/20 transition-all font-semibold flex items-center justify-center gap-1"><Download size={12} />Export</button>
            <label className="flex-1 py-2 bg-emerald-500/10 border border-emerald-500/20 rounded-lg text-xs text-emerald-400 hover:bg-emerald-500/20 transition-all font-semibold text-center cursor-pointer flex items-center justify-center gap-1"><Upload size={12} />Import<input type="file" accept=".json" className="hidden" onChange={e => { if (e.target.files[0]) handleImport(e.target.files[0]); }} /></label>
          </div>
          {<p className="text-[12px] text-slate-600 mt-1">{Object.keys(dailyData).length} days logged</p>}
        </div>
        {isAdmin && (
          <div className="pt-3 border-t border-slate-800/50">
            <button
              onClick={() => {
                setProfile(p => ({ ...p, onboardingComplete: false }));
                setShowSettings(false);
                setShowOnboarding(true);
                setOnboardingStep(1);
              }}
              className="w-full py-2 mt-2 text-[12px] text-violet-400 border border-violet-500/30 rounded-lg hover:bg-violet-500/10 transition-all">
              Dev: Preview onboarding
            </button>
            <button
              onClick={() => {
                setPreviewMode(p => !p);
                setShowSettings(false);
              }}
              className="w-full py-2 mt-2 text-[12px] text-violet-400 border border-violet-500/30 rounded-lg hover:bg-violet-500/10 transition-all">
              Dev: {previewMode ? 'Exit' : 'Force'} sample data preview
            </button>
          </div>
        )}
      </div>}
      <PullingInjuries.Provider value={pullingInjuries}>
      <main className="max-w-2xl mx-auto px-4 py-4 pb-24">
        {autoSavedNote && (
          <div className="mb-4 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl p-3 flex gap-3 items-start">
            <div className="text-xs text-emerald-200 flex-1">{autoSavedNote}</div>
            <button onClick={() => setAutoSavedNote("")} className="text-emerald-300 text-xs font-semibold">OK</button>
          </div>
        )}
        {showGapPrompt && !previewMode && (
          <div className="mb-4 bg-slate-900 border border-sky-500/30 rounded-2xl p-4 space-y-3">
            <div>
              <div className="text-slate-100 font-semibold">Welcome back</div>
              <div className="text-slate-400 text-sm mt-0.5">It's been {daysSinceLastLog} days since your last log.</div>
            </div>
            {canUseHistory ? <>
              <button onClick={() => resolveGap('history')}
                className="w-full py-3 bg-gradient-to-r from-sky-500 to-emerald-500 text-slate-950 rounded-xl text-sm font-bold">
                Pick up from my last 21 days
              </button>
              <div className="text-[12px] text-slate-500 -mt-1">Keeps your usual load and wellness from your recent logging, so the break doesn't skew either.</div>
              <button onClick={() => resolveGap('rested')} className="w-full py-2 text-slate-400 text-xs font-semibold">
                I mostly rested: relearn my usual instead
              </button>
            </> : <div className="space-y-2">
              <button onClick={() => resolveGap('trained')}
                className="w-full py-2.5 bg-sky-500/20 text-sky-300 border border-sky-500/30 rounded-lg text-sm font-semibold">
                I trained but forgot to log
              </button>
              <button onClick={() => resolveGap('rested')}
                className="w-full py-2.5 bg-slate-800 text-slate-300 border border-slate-700 rounded-lg text-sm font-semibold">
                I mostly rested
              </button>
            </div>}
          </div>
        )}
        {["checkin", "assess", "coach"].includes(tab) && <button onClick={() => go("home")} className="flex items-center gap-1 text-sm text-sky-400 font-semibold mb-3 py-1"><ChevronLeft size={16} /> Home</button>}
        {tab === "home" && <HomeView {...{ go, selectedDate, shiftDate, isToday: selectedDate === todayStr(), backToToday: () => setSelectedDate(todayStr()), readiness, wellnessTotal, wellnessCount, sessions: daySessions, isCoach: authReady && isAdmin }} name={displayName} {...homeStats}
          board={{ stats: myBoardStats, name: displayName, unit: settings.unit === "kg" ? "kg" : "lbs", isAdmin: isFullAdmin, paused: previewMode }} />}
        {tab === "checkin" && <TodayView part="checkin" onDone={() => go("home")} {...{ selectedDate, setSelectedDate, shiftDate, day, updateDay, wellnessTotal, wellnessCount, readiness, positiveCues, restPattern, loadTrajectory, deloadStatus, sessionLoad, fingerLoad, todayEWMA, settings, dailyData, daySessions, setDailyData, profile, setProfile, datesSorted, assessData, morningMarker30DayAvg }} />}
        {tab === "today" && <TodayView part="log" onCheckin={() => go("checkin")} {...{ selectedDate, setSelectedDate, shiftDate, day, updateDay, wellnessTotal, wellnessCount, readiness, positiveCues, restPattern, loadTrajectory, deloadStatus, sessionLoad, fingerLoad, todayEWMA, settings, dailyData, daySessions, setDailyData, profile, setProfile, datesSorted, assessData, morningMarker30DayAvg }} />}
        {tab === "climbs" && <ClimbView {...{ selectedDate, setSelectedDate, shiftDate, climbData, setClimbData, settings, dailyData, setDailyData, profile, datesSorted, saveLiveSession }} openLive={!!tabOpts.live} />}
        {tab === "assess" && <AssessView {...{ assessData, setAssessData, settings, injuryData, setInjuryData, dailyData, ewmaData, datesSorted }} section={tabOpts.section} />}
        {tab === "dashboard" && <>
          {(datesSorted.length < 14 || isAdmin) && (
            <button onClick={() => setPreviewMode(p => !p)}
              className={`w-full py-2.5 rounded-xl text-xs font-semibold transition-all mb-3 ${
                previewMode
                  ? 'bg-violet-500/20 text-violet-300 border border-violet-500/30'
                  : 'bg-slate-900/40 text-slate-400 border border-slate-700/30 hover:border-violet-500/30'
              }`}>
              {previewMode ? '← Back to your data' : 'See example data (42 days of sample logging)'}
            </button>
          )}
          {previewMode && (
            <div className="bg-violet-500/10 border border-violet-500/30 rounded-lg px-3 py-2 mb-3 text-center">
              <span className="text-[12px] text-violet-300 font-semibold">Showing example data, not yours</span>
            </div>
          )}
          <DashboardView {...{ dailyData: displayDailyData, ewmaData: displayEwmaData, fingerEWMAData: displayFingerEWMAData, weekOnOffSplit: displayWeekOnOffSplit, datesSorted: displayDatesSorted, assessData: displayAssessData, climbData: displayClimbData }} />
        </>}
        {tab === "games" && <GamesView {...{ profile, setProfile, settings, dailyData, setDailyData, assessData }} />}
        {tab === "plan" && (
          <div className="flex items-center justify-center h-40 text-slate-600 text-sm">Block system coming soon</div>
        )}
        {tab === "coach" && isAdmin && <CoachView {...{ coachUsers, currentUser: displayName, loadUserData, coachViewUser, setCoachViewUser, coachData, setCoachData, isAdmin: isFullAdmin }} />}
        {tab === "coach" && !isAdmin && <div className="flex items-center justify-center h-40 text-slate-600 text-sm">Coach access required</div>}
      </main>
      </PullingInjuries.Provider>
      <nav className="fixed bottom-0 left-0 right-0 bg-slate-950/95 backdrop-blur-xl border-t border-slate-800/50 z-50">
        <div className="max-w-2xl mx-auto flex">
          {navTabs.map(t => <button key={t.id} onClick={() => go(t.id)} aria-current={tab === t.id ? "page" : undefined} className={`flex-1 py-2.5 flex flex-col items-center gap-0.5 transition-colors ${tab === t.id ? "text-sky-400" : "text-slate-400 hover:text-slate-200"}`}><t.icon size={20} strokeWidth={tab === t.id ? 2.5 : 1.5} /><span className="text-[12px] font-medium">{t.label}</span></button>)}
        </div>
      </nav>
      {showProfileEdit && <ProfileSetupScreen profile={profile} setProfile={setProfile} settings={settings} userId={userId} onClose={() => setShowProfileEdit(false)} />}
    </div>
  );
}

// ─── TODAY VIEW ───
// TODO: personalise nudge text from athlete history when datesSorted.length > 42
function nudgeVariants({ profile, assessData, settings }) {
  const recentBodyweight = assessData.length > 0
    ? Number([...assessData].reverse().find(a => a.bodyweight)?.bodyweight) || null
    : null;
  const settingsUnit = settings?.unit ?? 'lbs';
  const profileBw = Number(profile?.bodyweight) || null;
  const profileWeightUnit = profile?.weightUnit || settingsUnit;
  const bwKg = profileBw
    ? (profileWeightUnit === 'lbs' ? lbsToKg(profileBw) : profileBw)
    : recentBodyweight
      ? (settingsUnit === 'lbs' ? lbsToKg(recentBodyweight) : recentBodyweight)
      : 70;
  const isMale = profile?.sex === 'Male';
  const age = profile?.dob ? Math.floor((new Date() - new Date(profile.dob)) / (365.25 * 24 * 60 * 60 * 1000)) : null;
  const isMasters = age !== null && age >= 35;
  const mlPerKg = isMale ? 38 : 35;
  const hydrationBaseline = Math.round(bwKg * mlPerKg);
  const bwSource = profile?.bodyweight
    ? ` (weight: ${Math.round(bwKg)}kg from profile)`
    : recentBodyweight
      ? ` (weight: ${Math.round(bwKg)}kg from last assessment)`
      : ` (weight: ${Math.round(bwKg)}kg default — add yours in Profile)`;
  return {
    'rest-high-load': [
      { text: `Load has been running hot for several days. Full rest today lets adaptation catch up. Aim for ${Math.round(bwKg * 1.6)}g (1.6g/kg × ${Math.round(bwKg)}kg) protein today to support tissue repair.${bwSource}`, citation: 'Morton et al. (2018), Br J Sports Med' },
      { text: `Your recent load is well above your normal, and several things are worse than usual. A rest day now returns more than another session. Target ${Math.round(bwKg * 1.6)}g (1.6g/kg × ${Math.round(bwKg)}kg) protein distributed across meals today.${bwSource}`, citation: 'Morton et al. (2018), Br J Sports Med' },
    ],
    'hydration-hot-conditions': [
      { text: `Hot conditions flagged. Daily fluid baseline: ${hydrationBaseline}ml (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg). Add 500–750ml per hour of climbing on top of that.${bwSource}`, citation: 'Sawka et al. (2007), Med Sci Sports Ex' },
      { text: `Heat increases sweat rate and reduces grip endurance faster than most athletes expect. Start well hydrated — ${hydrationBaseline}ml (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg) baseline today plus extra during climbing.${bwSource}`, citation: 'Judelson et al. (2007), Sports Medicine' },
    ],
    'hydration-force-drop': [
      { text: `Force marker has dropped several days running. Daily fluid target: ${hydrationBaseline}ml (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg). Add 500–750ml per session hour.${bwSource}`, citation: 'Judelson et al. (2007), Sports Medicine' },
      { text: `A multi-day force decline often tracks with hydration before anything else. Worth ruling out with ${hydrationBaseline}ml (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg) today before assuming accumulated fatigue.${bwSource}`, citation: 'Judelson et al. (2007), Sports Medicine' },
    ],
    'nutrition-rest-day': [
      { text: `Rest days are active recovery for tendons. Target ${Math.round(bwKg * 0.4)}g (0.4g/kg × ${Math.round(bwKg)}kg) protein per meal across 4–5 meals today (${Math.round(bwKg * 1.6)}–${Math.round(bwKg * 2.0)}g total, 1.6–2.0g/kg × ${Math.round(bwKg)}kg).${isMasters ? ` At ${age}, lean toward the upper end — protein utilisation shifts with age.` : ''}${bwSource}`, citation: 'Morton et al. (2018), Br J Sports Med' },
      { text: `Don't let protein intake drop on rest days — connective tissue repair is most active now. ${Math.round(bwKg * 0.4)}g (0.4g/kg × ${Math.round(bwKg)}kg) per meal is the target dose.${bwSource}`, citation: 'Stokes et al. (2018), Nutrients' },
    ],
    'rest-deload': [
      { text: `Load is below your normal. Good time to catch up on sleep debt and keep protein consistent at ${Math.round(bwKg * 1.6)}g (1.6g/kg × ${Math.round(bwKg)}kg) daily.${bwSource}`, citation: 'Watson (2017), Curr Sports Med Reports' },
      { text: `You're in a lighter load phase. Prioritise 8–9h sleep and consistent protein (${Math.round(bwKg * 1.6)}g/day, 1.6g/kg × ${Math.round(bwKg)}kg) — deload weeks are where training blocks are consolidated.${bwSource}`, citation: 'Watson (2017), Curr Sports Med Reports' },
    ],
    'rest-low-sleep': [
      { text: `Short sleep logged. Grip strength, reaction time, and injury resilience all decline measurably with sleep debt. Consider reducing intensity rather than volume today.`, citation: 'Watson (2017), Curr Sports Med Reports' },
      { text: `Sleep debt affects grip and decision-making on the wall more than most athletes expect. A technique-focused session is a better return than pushing hard on short rest.`, citation: 'Watson (2017), Curr Sports Med Reports' },
    ],
    // The old carb tip gave an hourly recovery rate (1.0–1.2 g/kg/h) as a whole day's target,
    // several times too low. Removed until it's rewritten from daily guidelines.
    'hydration-load-spike': [
      { text: `Training load is above your normal. Daily fluid target: ${hydrationBaseline}ml (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg) minimum.${bwSource}`, citation: 'Sawka et al. (2007), Med Sci Sports Ex' },
      { text: `Load is above your normal. Keep fluid intake at ${hydrationBaseline}ml/day (${Math.round(bwKg)}kg × ${mlPerKg}ml/kg) — don't let hydration stay flat while volume climbs.${bwSource}`, citation: 'Judelson et al. (2007), Sports Medicine' },
    ],
  };
}

function getNudge({ readiness, todayEWMA, day, dailyData, datesSorted, selectedDate, settings, profile, assessData }) {
  const now = new Date();
  const nudgeState = profile?.nudgeState || {};
  const variants = nudgeVariants({ profile, assessData, settings });
  const triggers = [
    { key: 'rest-high-load',           active: todayEWMA.ratio > 1.3 && readiness.wellnessColor === "red" },
    { key: 'hydration-hot-conditions', active: day.conditions === 'Hot' },
    { key: 'hydration-force-drop',     active: (() => {
        const mt = day.markerType || settings.instrument;
        const recent = datesSorted.filter(d => d < selectedDate).slice(-4).map(d => dayMarkerAvg(dailyData[d], mt)).filter(v => v > 0);
        return recent.length >= 3 && recent[recent.length - 1] < recent[0] * 0.92;
      })() },
    { key: 'nutrition-rest-day',    active: day.sessions?.length > 0 && day.sessions.every(s => s.sessionType === "Rest") },
    { key: 'rest-deload',           active: todayEWMA.chronic > 0 && todayEWMA.ratio < 0.7 },
    { key: 'rest-low-sleep',        active: Number(day.sleepDuration) > 0 && Number(day.sleepDuration) < 6 },
    { key: 'hydration-load-spike',  active: todayEWMA.ratio > 1.1 && todayEWMA.acute > todayEWMA.chronic },
  ];
  for (const { key, active } of triggers) {
    if (!active) continue;
    const state = nudgeState[key] || {};
    if (state.dismissedUntil && new Date(state.dismissedUntil) > now) continue;
    // showVariant is set on dismiss to advance for next appearance; default 0
    const variant = state.showVariant ?? 0;
    const { text, citation } = variants[key][variant];
    const cat = key.split('-')[0];
    const category = cat === 'hydration' ? 'Hydration' : cat === 'nutrition' ? 'Nutrition' : 'Recovery';
    const icon = cat === 'hydration' ? '💧' : cat === 'nutrition' ? '🥗' : '🔄';
    return { key, text, citation, variant, category, icon };
  }
  return null;
}

function TodayView({ part, onDone, onCheckin, selectedDate, setSelectedDate, shiftDate, day, updateDay, wellnessTotal, wellnessCount, readiness, positiveCues, restPattern, loadTrajectory, deloadStatus, sessionLoad, fingerLoad, todayEWMA, settings, dailyData, daySessions, setDailyData, profile, setProfile, datesSorted, assessData, morningMarker30DayAvg }) {
  const [showForceMarker, setShowForceMarker] = useState(false);
  const [showForceInfo, setShowForceInfo] = useState(false);
  const isToday = selectedDate === todayStr();
  const unit = settings.unit || "lbs";
  const inGapBaselineWindow = !!(profile?.gapBaselineResetUntil && todayStr() < profile.gapBaselineResetUntil);
  const inBaselineWindow = readiness.isBaseline || inGapBaselineWindow;
  const gapBaselineDay = inGapBaselineWindow ? 14 - Math.round((new Date(profile.gapBaselineResetUntil) - new Date(todayStr())) / 86400000) : 0;

  // getNudge() is called directly in render — re-evaluates on every prop change (day, daySessions, todayEWMA, profile)
  const nudge = getNudge({ readiness, todayEWMA, day, dailyData, datesSorted, selectedDate, settings, profile, assessData });

  // Dismiss is key-specific: only suppresses this nudge's key for 48h, advances its variant for next show
  const nudgeDismiss = nudge ? () => {
    const dismissedUntil = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const keyVariants = nudgeVariants({ profile, assessData, settings })[nudge.key];
    const nextVariant = (nudge.variant + 1) % keyVariants.length;
    setProfile(prev => ({
      ...prev,
      nudgeState: {
        ...prev.nudgeState,
        [nudge.key]: { dismissedUntil, showVariant: nextVariant },
      },
    }));
  } : null;

  // Quick session helpers
  const quickAddSession = (type) => {
    setDailyData(prev => {
      const d = prev[selectedDate] || emptyDay();
      const sessions = [...(d.sessions?.length > 0 ? d.sessions : []), { ...emptySession(), sessionType: type }];
      return { ...prev, [selectedDate]: { ...d, sessions } };
    });
  };
  const quickUpdateSession = (idx, f, v) => {
    setDailyData(prev => {
      const d = prev[selectedDate] || emptyDay();
      if (f === 'sessionType' && v === 'Rest') {
        // Rest day: single session, no load values
        return { ...prev, [selectedDate]: { ...d, sessions: [{ ...emptySession(), sessionType: 'Rest', journal: d.sessions?.[idx]?.journal || "" }], sessionLoad: 0 } };
      }
      const sessions = [...(d.sessions?.length > 0 ? d.sessions : daySessions)];
      const updated = { ...sessions[idx], [f]: v };
      if (f === 'sessionType') {
        // Switching away from Rest or to a different type: clear load fields
        updated.sessionDuration = '';
        updated.sessionRPE = '';
      }
      sessions[idx] = updated;
      return { ...prev, [selectedDate]: { ...d, sessions } };
    });
  };
  const quickRemoveSession = (idx) => {
    setDailyData(prev => {
      const d = prev[selectedDate] || emptyDay();
      const sessions = [...(d.sessions?.length > 0 ? d.sessions : daySessions)].filter((_, i) => i !== idx);
      // Clear the oldest one-session-per-day fields too, or the removed session would come back.
      return { ...prev, [selectedDate]: withLoad({ ...d, sessions, sessionType: "", sessionDuration: "", sessionRPE: "" }) };
    });
  };
  const logRestDay = () => {
    setDailyData(prev => {
      const d = prev[selectedDate] || emptyDay();
      return { ...prev, [selectedDate]: { ...d, sessions: [{ ...emptySession(), sessionType: "Rest" }] } };
    });
  };
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <button onClick={() => shiftDate(-1)} className="p-2 rounded-lg hover:bg-slate-800"><ChevronLeft size={20} className="text-slate-400" /></button>
        <div className="flex items-center gap-2">
          <div className="text-center"><div className="text-lg font-bold">{isToday ? "Today" : fmtDate(selectedDate)}</div>{isToday && <div className="text-xs text-slate-500">{fmtDate(selectedDate)}</div>}</div>
          {!isToday && <button onClick={() => setSelectedDate(todayStr())} className="px-2 py-0.5 text-[12px] text-sky-400 border border-sky-500/30 rounded-lg hover:bg-sky-500/10 transition-all">Today</button>}
        </div>
        <button onClick={() => shiftDate(1)} className="p-2 rounded-lg hover:bg-slate-800"><ChevronRight size={20} className="text-slate-400" /></button>
      </div>
      {part === "log" && <button onClick={onCheckin} className={`w-full text-left rounded-2xl px-4 py-3 border flex items-center gap-3 ${wellnessCount === 6 ? "bg-slate-800/60 border-slate-700/50" : "bg-amber-400/15 border-amber-400/40"}`}>
        {wellnessCount === 6 ? <Check size={18} className="text-emerald-300" /> : <Sun size={18} className="text-amber-300" />}
        <span className="flex-1 text-sm font-semibold text-slate-200">Morning check-in</span>
        <span className="text-xs text-slate-400">{wellnessCount === 6 ? `${wellnessTotal}/60 · edit` : `${wellnessCount} of 6 answered`}</span><ChevronRight size={16} className="text-slate-500" />
      </button>}
      {part === "log" && <Card className={`border-l-4 ${readiness.color === "green" ? "border-l-emerald-500" : readiness.color === "yellow" ? "border-l-amber-500" : readiness.color === "red" ? "border-l-red-500" : "border-l-slate-600"}`}>
        <div className="flex items-center justify-between">
          <div className="flex-1">
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1">Readiness</div>
            <div className={`text-sm font-semibold ${readiness.color === "green" ? "text-emerald-400" : readiness.color === "yellow" ? "text-amber-400" : readiness.color === "red" ? "text-red-400" : "text-slate-200"}`}>
              {readiness.summary}
            </div>
            {readiness.items?.length > 0 && (
              <div className={`text-[12px] italic mt-1 ${readiness.color === "red" ? "text-red-400" : "text-amber-400"}`}>
                • {readiness.items.map((item, i) => (
                  <span key={i}>{i > 0 && " · "}
                    {item.fullLabel ? item.label : `${usualText(item)}${item.pct != null ? ` (${item.pct}%)` : ""}`}
                  </span>
                ))}
              </div>
            )}
            {readiness.positiveItems?.length > 0 && (
              <div className="text-[12px] text-emerald-500 mt-1">
                • {readiness.positiveItems.map((item, i) => (
                  <span key={i}>{i > 0 && " · "}{usualText(item)}</span>
                ))}
              </div>
            )}
            {positiveCues?.length > 0 && (
              <div className="mt-2 space-y-0.5">
                {positiveCues.map((cue, i) => (
                  <div key={i} className="text-[12px] text-emerald-500">• {cue.text}</div>
                ))}
              </div>
            )}
          </div>
          <div className="text-right space-y-1 ml-3">
            <div className="text-[12px] text-slate-500">Wellness</div>
            <div className="text-xl font-bold font-mono">{wellnessCount === 6 ? wellnessTotal : "—"}<span className="text-sm text-slate-600">/60</span></div>
            {sessionLoad > 0 && <>
              <div className="text-[12px] text-slate-500 mt-2">Load today</div>
              <div className="text-lg font-bold text-sky-400 font-mono">{sessionLoad}</div>
              {fingerLoad > 0 && fingerLoad < sessionLoad && <>
                <div className="text-[12px] text-slate-500 mt-1">Finger load</div>
                <div className="text-sm font-bold text-amber-400 font-mono">{fingerLoad}</div>
              </>}
            </>}
          </div>
        </div>
        {inBaselineWindow && (
          <div className="mt-2.5 text-[12px] text-slate-500 flex items-center gap-1.5">
            <Loader size={10} className="animate-spin" />
            {readiness.isBaseline
              ? <>Learning your usual: day {readiness.baselineDay} of {BASELINE_DAYS}</>
              : <>Relearning your usual after the break: day {gapBaselineDay} of 14</>}
          </div>
        )}
        {!inBaselineWindow && readiness.baselineDay > 0 && (
          <div className="mt-1.5 text-[12px] text-slate-600">
            Your usual is based on {readiness.baselineDay} days of check-ins
          </div>
        )}
        {restPattern.daysSinceFullRest > 2 && (
          <div className={`mt-2 text-[12px] flex items-center justify-between ${
            restPattern.deviation >= 3 ? "text-red-400" :
            restPattern.deviation >= 1 ? "text-amber-400" :
            "text-slate-400"
          }`}>
            <span>
              Last full rest: {restPattern.daysSinceFullRest} day{restPattern.daysSinceFullRest !== 1 ? "s" : ""} ago
              {restPattern.daysSinceActiveRecovery !== null && restPattern.daysSinceActiveRecovery < restPattern.daysSinceFullRest && (
                <span className="text-slate-600"> · Active recovery: {restPattern.daysSinceActiveRecovery} day{restPattern.daysSinceActiveRecovery !== 1 ? "s" : ""} ago</span>
              )}
            </span>
            <span className="text-slate-600 ml-2">(avg {restPattern.avgGap}d)</span>
          </div>
        )}
        {/* State 1a: Day 1 of deload — orientation card */}
        {deloadStatus.isCurrentDeload && deloadStatus.deloadDayNumber === 1 && (
          <div className="mt-2">
            <div className="text-[12px] text-violet-400 font-semibold mb-2">Deload week started · Day 1 of 7</div>
            <div className="bg-slate-900/40 rounded-lg p-3 space-y-2">
              <div className="text-[12px] text-slate-400 font-semibold mb-1">What to aim for this week:</div>
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Full deload</span>
                <span className="text-slate-300">under 60% of normal · about {Math.round(deloadStatus.chronicLoad * 0.6 * 7)} or less</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Moderate deload</span>
                <span className="text-slate-300">60–80% of normal · about {Math.round(deloadStatus.chronicLoad * 0.6 * 7)}–{Math.round(deloadStatus.chronicLoad * 0.8 * 7)}</span>
              </div>
              <div className="pt-1.5 border-t border-slate-700/30 space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-500">Your recent weekly average</span>
                  <span className="text-slate-400 font-mono">{deloadStatus.last4WeeksAvg}</span>
                </div>
                <div className="text-[12px] text-slate-600 mt-1">Recent load drops gradually through the week. Expect to see it fall from day 3 onwards.</div>
              </div>
            </div>
          </div>
        )}
        {/* State 1b: Days 2–7 of deload — progress tracker */}
        {deloadStatus.isCurrentDeload && deloadStatus.deloadDayNumber > 1 && (
          <div className="mt-2">
            <div className="flex items-center justify-between text-[12px] mb-1.5">
              <span className="text-violet-400 font-semibold">
                Deload week · Day {deloadStatus.deloadDayNumber} of 7
              </span>
              <span className={
                deloadStatus.deloadDayNumber === 7 ? 'text-emerald-400' :
                deloadStatus.ratioNotReducedYet ? 'text-slate-500' :
                deloadStatus.onTrack ? 'text-emerald-400' :
                deloadStatus.overTarget ? 'text-amber-400' :
                'text-slate-400'
              }>
                {deloadStatus.deloadDayNumber === 7 ? 'Deload week complete' :
                 deloadStatus.ratioNotReducedYet ? 'Load not reduced yet this week' :
                 deloadStatus.onTrack ? 'On track' :
                 deloadStatus.overTarget ? 'Above target pace' :
                 'Below target — light day today'}
              </span>
            </div>
            <div className="bg-slate-900/40 rounded-lg p-2.5 space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Recent load vs your normal</span>
                <span className={`font-mono font-bold ${
                  deloadStatus.ratio < 0.6 ? 'text-emerald-400' :
                  deloadStatus.ratio < 0.8 ? 'text-sky-400' :
                  deloadStatus.ratio <= 1.0 ? 'text-amber-400' :
                  'text-red-400'
                }`}>
                  {vsNormal(deloadStatus.ratio)}
                  {deloadStatus.deloadLabel && (
                    <span className="text-slate-500 font-normal ml-1.5">({deloadStatus.deloadLabel})</span>
                  )}
                </span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Weekly load so far</span>
                <span className="font-mono text-slate-300">{deloadStatus.currentWeekLoad}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Recent weekly average</span>
                <span className="font-mono text-slate-500">{deloadStatus.last4WeeksAvg}</span>
              </div>
              {deloadStatus.daysRemaining > 0 && (
                <div className="text-[12px] text-slate-600">
                  {deloadStatus.daysRemaining} day{deloadStatus.daysRemaining !== 1 ? 's' : ''} remaining
                </div>
              )}
              {deloadStatus.ratioNotReducedYet && (
                <div className="text-[12px] text-slate-500 mt-1">
                  Recent load drops gradually. Expect to see it fall from day 3 onwards.
                </div>
              )}
            </div>
          </div>
        )}
        {/* State 2: Not in deload, 4–6 weeks since last — soft suggestion */}
        {!deloadStatus.isCurrentDeload &&
          deloadStatus.weeksSinceDeload !== null &&
          deloadStatus.weeksSinceDeload >= 4 &&
          deloadStatus.weeksSinceDeload < 7 && (
          <div className="mt-2 text-[12px] text-amber-400">
            {deloadStatus.weeksSinceDeload} weeks since your last reduced week — if you're planning a deload soon, mark it below
            {deloadStatus.deloadTargetLow > 0 && (
              <span className="text-slate-600"> · target {deloadStatus.deloadTargetLow}–{deloadStatus.deloadTargetHigh}</span>
            )}
          </div>
        )}
        {/* State 3: 7+ weeks — stronger nudge */}
        {!deloadStatus.isCurrentDeload &&
          deloadStatus.weeksSinceDeload !== null &&
          deloadStatus.weeksSinceDeload >= 7 && (
          <div className="mt-2 text-[12px] text-red-400">
            7+ weeks without a reduced week — worth considering a deload if your training cycle allows
            {deloadStatus.deloadTargetLow > 0 && (
              <span className="text-slate-600"> · target {deloadStatus.deloadTargetLow}–{deloadStatus.deloadTargetHigh}</span>
            )}
          </div>
        )}
        {/* Mark as deload button — show in states 2 and 3 only */}
        {!deloadStatus.isCurrentDeload &&
          deloadStatus.weeksSinceDeload !== null &&
          deloadStatus.weeksSinceDeload >= 4 &&
          daySessions.length > 0 &&
          daySessions[0]?.sessionType !== 'Rest' && (
          <button
            onClick={() => {
              const weeks = profile?.deloadWeeks || [];
              const updated = weeks.includes(selectedDate)
                ? weeks.filter(w => w !== selectedDate)
                : [...weeks, selectedDate];
              setProfile(p => ({ ...p, deloadWeeks: updated }));
            }}
            className="mt-1 text-[12px] text-sky-400 hover:text-sky-300 font-semibold">
            Mark this week as deload →
          </button>
        )}
        {nudge && (
          <div className="mt-3 pt-3 border-t border-slate-700/30">
            <div className={`text-[12px] font-bold uppercase tracking-wider mb-1 ${nudge.category === "Hydration" ? "text-sky-400" : nudge.category === "Nutrition" ? "text-amber-400" : "text-violet-400"}`}>{nudge.icon} {nudge.category}</div>
            <div className="text-[12px] text-slate-400 leading-relaxed">{nudge.text}</div>
            <div className="text-[12px] text-slate-600 mt-0.5 italic">{nudge.citation}</div>
          </div>
        )}
        {todayEWMA.chronic > 0 && <div className="mt-3 pt-3 border-t border-slate-700/30">
          <div className="grid grid-cols-3 gap-2 text-center">
            {[["This week", Math.round(todayEWMA.acute), "text-sky-400"], ["Your normal", Math.round(todayEWMA.chronic), "text-slate-300"], ["Difference", vsNormal(todayEWMA.ratio), "text-slate-200"]].map(([l, v, c]) => (
              <div key={l}><div className="text-[12px] text-slate-500">{l}</div><div className={`font-mono font-bold text-sm ${c}`}>{v}</div></div>
            ))}
          </div>
          <div className="text-[12px] text-slate-600 mt-1.5 text-center">Average daily load (minutes × effort)</div>
        </div>}
      </Card>}
      {true && <>
        {/* Quick wellness */}
        {part === "checkin" && <Card>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-4">Wellness <span className="text-slate-600">(1=poor, 10=excellent)</span></div>
          <div className="space-y-4">
            <WellnessRow label="Sleep Quality" value={day.sleepQuality} onChange={v => updateDay(selectedDate, "sleepQuality", v)} lowLabel="Terrible" highLabel="Excellent" />
            <SleepSlider value={day.sleepDuration} onChange={v => updateDay(selectedDate, "sleepDuration", v)} />
            <WellnessRow label="Muscle Soreness" value={day.soreness} onChange={v => updateDay(selectedDate, "soreness", v)} lowLabel="Extremely sore" highLabel="No soreness" displayReversed={true} />
            <WellnessRow label="Finger Soreness" value={day.fingerSoreness} onChange={v => updateDay(selectedDate, "fingerSoreness", v)} lowLabel="Extremely sore" highLabel="No soreness" displayReversed={true} />
            <WellnessRow label="Stress" value={day.stress} onChange={v => updateDay(selectedDate, "stress", v)} lowLabel="Extremely stressed" highLabel="No stress" displayReversed={true} />
            <WellnessRow label="Motivation" value={day.motivation} onChange={v => updateDay(selectedDate, "motivation", v)} lowLabel="Not motivated at all" highLabel="Extremely motivated" />
          </div>
          <div className="mt-4 pt-3 border-t border-slate-700/30">
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Today's Conditions <span className="text-slate-600">(optional)</span></label>
            <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
              {["Hot", "Warm", "Cool", "Cold"].map(opt => (
                <button key={opt} onClick={() => updateDay(selectedDate, "conditions", day.conditions === opt ? "" : opt)}
                  className={`flex-1 py-1.5 px-1 rounded-md text-[12px] font-semibold transition-all ${day.conditions === opt ? `${CONDITION_COLORS[opt]} border` : "text-slate-500 hover:text-slate-300"}`}>{opt}</button>
              ))}
            </div>
          </div>
        </Card>}

        {/* Quick session */}
        {part === "log" && <Card>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Session</div>
          {daySessions.length === 0 && (
            <div className="space-y-2">
              <div className="flex gap-2 flex-wrap">
                {["Bouldering — Power", "Sport Climbing — Rope", "Hangboard", "Conditioning"].map(t => (
                  <button key={t} onClick={() => quickAddSession(t)} className="px-3 py-1.5 bg-slate-900/60 border border-slate-700/40 rounded-lg text-[12px] text-slate-400 hover:text-sky-400 hover:border-sky-500/30 transition-all">{t.split(" — ")[0]}</button>
                ))}
              </div>
              <button onClick={logRestDay} className="w-full py-2 bg-slate-900/40 border border-slate-700/30 rounded-lg text-xs text-slate-500 hover:text-emerald-400 hover:border-emerald-500/30 transition-all">Rest Day</button>
            </div>
          )}
          {daySessions.map((sess, idx) => {
            const sLoad = (Number(sess.sessionDuration) || 0) * (Number(sess.sessionRPE) || 0);
            return <div key={idx} className={`${idx > 0 ? "mt-3 pt-3 border-t border-slate-700/30" : ""}`}>
              <div className="flex items-center justify-between mb-2">
                <Select value={sess.sessionType} onChange={v => quickUpdateSession(idx, "sessionType", v)} options={SESSION_TYPES} placeholder="Type..." className="flex-1" />
                {<button onClick={() => quickRemoveSession(idx)} aria-label="Remove session" className="ml-1 p-2 text-red-400/70 hover:text-red-400"><Trash2 size={14} /></button>}
              </div>
              {sess.sessionType !== "Rest" && <div className="grid grid-cols-3 gap-2 items-end">
                <Input label="Min" value={sess.sessionDuration} onChange={v => quickUpdateSession(idx, "sessionDuration", v)} type="number" step="10" className="min-w-0" />
                <Input label="RPE" value={sess.sessionRPE} onChange={v => quickUpdateSession(idx, "sessionRPE", v)} onBlur={v => quickUpdateSession(idx, "sessionRPE", v === "" ? "" : String(Math.min(10, Math.max(1, Number(v) || 1))))} type="number" inputMode="numeric" min="1" max="10" className="min-w-0" />
                {OUTDOOR_SESSION_TYPES.has(sess.sessionType) && <div className="flex flex-col gap-1 pb-0.5">
                  <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Outdoor</label>
                  <button onClick={() => quickUpdateSession(idx, "outdoor", !sess.outdoor)}
                    className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-semibold transition-all border ${sess.outdoor ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40 shadow-lg shadow-emerald-500/10" : "bg-slate-900/60 text-slate-500 border-slate-600/50 hover:border-slate-500"}`}>
                    {sess.outdoor ? <><Check size={12} /> Yes</> : "No"}
                  </button>
                </div>}
                {sLoad > 0 && <div className="col-span-3 flex justify-between text-xs"><span className="text-slate-500">Load</span><span className="font-bold text-sky-400 font-mono">{sLoad}</span></div>}
              </div>}
              {sess.sessionType && <label className="block mt-2">
                <span className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">How did it go?</span>
                <textarea value={sess.journal || ""} onChange={e => quickUpdateSession(idx, "journal", e.target.value)} rows={2} maxLength={2000}
                  placeholder="What felt hard, anything that hurt, sleep, food, what you were working on..."
                  className="mt-1 w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-sky-500/50" />
                {idx === 0 && <span className="text-[12px] text-slate-500">Optional. Your coaches and Summit's admin can read this.</span>}
              </label>}
            </div>;
          })}
          {daySessions.length > 0 && daySessions[0].sessionType !== "Rest" && (
            <button onClick={() => quickAddSession("")} className="mt-2 w-full py-1.5 text-[12px] text-slate-500 hover:text-sky-400 transition-all">+ Another session</button>
          )}
          {daySessions.length > 0 && daySessions[0]?.sessionType !== "Rest" && (
            <button
              onClick={() => {
                const weeks = profile?.deloadWeeks || [];
                const isInWindow = weeks.some(startDate => {
                  const diff = Math.round((new Date(selectedDate + 'T12:00:00') - new Date(startDate + 'T12:00:00')) / 86400000);
                  return diff >= 0 && diff <= 6;
                });
                const updated = isInWindow
                  ? weeks.filter(startDate => {
                      const diff = Math.round((new Date(selectedDate + 'T12:00:00') - new Date(startDate + 'T12:00:00')) / 86400000);
                      return !(diff >= 0 && diff <= 6);
                    })
                  : [...weeks, selectedDate];
                setProfile(p => ({ ...p, deloadWeeks: updated }));
              }}
              className={`mt-2 w-full py-1.5 rounded-lg text-[12px] font-semibold transition-all border ${
                (profile?.deloadWeeks || []).some(startDate => {
                  const diff = Math.round((new Date(selectedDate + 'T12:00:00') - new Date(startDate + 'T12:00:00')) / 86400000);
                  return diff >= 0 && diff <= 6;
                })
                  ? "bg-violet-500/20 text-violet-300 border-violet-500/30"
                  : "bg-slate-900/40 text-slate-500 border-slate-700/30 hover:text-slate-300"
              }`}>
              {(profile?.deloadWeeks || []).some(startDate => {
                const diff = Math.round((new Date(selectedDate + 'T12:00:00') - new Date(startDate + 'T12:00:00')) / 86400000);
                return diff >= 0 && diff <= 6;
              })
                ? "✓ Marked as deload week"
                : "Mark this as a deload week"}
            </button>
          )}
          {sessionLoad > 0 && daySessions.length > 1 && <div className="mt-2 flex justify-between text-xs"><span className="text-slate-500">Total</span><span className="font-bold text-sky-400 font-mono">{sessionLoad}</span></div>}
        </Card>}
      </>}

      {part === "checkin" && <>
      {/* Force Marker — collapsible optional section */}
      <div className="flex items-center justify-between mt-4">
        <button onClick={() => setShowForceMarker(p => !p)}
          className="flex items-center gap-2 text-xs font-semibold text-slate-400 hover:text-slate-200 transition-all">
          {showForceMarker ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          Force Marker
        </button>
        <button onClick={() => setShowForceInfo(p => !p)}
          className="text-slate-600 hover:text-slate-400 transition-all">
          <span className="text-[12px] border border-slate-600 rounded-full w-4 h-4 inline-flex items-center justify-center">i</span>
        </button>
      </div>
      {showForceInfo && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-6"
          onClick={() => setShowForceInfo(false)}>
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full space-y-4"
            onClick={e => e.stopPropagation()}>
            <div className="text-sm font-bold text-slate-200">When to take force readings</div>
            <div className="space-y-3">
              <div>
                <div className="text-[12px] font-bold text-sky-400 uppercase tracking-wider mb-1">Morning</div>
                <div className="text-xs text-slate-400">Home → Morning check-in → Force Marker</div>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-sky-400 shrink-0" />
                <div className="flex-1 h-px bg-slate-700" />
                <div className="w-2 h-2 rounded-full bg-amber-400 shrink-0" />
                <div className="flex-1 h-px bg-slate-700" />
                <div className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              </div>
              <div className="grid grid-cols-3 gap-2 text-[12px] text-slate-500 text-center">
                <span>Wake up</span>
                <span>Post warmup</span>
                <span>Post session</span>
              </div>
              <div className="space-y-2 text-[12px] text-slate-400">
                <div><span className="text-sky-400 font-semibold">Wake up:</span> Before coffee or activity — helps us understand your morning readiness state.</div>
                <div><span className="text-amber-400 font-semibold">Post warmup:</span> After you feel warmed up and ready to start trying hard, take one more reading. This is your session baseline.</div>
                <div><span className="text-emerald-400 font-semibold">Post session:</span> After your last climb of the day, take a final reading. Comparing this to your morning and warmup numbers helps show how fatiguing your session was.</div>
              </div>
            </div>
            <button onClick={() => setShowForceInfo(false)}
              className="w-full py-2 text-xs text-slate-500 hover:text-slate-300">Done</button>
          </div>
        </div>
      )}
      {showForceMarker && <Card>
        <p className="text-[12px] text-slate-500 mb-3">
          When you wake up, before coffee or activity, take a pull on your Tindeq or dynamometer. This helps us understand your morning readiness state.
        </p>
        <div className="mb-4"><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Instrument</label><InstrumentToggle value={day.markerType || settings.instrument} onChange={v => updateDay(selectedDate, "markerType", v)} /></div>
        {(day.markerType === "Dynamometer") && <ForcePair labelL={`Grip Left (${unit})`} labelR={`Grip Right (${unit})`} valueL={day.gripL} valueR={day.gripR} onChangeL={v => updateDay(selectedDate, "gripL", v)} onChangeR={v => updateDay(selectedDate, "gripR", v)} />}
        {(day.markerType === "Tindeq" || !day.markerType) && <>
          <div className="mb-3"><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Grip Position</label><GripPositionToggle gripType={day.tindeqGripType || "Half Crimp"} intensity={day.tindeqIntensity || "Try Hard"} onChangeType={v => updateDay(selectedDate, "tindeqGripType", v)} onChangeIntensity={v => updateDay(selectedDate, "tindeqIntensity", v)} /></div>
          <ForcePair labelL={`Peak left (${unit})`} labelR={`Peak right (${unit})`} valueL={day[gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).L] || ""} valueR={day[gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).R] || ""} onChangeL={v => updateDay(selectedDate, gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).L, v)} onChangeR={v => updateDay(selectedDate, gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).R, v)} />
        </>}
        {(() => {
          const allDates = Object.keys(dailyData).sort();
          const mt = day.markerType || "Tindeq";
          const intensity = day.tindeqIntensity || "Try Hard";
          const sameIntensityVals = mt === "Tindeq"
            ? allDates.map(d => {
                const ddd = dailyData[d]; if (!ddd) return 0;
                if ((ddd.tindeqIntensity || "Try Hard") !== intensity) return 0;
                return dayMarkerAvg(ddd, mt);
              }).filter(v => v > 0)
            : allDates.map(d => dayMarkerAvg(dailyData[d], mt)).filter(v => v > 0);
          const maxV = sameIntensityVals.length ? Math.max(...sameIntensityVals) : 0;
          const curAvg = dayMarkerAvg(day, mt);
          const p = curAvg && maxV ? Math.round(curAvg / maxV * 100) : null;
          const curL = mt === "Tindeq" ? Number(day[gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).L]) : Number(day.gripL);
          const curR = mt === "Tindeq" ? Number(day[gripFields("tindeq", day.tindeqGripType, day.tindeqIntensity).R]) : Number(day.gripR);
          if (!p) return null;
          return <div className="mt-3 bg-slate-900/40 rounded-lg p-3 space-y-1.5">
            <div className="text-[12px] text-slate-500 uppercase tracking-wider">% of Personal Peak <span className="text-slate-600 normal-case">({mt === "Tindeq" ? intensity : "Dynamometer"})</span></div>
            <div className="flex justify-between text-sm"><span className="text-slate-400">Average</span><span className={`font-mono font-bold ${p >= 95 ? "text-emerald-400" : p >= 85 ? "text-sky-400" : p >= 75 ? "text-amber-400" : "text-red-400"}`}>{p}%</span></div>
            {curL > 0 && curR > 0 && <div className="flex gap-4 text-xs text-slate-500">
              <span>L: <span className="font-mono text-slate-300">{curL} {unit}</span></span>
              <span>R: <span className="font-mono text-slate-300">{curR} {unit}</span></span>
              {Math.abs(curL - curR) / Math.max(curL, curR) > 0.1 && <span className="text-amber-400 font-bold">⚠ &gt;10% asymmetry</span>}
            </div>}
          </div>;
        })()}
        {/* Change 3 — morning marker logged confirmation with 30-day comparison */}
        {morningMarker30DayAvg !== undefined && (() => {
          const mt = day.markerType || 'Tindeq';
          const curAvg = dayMarkerAvg(day, mt);
          if (!curAvg) return null;
          const pct = morningMarker30DayAvg
            ? Math.round(((curAvg - morningMarker30DayAvg) / morningMarker30DayAvg) * 100)
            : null;
          const pctColor = pct === null ? 'text-slate-400'
            : pct >= 5 ? 'text-emerald-400'
            : pct >= -5 ? 'text-slate-300'
            : pct >= -15 ? 'text-amber-400'
            : 'text-amber-500';
          return (
            <div className="mt-3 bg-slate-900/40 rounded-lg p-3">
              <div className="flex items-center gap-2 mb-1">
                <div className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                <span className="text-[12px] text-emerald-400 font-semibold">Morning marker logged</span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">Today: {Math.round(curAvg * 10) / 10} {unit}</span>
                {pct !== null && (
                  <span className={`font-mono font-bold ${pctColor}`}>
                    {pct > 0 ? '+' : ''}{pct}% vs 30-day avg ({morningMarker30DayAvg} {unit})
                  </span>
                )}
              </div>
            </div>
          );
        })()}
      </Card>}
      <button onClick={onDone} className="w-full py-3 rounded-2xl bg-sky-500 text-slate-950 font-bold">Done</button>
      <p className="text-center text-[12px] text-slate-500 !mt-2">Answers save as you go.</p>
      </>}
    </div>
  );
}

// ─── CLIMB VIEW ───
function ClimbView({ openLive = false, selectedDate, setSelectedDate, shiftDate, climbData, setClimbData, settings, dailyData, setDailyData, profile, datesSorted, saveLiveSession }) {
  const isToday = selectedDate === todayStr();
  const unit = settings.unit || "lbs";
  const emptyDC = () => ({ baselineInstrument: settings.instrument, baselineL: "", baselineR: "", baselineGripL: "", baselineGripR: "", climbs: [] });
  const dc = climbData[selectedDate] || emptyDC();
  const [expandedClimbs, setExpandedClimbs] = useState({});
  const toggleExpanded = (idx) => setExpandedClimbs(p => ({ ...p, [idx]: !p[idx] }));
  const [deletedClimb, setDeletedClimb] = useState(null);
  const [undoTimeout, setUndoTimeout] = useState(null);
  const [duplicatedClimb, setDuplicatedClimb] = useState(null);
  const [dupUndoTimeout, setDupUndoTimeout] = useState(null);
  const [nameFocused, setNameFocused] = useState({});
  const [showProjects, setShowProjects] = useState(false);
  const [showLive, setShowLive] = useState(openLive);
  const liveProjectNames = useMemo(() => [...new Set(Object.values(climbData).flatMap(d => (d?.climbs || []).filter(c => c.isProject && c.route).map(c => c.route.trim())))].sort(), [climbData]);

  // Edit a saved live session. `edited` climbs carry _orig (their position in the
  // saved session); the climb-log copies are matched by that order and patched in
  // place, so anything added in the Climb log (e.g. Tindeq readings) is kept.
  const updateLiveSession = (oldLs, next, edited) => {
    const date = oldLs.date;
    setClimbData(prev => {
      const cur = prev[date]; if (!cur) return prev;
      let k = 0;
      const climbs = [];
      (cur.climbs || []).forEach(c => {
        if (c.liveSessionId !== oldLs.id) { climbs.push(c); return; }
        const e = edited.find(x => x._orig === k); k++;
        if (!e) return; // deleted in the editor
        const type = e.sessionType || oldLs.sessionType;
        const isBoulder = type.includes("Bouldering");
        climbs.push({ ...c, type, route: e.name || "", isProject: !!e.isProject, sent: !!e.sent, rpe: e.rpe || "", moves: e.moves || "",
          gradeBoulder: isBoulder ? (e.grade || "") : "", gradeSport: isBoulder ? "" : (e.grade || "") });
      });
      const liveSessions = (cur.liveSessions || []).map(x => x.id === oldLs.id ? { ...next, date } : x);
      return { ...prev, [date]: { ...cur, climbs, liveSessions } };
    });
    setDailyData(prev => {
      const d = prev[date]; if (!d) return prev;
      return { ...prev, [date]: withLoad({ ...d, sessions: (d.sessions || []).map(x => x.liveSessionId === oldLs.id ? { ...x, sessionRPE: String(next.sessionRPE), sessionDuration: next.summary?.typeMin?.[x.sessionType] != null ? String(next.summary.typeMin[x.sessionType]) : x.sessionDuration } : x) }) };
    });
  };
  const deleteLiveSession = (ls) => {
    const date = ls.date;
    setClimbData(prev => {
      const cur = prev[date]; if (!cur) return prev;
      return { ...prev, [date]: { ...cur, climbs: (cur.climbs || []).filter(c => c.liveSessionId !== ls.id), liveSessions: (cur.liveSessions || []).filter(x => x.id !== ls.id) } };
    });
    setDailyData(prev => {
      const d = prev[date]; if (!d) return prev;
      return { ...prev, [date]: withLoad({ ...d, sessions: (d.sessions || []).filter(x => x.liveSessionId !== ls.id) }) };
    });
  };


  const updateDC = (f, v) => {
    setClimbData(prev => {
      const current = prev[selectedDate] || emptyDC();
      return { ...prev, [selectedDate]: { ...current, [f]: v } };
    });
  };

  // Cross-populate: climb baseline → daily marker
  useEffect(() => {
    const dcNow = climbData[selectedDate]; if (!dcNow) return;
    const dayNow = dailyData[selectedDate] || emptyDay();
    const gt = dcNow.baselineGripType || dayNow.tindeqGripType || "Half Crimp";
    const gi = dcNow.baselineIntensity || dayNow.tindeqIntensity || "Try Hard";
    const gf = gripFields("tindeq", gt, gi);
    if (dcNow.baselineL && !dayNow[gf.L]) setDailyData(prev => ({ ...prev, [selectedDate]: { ...(prev[selectedDate] || emptyDay()), [gf.L]: dcNow.baselineL, tindeqGripType: gt, tindeqIntensity: gi, markerType: "Tindeq" } }));
    if (dcNow.baselineR && !dayNow[gf.R]) setDailyData(prev => ({ ...prev, [selectedDate]: { ...(prev[selectedDate] || emptyDay()), [gf.R]: dcNow.baselineR, tindeqGripType: gt, tindeqIntensity: gi, markerType: "Tindeq" } }));
    if (dcNow.baselineGripL && !dayNow.gripL) setDailyData(prev => ({ ...prev, [selectedDate]: { ...(prev[selectedDate] || emptyDay()), gripL: dcNow.baselineGripL, markerType: "Dynamometer" } }));
    if (dcNow.baselineGripR && !dayNow.gripR) setDailyData(prev => ({ ...prev, [selectedDate]: { ...(prev[selectedDate] || emptyDay()), gripR: dcNow.baselineGripR, markerType: "Dynamometer" } }));
  }, [climbData, selectedDate, dailyData]);

  const lastGradeFor = (type) => {
    const allDates = Object.keys(climbData).sort().reverse();
    for (const d of allDates) {
      const climbs = climbData[d]?.climbs || [];
      for (let i = climbs.length - 1; i >= 0; i--) {
        const c = climbs[i];
        if (type === "sport" && c.gradeSport) return c.gradeSport;
        if (type === "boulder" && c.gradeBoulder) return c.gradeBoulder;
      }
    }
    return "";
  };

  const updateClimb = (i, f, v) => { setClimbData(prev => { const current = prev[selectedDate]; if (!current) return prev; const nc = [...current.climbs]; nc[i] = { ...nc[i], [f]: v }; return { ...prev, [selectedDate]: { ...current, climbs: nc } }; }); };

  const deleteClimbWithUndo = (idx) => {
    const climb = dc.climbs[idx];
    const updatedClimbs = dc.climbs.filter((_, i) => i !== idx);
    updateDC('climbs', updatedClimbs);
    if (undoTimeout) clearTimeout(undoTimeout);
    setDeletedClimb({ climb, idx });
    const t = setTimeout(() => setDeletedClimb(null), 5000);
    setUndoTimeout(t);
  };

  const undoDelete = () => {
    if (!deletedClimb) return;
    const updatedClimbs = [...dc.climbs];
    updatedClimbs.splice(deletedClimb.idx, 0, deletedClimb.climb);
    updateDC('climbs', updatedClimbs);
    setDeletedClimb(null);
    clearTimeout(undoTimeout);
  };

  const duplicateClimb = (idx) => {
    const source = dc.climbs[idx];
    const climbKey = source.climbKey || `m_${Date.now()}`; // links the two rows as tries on one climb
    const newClimb = {
      ...emptyClimb(),
      climbKey,
      type: source.type,
      gradeSport: source.gradeSport,
      gradeBoulder: source.gradeBoulder,
      outdoor: source.outdoor,
      route: source.route || '',
      isProject: source.isProject || false,
      attempts: source.attempts ? String(Number(source.attempts) + 1) : '2',
    };
    const insertIdx = idx + 1;
    const updatedClimbs = dc.climbs.map((c, i) => i === idx ? { ...c, climbKey } : c);
    updatedClimbs.splice(insertIdx, 0, newClimb);
    updateDC('climbs', updatedClimbs);
    if (dupUndoTimeout) clearTimeout(dupUndoTimeout);
    setDuplicatedClimb({ idx: insertIdx });
    const t = setTimeout(() => setDuplicatedClimb(null), 5000);
    setDupUndoTimeout(t);
  };

  const undoDuplicate = () => {
    if (!duplicatedClimb) return;
    const updatedClimbs = dc.climbs.filter((_, i) => i !== duplicatedClimb.idx);
    updateDC('climbs', updatedClimbs);
    setDuplicatedClimb(null);
    clearTimeout(dupUndoTimeout);
  };

  const climbForceAvg = (climb) => {
    if ((climb.instrument || settings.instrument) === "Dynamometer") return avg(climb.postGripL, climb.postGripR);
    const gf = gripFields("post", climb.tindeqGripType, climb.tindeqIntensity);
    const l = Number(climb[gf.L]) || Number(climb.postPeakL) || 0;
    const r = Number(climb[gf.R]) || Number(climb.postPeakR) || 0;
    return avg(l, r);
  };
  const baselineAvg = () => (dc.baselineInstrument || settings.instrument) === "Dynamometer" ? avg(dc.baselineGripL, dc.baselineGripR) : avg(dc.baselineL, dc.baselineR);
  const forcePct = (climb) => pctCalc(climbForceAvg(climb), baselineAvg());

  const dayData = dailyData[selectedDate] || emptyDay();
  const dayGf = gripFields("tindeq", dayData.tindeqGripType, dayData.tindeqIntensity);
  const hasMarker = !!(dayData[dayGf.L] || dayData[dayGf.R] || dayData.gripL || dayData.gripR);
  const baselineEmpty = !(dc.baselineL || dc.baselineR || dc.baselineGripL || dc.baselineGripR);

  const defaultClimbType = useMemo(() => {
    const sessions = dayData?.sessions || [];
    const bouldering = sessions.filter(s => s.sessionType?.includes('Bouldering')).length;
    const sport = sessions.filter(s => s.sessionType?.includes('Sport')).length;
    if (bouldering > sport) return 'Bouldering';
    if (sport > bouldering) return 'Sport';
    const discipline = Array.isArray(profile?.discipline) ? profile.discipline : [];
    if (discipline.includes('Bouldering') && !discipline.includes('Sport')) return 'Bouldering';
    if (discipline.includes('Sport') && !discipline.includes('Bouldering')) return 'Sport';
    return 'Bouldering';
  }, [dayData, profile]);

  const defaultOutdoor = useMemo(() => {
    const sessions = dayData?.sessions || [];
    const outdoorCount = sessions.filter(s => s.outdoor).length;
    return sessions.length > 0 && outdoorCount > sessions.length / 2;
  }, [dayData]);

  const addClimb = (type) => {
    const isBoulder = type === 'Bouldering';
    const grade = lastGradeFor(isBoulder ? 'boulder' : 'sport');
    setClimbData(prev => {
      const current = prev[selectedDate] || emptyDC();
      const nc = [...current.climbs, {
        ...emptyClimb(),
        instrument: current.baselineInstrument || settings.instrument,
        type: isBoulder ? 'Bouldering — Power' : 'Sport Climbing — Rope',
        [isBoulder ? 'gradeBoulder' : 'gradeSport']: grade,
        outdoor: defaultOutdoor,
        sent: false, attempts: "1",
      }];
      return { ...prev, [selectedDate]: { ...current, climbs: nc } };
    });
  };

  const forceText = (l, r) => [l && `Left ${l}`, r && `Right ${r}`].filter(Boolean).join(" · ") + (l || r ? ` ${unit}` : "");

  const getFatigueColor = (pct) => {
    if (pct === null || pct === undefined) return 'text-slate-400';
    if (pct >= 0) return 'text-emerald-400';
    if (pct >= -10) return 'text-slate-300';
    if (pct >= -15) return 'text-amber-400';
    if (pct >= -30) return 'text-red-400';
    return 'text-red-600';
  };

  // Per-side session baseline (post-warmup) — read directly from dc
  const morningL = Number(dc.baselineL) || 0;
  const morningR = Number(dc.baselineR) || 0;

  // Per-side post-session values
  const postL = Number(dc.postSessionPeakL) || 0;
  const postR = Number(dc.postSessionPeakR) || 0;

  // Per-side % from morning baseline
  const pctMorningL = morningL > 0 && postL > 0 ? Math.round(((postL - morningL) / morningL) * 100) : null;
  const pctMorningR = morningR > 0 && postR > 0 ? Math.round(((postR - morningR) / morningR) * 100) : null;
  const morningSymmetric = pctMorningL !== null && pctMorningR !== null && Math.abs(pctMorningL - pctMorningR) <= 5;
  const pctMorningCombined = pctMorningL !== null && pctMorningR !== null
    ? Math.round((pctMorningL + pctMorningR) / 2)
    : pctMorningL ?? pctMorningR;

  // Per-side 30-day rolling means
  const postSession30DayMeanL = (() => {
    const gt = dc.postSessionGripType || 'Half Crimp';
    const gi = dc.postSessionIntensity || 'Try Hard';
    const cutoff = new Date(selectedDate);
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    const vals = (datesSorted || [])
      .filter(d => d >= cutoffStr && d < selectedDate)
      .map(d => {
        const pastDC = climbData[d];
        if (!pastDC) return null;
        if ((pastDC.postSessionGripType || 'Half Crimp') !== gt) return null;
        if ((pastDC.postSessionIntensity || 'Try Hard') !== gi) return null;
        const v = Number(pastDC.postSessionPeakL);
        return v > 0 ? v : null;
      })
      .filter(v => v !== null);
    if (vals.length < 3) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10;
  })();

  const postSession30DayMeanR = (() => {
    const gt = dc.postSessionGripType || 'Half Crimp';
    const gi = dc.postSessionIntensity || 'Try Hard';
    const cutoff = new Date(selectedDate);
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    const vals = (datesSorted || [])
      .filter(d => d >= cutoffStr && d < selectedDate)
      .map(d => {
        const pastDC = climbData[d];
        if (!pastDC) return null;
        if ((pastDC.postSessionGripType || 'Half Crimp') !== gt) return null;
        if ((pastDC.postSessionIntensity || 'Try Hard') !== gi) return null;
        const v = Number(pastDC.postSessionPeakR);
        return v > 0 ? v : null;
      })
      .filter(v => v !== null);
    if (vals.length < 3) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10;
  })();

  const pct30DayL = postSession30DayMeanL && postL > 0 ? Math.round(((postL - postSession30DayMeanL) / postSession30DayMeanL) * 100) : null;
  const pct30DayR = postSession30DayMeanR && postR > 0 ? Math.round(((postR - postSession30DayMeanR) / postSession30DayMeanR) * 100) : null;
  const thirtyDaySymmetric = pct30DayL !== null && pct30DayR !== null && Math.abs(pct30DayL - pct30DayR) <= 5;
  const pct30DayCombined = pct30DayL !== null && pct30DayR !== null
    ? Math.round((pct30DayL + pct30DayR) / 2)
    : pct30DayL ?? pct30DayR;

  const worstPct = (() => {
    const vals = [pctMorningL, pctMorningR, pct30DayL, pct30DayR].filter(v => v !== null);
    return vals.length > 0 ? Math.min(...vals) : 0;
  })();

  const projectSuggestions = useMemo(() => {
    const seen = new Set();
    const projects = [];
    Object.values(climbData).forEach(ddc => {
      (ddc.climbs || []).forEach(c => {
        if (c.isProject && !c.sent && c.route && !seen.has(c.route)) {
          seen.add(c.route);
          projects.push({ name: c.route, grade: c.gradeBoulder || c.gradeSport || '', type: c.type || '' });
        }
      });
    });
    return projects;
  }, [climbData]);

  const allProjects = useMemo(() => {
    const byName = {};
    uniqueClimbs(climbData).filter(c => c.isProject && c.route).forEach(c => {
      const p = byName[c.route.toLowerCase()] ||= { name: c.route, grade: "", type: c.type, firstDate: c.first, lastDate: c.last, attempts: 0, sent: false };
      p.grade = c.grade || p.grade; p.attempts += c.tries; p.lastDate = c.last; p.sent = p.sent || c.sent;
    });
    return Object.values(byName).filter(p => !p.sent).sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  }, [climbData]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <button onClick={() => shiftDate(-1)} className="p-2 rounded-lg hover:bg-slate-800"><ChevronLeft size={20} className="text-slate-400" /></button>
        <div className="flex items-center gap-2">
          <div className="text-center"><div className="text-lg font-bold">{isToday ? "Today" : fmtDate(selectedDate)}</div><div className="text-xs text-slate-500">Climb Log</div></div>
          {!isToday && <button onClick={() => setSelectedDate(todayStr())} className="px-2 py-0.5 text-[12px] text-sky-400 border border-sky-500/30 rounded-lg hover:bg-sky-500/10 transition-all">Today</button>}
        </div>
        <button onClick={() => shiftDate(1)} className="p-2 rounded-lg hover:bg-slate-800"><ChevronRight size={20} className="text-slate-400" /></button>
      </div>

      <LiveSessionLauncher onOpen={() => setShowLive(true)} />
      {showLive && <LiveSessionScreen onClose={() => setShowLive(false)} onSave={saveLiveSession}
        grades={{ boulder: BOULDER_GRADES, sport: SPORT_GRADES }} lastGrade={lastGradeFor}
        history={allLiveSessions(climbData)} todayStr={todayStr} projectNames={liveProjectNames} />}
      <SavedLiveSessions climbData={climbData} grades={{ boulder: BOULDER_GRADES, sport: SPORT_GRADES }} projectNames={liveProjectNames}
        onUpdate={updateLiveSession} onDelete={deleteLiveSession} />

      <Fold title="Strength after warm-up" hint="Optional. Shows how much each climb tires your fingers" value={forceText(...((dc.baselineInstrument || settings.instrument) === "Dynamometer" ? [dc.baselineGripL, dc.baselineGripR] : [dc.baselineL, dc.baselineR]))}>
        <p className="text-[12px] text-slate-500 mb-3">After you feel warmed up and ready to start trying hard, take a reading. Later readings are compared with this one.</p>
        {hasMarker && baselineEmpty && <button onClick={() => {
          const gf = gripFields("tindeq", dayData.tindeqGripType, dayData.tindeqIntensity);
          if (dayData[gf.L]) updateDC("baselineL", dayData[gf.L]);
          if (dayData[gf.R]) updateDC("baselineR", dayData[gf.R]);
          if (dayData.gripL) updateDC("baselineGripL", dayData.gripL);
          if (dayData.gripR) updateDC("baselineGripR", dayData.gripR);
          updateDC("baselineInstrument", dayData.markerType || settings.instrument);
        }} className="w-full mb-3 py-2 bg-sky-500/10 border border-sky-500/20 rounded-lg text-xs text-sky-400 hover:bg-sky-500/20 transition-all">Use this morning's reading</button>}
        <div className="mb-3"><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Instrument</label><InstrumentToggle value={dc.baselineInstrument || settings.instrument} onChange={v => updateDC("baselineInstrument", v)} /></div>
        {(dc.baselineInstrument || settings.instrument) === "Tindeq" && <>
          <div className="mb-3"><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Grip Position</label><GripPositionToggle gripType={dc.baselineGripType || "Half Crimp"} intensity={dc.baselineIntensity || "Try Hard"} onChangeType={v => updateDC("baselineGripType", v)} onChangeIntensity={v => updateDC("baselineIntensity", v)} /></div>
          <ForcePair labelL={`Peak left (${unit})`} labelR={`Peak right (${unit})`} valueL={dc.baselineL} valueR={dc.baselineR} onChangeL={v => updateDC("baselineL", v)} onChangeR={v => updateDC("baselineR", v)} />
        </>}
        {(dc.baselineInstrument || settings.instrument) === "Dynamometer" && <ForcePair labelL={`Grip L (${unit})`} labelR={`Grip R (${unit})`} valueL={dc.baselineGripL} valueR={dc.baselineGripR} onChangeL={v => updateDC("baselineGripL", v)} onChangeR={v => updateDC("baselineGripR", v)} />}
      </Fold>

      {dc.climbs.map((climb, idx) => {
        const isBoulder = climb.type ? climb.type.includes('Bouldering') : defaultClimbType === 'Bouldering';
        const climbInstrument = climb.instrument || settings.instrument;
        const p = forcePct(climb); const cost = p !== null ? 100 - p : null;
        return (
          <Card key={idx}>
            <div className="flex items-center justify-between mb-3">
              <div className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold ${climb.sent ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30" : climb.isProject ? "bg-violet-500/20 text-violet-400 border border-violet-500/30" : "bg-slate-700/50 text-slate-400"}`}>
                {idx + 1}
              </div>
              <div className="flex items-center gap-2">
                {(climb.gradeSport || climb.gradeBoulder) && <span className="text-xs font-mono font-bold text-sky-400">{climb.gradeBoulder || climb.gradeSport}</span>}
                {p !== null && <Badge color={p >= 90 ? "green" : p >= 80 ? "yellow" : "red"}>{p}%</Badge>}
                <button onClick={() => duplicateClimb(idx)}
                  className="px-3 py-1.5 bg-slate-900/60 border border-slate-700/40 rounded-lg text-[12px] text-slate-400 hover:text-sky-400 hover:border-sky-500/30 transition-all font-semibold">
                  Duplicate
                </button>
                <button onClick={() => deleteClimbWithUndo(idx)} className="text-red-400/50 hover:text-red-400 transition-all"><Trash2 size={13} /></button>
              </div>
            </div>

            {/* Route name with project autocomplete */}
            <div className="relative mb-3">
              <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1 block">Name (optional)</label>
              <input
                value={climb.route || ''}
                onChange={e => updateClimb(idx, 'route', e.target.value)}
                onFocus={() => setNameFocused(p => ({ ...p, [idx]: true }))}
                onBlur={() => setTimeout(() => setNameFocused(p => ({ ...p, [idx]: false })), 150)}
                placeholder="e.g. Red route, The Crimp Problem"
                className="w-full bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 placeholder-slate-600"
              />
              {nameFocused[idx] && climb.route && projectSuggestions.filter(ps =>
                ps.name.toLowerCase().includes((climb.route || '').toLowerCase())
              ).length > 0 && (
                <div className="absolute top-full left-0 right-0 mt-1 bg-slate-900 border border-slate-700 rounded-lg overflow-hidden z-10 shadow-xl">
                  {projectSuggestions
                    .filter(ps => ps.name.toLowerCase().includes((climb.route || '').toLowerCase()))
                    .slice(0, 5)
                    .map((ps, i) => (
                      <button key={i} onMouseDown={() => { updateClimb(idx, 'route', ps.name); updateClimb(idx, 'isProject', true); }}
                        className="w-full px-3 py-2 text-left text-xs text-slate-300 hover:bg-slate-800 flex items-center justify-between">
                        <span>{ps.name}</span>
                        <span className="text-slate-500">{ps.grade}</span>
                      </button>
                    ))}
                </div>
              )}
            </div>

            {/* Type toggle */}
            <div className="flex gap-1 mb-2">
              {['Bouldering', 'Sport'].map(t => (
                <button key={t} onClick={() => updateClimb(idx, 'type', t === 'Bouldering' ? 'Bouldering — Power' : 'Sport Climbing — Rope')}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-semibold transition-all ${isBoulder === (t === 'Bouldering') ? 'bg-sky-500/20 text-sky-400 border border-sky-500/30' : 'bg-slate-800 text-slate-500 hover:text-slate-300'}`}>
                  {t}
                </button>
              ))}
            </div>

            {/* Outdoor/Indoor toggle */}
            <div className="flex gap-1 mb-3">
              {['Outdoor', 'Indoor'].map(o => {
                const isOutdoor = climb.outdoor !== undefined ? climb.outdoor : defaultOutdoor;
                return (
                  <button key={o} onClick={() => updateClimb(idx, 'outdoor', o === 'Outdoor')}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-semibold transition-all ${isOutdoor === (o === 'Outdoor') ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-slate-800 text-slate-500 hover:text-slate-300'}`}>
                    {o}
                  </button>
                );
              })}
            </div>

            {/* Grade */}
            <div className="mb-3">
              {isBoulder
                ? <Select label="Grade" value={climb.gradeBoulder} onChange={v => updateClimb(idx, 'gradeBoulder', v)} options={BOULDER_GRADES} />
                : <Select label="Grade" value={climb.gradeSport} onChange={v => updateClimb(idx, 'gradeSport', v)} options={SPORT_GRADES} />}
            </div>

            {/* Attempts + RPE */}
            <div className="grid grid-cols-2 gap-2 mb-3">
              <Input label="Attempts" value={climb.attempts} onChange={v => updateClimb(idx, 'attempts', v)} type="number" min="1" />
              <Input label="RPE (1-10)" value={climb.rpe} onChange={v => updateClimb(idx, 'rpe', v)} onBlur={v => updateClimb(idx, 'rpe', v === "" ? "" : String(Math.min(10, Math.max(1, Number(v) || 1))))} type="number" inputMode="numeric" min="1" max="10" />
            </div>

            {/* Sent + Project toggles */}
            <div className="grid grid-cols-2 gap-2 mb-1">
              <div>
                <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1">Sent</div>
                <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
                  {[{v: false, l: 'Not yet'}, {v: true, l: 'Yes'}].map(opt => (
                    <button key={String(opt.v)} onClick={() => {
                      updateClimb(idx, 'sent', opt.v);
                      if (opt.v === true) updateClimb(idx, 'isProject', false);
                    }}
                      className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold transition-all ${
                        !!climb.sent === opt.v
                          ? opt.v ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30' : 'bg-slate-700/60 text-slate-300'
                          : 'text-slate-500 hover:text-slate-300'
                      }`}>{opt.l}</button>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-1">Project</div>
                <div className="flex gap-1 bg-slate-900/60 rounded-lg p-0.5 border border-slate-700/40">
                  {[{v: false, l: 'No'}, {v: true, l: 'Yes'}].map(opt => (
                    <button key={String(opt.v)} onClick={() => updateClimb(idx, 'isProject', opt.v)}
                      className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold transition-all ${
                        !!climb.isProject === opt.v
                          ? opt.v ? 'bg-violet-500/20 text-violet-300 border border-violet-500/30' : 'bg-slate-700/60 text-slate-300'
                          : 'text-slate-500 hover:text-slate-300'
                      }`}>{opt.l}</button>
                  ))}
                </div>
              </div>
            </div>

            {/* Expand/collapse */}
            <button onClick={() => toggleExpanded(idx)}
              className="w-full mt-2 py-1 text-[12px] text-slate-600 hover:text-slate-400 transition-all flex items-center justify-center gap-1">
              {expandedClimbs[idx] ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
              {expandedClimbs[idx] ? 'Less' : 'More details'}
            </button>

            {/* More details */}
            {expandedClimbs[idx] && <div className="mt-3 pt-3 border-t border-slate-700/30 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <Select label="Send Type" value={climb.sendType} onChange={v => updateClimb(idx, 'sendType', v)} options={SEND_TYPES} />
                <Select label="Wall Angle" value={climb.wallAngle} onChange={v => updateClimb(idx, 'wallAngle', v)} options={WALL_ANGLES} />
              </div>
              <StylePicker selected={climb.styles || []} onChange={v => updateClimb(idx, 'styles', v)} />
              <Input label="# Moves" value={climb.moves} onChange={v => updateClimb(idx, 'moves', v)} type="number" min="1" />
              <Input label="Notes" value={climb.notes} onChange={v => updateClimb(idx, 'notes', v)} placeholder="Beta, conditions..." />
              <div className="bg-slate-900/40 rounded-lg p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-[12px] text-slate-500 uppercase tracking-wider">Post-Climb Force (L/R)</div>
                  {baselineEmpty && <span className="text-[12px] text-amber-500/80">Add a reading after warm-up to see the cost</span>}
                </div>
                <InstrumentToggle value={climbInstrument} onChange={v => updateClimb(idx, "instrument", v)} />
                {climbInstrument === "Tindeq" && <>
                  <div className="mb-1"><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Grip Position</label><GripPositionToggle gripType={climb.tindeqGripType || "Half Crimp"} intensity={climb.tindeqIntensity || "Try Hard"} onChangeType={v => updateClimb(idx, "tindeqGripType", v)} onChangeIntensity={v => updateClimb(idx, "tindeqIntensity", v)} /></div>
                  <ForcePair labelL={`Peak left (${unit})`} labelR={`Peak right (${unit})`} valueL={climb[gripFields("post", climb.tindeqGripType, climb.tindeqIntensity).L] || ""} valueR={climb[gripFields("post", climb.tindeqGripType, climb.tindeqIntensity).R] || ""} onChangeL={v => updateClimb(idx, gripFields("post", climb.tindeqGripType, climb.tindeqIntensity).L, v)} onChangeR={v => updateClimb(idx, gripFields("post", climb.tindeqGripType, climb.tindeqIntensity).R, v)} />
                  <ForcePair labelL="RFD L (N/s)" labelR="RFD R (N/s)" valueL={climb.postRFDL} valueR={climb.postRFDR} onChangeL={v => updateClimb(idx, "postRFDL", v)} onChangeR={v => updateClimb(idx, "postRFDR", v)} step="1" />
                </>}
                {climbInstrument === "Dynamometer" && <ForcePair labelL={`Grip L (${unit})`} labelR={`Grip R (${unit})`} valueL={climb.postGripL} valueR={climb.postGripR} onChangeL={v => updateClimb(idx, "postGripL", v)} onChangeR={v => updateClimb(idx, "postGripR", v)} />}
                {p !== null && <div className="flex gap-4 text-sm">
                  <div><span className="text-slate-500 text-xs">% baseline: </span><span className={`font-mono font-bold ${p >= 90 ? "text-emerald-400" : p >= 80 ? "text-sky-400" : p >= 70 ? "text-amber-400" : "text-red-400"}`}>{p}%</span></div>
                  <div><span className="text-slate-500 text-xs">Cost: </span><span className={`font-mono font-bold ${cost > 15 ? "text-red-400" : cost > 8 ? "text-amber-400" : "text-emerald-400"}`}>{cost}%</span></div>
                </div>}
              </div>
            </div>}
          </Card>
        );
      })}

      <div className="space-y-2">
        <div className="flex gap-2">
          <button onClick={() => addClimb('Bouldering')} className="flex-1 py-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-400 hover:bg-emerald-500/20 transition-all flex items-center justify-center gap-1.5 text-xs font-semibold"><Plus size={14} /> Boulder{lastGradeFor("boulder") ? ` ${lastGradeFor("boulder")}` : ""}</button>
          <button onClick={() => addClimb('Sport')} className="flex-1 py-2.5 bg-sky-500/10 border border-sky-500/20 rounded-xl text-sky-400 hover:bg-sky-500/20 transition-all flex items-center justify-center gap-1.5 text-xs font-semibold"><Plus size={14} /> Sport{lastGradeFor("sport") ? ` ${lastGradeFor("sport")}` : ""}</button>
        </div>
      </div>

      <Fold title="Strength after session" hint="Optional. Shows how tired the session left you" value={forceText(...((dc.postSessionInstrument || settings.instrument) === "Dynamometer" ? [dc.postSessionGripL, dc.postSessionGripR] : [dc.postSessionPeakL, dc.postSessionPeakR]))}>
        <InstrumentToggle value={dc.postSessionInstrument || settings.instrument} onChange={v => updateDC('postSessionInstrument', v)} />
        {(dc.postSessionInstrument || settings.instrument) === 'Tindeq' && <>
          <div className="mt-3">
            <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Grip Position</label>
            <GripPositionToggle gripType={dc.postSessionGripType || 'Half Crimp'} intensity={dc.postSessionIntensity || 'Try Hard'} onChangeType={v => updateDC('postSessionGripType', v)} onChangeIntensity={v => updateDC('postSessionIntensity', v)} />
          </div>
          <div className="mt-3">
            <ForcePair labelL={`Peak left (${unit})`} labelR={`Peak right (${unit})`} valueL={dc.postSessionPeakL || ''} valueR={dc.postSessionPeakR || ''} onChangeL={v => updateDC('postSessionPeakL', v)} onChangeR={v => updateDC('postSessionPeakR', v)} />
          </div>
        </>}
        {(dc.postSessionInstrument || settings.instrument) === 'Dynamometer' && (
          <div className="mt-3">
            <ForcePair labelL={`Grip L (${unit})`} labelR={`Grip R (${unit})`} valueL={dc.postSessionGripL || ''} valueR={dc.postSessionGripR || ''} onChangeL={v => updateDC('postSessionGripL', v)} onChangeR={v => updateDC('postSessionGripR', v)} />
          </div>
        )}
        {(postL > 0 || postR > 0) && (pctMorningL !== null || pctMorningR !== null || pct30DayL !== null || pct30DayR !== null) && (
          <div className="mt-3 bg-slate-900/40 rounded-lg p-3 space-y-2">
            <div className="text-[12px] text-slate-500 uppercase tracking-wider">How tired this left you</div>
            {(pctMorningL !== null || pctMorningR !== null) && (
              <div>
                <div className="text-[12px] text-slate-500 mb-1">vs this morning</div>
                {morningSymmetric ? (
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-400">Both hands vs morning baseline</span>
                    <span className={`font-mono font-bold ${getFatigueColor(pctMorningCombined)}`}>
                      {pctMorningCombined > 0 ? '+' : ''}{pctMorningCombined}%
                    </span>
                  </div>
                ) : (
                  <div className="flex gap-4">
                    {pctMorningL !== null && (
                      <div className="flex justify-between flex-1 text-xs">
                        <span className="text-slate-400">Left vs morning</span>
                        <span className={`font-mono font-bold ${getFatigueColor(pctMorningL)}`}>
                          {pctMorningL > 0 ? '+' : ''}{pctMorningL}%
                        </span>
                      </div>
                    )}
                    {pctMorningR !== null && (
                      <div className="flex justify-between flex-1 text-xs">
                        <span className="text-slate-400">Right vs morning</span>
                        <span className={`font-mono font-bold ${getFatigueColor(pctMorningR)}`}>
                          {pctMorningR > 0 ? '+' : ''}{pctMorningR}%
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {(pct30DayL !== null || pct30DayR !== null) && (
              <div>
                <div className="text-[12px] text-slate-500 mb-1">vs 30-day avg</div>
                {thirtyDaySymmetric ? (
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-400">Both hands vs 30-day avg</span>
                    <span className={`font-mono font-bold ${getFatigueColor(pct30DayCombined)}`}>
                      {pct30DayCombined > 0 ? '+' : ''}{pct30DayCombined}%
                    </span>
                  </div>
                ) : (
                  <div className="flex gap-4">
                    {pct30DayL !== null && (
                      <div className="flex justify-between flex-1 text-xs">
                        <span className="text-slate-400">Left vs 30-day</span>
                        <span className={`font-mono font-bold ${getFatigueColor(pct30DayL)}`}>
                          {pct30DayL > 0 ? '+' : ''}{pct30DayL}%
                        </span>
                      </div>
                    )}
                    {pct30DayR !== null && (
                      <div className="flex justify-between flex-1 text-xs">
                        <span className="text-slate-400">Right vs 30-day</span>
                        <span className={`font-mono font-bold ${getFatigueColor(pct30DayR)}`}>
                          {pct30DayR > 0 ? '+' : ''}{pct30DayR}%
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="pt-1 border-t border-slate-700/30 space-y-0.5">
              <div className="text-[12px] text-slate-600">Expected: −5% to −10% after a normal session (either hand)</div>
              {worstPct <= -15 && worstPct > -30 && (
                <div className="text-[12px] text-amber-600/80">Your finger system is meaningfully fatigued — prioritise sleep and nutrition to recover for tomorrow</div>
              )}
              {worstPct <= -30 && (
                <div className="text-[12px] text-red-500/80">Elevated injury risk territory — at this level of force drop, returning to hard climbing tomorrow increases the likelihood of connective tissue strain. Consider full rest or light exercise only.</div>
              )}
            </div>
          </div>
        )}
      </Fold>

      <div className="mt-2">
        <button onClick={() => setShowProjects(p => !p)}
          className="w-full py-2 flex items-center justify-between text-xs text-slate-500 hover:text-slate-300 transition-all">
          <span className="font-semibold">Active Projects ({allProjects.length})</span>
          {showProjects ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
        {showProjects && (
          <div className="space-y-2 mt-2">
            {allProjects.length === 0 && (
              <div className="text-center text-slate-600 text-xs py-4">No active projects — mark a climb as Project: Yes to track it here</div>
            )}
            {allProjects.map(proj => (
              <Card key={proj.name}>
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-sm font-semibold text-slate-200">{proj.name}</div>
                    <div className="text-[12px] text-slate-500 mt-0.5">
                      {proj.grade}{proj.grade ? ' · ' : ''}{proj.attempts} {proj.attempts === 1 ? 'try' : 'tries'} · Last: {fmtShort(proj.lastDate)}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="text-[12px] text-slate-600">
                      {Math.round((new Date(selectedDate) - new Date(proj.firstDate)) / 86400000)}d
                    </div>
                    <button
                      onClick={() => {
                        const isBoulder = proj.type?.includes('Bouldering') || defaultClimbType === 'Bouldering';
                        const newClimb = {
                          ...emptyClimb(),
                          route: proj.name,
                          type: proj.type || (isBoulder ? 'Bouldering — Power' : 'Sport Climbing — Rope'),
                          gradeBoulder: isBoulder ? proj.grade : '',
                          gradeSport: !isBoulder ? proj.grade : '',
                          outdoor: defaultOutdoor,
                          isProject: true,
                        };
                        updateDC('climbs', [newClimb, ...(dc.climbs || [])]);
                        setShowProjects(false);
                      }}
                      className="px-2.5 py-1.5 bg-violet-500/20 text-violet-300 border border-violet-500/30 rounded-lg text-[12px] font-semibold hover:bg-violet-500/30 transition-all">
                      + Log today
                    </button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>

      {deletedClimb && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 bg-slate-800 border border-slate-700 rounded-xl px-4 py-2.5 flex items-center gap-3 shadow-xl z-50 text-xs">
          <span className="text-slate-300">Climb removed</span>
          <button onClick={undoDelete} className="text-sky-400 font-semibold hover:text-sky-300">Undo</button>
        </div>
      )}
      {duplicatedClimb && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 bg-slate-800 border border-slate-700 rounded-xl px-4 py-2.5 flex items-center gap-3 shadow-xl z-50 text-xs">
          <span className="text-slate-300">Climb duplicated</span>
          <button onClick={undoDuplicate} className="text-sky-400 font-semibold hover:text-sky-300">Undo</button>
        </div>
      )}
    </div>
  );
}

// ─── ASSESS VIEW ───
function AssessView({ section, assessData, setAssessData, settings, injuryData, setInjuryData, dailyData, ewmaData, datesSorted }) {
  const [assessSection, setAssessSection] = useState(section || 'injury');
  const [openNewInjury, setOpenNewInjury] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({ ...emptyAssess(), date: todayStr() });
  const unit = settings.unit || "lbs";
  const startNew = () => { setForm({ ...emptyAssess(), date: todayStr() }); setEditing("new"); };
  const saveA = () => { if (editing === "new") setAssessData(p => [...p, form]); else setAssessData(p => p.map((a, i) => i === editing ? form : a)); setEditing(null); };
  const d = (c, p, f) => (!p || !c[f] || !p[f]) ? null : Math.round((Number(c[f]) - Number(p[f])) * 10) / 10;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-bold text-slate-100">Assess</h2>
        <div className="flex gap-2">
          <button
            onClick={() => { setAssessSection('assessments'); startNew(); }}
            className="px-3 py-1.5 bg-sky-500/20 text-sky-400 border border-sky-500/30 rounded-lg text-xs font-semibold hover:bg-sky-500/30 transition-all">
            + Assessment
          </button>
          <button
            onClick={() => { setAssessSection('injury'); setOpenNewInjury(true); }}
            className="px-3 py-1.5 bg-red-500/20 text-red-400 border border-red-500/30 rounded-lg text-xs font-semibold hover:bg-red-500/30 transition-all">
            + Injury
          </button>
        </div>
      </div>
      <div className="flex gap-1 bg-slate-900/50 rounded-xl p-1 mb-4">
        {[{ key: 'injury', label: 'Injury Tracker' }, { key: 'assessments', label: 'Assessments' }].map(tab => (
          <button key={tab.key} onClick={() => setAssessSection(tab.key)}
            className={`flex-1 py-1.5 rounded-lg text-xs font-semibold transition-all ${assessSection === tab.key ? 'bg-slate-700 text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}>
            {tab.label}
          </button>
        ))}
      </div>
      {assessSection === 'injury' && (
        <InjuryView {...{ injuryData, setInjuryData, dailyData, ewmaData, datesSorted }}
          openNew={openNewInjury} onOpenNewHandled={() => setOpenNewInjury(false)} />
      )}
      {assessSection === 'assessments' && <>
      {editing !== null && <Card>
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-4">{editing === "new" ? "New Assessment" : "Edit Assessment"}</div>
        <div className="space-y-3">
          <Input label="Date" value={form.date} onChange={v => setForm(p => ({ ...p, date: v }))} type="date" />
          <Input label={`Bodyweight (${unit})`} value={form.bodyweight} onChange={v => setForm(p => ({ ...p, bodyweight: v }))} type="number" step="0.1" />
          <div className="grid grid-cols-2 gap-3"><Input label={`Max Hang 20mm (${unit} added)`} value={form.maxHang} onChange={v => setForm(p => ({ ...p, maxHang: v }))} type="number" step="0.5" /><Input label={`Weighted Pull-Up (${unit})`} value={form.weightedPullup} onChange={v => setForm(p => ({ ...p, weightedPullup: v }))} type="number" step="0.5" /></div>
          <div><label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider mb-1.5 block">Tindeq Grip Position</label><GripPositionToggle gripType={form.tindeqGripType || "Half Crimp"} intensity={form.tindeqIntensity || "Try Hard"} onChangeType={v => setForm(p => ({ ...p, tindeqGripType: v }))} onChangeIntensity={v => setForm(p => ({ ...p, tindeqIntensity: v }))} /></div>
          <ForcePair labelL={`Peak left (${unit})`} labelR={`Peak right (${unit})`} valueL={form[gripFields("tindeq", form.tindeqGripType, form.tindeqIntensity).L] || ""} valueR={form[gripFields("tindeq", form.tindeqGripType, form.tindeqIntensity).R] || ""} onChangeL={v => setForm(p => ({ ...p, [gripFields("tindeq", form.tindeqGripType, form.tindeqIntensity).L]: v }))} onChangeR={v => setForm(p => ({ ...p, [gripFields("tindeq", form.tindeqGripType, form.tindeqIntensity).R]: v }))} />
          <ForcePair labelL="Tindeq RFD L (N/s)" labelR="Tindeq RFD R (N/s)" valueL={form.tindeqRFDL} valueR={form.tindeqRFDR} onChangeL={v => setForm(p => ({ ...p, tindeqRFDL: v }))} onChangeR={v => setForm(p => ({ ...p, tindeqRFDR: v }))} step="1" />
          <Input label={`Critical Force (${unit})`} value={form.criticalForce} onChange={v => setForm(p => ({ ...p, criticalForce: v }))} type="number" step="0.1" />
          <ForcePair labelL={`Grip L (${unit})`} labelR={`Grip R (${unit})`} valueL={form.gripL} valueR={form.gripR} onChangeL={v => setForm(p => ({ ...p, gripL: v }))} onChangeR={v => setForm(p => ({ ...p, gripR: v }))} />
          <Input label="Shoulder ER:IR" value={form.shoulderRatio} onChange={v => setForm(p => ({ ...p, shoulderRatio: v }))} type="number" step="0.01" />
          <Input label="Notes" value={form.notes} onChange={v => setForm(p => ({ ...p, notes: v }))} />
          <div className="flex gap-2"><button onClick={saveA} className="flex-1 py-2 bg-sky-500 text-white rounded-lg text-sm font-semibold hover:bg-sky-600">Save</button><button onClick={() => setEditing(null)} className="px-4 py-2 text-slate-400 text-sm">Cancel</button></div>
        </div>
      </Card>}
      {[...assessData].reverse().map((a, ri) => {
        const i = assessData.length - 1 - ri; const prev = i > 0 ? assessData[i - 1] : null;
        const gf = gripFields("tindeq", a.tindeqGripType, a.tindeqIntensity);
        const peakAvg = avg(a[gf.L], a[gf.R]) || avg(a.tindeqPeakL, a.tindeqPeakR);
        const prevGf = prev ? gripFields("tindeq", prev.tindeqGripType, prev.tindeqIntensity) : null;
        const prevPeakAvg = prev ? (avg(prev[prevGf.L], prev[prevGf.R]) || avg(prev.tindeqPeakL, prev.tindeqPeakR)) : 0;
        const ga = a.gripL && a.gripR ? Math.round(Math.abs(Number(a.gripL) - Number(a.gripR)) / Math.max(Number(a.gripL), Number(a.gripR)) * 100) : null;
        const taL = Number(a[gf.L]) || Number(a.tindeqPeakL); const taR = Number(a[gf.R]) || Number(a.tindeqPeakR);
        const ta = taL && taR ? Math.round(Math.abs(taL - taR) / Math.max(taL, taR) * 100) : null;
        return <Card key={i} onClick={() => { setForm(a); setEditing(i); }}>
          <div className="flex items-center justify-between mb-3"><div className="text-sm font-semibold">{a.date ? fmtDate(a.date) : `Test ${i + 1}`}</div>{a.bodyweight && <span className="text-xs text-slate-500">{a.bodyweight} {unit}</span>}</div>
          <div className="grid grid-cols-3 gap-3 text-center">
            {a.maxHang && <div><div className="text-[12px] text-slate-500">Max Hang</div><div className="text-sm font-bold font-mono">+{a.maxHang}<span className="text-xs text-slate-600">{unit}</span></div>{d(a, prev, "maxHang") !== null && <div className={`text-[12px] font-bold ${d(a, prev, "maxHang") >= 0 ? "text-emerald-400" : "text-red-400"}`}>{d(a, prev, "maxHang") >= 0 ? "+" : ""}{d(a, prev, "maxHang")}</div>}</div>}
            {peakAvg > 0 && <div><div className="text-[12px] text-slate-500">Peak Force</div><div className="text-sm font-bold font-mono">{Math.round(peakAvg * 10) / 10}<span className="text-xs text-slate-600">{unit}</span></div>{prevPeakAvg > 0 && <div className={`text-[12px] font-bold ${peakAvg >= prevPeakAvg ? "text-emerald-400" : "text-red-400"}`}>{peakAvg >= prevPeakAvg ? "+" : ""}{Math.round((peakAvg - prevPeakAvg) * 10) / 10}</div>}</div>}
            {a.criticalForce && <div><div className="text-[12px] text-slate-500">Critical Force</div><div className="text-sm font-bold font-mono">{a.criticalForce}<span className="text-xs text-slate-600">{unit}</span></div>{d(a, prev, "criticalForce") !== null && <div className={`text-[12px] font-bold ${d(a, prev, "criticalForce") >= 0 ? "text-emerald-400" : "text-red-400"}`}>{d(a, prev, "criticalForce") >= 0 ? "+" : ""}{d(a, prev, "criticalForce")}</div>}</div>}
          </div>
          <div className="mt-2 flex gap-4 text-xs flex-wrap">
            {ga !== null && <span><span className="text-slate-500">Grip L/R: </span><span className={`font-bold ${ga > 10 ? "text-red-400" : "text-emerald-400"}`}>{ga}%</span>{ga > 10 && <span className="text-red-400/60 ml-0.5">⚠</span>}</span>}
            {ta !== null && <span><span className="text-slate-500">Tindeq L/R: </span><span className={`font-bold ${ta > 10 ? "text-red-400" : "text-emerald-400"}`}>{ta}%</span>{ta > 10 && <span className="text-red-400/60 ml-0.5">⚠</span>}</span>}
          </div>
        </Card>;
      })}
      {assessData.length === 0 && <div className="text-center text-slate-600 py-8 text-sm">No assessments yet.</div>}
      </>}
    </div>
  );
}

// ─── INJURY VIEW ───
// Name an entry is tracked under: the typed condition name, or the body-site label
// when none was typed. Computed on read only, so stored entries are never rewritten.
const maxPainOfEntry = (e) => Math.max(e.lThumb || 0, e.lIndex || 0, e.lMiddle || 0, e.lRing || 0, e.lPinky || 0, e.rThumb || 0, e.rIndex || 0, e.rMiddle || 0, e.rRing || 0, e.rPinky || 0, e.elbowL || 0, e.elbowR || 0, e.shoulderL || 0, e.shoulderR || 0, e.legL || 0, e.legR || 0, e.pain || 0);
const injuryCondName = (e) => ((e?.condition || "").trim() || siteLabel(e?.site) || "").trim();
function InjuryView({ injuryData, setInjuryData, dailyData, ewmaData, datesSorted, openNew, onOpenNewHandled }) {
  const [form, setForm] = useState({ ...emptyInjury(), date: todayStr() });
  const [editing, setEditing] = useState(null); // null = new entry, number = editing index
  const [view, setView] = useState("log");
  const [chartAxis, setChartAxis] = useState("load"); // "load" or "rpe"
  const [isNewCondition, setIsNewCondition] = useState(false);
  // Forces InjurySitePicker (and its internal map/list tab + mapView state) to
  // remount with fresh initial state whenever "+Add Update" loads a different
  // entry's site into the form — otherwise the map would stay on whichever
  // view/tab it was last showing.
  const [formSessionKey, setFormSessionKey] = useState(0);
  const hasAnyPain = (e) => [e.lThumb, e.lIndex, e.lMiddle, e.lRing, e.lPinky, e.rThumb, e.rIndex, e.rMiddle, e.rRing, e.rPinky, e.elbowL, e.elbowR, e.shoulderL, e.shoulderR, e.legL, e.legR].some(v => (v || 0) > 0);
  const [painExpanded, setPainExpanded] = useState(() => hasAnyPain(form));

  useEffect(() => {
    if (openNew) { setForm({ ...emptyInjury(), date: todayStr() }); setEditing(null); setView("log"); setIsNewCondition(false); if (onOpenNewHandled) onOpenNewHandled(); }
  }, [openNew]);

  // Reset the pain-sliders collapse state whenever the entry being edited changes
  // (null -> an index, or back to null) — matches the entry's own pain data at that
  // moment. Doesn't fight further manual toggling by the user within the same entry.
  useEffect(() => {
    setPainExpanded(hasAnyPain(form));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const saveNew = () => {
    const trimmedCondition = injuryCondName(form);
    setInjuryData(p => [...p, { ...form, condition: trimmedCondition }]);
    setForm({ ...emptyInjury(), date: todayStr(), condition: trimmedCondition });
    setEditing(null);
  };
  const saveEdit = () => {
    if (editing !== null) {
      const trimmedCondition = injuryCondName(form);
      setInjuryData(p => p.map((x, i) => i === editing ? { ...form, condition: trimmedCondition } : x));
    }
    setForm({ ...emptyInjury(), date: todayStr() });
    setEditing(null);
  };
  const deleteEntry = (idx) => { setInjuryData(p => p.filter((_, i) => i !== idx)); setEditing(null); setForm({ ...emptyInjury(), date: todayStr() }); };

  const flags = [];
  if (Math.max(form.lThumb, form.lIndex, form.lMiddle, form.lRing, form.lPinky, form.rThumb, form.rIndex, form.rMiddle, form.rRing, form.rPinky) >= 3) flags.push("Finger ≥3");
  if (Math.max(form.elbowL, form.elbowR) >= 3) flags.push("Elbow ≥3");
  if (Math.max(form.shoulderL, form.shoulderR) >= 3) flags.push("Shoulder ≥3");
  if (Math.max(form.legL || 0, form.legR || 0) >= 3) flags.push("Leg ≥3");
  if ((form.pain || 0) >= 3) flags.push("Pain ≥3");


  // Existing condition names for dropdown
  const existingConditions = useMemo(() => {
    const names = new Set();
    injuryData.forEach(e => { if (e._type !== "resolved" || e.condition?.trim()) { const n = e._type === "resolved" ? e.condition.trim() : injuryCondName(e); if (n) names.add(n); } });
    return [...names].sort();
  }, [injuryData]);

  const resolveCondition = (condName) => {
    setInjuryData(p => [...p, { _type: "resolved", condition: condName, date: todayStr() }]);
  };
  const unresolveCondition = (condName) => {
    setInjuryData(p => p.filter(e => !(e._type === "resolved" && e.condition === condName)));
  };

  // Group entries by condition
  const conditions = useMemo(() => {
    const grouped = {};
    const resolved = new Set();
    injuryData.forEach(e => {
      const c = e._type === "resolved" ? (e.condition || "").trim() : injuryCondName(e);
      if (!c) return;
      if (e._type === "resolved") { resolved.add(c); return; }
      if (!grouped[c]) grouped[c] = [];
      grouped[c].push(e);
    });
    return Object.entries(grouped).map(([name, entries]) => {
      const sorted = entries.slice().sort((a, b) => (a.date || "").localeCompare(b.date || ""));
      const first = sorted[0]?.date;
      const last = sorted[sorted.length - 1]?.date;
      const daysActive = first && last ? Math.round((new Date(last) - new Date(first)) / (1000 * 60 * 60 * 24)) + 1 : 1;
      const currentPain = maxPainOfEntry(sorted[sorted.length - 1]);
      const peakPain = Math.max(...sorted.map(maxPainOfEntry));
      const firstPain = maxPainOfEntry(sorted[0]);
      const trend = currentPain - firstPain;
      return { name, entries: sorted, first, last, daysActive, currentPain, peakPain, trend, resolved: resolved.has(name) };
    }).sort((a, b) => {
      if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
      return (b.last || "").localeCompare(a.last || "");
    });
  }, [injuryData]);

  // Get max RPE for a given date from sessions
  const getMaxRPE = (date) => {
    const dd = dailyData[date]; if (!dd) return 0;
    const sessions = dd.sessions?.length > 0 ? dd.sessions : (dd.sessionRPE ? [{ sessionRPE: dd.sessionRPE }] : []);
    return Math.max(0, ...sessions.map(s => Number(s.sessionRPE) || 0));
  };

  // Start a new update for an existing condition
  const addUpdateForCondition = (condName, keepDate) => {
    // Compare trimmed names for this lookup only — doesn't rewrite anything stored.
    const trimmedName = (condName || "").trim();
    const matching = injuryData.filter(e => e._type !== "resolved" && injuryCondName(e) === trimmedName);
    const sorted = matching.slice().sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const latest = sorted[sorted.length - 1];
    const latestWithSite = [...sorted].reverse().find(e => e.site);
    const seededCondition = latest ? injuryCondName(latest) : trimmedName;
    const seededSite = latestWithSite?.site ? { ...latestWithSite.site } : null;
    setForm(p => ({ ...emptyInjury(), date: keepDate && p.date ? p.date : todayStr(), condition: seededCondition, site: seededSite, pain: 0 }));
    setEditing(null);
    setView("log");
    setIsNewCondition(false);
    setFormSessionKey(k => k + 1);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between"><h2 className="text-lg font-bold">Injury Tracker</h2><button onClick={() => { setForm({ ...emptyInjury(), date: todayStr() }); setEditing(null); setView("log"); }} className="px-3 py-1.5 bg-red-500/20 text-red-400 rounded-lg text-xs font-semibold hover:bg-red-500/30 flex items-center gap-1.5"><Plus size={14} /> New</button></div>
      <div className="flex gap-1 bg-slate-900/50 rounded-xl p-1">
        {[{ id: "log", label: "Log Entry" }, { id: "timeline", label: `Conditions (${conditions.filter(c => !c.resolved).length}${conditions.some(c => c.resolved) ? `+${conditions.filter(c => c.resolved).length}r` : ""})` }].map(s => (
          <button key={s.id} onClick={() => setView(s.id)} className={`flex-1 py-2 rounded-lg text-xs font-semibold transition-all ${view === s.id ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300"}`}>{s.label}</button>
        ))}
      </div>

      {view === "log" && <>
        <Card>
          {editing !== null && <div className="bg-amber-500/10 border border-amber-500/20 rounded-lg p-2 mb-3 text-xs text-amber-400">Editing entry from {form.date ? fmtDate(form.date) : "unknown date"}</div>}
          <div className="grid grid-cols-2 gap-3 mb-1">
            <Input label="Date" value={form.date} onChange={v => setForm(p => ({ ...p, date: v }))} type="date" />
            <div className="flex flex-col gap-1">
              <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wider">Condition</label>
              {existingConditions.length > 0 ? (
                <select value={isNewCondition ? "__new__" : form.condition}
                  onChange={e => {
                    if (e.target.value === "__new__") {
                      setIsNewCondition(true);
                      setForm(p => ({ ...p, condition: "" }));
                    } else {
                      // Picking an existing condition loads that condition's body site too,
                      // same as "+ Add Update", so the map follows the dropdown.
                      addUpdateForCondition(e.target.value, true);
                    }
                  }}
                  className="bg-slate-900/60 border border-slate-600/50 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500/50 appearance-none transition-all">
                  <option value="__new__">+ New condition</option>
                  {existingConditions.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              ) : (
                <Input value={form.condition} onChange={v => setForm(p => ({ ...p, condition: v }))} placeholder="e.g., Left A2 pulley" />
              )}
            </div>
          </div>
          {isNewCondition && existingConditions.length > 0 && (
            <Input label="New Condition Name" value={form.condition} onChange={v => setForm(p => ({ ...p, condition: v }))} placeholder="e.g., Left A2 pulley" className="mb-3" />
          )}
          <p className="text-[12px] text-slate-600 mb-4">Same name = tracked together over time</p>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Where is it?</div>
          <div className="mb-4">
            <InjurySitePicker key={formSessionKey} value={form.site} onChange={site => setForm(p => ({ ...p, site }))}>
              <PainSlider label="Pain right now" value={form.pain || 0} onChange={v => setForm(p => ({ ...p, pain: v }))} lowLabel="0 none" highLabel="10 worst" />
            </InjurySitePicker>
          </div>
          <button type="button" onClick={() => setPainExpanded(p => !p)}
            className="w-full flex items-center justify-between text-[12px] text-slate-500 uppercase tracking-wider mb-3">
            <span>Earlier pain by body part</span>
            {painExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {painExpanded && <>
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Left Hand</div>
            <div className="space-y-1.5 mb-4">{[["lThumb", "Thumb"], ["lIndex", "Index"], ["lMiddle", "Middle"], ["lRing", "Ring"], ["lPinky", "Pinky"]].map(([k, l]) => <PainSlider key={k} label={l} value={form[k]} onChange={v => setForm(p => ({ ...p, [k]: v }))} />)}</div>
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Right Hand</div>
            <div className="space-y-1.5 mb-4">{[["rThumb", "Thumb"], ["rIndex", "Index"], ["rMiddle", "Middle"], ["rRing", "Ring"], ["rPinky", "Pinky"]].map(([k, l]) => <PainSlider key={k} label={l} value={form[k]} onChange={v => setForm(p => ({ ...p, [k]: v }))} />)}</div>
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Elbow & Shoulder</div>
            <div className="space-y-1.5 mb-4">
              <PainSlider label="Elbow L" value={form.elbowL} onChange={v => setForm(p => ({ ...p, elbowL: v }))} />
              <PainSlider label="Elbow R" value={form.elbowR} onChange={v => setForm(p => ({ ...p, elbowR: v }))} />
              <PainSlider label="Shoulder L" value={form.shoulderL} onChange={v => setForm(p => ({ ...p, shoulderL: v }))} />
              <PainSlider label="Shoulder R" value={form.shoulderR} onChange={v => setForm(p => ({ ...p, shoulderR: v }))} />
            </div>
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Leg</div>
            <div className="space-y-1.5 mb-4">
              <PainSlider label="Leg L" value={form.legL} onChange={v => setForm(p => ({ ...p, legL: v }))} />
              <PainSlider label="Leg R" value={form.legR} onChange={v => setForm(p => ({ ...p, legR: v }))} />
            </div>
          </>}
          {flags.length > 0 && <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-3 mb-3 flex items-center gap-2"><AlertTriangle size={16} className="text-red-400 shrink-0" /><span className="text-xs text-red-400 font-medium">{flags.join(" • ")}</span></div>}
          <Input label="Location Details" value={form.details} onChange={v => setForm(p => ({ ...p, details: v }))} placeholder="e.g., A2 pulley left ring" className="mb-3" />
          <Input label="Notes / Action Plan" value={form.notes} onChange={v => setForm(p => ({ ...p, notes: v }))} placeholder="Rest, tape, physio..." className="mb-3" />
          {editing !== null ? (
            <div className="flex gap-2">
              <button onClick={saveEdit} className="flex-1 py-2 bg-amber-500 text-white rounded-lg text-sm font-semibold hover:bg-amber-600">Update Entry</button>
              <button onClick={() => { setEditing(null); setForm({ ...emptyInjury(), date: todayStr() }); }} className="px-4 py-2 text-slate-400 text-sm">Cancel</button>
            </div>
          ) : (
            <button onClick={saveNew} className="w-full py-2 bg-sky-500 text-white rounded-lg text-sm font-semibold hover:bg-sky-600">Save New Entry</button>
          )}
        </Card>
        {[...injuryData].reverse().map((e, ri) => {
          const idx = injuryData.length - 1 - ri;
          const mp = maxPainOfEntry(e);
          return <Card key={ri}>
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-semibold">{e.date ? fmtDate(e.date) : "Entry"}</div>
                {e.condition && <div className="text-[12px] text-slate-500 mt-0.5">{e.condition}</div>}
                {siteLabel(e.site) && <div className="text-[12px] text-sky-400/80 mt-0.5">{siteLabel(e.site)}</div>}
                {(e.pain || 0) > 0 && <div className="text-[12px] text-red-400/80 mt-0.5">Pain {e.pain}/10</div>}
              </div>
              <div className="flex items-center gap-2">
                <Badge color={mp >= 5 ? "red" : mp >= 3 ? "yellow" : "green"}>Max: {mp}/10</Badge>
              </div>
            </div>
            {e.details && <div className="text-xs text-slate-500 mt-1">{e.details}</div>}
            <div className="flex gap-2 mt-2">
              <button onClick={() => { setForm(e); setEditing(idx); }} className="text-[12px] text-slate-500 hover:text-amber-400">Edit</button>
              <button onClick={() => addUpdateForCondition(injuryCondName(e))} className="text-[12px] text-slate-500 hover:text-sky-400">+ Add Update</button>
              <button onClick={() => deleteEntry(idx)} className="text-[12px] text-slate-500 hover:text-red-400 ml-auto">Delete</button>
            </div>
          </Card>;
        })}
      </>}

      {view === "timeline" && <>
        {conditions.length === 0 && <Card><div className="text-center text-slate-500 py-6 text-sm">No conditions tracked yet.<div className="text-[12px] text-slate-600 mt-2">Add a condition name to entries to track them over time.</div></div></Card>}
        {conditions.length > 0 && <div className="flex gap-1 bg-slate-900/50 rounded-lg p-0.5 border border-slate-700/40">
          {[{ id: "load", label: "vs Your Normal Load" }, { id: "rpe", label: "vs Session RPE" }].map(opt => (
            <button key={opt.id} onClick={() => setChartAxis(opt.id)}
              className={`flex-1 py-1.5 px-2 rounded-md text-[12px] font-semibold transition-all ${chartAxis === opt.id ? "bg-sky-500/20 text-sky-300 border border-sky-500/30" : "text-slate-500 hover:text-slate-300"}`}>{opt.label}</button>
          ))}
        </div>}
        {conditions.map(cond => {
          // Body part definitions with colors
          const PARTS = [
            { key: "lThumb", label: "L Thumb", color: "#ef4444" },
            { key: "lIndex", label: "L Index", color: "#f97316" },
            { key: "lMiddle", label: "L Middle", color: "#eab308" },
            { key: "lRing", label: "L Ring", color: "#84cc16" },
            { key: "lPinky", label: "L Pinky", color: "#22c55e" },
            { key: "rThumb", label: "R Thumb", color: "#06b6d4" },
            { key: "rIndex", label: "R Index", color: "#3b82f6" },
            { key: "rMiddle", label: "R Middle", color: "#8b5cf6" },
            { key: "rRing", label: "R Ring", color: "#a855f7" },
            { key: "rPinky", label: "R Pinky", color: "#d946ef" },
            { key: "elbowL", label: "L Elbow", color: "#f43f5e" },
            { key: "elbowR", label: "R Elbow", color: "#fb923c" },
            { key: "shoulderL", label: "L Shoulder", color: "#2dd4bf" },
            { key: "shoulderR", label: "R Shoulder", color: "#38bdf8" },
            { key: "legL", label: "L Leg", color: "#fde047" },
            { key: "legR", label: "R Leg", color: "#fb7185" },
          ];
          // Find which body parts have any non-zero pain in this condition's entries
          const activeParts = PARTS.filter(p => cond.entries.some(e => (e[p.key] || 0) > 0));
          const hasPainSeries = cond.entries.some(e => (e.pain || 0) > 0);
          const seriesCount = activeParts.length + (hasPainSeries ? 1 : 0);

          const startDate = cond.first; const endDate = cond.last;
          const today = todayStr();
          const extendToToday = today > endDate && (new Date(today) - new Date(endDate)) / (1000 * 60 * 60 * 24) < 30;
          const datesForChart = datesSorted.filter(d => d >= startDate && d <= (extendToToday ? today : endDate));
          // Build entry lookup by date — store full entry, not just max
          const entryByDate = {}; cond.entries.forEach(e => { entryByDate[e.date] = e; });
          const chartData = datesForChart.map(d => {
            const row = { date: fmtShort(d), secondary: chartAxis === "load" ? (ewmaData[d]?.chronic || 0) : getMaxRPE(d) };
            const entry = entryByDate[d];
            activeParts.forEach(p => { row[p.key] = entry ? (entry[p.key] || null) : null; });
            if (hasPainSeries) row.pain = entry ? (entry.pain || null) : null;
            return row;
          });
          // Add entries not in datesSorted
          cond.entries.forEach(e => {
            if (!chartData.find(c => c.date === fmtShort(e.date))) {
              const row = { date: fmtShort(e.date), secondary: 0 };
              activeParts.forEach(p => { row[p.key] = e[p.key] || null; });
              if (hasPainSeries) row.pain = e.pain || null;
              chartData.push(row);
            }
          });
          chartData.sort((a, b) => a.date.localeCompare(b.date));
          const trendColor = cond.trend < 0 ? "text-emerald-400" : cond.trend > 0 ? "text-red-400" : "text-slate-400";
          const trendArrow = cond.trend < 0 ? "↓" : cond.trend > 0 ? "↑" : "→";
          const secondaryLabel = chartAxis === "load" ? "Your normal load" : "Session RPE";
          const lastEntry = cond.entries[cond.entries.length - 1];
          return <Card key={cond.name} className={cond.resolved ? "opacity-60" : ""}>
            <div className="flex items-center justify-between mb-3">
              <div>
                <div className="flex items-center gap-2">
                  <div className="text-sm font-semibold">{cond.name}</div>
                  {cond.resolved && <span className="text-[12px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-semibold">Resolved</span>}
                </div>
                <div className="text-[12px] text-slate-500">{cond.daysActive} days · {cond.entries.length} entries · {seriesCount} areas</div>
                {siteLabel(lastEntry?.site) && <div className="text-[12px] text-sky-400/80 mt-0.5">{siteLabel(lastEntry?.site)}</div>}
                {(lastEntry?.pain || 0) > 0 && <div className="text-[12px] text-red-400/80 mt-0.5">Pain {lastEntry.pain}/10</div>}
              </div>
              <div className="text-right">
                {!cond.resolved && <Badge color={cond.currentPain >= 5 ? "red" : cond.currentPain >= 3 ? "yellow" : "green"}>Now: {cond.currentPain}/10</Badge>}
                <div className={`text-[12px] font-bold mt-1 ${trendColor}`}>{trendArrow} {cond.trend > 0 ? "+" : ""}{cond.trend} since start</div>
              </div>
            </div>
            <ResponsiveContainer width="100%" height={Math.max(160, 120 + seriesCount * 8)}>
              <ComposedChart data={chartData} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} interval="preserveStartEnd" />
                <YAxis yAxisId="left" domain={[0, 10]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
                <YAxis yAxisId="right" orientation="right" tick={{ fill: "#38bdf8", fontSize: 11 }} domain={chartAxis === "rpe" ? [0, 10] : undefined} />
                <Tooltip contentStyle={{ background: "#1e293b", border: "1px solid #334155", borderRadius: 8, fontSize: 11 }} />
                <Area yAxisId="right" type="monotone" dataKey="secondary" stroke="#38bdf8" fill="#38bdf8" fillOpacity={0.1} strokeWidth={1} name={secondaryLabel} />
                {activeParts.map(p => (
                  <Line key={p.key} yAxisId="left" type="monotone" dataKey={p.key} stroke={p.color} strokeWidth={2} dot={{ r: 3 }} connectNulls name={p.label} />
                ))}
                {hasPainSeries && (
                  <Line yAxisId="left" type="monotone" dataKey="pain" stroke={PAIN_COLOR} strokeWidth={2} dot={{ r: 3 }} connectNulls name="Pain" />
                )}
              </ComposedChart>
            </ResponsiveContainer>
            <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1 text-[12px] text-slate-500 justify-center">
              {activeParts.map(p => <span key={p.key}><span className="inline-block w-2 h-2 rounded-full mr-1" style={{ backgroundColor: p.color }} />{p.label}</span>)}
              {hasPainSeries && <span><span className="inline-block w-2 h-2 rounded-full mr-1" style={{ backgroundColor: PAIN_COLOR }} />Pain</span>}
              <span><span className="inline-block w-2 h-2 rounded-full bg-sky-500 mr-1" />{secondaryLabel}</span>
            </div>
            <div className="mt-2 flex items-center justify-between">
              <div className="text-[12px] text-slate-600">First: {fmtDate(cond.first)} · Peak: {cond.peakPain}/10</div>
              <div className="flex items-center gap-2">
                {!cond.resolved && <button onClick={() => addUpdateForCondition(cond.name)} className="text-[12px] text-sky-400 hover:text-sky-300 font-semibold">+ Add Update</button>}
                {cond.resolved
                  ? <button onClick={() => unresolveCondition(cond.name)} className="text-[12px] text-slate-500 hover:text-amber-400 font-semibold">Reopen</button>
                  : <button onClick={() => resolveCondition(cond.name)} className="text-[12px] text-emerald-500 hover:text-emerald-400 font-semibold">Mark Resolved</button>}
              </div>
            </div>
          </Card>;
        })}
      </>}
    </div>
  );
}

// ─── DASHBOARD VIEW ───
// Shared chart pieces: a true time axis, and dots for readings with no neighbours.
const fmtTime = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const timeAxis = { dataKey: "t", type: "number", scale: "time", domain: ["dataMin", "dataMax"], tickFormatter: fmtTime, tick: { fill: "#94a3b8", fontSize: 11 }, tickCount: 6, minTickGap: 16, interval: "preserveStartEnd" };
const soloDot = ({ cx, cy, payload, stroke, index, dataKey }) => payload?.solo && cy != null ? <circle key={`${dataKey}${index}`} cx={cx} cy={cy} r={3} fill={stroke} /> : <g key={`${dataKey}${index}`} />;
// Best sends and pulls, shown on Home and Charts.
function personalRecordsOf(climbData, dailyData, assessData) {
  const sportGradeIdx = (g) => SPORT_GRADES.indexOf(g);
  const boulderGradeIdx = (g) => BOULDER_GRADES.indexOf(g);
  let bestSport = "", bestBoulder = "", bestForce = 0, bestMaxHang = 0;
  Object.values(climbData).forEach(dc => {
    dc.climbs?.forEach(c => {
      if (!c.sent) return;
      if (c.gradeSport && sportGradeIdx(c.gradeSport) > sportGradeIdx(bestSport)) bestSport = c.gradeSport;
      if (c.gradeBoulder && boulderGradeIdx(c.gradeBoulder) > boulderGradeIdx(bestBoulder)) bestBoulder = c.gradeBoulder;
    });
  });
  Object.values(dailyData).forEach(dd => {
    if (!dd) return;
    const gf = gripFields("tindeq", dd.tindeqGripType, dd.tindeqIntensity);
    const f = dayMarkerAvg(dd, dd.markerType || "Tindeq");
    if (f > bestForce) bestForce = f;
  });
  assessData.forEach(a => { const h = Number(a.maxHang); if (h > bestMaxHang) bestMaxHang = h; });
  return { bestSport, bestBoulder, bestForce: bestForce ? Math.round(bestForce * 10) / 10 : null, bestMaxHang: bestMaxHang || null };
}
function DashboardView({ dailyData, ewmaData, fingerEWMAData, weekOnOffSplit, datesSorted, assessData, climbData }) {
  const [chart, setChart] = useState("ewma");
  const [range, setRange] = useState(60);
  const [hiddenLines, setHiddenLines] = useState({});
  const toggleLine = (dataKey) => {
    setHiddenLines(prev => ({ ...prev, [dataKey]: !prev[dataKey] }));
  };
  const rangeDates = useMemo(() => datesInRange(datesSorted, range, todayStr()), [datesSorted, range]);
  const ewmaCD = useMemo(() => timeSeries(rangeDates.map(d => ({
    d,
    acute: ewmaData[d]?.acute || 0,
    chronic: ewmaData[d]?.chronic || 0,
    vsNormal: Math.round((ewmaData[d]?.ratio || 0) * 100),
    fingerAcute: fingerEWMAData[d]?.acute || 0,
    fingerChronic: fingerEWMAData[d]?.chronic || 0,
  }))), [rangeDates, ewmaData, fingerEWMAData]);
  const wellCD = useMemo(() => timeSeries(rangeDates.map(d => { const dd = dailyData[d]; if (!dd) return null; const ss = hoursToScore(dd.sleepDuration); const v = [dd.sleepQuality, ss || "", dd.soreness, dd.fingerSoreness, dd.stress, dd.motivation].filter(x => x !== "" && x !== 0); if (v.length !== 6) return null; return { d, wellness: v.reduce((a, b) => a + Number(b), 0) }; }).filter(Boolean)), [rangeDates, dailyData]);
  const forceCD = useMemo(() => timeSeries(rangeDates.map(d => { const dd = dailyData[d]; if (!dd) return null; const gf = gripFields("tindeq", dd.tindeqGripType, dd.tindeqIntensity); const tL = Number(dd[gf.L]) || Number(dd.tindeqPeakL) || null; const tR = Number(dd[gf.R]) || Number(dd.tindeqPeakR) || null; const gL = Number(dd.gripL) || null; const gR = Number(dd.gripR) || null; const tAvg = (tL && tR) ? Math.round((tL + tR) / 2 * 10) / 10 : null; const gAvg = (gL && gR) ? Math.round((gL + gR) / 2 * 10) / 10 : null; if (!tL && !tR && !gL && !gR) return null; return { d, tindeqL: tL, tindeqR: tR, tindeqAvg: tAvg, gripL: gL, gripR: gR, gripAvg: gAvg }; }).filter(Boolean)), [rangeDates, dailyData]);
  const forceComparisonData = useMemo(() => {
    return rangeDates
      .map(d => {
        const dc = climbData[d];
        if (!dc?.baselineL || !dc?.postSessionPeakL) return null;
        const baseline = (Number(dc.baselineL) + Number(dc.baselineR || dc.baselineL)) / 2;
        const postSession = (Number(dc.postSessionPeakL) + Number(dc.postSessionPeakR || dc.postSessionPeakL)) / 2;
        return { date: d.slice(5), baseline: baseline.toFixed(1), postSession: postSession.toFixed(1) };
      })
      .filter(Boolean)
      .slice(-14);
  }, [climbData, rangeDates]);
  const styleCostCD = useMemo(() => { const byStyle = {}; Object.values(climbData).forEach(dc => { const blAvg = (dc.baselineInstrument === "Dynamometer") ? avg(dc.baselineGripL, dc.baselineGripR) : avg(dc.baselineL, dc.baselineR); dc.climbs?.forEach(c => { const cgf = gripFields("post", c.tindeqGripType, c.tindeqIntensity); const postAvg = c.instrument === "Dynamometer" ? avg(c.postGripL, c.postGripR) : (avg(c[cgf.L], c[cgf.R]) || avg(c.postPeakL, c.postPeakR)); if (!blAvg || !postAvg) return; const cost = Math.round(((blAvg - postAvg) / blAvg) * 100); (c.styles || []).forEach(s => { if (!byStyle[s]) byStyle[s] = []; byStyle[s].push(cost); }); }); }); return Object.entries(byStyle).map(([style, costs]) => ({ style, avgCost: Math.round(costs.reduce((a, b) => a + b, 0) / costs.length), count: costs.length })).sort((a, b) => b.avgCost - a.avgCost); }, [climbData]);
  const gradeAttCD = useMemo(() => uniqueClimbs(climbData).filter(c => c.sent && c.grade).map(c => ({ grade: c.grade, attempts: c.tries, route: c.route || "Unnamed" })), [climbData]);
  const assessCD = useMemo(() => assessData.filter(a => a.date).map(a => { const gf = gripFields("tindeq", a.tindeqGripType, a.tindeqIntensity); return { date: fmtShort(a.date), maxHang: Number(a.maxHang) || null, peakForce: avg(a[gf.L], a[gf.R]) || avg(a.tindeqPeakL, a.tindeqPeakR) || null, critForce: Number(a.criticalForce) || null }; }), [assessData]);
  const totals = useMemo(() => climbTotals(climbData), [climbData]);
  const currentStreak = useMemo(() => loggingStreak(dailyData, todayStr()), [dailyData]);

  const personalRecords = useMemo(() => personalRecordsOf(climbData, dailyData, assessData), [climbData, dailyData, assessData]);

  const tabs = [{ id: "ewma", l: "Load" }, { id: "wellness", l: "Wellness" }, { id: "force", l: "Force" }, { id: "style", l: "Style" }, { id: "grade", l: "Grades" }, { id: "assess", l: "Progress" }];

  const ttStyle = { background: "#1e293b", border: "1px solid #334155", borderRadius: 8, fontSize: 11 };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold">Charts</h2>
        <div className="flex gap-0.5 bg-slate-900/50 rounded-lg p-0.5">
          {[{ v: 30, l: "30d" }, { v: 60, l: "60d" }, { v: 90, l: "90d" }, { v: "all", l: "All" }].map(r => (
            <button key={r.v} onClick={() => setRange(r.v)} className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-all ${range === r.v ? "bg-slate-700/60 text-white" : "text-slate-600 hover:text-slate-300"}`}>{r.l}</button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-4 gap-2">
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Days</div><div className="text-lg font-bold text-sky-400 font-mono">{datesSorted.length}</div></Card>
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Climbs</div><div className="text-lg font-bold text-emerald-400 font-mono">{totals.climbs}</div><div className="text-[12px] text-slate-500">{totals.tries} tries</div></Card>
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Sends</div><div className="text-lg font-bold text-amber-400 font-mono">{totals.sends}</div></Card>
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Log streak</div><div className={`text-lg font-bold font-mono ${currentStreak >= 7 ? "text-emerald-400" : currentStreak >= 3 ? "text-sky-400" : currentStreak > 0 ? "text-slate-300" : "text-slate-600"}`}>{currentStreak}<span className="text-xs text-slate-600">d</span></div></Card>
        {weekOnOffSplit && <Card className="col-span-4 !py-3 flex items-center justify-between text-sm">
          <span className="text-xs text-slate-500">Last 7 days</span>
          <span><b className="text-sky-400">{weekOnOffSplit.onWall}%</b> <span className="text-xs text-slate-500">on the wall</span></span>
          <span><b className="text-slate-300">{weekOnOffSplit.offWall}%</b> <span className="text-xs text-slate-500">off</span></span>
        </Card>}
      </div>
      {(personalRecords.bestSport || personalRecords.bestBoulder || personalRecords.bestForce || personalRecords.bestMaxHang) && (
        <Card>
          <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Personal Records</div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-2">
            {personalRecords.bestSport && <div className="flex items-center justify-between"><span className="text-xs text-slate-500">Sport (sent)</span><span className="text-sm font-bold text-sky-400 font-mono">{personalRecords.bestSport}</span></div>}
            {personalRecords.bestBoulder && <div className="flex items-center justify-between"><span className="text-xs text-slate-500">Boulder (sent)</span><span className="text-sm font-bold text-emerald-400 font-mono">{personalRecords.bestBoulder}</span></div>}
            {personalRecords.bestForce && <div className="flex items-center justify-between"><span className="text-xs text-slate-500">Peak force</span><span className="text-sm font-bold text-violet-400 font-mono">{personalRecords.bestForce}</span></div>}
            {personalRecords.bestMaxHang && <div className="flex items-center justify-between"><span className="text-xs text-slate-500">Max hang add.</span><span className="text-sm font-bold text-amber-400 font-mono">+{personalRecords.bestMaxHang}</span></div>}
          </div>
        </Card>
      )}
      <LiveSessionsCard climbData={climbData} />
      <div className="flex gap-1 bg-slate-900/50 rounded-xl p-1 flex-wrap">{tabs.map(t => <button key={t.id} onClick={() => setChart(t.id)} className={`flex-1 py-2 rounded-lg text-[12px] font-semibold transition-all min-w-0 ${chart === t.id ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300"}`}>{t.l}</button>)}</div>
      <Card className="p-3">
        {chart === "ewma" && <>{ewmaCD.length > 1 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">This week's load vs your normal</div><ResponsiveContainer width="100%" height={240}><LineChart data={ewmaCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis {...timeAxis} /><YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} /><Legend wrapperStyle={{ fontSize: 11, cursor: 'pointer' }} onClick={(e) => toggleLine(e.dataKey)} formatter={(value, entry) => (<span style={{ color: hiddenLines[entry.dataKey] ? '#64748b' : entry.color, textDecoration: hiddenLines[entry.dataKey] ? 'line-through' : 'none' }}>{value}</span>)} /><Line type="monotone" dataKey="acute" stroke="#38bdf8" strokeWidth={2} dot={soloDot} hide={hiddenLines['acute']} name="This week" /><Line type="monotone" dataKey="chronic" stroke="#94a3b8" strokeWidth={2} strokeDasharray="5 5" dot={soloDot} hide={hiddenLines['chronic']} name="Your normal" /><Line type="monotone" dataKey="fingerAcute" stroke="#FBBF24" strokeWidth={1.5} strokeDasharray="4 4" dot={soloDot} hide={hiddenLines['fingerAcute']} name="Fingers: this week" /><Line type="monotone" dataKey="fingerChronic" stroke="#F59E0B" strokeWidth={1} strokeDasharray="4 4" dot={soloDot} hide={hiddenLines['fingerChronic']} name="Fingers: normal" /></LineChart></ResponsiveContainer></> : <div className="text-center text-slate-600 py-12 text-sm">Log 2+ days</div>}</>}
        {chart === "wellness" && <>{wellCD.length > 1 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Daily Wellness (/60)</div><ResponsiveContainer width="100%" height={240}><LineChart data={wellCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis {...timeAxis} /><YAxis domain={[0, 60]} tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} /><Line type="monotone" dataKey="wellness" stroke="#22c55e" strokeWidth={2} dot={soloDot} /></LineChart></ResponsiveContainer></> : <div className="text-center text-slate-600 py-12 text-sm">Log wellness</div>}</>}
        {chart === "force" && <>{forceCD.length > 1 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Daily strength: left, right and average</div><ResponsiveContainer width="100%" height={280}><LineChart data={forceCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis {...timeAxis} /><YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} /><Legend wrapperStyle={{ fontSize: 11 }} />{forceCD.some(d => d.tindeqL) && <Line type="monotone" dataKey="tindeqL" stroke="#38bdf8" strokeWidth={1.5} dot={soloDot} name="Tindeq L" />}{forceCD.some(d => d.tindeqR) && <Line type="monotone" dataKey="tindeqR" stroke="#0ea5e9" strokeWidth={1.5} dot={soloDot} name="Tindeq R" />}{forceCD.some(d => d.tindeqAvg) && <Line type="monotone" dataKey="tindeqAvg" stroke="#7dd3fc" strokeWidth={2} strokeDasharray="6 3" dot={soloDot} name="Tindeq Avg" />}{forceCD.some(d => d.gripL) && <Line type="monotone" dataKey="gripL" stroke="#a78bfa" strokeWidth={1.5} dot={soloDot} name="Grip L" />}{forceCD.some(d => d.gripR) && <Line type="monotone" dataKey="gripR" stroke="#8b5cf6" strokeWidth={1.5} dot={soloDot} name="Grip R" />}{forceCD.some(d => d.gripAvg) && <Line type="monotone" dataKey="gripAvg" stroke="#c4b5fd" strokeWidth={2} strokeDasharray="6 3" dot={soloDot} name="Grip Avg" />}</LineChart></ResponsiveContainer></> : <div className="text-center text-slate-600 py-12 text-sm">Log force</div>}
          {forceComparisonData.length > 0 && <div className="mt-4 pt-4 border-t border-slate-800/50">
            <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-0.5">Strength before and after sessions</div>
            <div className="text-[12px] text-slate-600 mb-3">Average of both hands.</div>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={forceComparisonData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#94a3b8' }} />
                <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} />
                <Tooltip contentStyle={{ background: '#1e293b', border: '1px solid #334155', fontSize: 11 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="baseline" fill="#38bdf8" name="After warm-up" radius={[3, 3, 0, 0]} />
                <Bar dataKey="postSession" fill="#f59e0b" name="After session" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>}
        </>}
        {chart === "style" && <>{styleCostCD.length > 0 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Strength lost per climb, by style</div><ResponsiveContainer width="100%" height={240}><BarChart data={styleCostCD} layout="vertical" margin={{ top: 5, right: 20, bottom: 5, left: 5 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis type="number" tick={{ fill: "#94a3b8", fontSize: 11 }} domain={[0, 'auto']} /><YAxis type="category" dataKey="style" tick={{ fill: "#94a3b8", fontSize: 11 }} width={80} /><Tooltip contentStyle={ttStyle} formatter={(v, n, p) => [`${v}% (${p.payload.count} climbs)`, "Strength lost"]} /><Bar dataKey="avgCost" fill="#f59e0b" radius={[0, 4, 4, 0]} /></BarChart></ResponsiveContainer></> : <div className="text-center text-slate-600 py-12 text-sm">Log climbs with styles + force</div>}</>}
        {chart === "grade" && <>{gradeAttCD.length > 0 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Tries to send, by grade</div><ResponsiveContainer width="100%" height={240}><BarChart data={gradeAttCD} margin={{ top: 5, right: 5, bottom: 5, left: -10 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis dataKey="grade" tick={{ fill: "#94a3b8", fontSize: 11 }} /><YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} formatter={(v, n, p) => [`${v} ${v === 1 ? "try" : "tries"}`, p.payload.route]} /><Bar dataKey="attempts" radius={[4, 4, 0, 0]}>{gradeAttCD.map((e, i) => <Cell key={i} fill={e.attempts <= 1 ? "#22c55e" : e.attempts <= 3 ? "#38bdf8" : e.attempts <= 5 ? "#f59e0b" : "#ef4444"} />)}</Bar></BarChart></ResponsiveContainer><div className="flex gap-3 mt-2 text-[12px] text-slate-500 justify-center flex-wrap"><span><span className="inline-block w-2 h-2 rounded-full bg-emerald-500 mr-1" />First try</span><span><span className="inline-block w-2 h-2 rounded-full bg-sky-500 mr-1" />2-3</span><span><span className="inline-block w-2 h-2 rounded-full bg-amber-500 mr-1" />4-5</span><span><span className="inline-block w-2 h-2 rounded-full bg-red-500 mr-1" />6+</span></div></> : <div className="text-center text-slate-600 py-12 text-sm">Log a send to see this</div>}</>}
        {chart === "assess" && <>{assessCD.length > 1 ? <><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Assessment Trends</div><ResponsiveContainer width="100%" height={240}><LineChart data={assessCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} /><YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} /><Legend wrapperStyle={{ fontSize: 11 }} />{assessCD.some(d => d.maxHang) && <Line type="monotone" dataKey="maxHang" stroke="#22c55e" strokeWidth={2} dot={{ r: 4 }} name="Max Hang" />}{assessCD.some(d => d.peakForce) && <Line type="monotone" dataKey="peakForce" stroke="#38bdf8" strokeWidth={2} dot={{ r: 4 }} name="Peak Force (avg)" />}{assessCD.some(d => d.critForce) && <Line type="monotone" dataKey="critForce" stroke="#a78bfa" strokeWidth={2} dot={{ r: 4 }} name="Critical Force" />}</LineChart></ResponsiveContainer></> : <div className="text-center text-slate-600 py-12 text-sm">{assessCD.length === 1 ? "Need 2+ assessments" : "Log assessments"}</div>}</>}
      </Card>
      {ewmaCD.length > 1 && <Card className="p-3"><div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Recent load as % of your normal</div><ResponsiveContainer width="100%" height={160}><LineChart data={ewmaCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}><CartesianGrid strokeDasharray="3 3" stroke="#1e293b" /><XAxis {...timeAxis} /><YAxis domain={[0, dataMax => Math.max(200, dataMax)]} unit="%" tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} /><ReferenceLine y={100} stroke="#94a3b8" strokeDasharray="4 4" /><Line type="monotone" dataKey="vsNormal" name="% of normal" stroke="#38bdf8" strokeWidth={2} dot={soloDot} /></LineChart></ResponsiveContainer><div className="mt-2 text-[12px] text-slate-500 text-center">100% is your own average over recent weeks. It shows change, not injury risk.</div></Card>}
    </div>
  );
}

// ─── COACH VIEW ───
// Admin-only: choose which coach can see which athlete (read-only access).
function ManageCoachAccess({ users }) {
  const [open, setOpen] = useState(false);
  const [grants, setGrants] = useState([]);
  const [coach, setCoach] = useState("");
  const [athlete, setAthlete] = useState("");
  const [msg, setMsg] = useState("");
  const [confirmKey, setConfirmKey] = useState(null);
  const name = (id) => users.find(u => u.id === id)?.username || id.slice(0, 8);
  const load = async () => {
    const { data, error } = await supabase.from("coach_access").select("coach_id, athlete_id, granted_at").order("granted_at");
    if (error) { setMsg(`Couldn't load access list: ${error.message}`); return; }
    setGrants(data || []);
  };
  useEffect(() => { if (open) load(); }, [open]);
  const add = async () => {
    if (!coach || !athlete || coach === athlete) return;
    const { error } = await supabase.from("coach_access").insert({ coach_id: coach, athlete_id: athlete });
    setMsg(error ? (error.code === "23505" ? "That coach already has access to that athlete." : `Couldn't add: ${error.message}`) : `${name(coach)} can now see ${name(athlete)}'s data.`);
    setAthlete(""); load();
  };
  const remove = async (g) => {
    const { error } = await supabase.from("coach_access").delete().eq("coach_id", g.coach_id).eq("athlete_id", g.athlete_id);
    setMsg(error ? `Couldn't remove: ${error.message}` : `Removed ${name(g.coach_id)}'s access to ${name(g.athlete_id)}.`);
    setConfirmKey(null); load();
  };
  const sel = "w-full bg-slate-900/80 border border-slate-700 rounded-lg px-2 py-2 text-xs text-slate-200 focus:outline-none focus:border-sky-500";
  return (
    <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3">
      <button onClick={() => setOpen(v => !v)} className="w-full flex items-center justify-between">
        <div className="text-left">
          <div className="text-xs font-semibold text-slate-200">Manage coach access</div>
          <div className="text-[12px] text-slate-500">Let a coach see specific athletes. Read-only.</div>
        </div>
        {open ? <ChevronUp size={16} className="text-slate-500" /> : <ChevronDown size={16} className="text-slate-500" />}
      </button>
      {open && (
        <div className="mt-3 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <select value={coach} onChange={e => setCoach(e.target.value)} className={sel}>
              <option value="">Coach…</option>
              {users.map(u => <option key={u.id} value={u.id}>{u.username}</option>)}
            </select>
            <select value={athlete} onChange={e => setAthlete(e.target.value)} className={sel}>
              <option value="">Can see athlete…</option>
              {users.filter(u => u.id !== coach).map(u => <option key={u.id} value={u.id}>{u.username}</option>)}
            </select>
          </div>
          <button onClick={add} disabled={!coach || !athlete} className="w-full py-2 rounded-lg bg-sky-500/15 border border-sky-500/30 text-xs text-sky-300 font-semibold disabled:opacity-40">Give access</button>
          {msg && <div className="text-[12px] text-slate-400">{msg}</div>}
          <div className="text-[12px] text-slate-500 uppercase tracking-wider pt-1">Current access</div>
          {grants.length === 0 && <div className="text-[12px] text-slate-600">No coaches have access yet. Only you can see other athletes.</div>}
          {grants.map(g => {
            const key = g.coach_id + g.athlete_id;
            return (
              <div key={key} className="flex items-center justify-between bg-slate-900/50 rounded-lg px-2.5 py-2">
                <span className="text-xs text-slate-300"><b>{name(g.coach_id)}</b> → {name(g.athlete_id)}</span>
                {confirmKey === key
                  ? <span className="flex gap-1"><button onClick={() => setConfirmKey(null)} className="px-2 py-1 rounded bg-slate-700 text-[12px]">Keep</button><button onClick={() => remove(g)} className="px-2 py-1 rounded bg-red-500 text-white text-[12px] font-semibold">Remove</button></span>
                  : <button onClick={() => setConfirmKey(key)} className="text-[12px] text-red-300">Remove</button>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CoachView({ coachUsers, currentUser, loadUserData, coachViewUser, setCoachViewUser, coachData, setCoachData, isAdmin }) {
  const [loadingUser, setLoadingUser] = useState(false);
  const [anonExport, setAnonExport] = useState(true);
  const [exportMsg, setExportMsg] = useState("");
  const runExport = async () => {
    setExportMsg("Preparing…");
    try { const r = await exportAllAthletes({ anonymise: anonExport }); setExportMsg(`Downloaded: ${r.athletes} athletes, ${r.days} days, ${r.climbs} climbs`); }
    catch (e) { setExportMsg(`Export failed: ${e.message}`); }
  };
  const runOneExport = async () => {
    setExportMsg("Preparing…");
    try { const r = await exportAllAthletes({ anonymise: anonExport, userIds: [coachViewUser.id], label: coachViewUser.username }); setExportMsg(`Downloaded: ${r.days} days, ${r.climbs} climbs`); }
    catch (e) { setExportMsg(`Export failed: ${e.message}`); }
  };

  // user: { id, username }
  const drillDown = async (user) => {
    setLoadingUser(true);
    const data = await loadUserData(user.id);
    setCoachData(data);
    setCoachViewUser(user);
    setLoadingUser(false);
  };

  // Summary view — cards for all users
  if (!coachViewUser) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-bold">Coach View</h2>
          {isAdmin && (
            <span className="px-2 py-0.5 bg-violet-500/20 text-violet-400 border border-violet-500/30 rounded-full text-[12px] font-semibold">Admin</span>
          )}
        </div>
        {isAdmin && (
          <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-slate-200">Export all athletes</div>
                <div className="text-[12px] text-slate-500">CSV files in a zip, for analysis. Read-only.</div>
              </div>
              <button onClick={runExport} className="px-3 py-2 bg-sky-500/15 border border-sky-500/30 rounded-lg text-xs text-sky-300 font-semibold flex items-center gap-1"><Download size={12} />Export</button>
            </div>
            <div className="flex gap-1 mt-2 bg-slate-900/50 rounded-lg p-0.5">
              <button onClick={() => setAnonExport(true)} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${anonExport ? "bg-slate-700 text-white" : "text-slate-500"}`}>Anonymised</button>
              <button onClick={() => setAnonExport(false)} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${!anonExport ? "bg-slate-700 text-white" : "text-slate-500"}`}>With usernames</button>
            </div>
            {exportMsg && <div className="text-[12px] text-slate-400 mt-2">{exportMsg}</div>}
          </div>
        )}
        {isAdmin && <ManageCoachAccess users={coachUsers} />}
        <p className="text-xs text-slate-500">{coachUsers.length} athlete{coachUsers.length !== 1 ? "s" : ""} registered</p>
        {coachUsers.length === 0 && <Card><div className="text-center text-slate-500 py-8 text-sm">No athletes yet. Athletes will appear here once they sign up and start logging.</div></Card>}
        {coachUsers.map(user => (
          <CoachUserCard key={user.id} userId={user.id} username={user.username} isSelf={user.username === currentUser} onDrillDown={() => drillDown(user)} />
        ))}
      </div>
    );
  }

  // Drill-down view — a specific user's data
  if (loadingUser) return (
    <div className="text-center py-12"><Loader size={24} className="text-sky-400 animate-spin mx-auto mb-3" /><div className="text-sm text-slate-500">Loading {coachViewUser.username}'s data...</div></div>
  );

  if (!coachData) return null;

  const dd = coachData.daily || {};
  const dates = Object.keys(dd).sort();
  const ewma = computeEWMA(dd, dates);
  const lastDate = dates.length > 0 ? dates[dates.length - 1] : null;
  const lastDay = lastDate ? dd[lastDate] : null;
  const lastEWMA = lastDate ? ewma[lastDate] : null;
  const { climbs: totalClimbs, sends: totalSends } = climbTotals(coachData.climbs);
  const lastWellness = lastDay ? [lastDay.sleepQuality, hoursToScore(lastDay.sleepDuration), lastDay.soreness, lastDay.fingerSoreness, lastDay.stress, lastDay.motivation].filter(v => v !== "" && v !== 0) : [];
  const wellnessTotal = lastWellness.reduce((a, b) => a + Number(b), 0);

  // Injury conditions
  const activeInjuries = (coachData.injury || []).filter(e => e.condition).reduce((acc, e) => {
    const c = e.condition.trim();
    if (!acc[c]) acc[c] = { pain: 0, date: e.date };
    const mp = Math.max(e.lThumb||0,e.lIndex||0,e.lMiddle||0,e.lRing||0,e.lPinky||0,e.rThumb||0,e.rIndex||0,e.rMiddle||0,e.rRing||0,e.rPinky||0,e.elbowL||0,e.elbowR||0,e.shoulderL||0,e.shoulderR||0,e.legL||0,e.legR||0,e.pain||0);
    if (e.date >= (acc[c].date || "")) { acc[c] = { pain: mp, date: e.date }; }
    return acc;
  }, {});
  const activeInjuryList = Object.entries(activeInjuries).filter(([_, v]) => v.pain > 0);

  // Force chart data
  const forceCD = timeSeries(datesInRange(dates, 30, todayStr()).map(d => {
    const day = dd[d]; if (!day) return null;
    const mt = day.markerType || "Tindeq";
    const val = dayMarkerAvg(day, mt);
    return val > 0 ? { d, force: Math.round(val * 10) / 10 } : null;
  }).filter(Boolean));

  // Load chart data
  const ewmaCD = timeSeries(datesInRange(dates, 30, todayStr()).map(d => ({ d, acute: ewma[d]?.acute || 0, chronic: ewma[d]?.chronic || 0 })));

  const ttStyle = { background: "#1e293b", border: "1px solid #334155", borderRadius: 8, fontSize: 11 };

  return (
    <div className="space-y-4">
      <button onClick={() => { setCoachViewUser(null); setCoachData(null); }} className="flex items-center gap-1.5 text-xs text-sky-400 hover:text-sky-300">
        <ChevronLeft size={14} /> All Athletes
      </button>
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center text-white font-bold text-lg">{coachViewUser.username.charAt(0).toUpperCase()}</div>
        <div><h2 className="text-lg font-bold">{coachViewUser.username}</h2><div className="text-xs text-slate-500">{dates.length} days logged · {totalClimbs} climbs · {totalSends} sends</div></div>
      </div>
      {isAdmin && (
        <div className="bg-slate-800/40 border border-slate-700/30 rounded-2xl p-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-slate-200">Export {coachViewUser.username}'s data</div>
              <div className="text-[12px] text-slate-500">CSV files in a zip. Read-only.</div>
            </div>
            <button onClick={runOneExport} className="px-3 py-2 bg-sky-500/15 border border-sky-500/30 rounded-lg text-xs text-sky-300 font-semibold flex items-center gap-1"><Download size={12} />Export</button>
          </div>
          <div className="flex gap-1 mt-2 bg-slate-900/50 rounded-lg p-0.5">
            <button onClick={() => setAnonExport(true)} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${anonExport ? "bg-slate-700 text-white" : "text-slate-500"}`}>Anonymised</button>
            <button onClick={() => setAnonExport(false)} className={`flex-1 py-1.5 rounded-md text-[12px] font-semibold ${!anonExport ? "bg-slate-700 text-white" : "text-slate-500"}`}>With username</button>
          </div>
          {exportMsg && <div className="text-[12px] text-slate-400 mt-2">{exportMsg}</div>}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Wellness</div><div className="text-lg font-bold text-emerald-400 font-mono">{lastWellness.length === 6 ? wellnessTotal : "—"}<span className="text-xs text-slate-600">/60</span></div></Card>
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Load vs normal</div><div className="text-lg font-bold font-mono text-slate-200">{vsNormal(lastEWMA?.ratio)}</div></Card>
        <Card className="text-center py-3 px-1"><div className="text-[12px] text-slate-500 uppercase">Last Active</div><div className="text-sm font-bold text-slate-300">{lastDate ? fmtShort(lastDate) : "—"}</div></Card>
      </div>

      {activeInjuryList.length > 0 && <Card className="border-l-4 border-l-red-500">
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Active Injuries</div>
        {activeInjuryList.map(([name, v]) => (
          <div key={name} className="flex items-center justify-between text-sm py-1">
            <span className="text-slate-300">{name}</span>
            <Badge color={v.pain >= 5 ? "red" : v.pain >= 3 ? "yellow" : "green"}>{v.pain}/10</Badge>
          </div>
        ))}
      </Card>}

      {ewmaCD.length > 1 && <Card className="p-3">
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Training Load (30d)</div>
        <ResponsiveContainer width="100%" height={160}>
          <LineChart data={ewmaCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
            <XAxis {...timeAxis} />
            <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} />
            <Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} />
            <Line type="monotone" dataKey="acute" stroke="#38bdf8" strokeWidth={2} dot={soloDot} name="This week" />
            <Line type="monotone" dataKey="chronic" stroke="#94a3b8" strokeWidth={1.5} strokeDasharray="5 5" dot={soloDot} name="Your normal" />
          </LineChart>
        </ResponsiveContainer>
      </Card>}

      {forceCD.length > 1 && <Card className="p-3">
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-3">Force Marker (30d)</div>
        <ResponsiveContainer width="100%" height={120}>
          <LineChart data={forceCD} margin={{ top: 5, right: 5, bottom: 5, left: -15 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
            <XAxis {...timeAxis} />
            <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} />
            <Tooltip contentStyle={ttStyle} labelFormatter={fmtTime} />
            <Line type="monotone" dataKey="force" stroke="#38bdf8" strokeWidth={2} dot={soloDot} />
          </LineChart>
        </ResponsiveContainer>
      </Card>}

      {(coachData.assess || []).length > 0 && <Card>
        <div className="text-[12px] text-slate-500 uppercase tracking-wider mb-2">Latest Assessment</div>
        {(() => {
          const a = coachData.assess[coachData.assess.length - 1]; const unit = coachData.settings?.unit || "lbs";
          return <div className="grid grid-cols-3 gap-3 text-center">
            {a.maxHang && <div><div className="text-[12px] text-slate-500">Max Hang</div><div className="text-sm font-bold font-mono">+{a.maxHang} {unit}</div></div>}
            {a.criticalForce && <div><div className="text-[12px] text-slate-500">Critical Force</div><div className="text-sm font-bold font-mono">{a.criticalForce} {unit}</div></div>}
            {a.bodyweight && <div><div className="text-[12px] text-slate-500">Bodyweight</div><div className="text-sm font-bold font-mono">{a.bodyweight} {unit}</div></div>}
          </div>;
        })()}
      </Card>}
    </div>
  );
}

// ─── COACH USER CARD (summary for one athlete) ───
function CoachUserCard({ userId, username, isSelf, onDrillDown }) {
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    loadUserData(userId).then(data => {
      const dates = Object.keys(data.daily || {}).sort();
      const lastDate = dates.length > 0 ? dates[dates.length - 1] : null;
      const ewma = computeEWMA(data.daily || {}, dates);
      const lastEWMA = lastDate ? ewma[lastDate] : null;
      const totalClimbs = climbTotals(data.climbs).climbs;
      setSummary({ dates: dates.length, lastDate, ratio: lastEWMA?.ratio, totalClimbs });
    });
  }, [userId]);

  return (
    <Card onClick={onDrillDown}>
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center text-white font-bold text-lg shrink-0">{username.charAt(0).toUpperCase()}</div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold flex items-center gap-2">{username}{isSelf && <Badge color="blue">You</Badge>}</div>
          {summary ? (
            <div className="flex gap-3 text-[12px] text-slate-500 mt-0.5">
              <span>{summary.dates} days</span>
              <span>{summary.totalClimbs} climbs</span>
              {summary.ratio && <span>Load {vsNormal(summary.ratio)} vs normal</span>}
              {summary.lastDate && <span>Last: {fmtShort(summary.lastDate)}</span>}
            </div>
          ) : <div className="text-[12px] text-slate-600 mt-0.5">Loading...</div>}
        </div>
        <ChevronRight size={16} className="text-slate-600 shrink-0" />
      </div>
    </Card>
  );
}
