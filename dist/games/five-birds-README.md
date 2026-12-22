# Five Birds Warm-Up

A load-cell finger warm-up for climbers, built as a small game. There are five sets, and each set is flown by a bigger, stronger bird: sparrow → kingfisher → crow → hawk → eagle. This matches how your fingers get warmer from set to set. The harder you pull on the load cell, the higher the bird flies, and the goal is to keep it inside a green target band for each 7-second pull.

This folder is a working prototype. You can drop it into an app as-is or use it as the reference for a native rebuild.

## What's in here

| File | What it is |
|---|---|
| `index.html` | The complete working prototype in a single file with no build step and no dependencies. Open it in any browser to try it. |
| `src/birds.js` | The bird artwork and flapping animation as a standalone ES module (species data plus canvas drawing). It's the same code `index.html` uses, split out so it can be imported anywhere. |
| `README.md` | This file. |

## Try it

Open `index.html` in Chrome, Safari or Firefox. There's no real load cell connected yet, so pulling is simulated in one of two ways:
- Press and drag up on the force gauge to the left of the bird screen.
- Hold the space bar to ramp up, then let go to ease off.

## How the warm-up works

**Routine:** 5 sets × 3 pulls. Each pull is 7 s on, followed by 3 s off between pulls, and there's a 20 s rest between sets. The 20 s rest is shortened for the demo, so set it to whatever the coaching plan says.

| Set | Bird | Grip |
|---|---|---|
| 1 | Sparrow | Open hand |
| 2 | Kingfisher | Half crimp |
| 3 | Crow | Open hand |
| 4 | Hawk | Half crimp |
| 5 | Eagle | Half crimp |

**Targets (kg) by level.** The user picks a level or switches to Custom and types their own number for each set.

| Level | Sparrow | Kingfisher | Crow | Hawk | Eagle |
|---|---|---|---|---|---|
| Beginner | 8 | 11 | 14 | 17 | 20 |
| Intermediate | 12 | 17 | 22 | 27 | 32 |
| Advanced | 16 | 23 | 30 | 37 | 44 |
| Elite | 20 | 29 | 38 | 47 | 56 |
| Pro | 25 | 36 | 47 | 58 | 70 |

> **Placeholders:** These numbers and the grade ranges shown in the app ("Intermediate: climbing around V3–V5", etc.) are placeholders. A coach needs to set the real values.

**Target band:** The band is the target ± 10%, and never narrower than ±1.5 kg. The top of the screen equals 1.35 × the largest target in the routine, so every set fits on screen.

**What happens on screen:**
- **Each new set:** The new bird glides in from the left with its wings spread and no flapping, and the previous bird flies off to the right.
- **While pulling:** The bird flaps. Each species has its own wing-beat speed: fast for the sparrow and kingfisher, slow and powerful for the hawk and eagle. The bird also bobs slightly on each beat.
- **When force drops to ~0:** The wings fold up and the bird sinks.
- **During breaks:** A large red "LET GO" (between pulls) or blue "REST" (between sets) with a countdown appears over the scene. The bird and background stay visible behind it.
- **Sounds:** Beeps mark pull start, rest start, and the last 3 seconds of each rest.
- **Screen lock:** The screen is kept awake during a session using the Wake Lock API where it's available.

**Scoring:** For each set the app records the average force, the peak force, and "time in band", meaning the share of pull time spent inside the target band. The session score is the average time-in-band across the five sets, and it's what the history chart shows.

**Saved data:** In the prototype, sessions are saved in the browser's `localStorage` under the key `fivebirds.warmups.v1`, as an array of:

```json
{
  "date": "2026-11-17T17:10:00.000Z",
  "level": "intermediate",
  "targets": [12, 17, 22, 27, 32],
  "band": 0.74,
  "sets": [
    { "bird": "sparrow", "avg": 11.8, "peak": 13.1, "band": 0.81 }
  ]
}
```

In the real app this belongs in the user's account so it syncs across devices. The prototype also shows example history points, marked as examples, until real sessions exist.

## Code map (`index.html`)

Everything is plain JavaScript in one `<script>` block, split into commented sections:

- **species / bird drawing:** `BIRDS`, `drawBird`, `flapSY`. These are identical to `src/birds.js`.
- **routine list:** the five-bird list with the level picker and custom kg inputs.
- **simulated load cell:** the `force` variable (kg) and `stepForce(dt)`. **This is the only part to replace when a real device is added.**
- **session:** the phase timeline (`buildPhases`), the timer (`advance`), and scoring (`setStats`, `finish`).
- **flight scene:** the sky, clouds, layered mountains, rolling ground, target band, and the `flyer` object that moves the bird.
- **HUD:** cues, the set/pull counter under the bird screen, the force gauge, and the rest/let-go overlay.
- **history:** saving to `localStorage` and the progress chart.

Colors are CSS variables at the top of the file. The bird-screen scene (sky, mountains, ground) uses the same pastel palette in light and dark mode on purpose, so the birds always stand out.

## Using `src/birds.js`

```js
import { BIRDS, drawBird, flapSY } from "./src/birds.js";

const ctx = canvas.getContext("2d");
const eagle = BIRDS[4];
let phase = 0;

function frame(dt, pulling) {
  if (pulling) phase += dt * eagle.hz;              // flap only while pulling
  const wing = pulling ? flapSY(eagle, phase) : 0.95; // 0.95 = wings folded up
  const scale = (canvas.height / 320) * eagle.size * 0.5;
  drawBird(ctx, eagle, x, y, scale, wing, 0, null);
}
```

- Each bird is drawn from vector paths and procedural feathers, so it stays crisp at any size and needs no image files.
- `wingSY` controls the flap: 1 = wings fully up, 0 = edge-on, negative = below the body. Use 0.28 for the gliding pose.
- In React, call `drawBird` inside a `requestAnimationFrame` loop on a `<canvas>` ref.
- For React Native, it can run inside a WebView. `react-native-skia` is a canvas-like option, but its drawing calls differ from the browser canvas, so `drawBird` would need adapting there.

## Connecting a real load cell

The prototype treats `force` as a number in kg. To use a real device, feed its readings into `force` and delete the simulated input (the gauge drag and space-bar handlers in `stepForce`).

Open-source library for the Bluetooth side: **Grip Connect** (https://github.com/Stevie-Ray/hangtime-grip-connect). It supports:
- Tindeq Progressor
- PitchSix Force Board
- Climbro
- Griptonite Motherboard
- Entralpi
- WH-C06 crane scales

It has web and React Native/Capacitor packages. Check its README for the current API and its license before shipping.

Rough shape of the integration (pseudo-code; use the library's real method names):

```js
// connect, then on every weight sample from the device:
onSample(kg => { force = Math.max(0, kg); });
// optional: tare at the start of each session
```

## Open items

- Real level targets and grade ranges from a coach.
- Real rest timing between sets.
- Accounts and sync for history (it's `localStorage` only right now).
- Bluetooth load-cell connection (see above).
- Fonts load from Google Fonts (Big Shoulders Display, Manrope, JetBrains Mono, all under the Open Font License). Bundle them if the app needs to work offline.

All artwork and code in this folder are original to this project, with no third-party image assets.
