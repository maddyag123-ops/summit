// ─── Friends leaderboard ───
// Off until you join. Joining shares your board name and the five scores in boardStats(), only
// with people you've accepted. See supabase/friends_board.sql for the rules on the server.
import { useCallback, useEffect, useState } from "react";
import { Trophy, Copy, Check, X } from "lucide-react";
import { supabase } from "./supabase";
import { BOARDS, rankBoard } from "./stats";

const RIDGE = ["Warm-up 1", "Warm-up 2", "Easy", "Medium", "Hard"];
const show = (id, s, unit) => id === "max" ? `${Math.round(unit === "kg" ? s.maxPullKg : s.maxPullKg * 2.20462)} ${unit}`
  : id === "warm" ? `${s.warmups28} day${s.warmups28 === 1 ? "" : "s"}`
  : id === "improved" ? `${s.improvedPct > 0 ? "+" : ""}${s.improvedPct}%`
  : id === "ridge" ? `${RIDGE[s.ridgeLevel]} · ${s.ridgeScore}` : `${s.birdsPct}%`;
const ADDED = { sent: "Request sent. They'll appear once they accept.", friends: "You're friends now.", not_found: "No one has that code. Check it and try again.", self: "That's your own code.", too_many: "You have 20 requests waiting. Cancel one first." };

