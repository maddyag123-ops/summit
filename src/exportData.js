// Admin-only research export: every athlete's data as tidy CSVs in one zip.
// Read-only: it only SELECTs. Row-level security decides what comes back, so a
// non-admin running this would only get their own rows.
import { anonymiser } from "./stats";
import { zipSync, strToU8 } from "fflate";
import { supabase } from "./supabase";

const TABLES = ["athlete_data", "daily_logs", "climb_logs", "assessments", "injury_logs"];
// Fields dropped in anonymised mode: direct identifiers and free text that may name people or places.

const csvCell = (v) => {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") v = JSON.stringify(v);
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function toCSV(rows) {
  if (!rows.length) return "";
  const cols = [];
  rows.forEach(r => Object.keys(r).forEach(k => { if (!cols.includes(k)) cols.push(k); }));
  return [cols.join(","), ...rows.map(r => cols.map(c => csvCell(r[c])).join(","))].join("\n");
}

// userIds: optional list to export only some athletes (labels stay the same as in a full export).
export async function exportAllAthletes({ anonymise, userIds = null, label = "" }) {
  const [{ data: profiles, error: pErr }, ...results] = await Promise.all([
    supabase.from("profiles").select("id, username"),
    ...TABLES.map(t => supabase.from(t).select("user_id, data")),
  ]);
  const firstErr = pErr || results.find(r => r.error)?.error;
  if (firstErr) throw new Error(firstErr.message);
  const byTable = Object.fromEntries(TABLES.map((t, i) => [t, results[i].data || []]));
  // Labels are assigned over everyone first, so athlete_03 means the same person in either export.
  const keep = userIds ? new Set(userIds) : null;

  // Stable IDs: users sorted by id get athlete_01, athlete_02...
  const ids = [...new Set([...(profiles || []).map(p => p.id), ...TABLES.flatMap(t => byTable[t].map(r => r.user_id))])].sort();
  const names = Object.fromEntries((profiles || []).map(p => [p.id, p.username]));
  const who = (uid) => anonymise
    ? { athlete: `athlete_${String(ids.indexOf(uid) + 1).padStart(2, "0")}` }
    : { athlete: names[uid] || uid, user_id: uid };

  // Each athlete's first logged day, so an anonymised export can give days, not dates.
  const scrubbers = {};
  const scrubFor = (uid) => scrubbers[uid] ||= anonymiser(TABLES.flatMap(t => byTable[t].filter(r => r.user_id === uid).flatMap(({ data }) =>
    Array.isArray(data) ? data.map(x => x?.date) : (t === "daily_logs" || t === "climb_logs") ? Object.keys(data || {}) : [])).filter(d => /^\d{4}-/.test(d || "")).sort()[0]);
  const row = (uid, obj) => ({ ...who(uid), ...(anonymise ? scrubFor(uid)(obj) : obj) });

  if (keep) TABLES.forEach(t => { byTable[t] = byTable[t].filter(r => keep.has(r.user_id)); });

  const athletes = [], daily = [], sessions = [], climbs = [], liveSessions = [], assessments = [], injuries = [];

  byTable.athlete_data.forEach(({ user_id, data }) => {
    const p = { ...(data || {}) };
    if (anonymise && p.dob && !p.age) { const y = new Date(p.dob).getFullYear(); if (y) p.age = new Date().getFullYear() - y; }
    delete p.nudgeState; delete p.deloadWeeks; delete p.gapDecayRanges;
    athletes.push(row(user_id, p));
  });
  byTable.daily_logs.forEach(({ user_id, data }) => {
    Object.entries(data || {}).sort().forEach(([date, d]) => {
      const { sessions: ss = [], ...rest } = d || {};
      daily.push(row(user_id, { date, ...rest }));
      (ss || []).forEach((s, i) => sessions.push(row(user_id, { date, session_no: i + 1, ...s })));
    });
  });
  byTable.climb_logs.forEach(({ user_id, data }) => {
    Object.entries(data || {}).sort().forEach(([date, d]) => {
      (d?.climbs || []).forEach((c, i) => climbs.push(row(user_id, { date, climb_no: i + 1, ...c })));
      (d?.liveSessions || []).forEach(ls => {
        const sm = ls.summary || {};
        liveSessions.push(row(user_id, { date, session_id: ls.id, session_type: ls.sessionType, set_label: ls.setLabel, session_rpe: ls.sessionRPE,
          total_min: sm.totalMin, climbing_min: sm.climbSec != null ? Math.round(sm.climbSec / 6) / 10 : "", climbs: sm.climbs, sends: sm.sends,
          send_rate: sm.sendRate, avg_rest_sec: sm.avgRestSec != null ? Math.round(sm.avgRestSec) : "", total_moves: sm.totalMoves, hardest_send: sm.hardestSend, minutes_by_type: sm.typeMin }));
      });
    });
  });
  byTable.assessments.forEach(({ user_id, data }) => (Array.isArray(data) ? data : []).forEach(a => assessments.push(row(user_id, a))));
  byTable.injury_logs.forEach(({ user_id, data }) => (Array.isArray(data) ? data : []).forEach(e => {
    const { site, ...rest } = e || {};
    injuries.push({ ...row(user_id, rest),
      site_region: site?.region || "", site_side: site?.side || "", site_finger: site?.finger || "", site_structure: site?.structure || "", site_other: anonymise ? "" : (site?.other || "") });
  }));

  const stamp = new Date().toISOString().slice(0, 10);
  const files = {
    "README.txt": strToU8(
`Summit research export, ${stamp}. ${anonymise ? "Anonymised: usernames, user IDs, birth dates, notes, journals, injury names and places removed. Dates are day numbers from each athlete's first log, climb names are codes and ages are 5-year bands. Height, weight and grades remain, so in a small group someone who knows an athlete might still recognise them. Athletes are labelled athlete_01... (labels are stable between exports while the set of users stays the same)." : "Identified: includes usernames and user IDs."}
athletes.csv      one row per athlete (profile)
daily.csv         one row per athlete per day (wellness, force markers, day totals)
sessions.csv      one row per logged training session (type, minutes, RPE)
climbs.csv        one row per logged climb
live_sessions.csv one row per live-tracked session (summary stats)
assessments.csv   one row per assessment
injuries.csv      one row per injury log entry
Wellness items are stored high = good (soreness and stress included).`),
    "athletes.csv": strToU8(toCSV(athletes)),
    "daily.csv": strToU8(toCSV(daily)),
    "sessions.csv": strToU8(toCSV(sessions)),
    "climbs.csv": strToU8(toCSV(climbs)),
    "live_sessions.csv": strToU8(toCSV(liveSessions)),
    "assessments.csv": strToU8(toCSV(assessments)),
    "injuries.csv": strToU8(toCSV(injuries)),
  };
  const blob = new Blob([zipSync(files)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `summit-${label ? `${anonymise ? "athlete" : label.replace(/[^\w-]/g, "")}-` : "research-"}${anonymise ? "anon" : "identified"}-${stamp}.zip`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { athletes: keep ? keep.size : ids.length, days: daily.length, climbs: climbs.length };
}
