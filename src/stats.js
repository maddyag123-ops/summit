// Pure calculations, kept apart from the UI so they can be tested (npm test).

const num = (v) => Number(v) || 0;

export const shiftDay = (dateStr, days) => {
  const d = new Date(dateStr + "T12:00:00");
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
export const dayTime = (dateStr) => new Date(dateStr + "T12:00:00").getTime();
const dayGap = (a, b) => Math.round((dayTime(b) - dayTime(a)) / 86400000);

// A day's training load (minutes × RPE), always worked out from its sessions.
// The stored `sessionLoad` is only a copy: trusting it let deleted sessions keep counting.
export function dayLoad(day) {
  if (!day) return 0;
  const sessions = day.sessions?.length ? day.sessions
    : (day.sessionDuration || day.sessionRPE) ? [day] : []; // oldest format: one session on the day itself
  return sessions.reduce((sum, s) => s.sessionType === "Rest" ? sum : sum + num(s.sessionDuration) * num(s.sessionRPE), 0);
}
// Do we know this day's load? Only once a workout has its time and effort, or Rest is chosen.
// A check-in alone, or a half-filled workout, says nothing about load.
export const loadKnown = (day) => dayLoad(day) > 0 || (day?.sessions?.length ? day.sessions : [day]).some(s => s?.sessionType === "Rest");

// 7-day and 28-day exponentially weighted averages (weight = 2 / (days + 1)), by date.
// A day whose load isn't known carries the previous day's numbers forward instead of counting
// as zero. Days inside a break the athlete confirmed as rest do count as zero.
export function ewmaLoad(data, dates, loadOf = dayLoad, restRanges = []) {
  const A = 0.25, C = 0.069, out = {};
  const resting = (d) => restRanges.some(({ start, end }) => d > start && d < end);
  let a = 0, c = 0, n = 0, prev = null;
  const add = (load) => { a = A * load + (1 - A) * a; c = C * load + (1 - C) * c; n++; };
  // Both averages start from zero, and the 28-day one takes far longer to fill up, so the first
  // weeks used to read as a huge jump in training (3.6 on day one). Dividing by the weight filled
  // so far makes each a true average of the days logged. By about day 60 it changes nothing.
  const filled = (w) => n ? 1 - (1 - w) ** n : 1;
  dates.forEach(d => {
    if (prev && restRanges.length) for (let x = shiftDay(prev, 1); x < d; x = shiftDay(x, 1)) if (resting(x)) add(0);
    const known = loadKnown(data[d]) || resting(d);
    if (known) add(loadOf(data[d]));
    const wk = a / filled(A), mo = c / filled(C);
    out[d] = { acute: Math.round(wk * 10) / 10, chronic: Math.round(mo * 10) / 10, ratio: mo > 0 ? Math.round(wk / mo * 100) / 100 : 0, n, ...(known ? {} : { held: true }) };
    prev = d;
  });
  return out;
}
// Load as it stands on any date: that day's, or carried over from the latest day before it.
export function loadOn(ewma, date) {
  if (ewma[date]) return ewma[date];
  const last = Object.keys(ewma).filter(d => d < date).sort().pop();
  return last ? { ...ewma[last], held: true } : { acute: 0, chronic: 0, ratio: 0, n: 0 };
}
// How far to trust the ratio, by days with a workout or rest logged:
// "building" (under 8, not shown), "early" (8 to 27, shown with a caveat), "ready" (28 or more).
export const ratioStage = (load) => !load || !(load.n >= 8) ? "building" : load.n < 28 ? "early" : "ready";
export const ratioOf = (load) => ratioStage(load) === "building" ? "—" : fmtRatio(load.ratio);
export const withLoad = (day) => ({ ...day, sessionLoad: dayLoad(day) });

const WELLNESS_KEYS = ["sleepQuality", "sleepDuration", "soreness", "fingerSoreness", "stress", "motivation"];
export const isLoggedDay = (day) => !!day && (
  (day.sessions || []).some(s => s.sessionType) || !!day.sessionType || WELLNESS_KEYS.some(k => num(day[k]) > 0));

// Days in a row with anything logged, rest days included. Today only adds to the
// streak: not having logged yet today doesn't break it.
export function loggingStreak(daily, today) {
  let cursor = isLoggedDay(daily[today]) ? today : shiftDay(today, -1);
  let n = 0;
  while (isLoggedDay(daily[cursor])) { n++; cursor = shiftDay(cursor, -1); }
  return n;
}

// Dates within the last `days` calendar days ("all" = everything).
export function datesInRange(dates, days, today) {
  if (days === "all") return dates;
  const from = shiftDay(today, -(days - 1));
  return dates.filter(d => d >= from);
}

// Rows ({ d: 'YYYY-MM-DD', ... }) for a chart with a true time axis. A break of
// `gap`+ days gets an empty row so the line stops instead of bridging it.
// `solo` marks points with nothing either side, which need a dot to be visible.
export function timeSeries(rows, gap = 5) {
  const out = [];
  rows.forEach((r, i) => {
    const prev = rows[i - 1], next = rows[i + 1];
    const breakBefore = prev && dayGap(prev.d, r.d) >= gap;
    if (breakBefore) out.push({ t: dayTime(shiftDay(prev.d, 1)) });
    out.push({ ...r, t: dayTime(r.d), solo: (!prev || breakBefore) && (!next || dayGap(r.d, next.d) >= gap) });
  });
  return out;
}

// Merge logged tries into climbs. Logs hold one row per try (live sessions) or per
// entry (by hand), so counting rows overstates climbs and understates tries.
//  - same name: one climb across days, until it's sent (a later try is a repeat)
//  - same climbKey: tries linked with "Same climb" or Duplicate
//  - otherwise each row is its own climb: we can't know two unnamed V4s are the same
export function uniqueClimbs(climbData) {
  const out = [], open = {};
  Object.keys(climbData || {}).sort().forEach(date => {
    (climbData[date]?.climbs || []).forEach(c => {
      const kind = c.gradeBoulder ? "boulder" : c.gradeSport ? "sport" : (c.type || "").includes("Bouldering") ? "boulder" : "sport";
      const name = (c.route || "").trim();
      const key = name ? `n|${kind}|${name.toLowerCase()}` : c.climbKey ? `k|${date}|${c.climbKey}` : null;
      const tries = Math.max(1, num(c.attempts));
      let e = key && open[key];
      if (!e) {
        e = { route: name, kind, type: c.type || "", tries: 0, sent: false, first: date, last: date, isProject: false, day: null, dayMax: 0 };
        out.push(e);
        if (key) open[key] = e;
      }
      if (e.day !== date) { e.day = date; e.dayMax = 0; }
      // Rows typed by hand on one day carry a running count (Duplicate adds 1), so
      // only the increase is new. Live rows are always one try each.
      const running = !c.liveSessionId && e.dayMax > 0 && tries > e.dayMax;
      e.tries += running ? tries - e.dayMax : tries;
      if (!c.liveSessionId) e.dayMax = Math.max(e.dayMax, tries);
      e.last = date;
      e.grade = c.gradeBoulder || c.gradeSport || e.grade || "";
      e.isProject = e.isProject || !!c.isProject;
      if (c.sent) { e.sent = true; if (key) delete open[key]; }
    });
  });
  return out.map(({ day, dayMax, ...e }) => e);
}
export function climbTotals(climbData) {
  const u = uniqueClimbs(climbData);
  return { climbs: u.length, sends: u.filter(c => c.sent).length, tries: u.reduce((a, c) => a + c.tries, 0) };
}

// The load ratio: last 7 days ÷ 28-day average. 1.00 is the same as usual.
export const fmtRatio = (ratio) => ratio ? ratio.toFixed(2) : "—";
export const vsUsual = (ratio) => {
  const p = Math.round((ratio - 1) * 100);
  return p === 0 ? "the same as usual" : `${Math.abs(p)}% ${p > 0 ? "more" : "less"} than usual`;
};

// "much higher than usual" instead of "↑↑ (+1.6 SD)".
export const usualText = (item) => {
  const strong = item.z != null ? Math.abs(item.z) >= 1.5 : (item.arrow || "").length === 2;
  return `${item.label} ${strong ? "much " : ""}${(item.arrow || "").includes("↑") ? "higher" : "lower"} than usual`;
};

// Injuries still open on `date`: for each condition, its latest entry on or before that
// day, unless it's marked resolved, pain has settled below `minPain`, or nothing has been
// logged for `maxAge` days (old enough that we can't assume it still hurts).
export function activeInjuries(entries, date, nameOf, painOf, { minPain = 3, maxAge = 30 } = {}) {
  const latest = {}, resolved = new Set();
  (entries || []).forEach(e => {
    if (e.date && e.date > date) return;
    const name = e._type === "resolved" ? (e.condition || "").trim() : nameOf(e);
    if (!name) return;
    if (e._type === "resolved") resolved.add(name);
    else if (!latest[name] || (e.date || "") >= (latest[name].date || "")) latest[name] = e;
  });
  return Object.entries(latest)
    .map(([name, e]) => ({ name, pain: painOf(e), date: e.date || "", pulling: affectsPulling(e) }))
    .filter(i => !resolved.has(i.name) && i.pain >= minPain && i.date && dayGap(i.date, date) <= maxAge)
    .sort((a, b) => b.pain - a.pain);
}
const PULLING = new Set(["shoulder", "upper_arm", "elbow_inner", "elbow_outer", "forearm_flexor", "forearm_extensor", "wrist", "hand"]);
// Would a hard pull load it? Entries with no body-map site count, unless only the legs hurt.
export const affectsPulling = (e) => e.site?.region ? PULLING.has(e.site.region) || e.site.region === "other"
  : !(Math.max(num(e.legL), num(e.legR)) > 0 && !num(e.pain));

// Put open injuries into the readiness result. They always show, and never read as "looking good".
export function withInjuries(r, injuries) {
  if (!injuries.length) return { ...r, wellnessColor: r.color };
  const others = (r.items || []).length;
  return { ...r, wellnessColor: r.color,
    color: injuries[0].pain >= 5 || r.color === "red" ? "red" : "yellow",
    summary: `Go easy: ongoing injury${others ? ` and ${others} other thing${others > 1 ? "s" : ""} to note` : ""}`,
    items: [...injuries.map(i => ({ label: `${i.name}: pain ${i.pain}/10`, arrow: null, z: null, pct: null, fullLabel: true })), ...(r.items || [])] };
}

// Best Ridge Runner score per level. Tindeq and simulated runs are kept apart.
export function ridgeBests(daily) {
  const out = { live: {}, sim: {} };
  Object.values(daily || {}).forEach(d => (d?.games || []).forEach(g => {
    if (g.game !== "ridge-runner" || !g.difficulty || !(g.score > 0)) return;
    const m = out[g.live ? "live" : "sim"];
    m[g.difficulty] = Math.max(m[g.difficulty] || 0, g.score);
  }));
  return out;
}

// ── Anonymised export ──
// Free text, names and record IDs (which contain timestamps).
const IDENTIFYING = new Set(["username", "user_id", "dob", "notes", "journal", "details", "name", "email", "conditions", "condition", "location", "locationDetails", "other", "id", "liveSessionId", "session_id"]);
const ISO = /^\d{4}-\d{2}-\d{2}/;
// One per athlete: turns dates into "day N since their first log" and climb names into
// climb_001..., so patterns and repeat tries survive but people and places don't.
export function anonymiser(firstDate) {
  const codes = {};
  const code = (v) => codes[String(v).trim().toLowerCase()] ||= `climb_${String(Object.keys(codes).length + 1).padStart(3, "0")}`;
  const dayNo = (v) => firstDate ? dayGap(firstDate, String(v).slice(0, 10)) + 1 : "";
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === "object") return scrub(v);
    if (typeof v === "string" && ISO.test(v)) return dayNo(v);
    if (typeof v === "number" && v > 1e11) return ""; // epoch timestamps
    return v;
  };
  const scrub = (obj) => {
    const out = {};
    Object.entries(obj || {}).forEach(([k, v]) => {
      if (IDENTIFYING.has(k)) return;
      if (k === "route" || k === "climbKey") { out[k === "route" ? "climb_code" : "same_climb"] = v ? code(k === "route" ? v : `key:${v}`) : ""; return; }
      if (k === "age") { const a = num(v); out.age_band = a ? `${Math.floor(a / 5) * 5}-${Math.floor(a / 5) * 5 + 4}` : ""; return; }
      out[k === "date" ? "day" : k] = clean(v);
    });
    return out;
  };
  return scrub;
}

