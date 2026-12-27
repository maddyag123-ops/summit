// The small (i) beside "Ratio". Opens a plain-words explanation, with the athlete's own numbers.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import { fmtRatio, vsUsual, ratioStage } from "./stats";

// The caveat for new users, shown under the ratio until 28 days are logged.
export function RatioNote({ load, className = "" }) {
  const stage = ratioStage(load);
  if (stage === "ready") return null;
  return <div className={`text-[12px] text-slate-400 ${className}`}>{stage === "building"
    ? `Building your average: ${load?.n || 0} of 8 days logged.`
    : `Early estimate: ${load.n} of 28 days logged. It gets more accurate as you log.`}</div>;
}

export function RatioInfo({ load }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const esc = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label="What is the ratio?" className="inline-flex align-middle p-2 -m-1.5 text-sky-400"><Info size={14} /></button>
      {open && createPortal(
        <div className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-5" onClick={() => setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="ratio-title" onClick={e => e.stopPropagation()} className="w-full max-w-sm bg-slate-900 border border-slate-700 rounded-2xl p-5 space-y-3 text-sm text-slate-300 text-left">
            <h3 id="ratio-title" className="text-lg font-bold text-slate-100">What is the ratio?</h3>
            <p>It compares your last 7 days of training with your 28-day average. It shows if you're doing more or less than you're used to.</p>
            <div className="bg-slate-800/70 rounded-xl p-3 space-y-1.5">
              {[["1.20", "20% more than usual"], ["1.00", "the same as usual"], ["0.80", "20% less than usual"]].map(([n, t]) => (
                <div key={n} className="flex gap-3"><span className="font-mono font-bold text-slate-100 w-10">{n}</span><span>{t}</span></div>
              ))}
            </div>
            {ratioStage(load) !== "building" && load.ratio > 0 && <p><b className="text-slate-100">Yours is {fmtRatio(load.ratio)}:</b> {vsUsual(load.ratio)}.</p>}
            {ratioStage(load) !== "ready" && <p>Your ratio appears after 8 days with a workout or rest logged. Until day 28, it compares with your average so far, so treat it as a rough guide.</p>}
            <p className="text-[13px] text-slate-400">Load is minutes × effort. Your most recent days count the most. Days with no workout or rest logged don't change it.</p>
            <p className="text-[13px] text-slate-400">It shows change in training. It can't tell you if you'll get injured.</p>
            <button autoFocus onClick={() => setOpen(false)} className="w-full py-2.5 rounded-xl bg-sky-500 text-slate-950 font-bold">Got it</button>
          </div>
        </div>, document.body)}
    </>
  );
}