export function FriendsBoard({ stats, name, unit, isAdmin, paused }) {
  const [rows, setRows] = useState(null);     // null while loading
  const [state, setState] = useState("ok");   // ok | missing (not set up on the server) | error
  const [board, setBoard] = useState("max");
  const [manage, setManage] = useState(false);
  const [joinName, setJoinName] = useState(name || "");
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("board_list");
    if (error) { setState(error.code === "PGRST202" ? "missing" : "error"); return; }
    setState("ok"); setRows(data || []);
  }, []);
  useEffect(() => { load(); }, [load]);
  const call = async (fn, args, after) => {
    setBusy(true); setNote("");
    const { data, error } = await supabase.rpc(fn, args);
    if (error) setNote("That didn't work. Check your connection and try again."); else after?.(data);
    await load(); setBusy(false);
  };

  const me = rows?.find(r => r.status === "me");
  // Once you've joined, keep your scores current. Nothing is sent before that.
  const fresh = JSON.stringify(stats, Object.keys(stats).sort());
  const stored = me && JSON.stringify(me.stats, Object.keys(me.stats || {}).sort());
  useEffect(() => {
    if (!me || paused || fresh === stored) return;
    supabase.rpc("board_save", { p_name: me.name, p_stats: stats }).then(({ error }) => { if (!error) setRows(rs => rs.map(r => r.status === "me" ? { ...r, stats } : r)); });
  }, [me?.user_id, fresh, stored, paused]);

  if (state === "missing" && !isAdmin) return null;
  const head = <div className="flex items-center gap-2"><Trophy size={18} className="text-amber-300" /><span className="font-bold text-slate-100 flex-1">Friends</span>{me && <button onClick={() => { setManage(m => !m); setNote(""); }} className="text-xs text-sky-400 font-semibold py-1">{manage ? "Done" : "Add or manage"}</button>}</div>;
  const wrap = (c) => <div className="bg-slate-800/60 border border-slate-700/50 rounded-2xl p-4 space-y-3">{head}{c}{note && <p className="text-xs text-amber-200" role="status">{note}</p>}</div>;
  if (state === "missing") return wrap(<p className="text-sm text-slate-400">Not switched on yet. Run supabase/friends_board.sql in Supabase to start it. Only you can see this message.</p>);
  if (state === "error") return wrap(<div className="text-sm text-slate-400">Couldn't load the leaderboard. <button onClick={load} className="text-sky-400 font-semibold">Try again</button></div>);
  if (!rows) return wrap(<p className="text-sm text-slate-500">Loading…</p>);

  if (!me) return wrap(<>
    <p className="text-sm text-slate-300">Compare max pull, warm-ups, improvement and game scores with friends.</p>
    <p className="text-xs text-slate-400">Friends you accept see your board name and those five scores. They never see your check-ins, notes, injuries, weight or climbs. You can leave at any time.</p>
    <div className="flex gap-2">
      <input value={joinName} onChange={e => setJoinName(e.target.value.slice(0, 24))} aria-label="Board name" placeholder="Board name" className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-sky-500" />
      <button disabled={busy || !joinName.trim() || paused} onClick={() => call("board_save", { p_name: joinName.trim(), p_stats: stats })} className="px-4 rounded-xl bg-sky-500 text-slate-950 font-bold text-sm disabled:opacity-40">Join</button>
    </div>
  </>);

  const friends = rows.filter(r => r.status === "friend"), incoming = rows.filter(r => r.status === "incoming"), sent = rows.filter(r => r.status === "sent");
  const b = BOARDS.find(x => x.id === board), ranked = rankBoard([me, ...friends], b);
  const requests = incoming.map(r => (
    <div key={r.user_id} className="flex items-center gap-2 bg-sky-500/10 border border-sky-500/30 rounded-xl px-3 py-2 text-sm">
      <span className="flex-1 min-w-0 truncate"><b>{r.name}</b> wants to be friends</span>
      <button disabled={busy} onClick={() => call("board_accept", { p_other: r.user_id })} className="px-3 py-1.5 rounded-lg bg-sky-500 text-slate-950 text-xs font-bold">Accept</button>
      <button disabled={busy} onClick={() => call("board_remove", { p_other: r.user_id })} aria-label={`Decline ${r.name}`} className="p-1.5 text-slate-400"><X size={16} /></button>
    </div>));

  if (manage) return wrap(<>
    {requests}
    <div className="flex items-center gap-2 text-sm"><span className="text-slate-400">Your code</span><span className="font-mono font-bold text-slate-100 tracking-wider">{me.code}</span>
      <button onClick={async () => { try { await navigator.clipboard.writeText(me.code); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setNote("Couldn't copy. Press and hold the code instead."); } }} className="ml-auto flex items-center gap-1 text-xs text-sky-400 font-semibold py-1">{copied ? <><Check size={13} />Copied</> : <><Copy size={13} />Copy</>}</button></div>
    <div className="flex gap-2">
      <input value={code} onChange={e => setCode(e.target.value.toUpperCase().slice(0, 8))} aria-label="Friend's code" placeholder="Friend's code" autoCapitalize="characters" className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-sm font-mono focus:outline-none focus:border-sky-500" />
      <button disabled={busy || code.length < 8} onClick={() => call("board_add", { p_code: code }, r => { setNote(ADDED[r] || ""); if (r === "sent" || r === "friends") setCode(""); })} className="px-4 rounded-xl bg-sky-500 text-slate-950 font-bold text-sm disabled:opacity-40">Add</button>
    </div>
    {[...friends, ...sent].map(r => <div key={r.user_id} className="flex items-center text-sm"><span className="flex-1 min-w-0 truncate text-slate-300">{r.name}{r.status === "sent" && <span className="text-slate-500"> · waiting</span>}</span><button disabled={busy} onClick={() => call("board_remove", { p_other: r.user_id })} className="text-xs text-slate-400 py-1.5 pl-3">{r.status === "sent" ? "Cancel" : "Remove"}</button></div>)}
    <button disabled={busy} onClick={() => call("board_leave", undefined, () => { setManage(false); setNote("You've left. Your scores and friends list were deleted."); })} className="text-xs text-red-300 py-1">Leave the leaderboard</button>
  </>);

  return wrap(<>
    {requests}
    <div className="flex gap-1.5 overflow-x-auto -mx-1 px-1 pb-1">{BOARDS.map(x => <button key={x.id} onClick={() => setBoard(x.id)} className={`shrink-0 px-3 py-1.5 rounded-full text-[12px] font-semibold border ${x.id === board ? "bg-sky-500/20 border-sky-500/50 text-sky-200" : "border-slate-700 text-slate-400"}`}>{x.label}</button>)}</div>
    <p className="text-[12px] text-slate-500">{b.hint}</p>
    <div>{ranked.map(r => (
      <div key={r.user_id} className={`flex items-center gap-3 px-2 py-2 rounded-lg text-sm ${r.status === "me" ? "bg-slate-700/40" : ""}`}>
        <span className={`w-5 text-center font-mono font-bold ${r.place === 1 ? "text-amber-300" : "text-slate-500"}`}>{r.place || "–"}</span>
        <span className="flex-1 min-w-0 truncate text-slate-200">{r.name}{r.status === "me" && <span className="text-slate-500"> (you)</span>}</span>
        <span className="font-mono font-bold text-slate-100">{r.value == null ? <span className="text-slate-600 font-normal">No score yet</span> : show(b.id, r.stats, unit)}</span>
      </div>))}</div>
    {!friends.length && <button onClick={() => setManage(true)} className="w-full py-2.5 rounded-xl border border-sky-500/40 text-sky-300 text-sm font-semibold">Add a friend</button>}
  </>);
}
