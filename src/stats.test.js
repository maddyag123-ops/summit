import test from "node:test";
import assert from "node:assert/strict";
import { shiftDay, dayLoad, ewmaLoad, loadOn, ratioStage, ratioOf, loggingStreak, datesInRange, timeSeries, uniqueClimbs, climbTotals, fmtRatio, vsUsual, usualText, activeInjuries, withInjuries, ridgeBests, anonymiser, boardStats, rankBoard, BOARDS } from "./stats.js";

const boulder = (min, rpe) => ({ sessionType: "Bouldering — Power", sessionDuration: String(min), sessionRPE: String(rpe) });
const rest = { sessionType: "Rest" };

test("deleted sessions stop counting, whatever total was stored", () => {
  assert.equal(dayLoad({ sessions: [], sessionLoad: 720 }), 0);
  assert.equal(dayLoad({ sessions: [boulder(60, 6), boulder(30, 5)], sessionLoad: 1 }), 510);
  assert.equal(dayLoad({ sessions: [rest], sessionLoad: 400 }), 0);
  assert.equal(dayLoad({ sessionDuration: "60", sessionRPE: "5", sessionType: "Hangboard" }), 300);
});
test("rest days keep the streak and an unlogged today doesn't break it", () => {
  const d = { "2026-12-19": { sessions: [boulder(60, 6)] }, "2026-12-20": { sessions: [rest] }, "2026-12-21": { sleepQuality: 7 } };
  assert.equal(loggingStreak(d, "2026-12-22"), 3);
  assert.equal(loggingStreak({ ...d, "2026-12-22": { sessions: [] , sleepQuality: "" } }, "2026-12-22"), 3);
  assert.equal(loggingStreak(d, "2026-12-23"), 0);
});
test("60d means calendar days", () => {
  assert.deepEqual(datesInRange(["2026-07-14", "2026-10-23", "2026-10-24", "2026-12-22"], 60, "2026-12-22"), ["2026-10-24", "2026-12-22"]);
});
test("long breaks split the line, short ones don't", () => {
  const s = timeSeries([{ d: "2026-08-14", v: 1 }, { d: "2026-08-16", v: 2 }, { d: "2026-09-08", v: 3 }]);
  assert.equal(s.length, 4);
  assert.equal(s[2].v, undefined);
  assert.equal(s[3].solo, true);
  assert.equal(s[0].solo, false);
});
test("tries on one climb are counted together", () => {
  const live = (o) => ({ liveSessionId: "L", attempts: "1", gradeBoulder: "V5", ...o });
  const data = {
    "2026-12-01": { climbs: [live({ route: "Prow" }), live({ route: "prow " }), live({ climbKey: "a" }), live({ climbKey: "a", sent: true }), live({})] },
    "2026-12-03": { climbs: [live({ route: "Prow", sent: true }), live({ route: "Prow", sent: true })] },
  };
  const u = uniqueClimbs(data);
  assert.deepEqual(u.map(c => [c.route, c.tries, c.sent]), [["Prow", 3, true], ["", 2, true], ["", 1, false], ["Prow", 1, true]]);
  assert.deepEqual(climbTotals(data), { climbs: 4, sends: 3, tries: 7 });
});
test("hand-typed running counts aren't added twice", () => {
  const u = uniqueClimbs({ "2026-12-01": { climbs: [{ route: "X", attempts: "1" }, { route: "X", attempts: "2", sent: true }] } });
  assert.equal(u[0].tries, 2);
});
test("wording", () => {
  assert.equal(fmtRatio(1.1), "1.10"); assert.equal(fmtRatio(0), "—"); assert.equal(vsUsual(1.08), "8% more than usual"); assert.equal(vsUsual(0.9), "10% less than usual"); assert.equal(vsUsual(1), "the same as usual");
  assert.equal(usualText({ label: "Stress", arrow: "↓", z: 1.5 }), "Stress much lower than usual");
});

const nameOf = (e) => e.condition || "", painOf = (e) => e.pain || 0;
test("open injuries: latest entry counts, resolved, mild and old ones don't", () => {
  const hand = { region: "hand" };
  const log = [
    { condition: "Ring", date: "2026-12-10", pain: 7, site: hand }, { condition: "Ring", date: "2026-12-20", pain: 4, site: hand },
    { condition: "Knee", date: "2026-12-19", pain: 6, site: { region: "knee" } },
    { condition: "Elbow", date: "2026-12-18", pain: 6 }, { _type: "resolved", condition: "Elbow", date: "2026-12-21" },
    { condition: "Neck", date: "2026-12-20", pain: 1 }, { condition: "Old", date: "2026-10-01", pain: 8 },
  ];
  assert.deepEqual(activeInjuries(log, "2026-12-24", nameOf, painOf).map(i => [i.name, i.pain, i.pulling]), [["Knee", 6, false], ["Ring", 4, true]]);
  assert.deepEqual(activeInjuries(log, "2026-12-12", nameOf, painOf).map(i => [i.name, i.pain]), [["Ring", 7]]);
});
test("readiness never looks good with an open injury", () => {
  const good = { color: "green", summary: "Looking good", items: [], positiveItems: [] };
  assert.equal(withInjuries(good, []).summary, "Looking good");
  const r = withInjuries(good, [{ name: "Ring", pain: 4 }]);
  assert.equal(r.color, "yellow"); assert.equal(r.summary, "Go easy: ongoing injury"); assert.equal(r.items[0].label, "Ring: pain 4/10");
  assert.equal(withInjuries(good, [{ name: "Ring", pain: 6 }]).color, "red");
});
test("best scores keep Tindeq and simulated runs apart", () => {
  const g = (o) => ({ game: "ridge-runner", difficulty: "easy", ...o });
  assert.deepEqual(ridgeBests({ a: { games: [g({ score: 900, live: true }), g({ score: 1200 })] }, b: { games: [g({ score: 950, live: true }), { game: "five-birds", score: 5 }] } }), { live: { easy: 950 }, sim: { easy: 1200 } });
});
test("anonymised rows keep patterns and drop anything identifying", () => {
  const scrub = anonymiser("2026-12-01");
  const a = scrub({ date: "2026-12-03", route: "The Prow", climbKey: "L1766_9", journal: "with Sam", condition: "Sam's elbow", liveSessionId: "x", rpe: "7", age: 33, startedAt: 1766000000000, games: [{ date: "2026-12-03T18:00:00Z", score: 5 }] });
  assert.deepEqual(a, { day: 3, climb_code: "climb_001", same_climb: "climb_002", rpe: "7", age_band: "30-34", startedAt: "", games: [{ day: 3, score: 5 }] });
  assert.equal(scrub({ route: "the prow " }).climb_code, "climb_001");
});

