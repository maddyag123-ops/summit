import test from "node:test";
import assert from "node:assert/strict";
import { dayLoad, loggingStreak, datesInRange, timeSeries, uniqueClimbs, climbTotals, vsNormal, usualText } from "./stats.js";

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
  assert.equal(vsNormal(1.08), "+8%"); assert.equal(vsNormal(0.9), "−10%"); assert.equal(vsNormal(1), "same"); assert.equal(vsNormal(0), "—");
  assert.equal(usualText({ label: "Stress", arrow: "↓", z: 1.5 }), "Stress much lower than usual");
});
