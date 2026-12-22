// Five Birds Warm-Up: bird species data and canvas drawing.
// Framework-free ES module. Works with any 2D canvas context (browser <canvas>,
// OffscreenCanvas, or a canvas-compatible renderer).
//
// drawBird(ctx, species, x, y, scale, wingSY, tilt, haloColor)
//   x, y     where the bird is drawn (its body center)
//   scale    1 = artwork size; the app uses (screenHeight/320) * species.size * 0.5
//   wingSY   wing position: 1 = fully raised, 0 = edge-on, negative = below the body
//   tilt     body rotation in radians (nose up = negative)
//   halo     optional glow color behind the body, or null
// flapSY(species, phase) turns a running flap phase (radians) into wingSY.
//   Advance phase by dt * species.hz while the user is pulling.

const G = (x1,y1,x2,y2,a,b) => ({lg:[x1,y1,x2,y2], st:[[0,a],[1,b]]});
const BIRDS = [
  {id:"sparrow", name:"Sparrow", grip:"Open hand", size:.8, hz:15, amp:1, ink:"#2A1F17", shoulder:[106,80],
   wing:{L:62, W:20, prim:7, sec:6, fingered:false, covert:["#9A6A44","#5E3B22"], flight:["#6B4428","#2E1C10"], edge:"#E2C8A0", shaft:"#EADBC0", mark:"bars", markCol:"#F2E6CC"},
   parts:[
    ["p","M70 90 L38 82 L44 92 L38 101 Z","#5A3A24",1],
    ["e",[100,90,34,21],G(0,69,0,111,"#A9764E","#7C5133"),1,1],
    ["p","M70 94 Q100 118 130 94 Q102 106 70 94 Z","#E9DAC0",0],
    ["l","M82 84 L88 80 M94 82 L100 78 M106 84 L112 80","#3D2717",2],
    ["c",[130,76,16],"#8E5A36",1],
    ["p","M115 72 Q126 56 145 68 Q130 62 115 72 Z","#9A9A9A",1],
    ["c",[133,81,5.5],"#F1E8D8",0],
    ["p","M138 86 Q143 93 148 85 L146 80 Z","#1E1A17",1],
    ["p","M144 72 L157 77 L144 81 Z","#4A3A2E",1],
    ["c",[137,72,3.6],"#F1E8D8",0],["c",[137,72,2.4],"#111111",0]]},
  {id:"kingfisher", name:"Kingfisher", grip:"Half crimp", size:.85, hz:21, amp:.95, ink:"#10202E", shoulder:[104,80],
   wing:{L:58, W:19, prim:7, sec:5, fingered:false, covert:["#3BC2EE","#1A6FAE"], flight:["#1E7FC2","#0C3D63"], edge:"#B8EEFF", shaft:"#9BE3F8", mark:"spots", markCol:"#D4F6FF"},
   parts:[
    ["p","M72 88 L52 84 L54 96 Z","#1A6FAE",1],
    ["e",[98,90,30,18],G(0,72,0,108,"#38B4E8","#14609A"),1,1],
    ["p","M72 94 Q98 116 124 94 Q100 104 72 94 Z","#E8792B",0],
    ["l","M76 86 Q98 80 120 84","#8EE6FF",3],
    ["c",[126,76,17],G(0,59,0,93,"#38B4E8","#14609A"),1],
    ["e",[129,83,9,4.5],"#EE8A3A",0],
    ["c",[119,89,4],"#FFFFFF",0],
    ["l","M116 66 L120 64 M124 62 L128 61 M132 63 L136 64","#9BE3F8",1.8],
    ["p","M138 71 L180 80 L138 85 Z","#1D1D1D",1],
    ["c",[131,72,2.8],"#111111",0],["c",[131.8,71.2,.9],"#FFFFFF",0]]},
  {id:"crow", name:"Crow", grip:"Open hand", size:1.05, hz:10, amp:.9, ink:"#08090C", shoulder:[106,82],
   wing:{L:84, W:24, prim:6, sec:8, fingered:true, covert:["#3A3F55","#16171D"], flight:["#262833","#0B0C10"], edge:"#7C8AB8", shaft:"#5C6A8C", mark:"sheen", markCol:"#6A5AA8"},
   parts:[
    ["p","M62 90 L22 80 Q16 94 22 106 L62 96 Z","#1C1D24",1],
    ["l","M30 86 L58 92 M28 96 L58 95 M30 104 L58 98","#3A3F52",1.4],
    ["e",[98,92,40,18],G(0,74,0,110,"#2C3040","#121318"),1,1],
    ["c",[136,80,15],G(0,65,0,95,"#2C3040","#121318"),1],
    ["p","M146 75 L169 82 L146 89 Z","#2B2C33",1],
    ["c",[140,77,2.8],"#4A4F5E",0],["c",[140.8,76.2,1],"#FFFFFF",0]]},
  {id:"hawk", name:"Hawk", grip:"Half crimp", size:1.25, hz:7, amp:.8, ink:"#24170D", shoulder:[106,84],
   wing:{L:94, W:30, prim:6, sec:9, fingered:true, covert:["#8A5E3A","#4E3220"], flight:["#7A5232","#2E1E12"], edge:"#D2AA7C", shaft:"#C49A6C", mark:"barred", markCol:"#2E1E12"},
   parts:[
    ["p","M58 92 L20 86 Q12 96 20 106 L58 100 Z",G(20,0,58,0,"#9C3F22","#C9603A"),1],
    ["l","M27 88 Q21 96 27 104","#2A170C",2.6],
    ["e",[96,94,42,17],"#6E4A2E",1,1],
    ["p","M64 98 Q100 118 134 98 Q100 109 64 98 Z","#F1E6D0",0],
    ["l","M86 103 L88 107 M96 105 L98 109 M106 105 L108 109 M116 103 L118 107","#7A5232",2],
    ["c",[136,84,14],"#5E3E26",1],
    ["p","M134 90 Q143 98 150 90 Z","#F1E6D0",0],
    ["p","M145 79 Q161 79 158 93 L152 88 L145 90 Z","#3A3A3A",1],
    ["p","M143 78 L148 78 L148 84 L143 84 Z","#E2B53A",0],
    ["c",[140,81,3.8],"#E2B53A",0],["c",[140,81,2.3],"#2B1A0E",0],
    ["l","M133 78 L146 78","#3A2616",2.2]]},
  {id:"eagle", name:"Eagle", grip:"Half crimp", size:1.5, hz:5.2, amp:.75, ink:"#140E09", shoulder:[106,88],
   wing:{L:108, W:34, prim:7, sec:10, fingered:true, covert:["#5A4330","#22180F"], flight:["#3B2A1E","#100B07"], edge:"#9C7E62", shaft:"#6E5440", mark:"pale", markCol:"#7A604A"},
   parts:[
    ["p","M54 94 L16 88 L12 100 L16 110 L54 102 Z","#F5F2EA",1],
    ["l","M22 94 L50 97 M20 100 L50 99 M22 106 L50 101","#CFC6B2",1.3],
    ["e",[94,96,44,17],G(0,79,0,113,"#4B3626","#2A1D14"),1,1],
    ["l","M100 110 L104 121 M109 110 L113 121","#F0C12E",3.5],
    ["p","M120 88 Q128 102 146 99 L152 90 Z","#F5F2EA",1],
    ["c",[138,86,15],"#F5F2EA",1],
    ["p","M148 80 Q171 80 166 97 L158 92 L148 94 Z","#F0C12E",1],
    ["l","M134 77 L149 80","#6E6555",2.6],
    ["c",[142,83,3.2],"#F0C12E",0],["c",[142,83,2],"#2B1A0E",0]]}
];

