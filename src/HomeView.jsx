// ─── Home ───
// The first screen: how you're doing today, big buttons to every part of Summit,
// the headline numbers from the charts, and the friends leaderboard.
import { ChevronLeft, ChevronRight, Sun, Plus, Mountain, Gamepad2, HeartPulse, TrendingUp, BarChart3, Users, Timer, Check } from "lucide-react";
import { Line, LineChart, ResponsiveContainer, YAxis } from "recharts";
import { ratioOf, ratioStage, vsUsual } from "./stats";
import { RatioInfo, RatioNote } from "./RatioInfo";
import { FriendsBoard } from "./FriendsBoard";

const DOT = { green: "bg-emerald-400", yellow: "bg-amber-400", red: "bg-red-400" };
const Label = ({ children }) => <div className="text-[12px] text-slate-500 uppercase tracking-wider">{children}</div>;
const Box = ({ children, className = "" }) => <div className={`bg-slate-800/60 border border-slate-700/50 rounded-2xl p-4 ${className}`}>{children}</div>;

export function HomeView({ go, selectedDate, shiftDate, isToday, backToToday, name, readiness, wellnessTotal, wellnessCount, sessions, loadLine, totals, streak, trained7, records, isCoach, board }) {
  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const dayLabel = new Date(selectedDate + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  const checked = wellnessCount === 6;
  // Before you log anything today, the latest day in the last 30 still shows your load.
  const latest = loadLine[loadLine.length - 1] || { chronic: 0 };
  const typed = sessions.filter(s => s.sessionType);
  const logged = typed.length === 0 ? (isToday ? "Nothing logged yet" : "Nothing logged") : typed.some(s => s.sessionType !== "Rest") ? `${typed.length} logged` : "Rest day logged";
  const tiles = [
    { l: "Climbs", d: "Log and look back", icon: Mountain, c: "text-emerald-300", on: () => go("climbs") },
    { l: "Games", d: "Tindeq warm-ups", icon: Gamepad2, c: "text-sky-300", on: () => go("games") },
    { l: "Charts", d: "Load and trends", icon: BarChart3, c: "text-violet-300", on: () => go("dashboard") },
    { l: "Injuries", d: "Track pain", icon: HeartPulse, c: "text-red-300", on: () => go("assess", { section: "injury" }) },
    { l: "Strength", d: "Test and compare", icon: TrendingUp, c: "text-amber-300", on: () => go("assess", { section: "assessments" }) },
    ...(isCoach ? [{ l: "Coach", d: "Your athletes", icon: Users, c: "text-slate-300", on: () => go("coach") }] : []),
  ];
  const best = [["Boulder", records.bestBoulder], ["Sport", records.bestSport], ["Peak force", records.bestForce], ["Max hang", records.bestMaxHang && `+${records.bestMaxHang}`]].filter(([, v]) => v);
  return (
    <div className="space-y-4">
      {/* Check-in, session and readiness below follow this day */}
      <div className="flex items-center justify-between -mx-2">
        <button onClick={() => shiftDate(-1)} aria-label="Previous day" className="p-3 rounded-lg hover:bg-slate-800"><ChevronLeft size={22} className="text-slate-300" /></button>
        <div className="text-center min-w-0">
          <h2 className="text-lg font-bold truncate">{isToday ? `${hello}${name ? `, ${name}` : ""}` : dayLabel}</h2>
          {isToday ? <div className="text-sm text-slate-500">{dayLabel}</div>
            : <button onClick={backToToday} className="text-sm text-sky-400 font-semibold px-3 py-1">Back to today</button>}
        </div>
        <button onClick={() => shiftDate(1)} disabled={isToday} aria-label="Next day" className="p-3 rounded-lg hover:bg-slate-800 disabled:opacity-20"><ChevronRight size={22} className="text-slate-300" /></button>
      </div>

      <button onClick={() => go(checked ? "today" : "checkin")} className="w-full text-left bg-slate-800/60 border border-slate-700/50 rounded-2xl p-4 flex items-center gap-3">
        <span className={`w-3 h-3 rounded-full shrink-0 ${DOT[readiness.color] || "bg-slate-600"}`} />
        <span className="flex-1"><Label>Readiness</Label><span className="block text-sm font-semibold text-slate-200 mt-0.5">{checked ? readiness.summary : (isToday ? "Check in to see how ready you are" : "No full check-in that day")}</span></span>
        <ChevronRight size={18} className="text-slate-500 shrink-0" />
      </button>

      <div className="grid grid-cols-2 gap-3">
        <button onClick={() => go("checkin")} className={`flex flex-col items-start text-left rounded-2xl p-3.5 border ${checked ? "bg-slate-800/60 border-emerald-500/30" : "bg-amber-400/15 border-amber-400/40"}`}>
          {checked ? <Check size={22} className="text-emerald-300" /> : <Sun size={22} className="text-amber-300" />}
          <div className="font-bold text-[15px] whitespace-nowrap text-slate-100 mt-2">Morning check-in</div>
          <div className="text-xs text-slate-400 mt-0.5">{checked ? `Done · ${wellnessTotal}/60` : wellnessCount ? `${wellnessCount} of 6 answered` : "Sleep, soreness, stress"}</div>
        </button>
        <button onClick={() => go("today")} className="flex flex-col items-start text-left rounded-2xl p-3.5 border bg-sky-500/15 border-sky-500/40">
          <Plus size={22} className="text-sky-300" />
          <div className="font-bold text-[15px] whitespace-nowrap text-slate-100 mt-2">Log a session</div>
          <div className="text-xs text-slate-400 mt-0.5">{logged}</div>
        </button>
        <button onClick={() => go("climbs", { live: true })} className="col-span-2 rounded-2xl p-4 bg-gradient-to-r from-sky-500 to-emerald-500 text-slate-950 flex items-center gap-3 text-left">
          <Timer size={24} className="shrink-0" />
          <span className="flex-1"><span className="block font-bold">Climb live</span><span className="block text-xs font-medium">Time your session and log climbs as you go</span></span>
          <ChevronRight size={18} />
        </button>
      </div>

      <div className="grid grid-cols-3 gap-3">
        {tiles.map(t => (
          <button key={t.l} onClick={t.on} className="flex flex-col items-start text-left bg-slate-800/60 border border-slate-700/50 rounded-2xl p-3 hover:border-slate-600">
            <t.icon size={20} className={t.c} />
            <div className="text-sm font-semibold text-slate-200 mt-2 leading-tight">{t.l}</div>
            <div className="text-[12px] text-slate-500 leading-tight mt-0.5">{t.d}</div>
          </button>
        ))}
      </div>

      <Box>
        <div className="flex items-center justify-between"><Label>Training load</Label><button onClick={() => go("dashboard")} className="text-xs text-sky-400 font-semibold py-1">All charts</button></div>
        {latest.chronic > 0 ? <>
          <div className="flex items-baseline gap-2 mt-1"><span className="text-2xl font-bold font-mono text-slate-100">{ratioOf(latest)}</span><span className="text-xs text-slate-400">Ratio <RatioInfo load={latest} /> {ratioStage(latest) !== "building" && <span className="ml-1">{vsUsual(latest.ratio)}</span>}</span></div>
          <RatioNote load={latest} />
          {loadLine.length > 1 && <div className="h-20 mt-2" aria-hidden="true"><ResponsiveContainer width="100%" height="100%"><LineChart data={loadLine} margin={{ top: 4, right: 2, bottom: 2, left: 2 }}>
            <YAxis hide domain={[0, "dataMax"]} />
            <Line dataKey="chronic" stroke="#64748b" strokeDasharray="4 4" strokeWidth={2} dot={false} isAnimationActive={false} />
            <Line dataKey="acute" stroke="#38bdf8" strokeWidth={2.5} dot={false} isAnimationActive={false} />
          </LineChart></ResponsiveContainer></div>}
          <div className="flex gap-4 text-[12px] text-slate-500 mt-1"><span><span className="text-sky-400 font-bold">━</span> Last 7 days</span><span><span className="font-bold">╍</span> {latest.n < 28 ? "Avg so far" : "28-day avg"}</span><span className="ml-auto">Past 30 days</span></div>
        </> : <p className="text-sm text-slate-400 mt-1">Log a few sessions and your load will show here.</p>}
        <div className="grid grid-cols-4 gap-2 text-center mt-3 pt-3 border-t border-slate-700/40">
          {[["Trained", `${trained7}/7`, "last 7 days"], ["Streak", `${streak}d`, "logging"], ["Climbs", totals.climbs, "all time"], ["Sends", totals.sends, "all time"]].map(([l, v, s]) => (
            <div key={l}><div className="text-[12px] text-slate-500">{l}</div><div className="font-mono font-bold text-slate-100">{v}</div><div className="text-[11px] text-slate-600">{s}</div></div>
          ))}
        </div>
        {best.length > 0 && <div className="mt-3 pt-3 border-t border-slate-700/40"><Label>Your bests</Label>
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 mt-1.5">{best.map(([l, v]) => <div key={l} className="flex justify-between text-sm"><span className="text-slate-500">{l}</span><span className="font-mono font-bold text-slate-200">{v}</span></div>)}</div></div>}
      </Box>

      <FriendsBoard {...board} />
    </div>
  );
}