// ── Friends leaderboard ──
const RIDGE_ORDER = ["warmup1", "warmup2", "easy", "medium", "hard"];
const PULL_FIELDS = ["tindeqHCTHL", "tindeqHCTHR", "tindeqOHTHL", "tindeqOHTHR"]; // one-hand, try-hard peaks
const KG = (v, unit) => unit === "kg" ? v : v / 2.20462;
// One-hand Tindeq pulls by date, in kg: morning readings, assessments and a tested one-hand max.
export function oneHandPulls(daily, assess, profile, unit) {
  const best = (o) => Math.max(0, ...PULL_FIELDS.map(f => Number(o?.[f]) || 0));
  const out = [...Object.entries(daily || {}).map(([date, d]) => ({ date, kg: KG(best(d), unit) })),
    ...(assess || []).map(a => ({ date: a.date, kg: KG(best(a), unit) }))];
  const m = profile?.gameMaxOne;
  if (m?.source === "tested") out.push({ date: m.date, kg: m.kg });
  return out.filter(p => p.date && p.kg > 0);
}
// The only numbers friends ever see. Simulated games don't count.
export function boardStats({ daily, assess, profile, unit, today }) {
  const pulls = oneHandPulls(daily, assess, profile, unit).filter(p => p.date <= today);
  const top = (a) => a.length ? Math.max(...a.map(p => p.kg)) : 0;
  const recent = top(pulls.filter(p => p.date > shiftDay(today, -30)));
  const before = top(pulls.filter(p => p.date <= shiftDay(today, -30) && p.date > shiftDay(today, -120)));
  const out = {};
  if (top(pulls)) out.maxPullKg = Math.round(top(pulls) * 10) / 10;
  if (recent && before) out.improvedPct = Math.round((recent / before - 1) * 100);
  let warm = 0;
  Object.entries(daily || {}).forEach(([date, d]) => {
    const games = (d?.games || []).filter(g => g.live);
    if (date > shiftDay(today, -28) && date <= today && games.some(g => g.game === "five-birds" || /^warmup/.test(g.difficulty || ""))) warm++;
    games.forEach(g => {
      if (g.game === "five-birds" && g.band > 0) out.birdsPct = Math.max(out.birdsPct || 0, Math.round(g.band * 100));
      const lv = RIDGE_ORDER.indexOf(g.difficulty);
      if (g.game === "ridge-runner" && g.passed && lv >= 0 && (lv > (out.ridgeLevel ?? -1) || (lv === out.ridgeLevel && g.score > out.ridgeScore))) { out.ridgeLevel = lv; out.ridgeScore = g.score; }
    });
  });
  if (warm) out.warmups28 = warm;
  return out;
}
export const BOARDS = [
  { id: "max", label: "Max pull", hint: "Best one-hand Tindeq pull", value: s => s.maxPullKg },
  { id: "warm", label: "Warm-ups", hint: "Days with a Tindeq warm-up game, last 28 days", value: s => s.warmups28 },
  { id: "improved", label: "Most improved", hint: "Best pull in the last 30 days compared with the 3 months before", value: s => s.improvedPct },
  { id: "ridge", label: "Ridge Runner", hint: "Hardest level cleared, then best score", value: s => s.ridgeLevel == null ? undefined : s.ridgeLevel * 1e5 + (s.ridgeScore || 0) },
  { id: "birds", label: "Five Birds", hint: "Best share of time in the green band", value: s => s.birdsPct },
];
// Highest first. Equal scores share a place, and people with no score yet are listed last without one.
export function rankBoard(rows, board) {
  const got = rows.map(r => ({ ...r, value: board.value(r.stats || {}) }));
  const has = got.filter(r => r.value != null).sort((a, b) => b.value - a.value);
  return [...has.map(r => ({ ...r, place: has.findIndex(x => x.value === r.value) + 1 })), ...got.filter(r => r.value == null)];
}
