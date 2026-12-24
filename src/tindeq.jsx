// ─── Tindeq Progressor over Bluetooth ───
// Connects straight to the Progressor from the browser (Web Bluetooth) using
// Tindeq's open Progressor API: one service, a notify characteristic for data
// and a write characteristic for single-byte commands. Force arrives in kg.
import { PullReminder } from "./safety";
import { useEffect, useRef, useState } from "react";
import { X, Bluetooth, RotateCcw, Check } from "lucide-react";

const SERVICE = "7e4e1701-1ea6-40c9-9dcc-13d34ffead57";
const DATA_CHAR = "7e4e1702-1ea6-40c9-9dcc-13d34ffead57";
const CTRL_CHAR = "7e4e1703-1ea6-40c9-9dcc-13d34ffead57";
const CMD = { TARE: 0x64, START: 0x65, STOP: 0x66, BATTERY: 0x6f };
const RESP = { COMMAND: 0, WEIGHT: 1, LOW_POWER: 4 };
const KG_TO_LB = 2.20462;
const G = 9.80665;

export const bluetoothAvailable = () => typeof navigator !== "undefined" && !!navigator.bluetooth;

// One shared connection, so the second hand or the next reading doesn't reconnect.
const conn = { device: null, ctrl: null, data: null, listeners: new Set(), battery: null, lowPower: false };

function onData(e) {
  const v = e.target.value;
  const kind = v.getUint8(0), len = v.getUint8(1);
  if (v.byteLength < 2 + len) return;
  if (kind === RESP.WEIGHT && len % 8 === 0) {
    for (let i = 0; i < len / 8; i++) {
      const kg = v.getFloat32(2 + i * 8, true);
      const us = v.getUint32(2 + i * 8 + 4, true);
      if (Number.isFinite(kg)) conn.listeners.forEach(fn => fn(kg, us));
    }
  } else if (kind === RESP.COMMAND && len === 4) {
    conn.battery = v.getUint32(2, true); // millivolts
  } else if (kind === RESP.LOW_POWER) {
    conn.lowPower = true;
  }
}

const send = (op) => conn.ctrl?.writeValue(new Uint8Array([op]));
export const isConnected = () => !!conn.device?.gatt?.connected;

// Must be called straight from a tap: the browser only shows its device picker then.
export async function connectTindeq() {
  if (isConnected()) return conn.device.name;
  const device = conn.device && !conn.device.gatt.connected ? conn.device
    : await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "Progressor" }], optionalServices: [SERVICE] });
  const server = await device.gatt.connect();
  const svc = await server.getPrimaryService(SERVICE);
  conn.data = await svc.getCharacteristic(DATA_CHAR);
  conn.ctrl = await svc.getCharacteristic(CTRL_CHAR);
  conn.data.removeEventListener("characteristicvaluechanged", onData);
  conn.data.addEventListener("characteristicvaluechanged", onData);
  await conn.data.startNotifications();
  conn.device = device;
  try { await send(CMD.BATTERY); } catch { /* battery is optional */ }
  return device.name;
}
export async function startStream() { await send(CMD.START); }
export async function stopStream() { try { await send(CMD.STOP); } catch { /* already stopped */ } }
export async function tare() { await send(CMD.TARE); }
export function disconnectTindeq() { try { conn.device?.gatt?.disconnect(); } catch { /* gone */ } }
export function subscribe(fn) { conn.listeners.add(fn); return () => conn.listeners.delete(fn); }

// ── analysing one pull ──
// Peak force, and RFD over the first 200 ms from onset (N/s), a fixed window
// that is more repeatable than an instantaneous peak slope.
export function analysePull(samples, onsetKg = 1) {
  if (!samples.length) return null;
  const peakKg = Math.max(...samples.map(s => s.kg));
  const i0 = samples.findIndex(s => s.kg >= onsetKg);
  let rfd = null;
  if (i0 >= 0) {
    const t0 = samples[i0].us, f0 = samples[i0].kg;
    let j = i0; while (j < samples.length - 1 && samples[j].us - t0 < 200000) j++;
    const dt = (samples[j].us - t0) / 1e6;
    if (dt >= 0.15) rfd = Math.round(((samples[j].kg - f0) * G) / dt);
  }
  const durationS = samples.length > 1 ? (samples[samples.length - 1].us - samples[0].us) / 1e6 : 0;
  return { peakKg, rfd, durationS };
}