/* ---------- bird drawing (field-guide style, layered feather wings) ---------- */
function paint(c, f){ if(typeof f === "string") return f; const g = c.createLinearGradient(...f.lg); f.st.forEach(s => g.addColorStop(s[0], s[1])); return g; }
function drawPart(c, p, ink, halo){
  const [t, g, fill, stroke, glow] = p;
  if(t === "l"){ if(!p._p) p._p = new Path2D(g); c.strokeStyle = fill; c.lineWidth = stroke; c.stroke(p._p); return; }
  if(!p._p){ p._p = new Path2D(); if(t === "p") p._p.addPath(new Path2D(g)); else if(t === "e") p._p.ellipse(g[0],g[1],g[2],g[3],0,0,Math.PI*2); else p._p.arc(g[0],g[1],g[2],0,Math.PI*2); }
  if(glow && halo){ c.save(); c.shadowColor = halo; c.shadowBlur = 10; c.fillStyle = paint(c, fill); c.fill(p._p); c.restore(); }
  c.fillStyle = paint(c, fill); c.fill(p._p);
  if(stroke){ c.strokeStyle = ink; c.lineWidth = 1.4; c.stroke(p._p); }
}
function feather(c, bx, by, a, len, wd, w, ink, finger, barred){
  const ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux, h = wd/2, th = finger ? h*0.42 : h*0.85;
  const tx = bx+ux*len, ty = by+uy*len, kx = bx+ux*len*0.84, ky = by+uy*len*0.84;
  c.beginPath();
  c.moveTo(bx+vx*h*0.5, by+vy*h*0.5);
  c.quadraticCurveTo(bx+ux*len*0.45+vx*h, by+uy*len*0.45+vy*h, kx+vx*th, ky+vy*th);
  c.quadraticCurveTo(tx+ux*th*0.6, ty+uy*th*0.6, kx-vx*th, ky-vy*th);
  c.quadraticCurveTo(bx+ux*len*0.45-vx*h, by+uy*len*0.45-vy*h, bx-vx*h*0.5, by-vy*h*0.5);
  c.closePath();
  const g = c.createLinearGradient(bx, by, tx, ty); g.addColorStop(0, w.flight[0]); g.addColorStop(1, w.flight[1]);
  c.fillStyle = g; c.fill(); c.strokeStyle = ink; c.lineWidth = 1; c.stroke();
  c.strokeStyle = w.shaft; c.globalAlpha = 0.55; c.lineWidth = 0.9;
  c.beginPath(); c.moveTo(bx, by); c.lineTo(bx+ux*len*0.82, by+uy*len*0.82); c.stroke(); c.globalAlpha = 1;
  if(barred){ c.strokeStyle = w.markCol; c.lineWidth = 2;
    [0.42, 0.62, 0.8].forEach(k => { const mx = bx+ux*len*k, my = by+uy*len*k, hh = (k > .75 ? th : h)*0.8;
      c.beginPath(); c.moveTo(mx+vx*hh, my+vy*hh); c.lineTo(mx-vx*hh, my-vy*hh); c.stroke(); }); }
}
function drawWing(c, sp, sy, far){
  const w = sp.wing, L = w.L, Wd = w.W, ink = sp.ink, D = Math.PI/180;
  const lerp = (p, q, t) => [p[0]+(q[0]-p[0])*t, p[1]+(q[1]-p[1])*t];
  c.save();
  c.translate(sp.shoulder[0] + (far ? -16 : 0), sp.shoulder[1] + (far ? -4 : 0));
  c.scale(far ? 0.92 : 1, sy);
  if(far) c.filter = "brightness(0.55)";
  const wrist = [-0.11*L, -0.42*L], hand = [-0.15*L, -0.66*L], root = [0, -0.04*L];
  for(let j = w.sec-1; j >= 0; j--){ const t = j/(w.sec-1), b = lerp(wrist, root, t);
    feather(c, b[0], b[1], (-150 - 26*t)*D, L*(0.37 - 0.05*t), Wd*0.46, w, ink, false, false); }
  for(let i = 0; i < w.prim; i++){ const t = i/(w.prim-1), b = lerp(hand, wrist, t*0.88);
    feather(c, b[0], b[1], (-90 - 74*t)*D, L*(0.56 - 0.2*t), Wd*(0.3 + 0.1*t), w, ink, w.fingered && t < 0.7, w.mark === "barred"); }
  // coverts
  const cp = new Path2D();
  cp.moveTo(5, 5); cp.quadraticCurveTo(0.07*L, -0.24*L, wrist[0], wrist[1]);
  cp.quadraticCurveTo(hand[0]+0.03*L, hand[1]+0.08*L, hand[0], hand[1]);
  cp.quadraticCurveTo(-0.31*L, -0.5*L, -0.34*L, -0.3*L);
  cp.quadraticCurveTo(-0.3*L, -0.08*L, -0.17*L, 6); cp.closePath();
  const cg = c.createLinearGradient(0, 0, -0.22*L, -0.62*L); cg.addColorStop(0, w.covert[0]); cg.addColorStop(1, w.covert[1]);
  c.fillStyle = cg; c.fill(cp); c.strokeStyle = ink; c.lineWidth = 1.2; c.stroke(cp);
  if(w.mark === "sheen"){ const sg = c.createLinearGradient(-0.3*L, -0.1*L, 0, -0.5*L); sg.addColorStop(0, "rgba(0,0,0,0)"); sg.addColorStop(0.6, w.markCol); sg.addColorStop(1, "rgba(0,0,0,0)"); c.globalAlpha = 0.45; c.fillStyle = sg; c.fill(cp); c.globalAlpha = 1; }
  // covert feather scallops
  c.strokeStyle = w.edge; c.globalAlpha = 0.55; c.lineWidth = 1;
  for(let r = 0; r < 2; r++) for(let k = 0; k < 5; k++){ const t = k/4, px = -0.3*L + 0.24*L*t + r*0.06*L, py = -0.3*L + 0.3*L*t - r*0.05*L;
    c.beginPath(); c.arc(px, py, 0.035*L, 0.2*Math.PI, 1.1*Math.PI); c.stroke(); }
  c.globalAlpha = 1;
  if(w.mark === "bars"){ c.strokeStyle = w.markCol; c.lineWidth = 2.6;
    [[-0.26, -0.06, -0.06, -0.36], [-0.32, -0.2, -0.12, -0.5]].forEach(q => { c.beginPath(); c.moveTo(q[0]*L, q[1]*L); c.quadraticCurveTo((q[0]+q[2])/2*L - 0.04*L, (q[1]+q[3])/2*L, q[2]*L, q[3]*L); c.stroke(); }); }
  if(w.mark === "spots"){ c.fillStyle = w.markCol; [[-.2,-.12],[-.14,-.24],[-.24,-.3],[-.1,-.4],[-.18,-.44],[-.26,-.18]].forEach(q => { c.beginPath(); c.arc(q[0]*L, q[1]*L, 1.6, 0, 7); c.fill(); }); }
  if(w.mark === "pale"){ c.strokeStyle = w.markCol; c.lineWidth = 1.4; c.globalAlpha = .8;
    for(let k = 0; k < 6; k++){ const t = k/5; c.beginPath(); c.moveTo(-0.32*L + 0.2*L*t, -0.28*L + 0.26*L*t); c.lineTo(-0.38*L + 0.2*L*t, -0.24*L + 0.26*L*t); c.stroke(); } c.globalAlpha = 1; }
  // leading-edge highlight
  c.strokeStyle = w.edge; c.lineWidth = 2.2; c.globalAlpha = .85;
  c.beginPath(); c.moveTo(4, 2); c.quadraticCurveTo(0.06*L, -0.24*L, wrist[0], wrist[1]); c.quadraticCurveTo(hand[0]+0.03*L, hand[1]+0.08*L, hand[0], hand[1]); c.stroke();
  c.globalAlpha = 1;
  c.restore();
}
// sy: wing height from 1 (fully raised) through 0 (edge-on) to negative (below the body)
function drawBird(c, sp, x, y, s, sy, tilt, halo){
  c.save(); c.translate(x, y); c.rotate(tilt); c.scale(s, s); c.translate(-100, -90);
  c.lineJoin = "round"; c.lineCap = "round";
  drawWing(c, sp, sy, true);
  sp.parts.forEach(p => drawPart(c, p, sp.ink, halo));
  drawWing(c, sp, sy, false);
  c.restore();
}
const flapSY = (sp, phase) => 0.14 + 0.86*sp.amp*Math.cos(phase + 0.45*Math.sin(phase));

export { BIRDS, drawBird, flapSY };
