// ─── Warm-up and pain reminders before hard pulls ───
import { createContext, useContext, useState } from "react";
import { ChevronLeft, AlertTriangle } from "lucide-react";

// Open injuries that a hard pull would load (see activeInjuries in stats.js).
export const PullingInjuries = createContext([]);

const listText = (inj) => inj.map(i => `${i.name} (pain ${i.pain}/10)`).join(", ");

// One line for places that already have their own screen, such as the Tindeq reader.
export function PullReminder() {
  const inj = useContext(PullingInjuries);
  return (
    <p className={`mt-3 text-xs rounded-xl px-3 py-2 border ${inj.length ? "text-amber-200 bg-amber-500/10 border-amber-500/30" : "text-slate-400 bg-slate-800/50 border-slate-700/50"}`}>
      {inj.length ? <><b>You logged an injury:</b> {listText(inj)}. Skip hard pulls that hurt it.</> : "Warm up first, and stop if anything hurts."}
    </p>
  );
}

let okDay = null; // agreed today: don't ask again until tomorrow, unless there's an injury

// Full reminder shown before a game or max test.
export function PullCheck({ warmup = false, onBack, children }) {
  const inj = useContext(PullingInjuries);
  const today = new Date().toDateString();
  const [ok, setOk] = useState(!inj.length && okDay === today);
  if (ok) return children;
  return (
    <div className="space-y-4">
      <button onClick={onBack} className="flex items-center gap-1.5 text-xs text-sky-400"><ChevronLeft size={14} /> Games</button>
      <div className="rounded-2xl bg-slate-800/60 border border-slate-700/50 p-5 space-y-3">
        <h2 className="text-lg font-bold">Before you pull</h2>
        {inj.length > 0 && (
          <div role="alert" className="rounded-xl bg-amber-500/10 border border-amber-500/40 p-3 text-sm text-amber-100 flex gap-2.5">
            <AlertTriangle size={18} className="shrink-0 mt-0.5 text-amber-300" />
            <div><b>You logged an injury:</b> {listText(inj)}. Hard pulls could make it worse. Rest it, or check with a physio or doctor first.</div>
          </div>
        )}
        <ul className="text-sm text-slate-300 space-y-1.5 list-disc pl-5">
          <li>{warmup ? "This is a warm-up, so start gently and build up." : "Warm up your fingers first. Hard, fast pulls on cold fingers are risky."}</li>
          <li>Stop straight away if anything hurts.</li>
          <li>Let go fully and shake out between pulls.</li>
        </ul>
        <button onClick={() => { okDay = today; setOk(true); }} className={`w-full py-3 rounded-2xl font-bold ${inj.length ? "bg-slate-700 text-slate-200" : "bg-emerald-400 text-slate-950"}`}>{inj.length ? "It's OK to pull today" : warmup ? "Got it, start" : "I'm warmed up, start"}</button>
        <button onClick={onBack} className={`w-full py-2.5 rounded-2xl text-sm font-semibold ${inj.length ? "bg-emerald-400 text-slate-950" : "text-slate-400"}`}>Not today</button>
      </div>
    </div>
  );
}