// ── capture screen ──
// mode "force": fills peak force in the field's unit. mode "rfd": fills RFD (N/s).
// Records left then right; each pull is detected automatically when the
// force rises above the threshold and falls back down.
export function TindeqCapture({ mode, unit, title, onDone, onClose }) {
  const [stage, setStage] = useState(isConnected() ? "ready" : "connect");
  const [err, setErr] = useState("");
  const [hand, setHand] = useState("L");
  const [live, setLive] = useState(0);
  const [results, setResults] = useState({ L: null, R: null });
  const [lowPower, setLowPower] = useState(false);
  const pull = useRef({ active: false, samples: [], below: 0 });
  const handRef = useRef("L");
  handRef.current = hand;
  const toUnit = (kg) => unit === "kg" ? kg : kg * KG_TO_LB;
  const THRESH_KG = 2;

  const doConnect = async () => {
    setErr("");
    try { setStage("connecting"); await connectTindeq(); await begin(); }
    catch (e) {
      setStage("connect");
      setErr(e?.name === "NotFoundError" ? "No Tindeq picked. Make sure it's switched on, then try again." : `Couldn't connect: ${e?.message || e}`);
    }
  };
  const begin = async () => {
    await startStream();
    setStage("taring");
    await new Promise(r => setTimeout(r, 700));
    await tare();
    await new Promise(r => setTimeout(r, 300));
    setStage("ready");
  };

  useEffect(() => {
    if (stage === "ready" && isConnected()) startStream().catch(() => {});
    const unsub = subscribe((kg, us) => {
      setLive(kg);
      if (conn.lowPower) setLowPower(true);
      const p = pull.current;
      if (!p.active && kg >= THRESH_KG) { p.active = true; p.samples = []; p.below = 0; }
      if (p.active) {
        p.samples.push({ kg, us });
        if (kg < THRESH_KG / 2) p.below++; else p.below = 0;
        if (p.below >= 8) { // about 0.1 s back near zero: the pull is over
          p.active = false;
          const a = analysePull(p.samples);
          if (a && a.durationS >= 0.3) {
            const h = handRef.current;
            setResults(r => ({ ...r, [h]: a }));
            if (h === "L") setHand("R");
          }
        }
      }
    });
    return () => { unsub(); };
  }, [stage]);

  useEffect(() => () => { stopStream(); }, []);

  const fmt = (a) => !a ? "–" : mode === "rfd" ? (a.rfd != null ? `${a.rfd} N/s` : "too short") : `${toUnit(a.peakKg).toFixed(1)} ${unit}`;
  const value = (a) => !a ? "" : mode === "rfd" ? (a.rfd != null ? String(a.rfd) : "") : toUnit(a.peakKg).toFixed(1);
  const done = results.L || results.R;

  return (
    <div className="fixed inset-0 z-[90] bg-slate-950/90 backdrop-blur flex items-end sm:items-center justify-center" onClick={onClose}>
      <div className="w-full max-w-sm rounded-t-3xl sm:rounded-3xl bg-slate-900 border border-slate-700 p-5" style={{ paddingBottom: "calc(1.25rem + env(safe-area-inset-bottom))" }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <div className="font-bold flex items-center gap-2"><Bluetooth size={16} className="text-sky-400" />{title}</div>
          <button onClick={onClose} className="p-1 text-slate-400"><X size={20} /></button>
        </div>

        {bluetoothAvailable() && <PullReminder />}
        {!bluetoothAvailable() ? (
          <div className="mt-4 text-sm text-slate-300 space-y-2">
            <p>This browser can't use Bluetooth, so it can't reach the Tindeq.</p>
            <p className="text-slate-400 text-xs">It works in Chrome on Android, Mac, Windows and ChromeOS. On iPhone and iPad, Safari and Chrome can't do this yet: use the Bluefy browser app, or type the numbers in by hand.</p>
          </div>
        ) : stage === "connect" || stage === "connecting" ? (
          <div className="mt-4 space-y-3">
            <p className="text-sm text-slate-400">Switch the Tindeq on, then connect. Nothing should be hanging on it while it zeroes.</p>
            <button onClick={doConnect} disabled={stage === "connecting"} className="w-full py-3.5 rounded-2xl bg-sky-500 text-slate-950 font-bold disabled:opacity-50">
              {stage === "connecting" ? "Connecting…" : "Connect Tindeq"}
            </button>
            {err && <p className="text-xs text-red-300">{err}</p>}
          </div>
        ) : (
          <div className="mt-4">
            {stage === "taring" ? <p className="text-sm text-slate-400 text-center">Zeroing. Hands off…</p> : (
              <p className="text-sm text-slate-300 text-center">
                {results.L && results.R ? "Both hands recorded." : <>Pull with your <b className="text-sky-300">{hand === "L" ? "LEFT" : "RIGHT"}</b> hand {mode === "rfd" ? "as fast and hard as you can" : "as hard as you can"}.</>}
              </p>
            )}
            <div className="text-center mt-3">
              <div className="font-mono text-5xl font-black tabular-nums">{toUnit(Math.max(0, live)).toFixed(1)}</div>
              <div className="text-[12px] text-slate-500">{unit} live</div>
              <div className="h-2 rounded-full bg-slate-800 mt-3 overflow-hidden">
                <div className="h-full bg-sky-400 transition-all duration-75" style={{ width: `${Math.min(100, (Math.max(0, live) / Math.max(20, ...[results.L, results.R].filter(Boolean).map(a => a.peakKg))) * 100)}%` }} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 mt-4">
              {["L", "R"].map(h => (
                <button key={h} onClick={() => setHand(h)} className={`rounded-2xl p-3 text-left border ${hand === h ? "border-sky-400 bg-sky-400/10" : "border-slate-700 bg-slate-800/50"}`}>
                  <div className="text-[12px] uppercase tracking-wider text-slate-500">{h === "L" ? "Left" : "Right"}</div>
                  <div className="font-mono font-bold">{fmt(results[h])}</div>
                  {results[h] && <div className="text-[12px] text-slate-500 flex items-center gap-1 mt-0.5"><RotateCcw size={10} /> tap, then pull again to redo</div>}
                </button>
              ))}
            </div>
            <div className="flex gap-2 mt-3">
              <button onClick={async () => { setStage("taring"); await tare(); setTimeout(() => setStage("ready"), 300); }} className="flex-1 py-2.5 rounded-xl bg-slate-800 text-xs font-semibold">Re-zero</button>
              <button disabled={!done} onClick={() => onDone(value(results.L), value(results.R))} className="flex-[2] py-2.5 rounded-xl bg-emerald-400 text-slate-950 text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-1"><Check size={16} /> Use {results.L && results.R ? "both" : "this"}</button>
            </div>
            {mode === "rfd" && <p className="text-[12px] text-slate-500 mt-2">RFD = force gained in the first 200 ms of the pull, in newtons per second.</p>}
            {lowPower && <p className="text-[12px] text-amber-300 mt-2">Tindeq battery is low.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