test("leaderboard scores: Tindeq only, one hand, in kg", () => {
  const g = (o) => ({ game: "ridge-runner", live: true, passed: true, ...o });
  const daily = {
    "2026-10-20": { tindeqHCTHL: "100" }, "2026-12-20": { tindeqHCTHR: "110", games: [{ game: "five-birds", live: true, band: 0.8 }] },
    "2026-12-21": { games: [g({ difficulty: "easy", score: 900 }), g({ difficulty: "hard", score: 5000, live: false }), g({ difficulty: "medium", score: 200, passed: false })] },
    "2026-12-22": { games: [g({ difficulty: "warmup1", score: 1200 })] },
  };
  assert.deepEqual(boardStats({ daily, assess: [], profile: {}, unit: "lbs", today: "2026-12-26" }), { maxPullKg: 49.9, improvedPct: 10, warmups28: 2, birdsPct: 80, ridgeLevel: 2, ridgeScore: 900 });
  assert.deepEqual(boardStats({ daily: {}, assess: [], profile: {}, unit: "kg", today: "2026-12-26" }), {});
});
test("leaderboard ranking: ties share a place, no score comes last", () => {
  const r = rankBoard([{ n: "a", stats: {} }, { n: "b", stats: { maxPullKg: 40 } }, { n: "c", stats: { maxPullKg: 50 } }, { n: "d", stats: { maxPullKg: 50 } }], BOARDS[0]);
  assert.deepEqual(r.map(x => [x.n, x.place]), [["c", 1], ["d", 1], ["b", 3], ["a", undefined]]);
});

test("load carries over until a workout or rest is logged", () => {
  const base = { "2026-12-01": { sessions: [boulder(60, 5)] }, "2026-12-02": { sessions: [boulder(90, 7)] } };
  const on = (day) => { const data = { ...base, ...(day ? { "2026-12-03": day } : {}) }; return loadOn(ewmaLoad(data, Object.keys(data).sort()), "2026-12-03"); };
  const before = loadOn(ewmaLoad(base, Object.keys(base)), "2026-12-02");
  const same = { ...before, held: true };
  assert.equal(before.held, undefined);
  assert.deepEqual(on(null), same);                                                   // nothing entered
  assert.deepEqual(on({ sleepQuality: "8", sessions: [{ sessionType: "" }] }), same); // check-in only
  assert.deepEqual(on({ sessions: [{ sessionType: "Bouldering — Power" }] }), same);  // no time or effort yet
  assert.ok(on({ sessions: [rest] }).acute < before.acute);                           // rest lowers it
  assert.ok(on({ sessions: [boulder(120, 9)] }).acute > before.acute);                // a workout changes it
  assert.equal(on({ sessions: [rest] }).held, undefined);
});
test("a break confirmed as rest still brings load down", () => {
  const data = { "2026-12-01": { sessions: [boulder(60, 5)] }, "2026-12-10": { sessions: [rest] } };
  const dates = Object.keys(data), end = (r) => ewmaLoad(data, dates, dayLoad, r)["2026-12-10"].acute;
  assert.ok(end([{ start: "2026-12-01", end: "2026-12-10" }]) < end([]) / 5);
});

test("new users: steady training reads 1.00 from the start, shown from day 8", () => {
  const data = {}; for (let i = 0; i < 40; i++) data[shiftDay("2026-10-01", i)] = { sessions: [boulder(60, 5)] };
  const days = Object.values(ewmaLoad(data, Object.keys(data)));
  days.forEach((d, i) => { assert.equal(d.ratio, 1); assert.equal(d.acute, 300); assert.equal(d.n, i + 1); });
  assert.deepEqual([7, 8, 27, 28].map(n => ratioStage(days[n - 1])), ["building", "early", "early", "ready"]);
  assert.equal(ratioOf(days[6]), "—"); assert.equal(ratioOf(days[7]), "1.00"); assert.equal(ratioStage(undefined), "building");
});
test("check-ins alone don't count toward the 8 or 28 days", () => {
  const data = { "2026-10-01": { sessions: [boulder(60, 5)] }, "2026-10-02": { sleepQuality: "8" }, "2026-10-03": { sessions: [rest] } };
  assert.equal(ewmaLoad(data, Object.keys(data))["2026-10-03"].n, 2);
});
