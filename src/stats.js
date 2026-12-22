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

// Recent load against the athlete's own normal, as a signed percentage.
export const vsNormal = (ratio) => {
  if (!ratio) return "—";
  const p = Math.round((ratio - 1) * 100);
  return p === 0 ? "same" : `${p > 0 ? "+" : "−"}${Math.abs(p)}%`;
};

// "much higher than usual" instead of "↑↑ (+1.6 SD)".
export const usualText = (item) => {
  const strong = item.z != null ? Math.abs(item.z) >= 1.5 : (item.arrow || "").length === 2;
  return `${item.label} ${strong ? "much " : ""}${(item.arrow || "").includes("↑") ? "higher" : "lower"} than usual`;
};
