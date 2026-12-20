// Head-to-head: candidate controller vs the battle.training starter controller (house-starter origin).
// usage: node vs_starter.mjs candidate.js starter.js [--seeds N] [--rules s3|s2]
import { runMatch, rulesFor, RULES_S3, RULES_S2 } from "./arena-sim.mjs";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const files = args.filter(a => !a.startsWith("--"));
let seeds = 8, rulesArg = "s3";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--seeds") seeds = parseInt(args[i + 1], 10);
  if (args[i] === "--rules") rulesArg = args[i + 1];
}
const rules = rulesArg === "s3" ? RULES_S3 : rulesArg === "s2" ? RULES_S2 : rulesFor(rulesArg);
function load(file) {
  const src = readFileSync(file, "utf8");
  const g = {};
  new Function("__g", "const globalThis = __g;\n" + src)(g);
  const c = g.controller;
  if (!c || typeof c.tick !== "function") throw new Error("no controller in " + file);
  return c;
}
const A = files[0], B = files[1];
let w = 0, l = 0, d = 0, games = 0, dz = 0, dt = 0;
const t0 = performance.now();
for (let s = 1; s <= seeds; s++) {
  const seed = (s * 2654435761) >>> 0;
  for (const mySide of [0, 1]) {
    const a = mySide === 0 ? load(A) : load(B);
    const b = mySide === 0 ? load(B) : load(A);
    const r = runMatch(seed, a, b, { rules, names: mySide === 0 ? ["cand", "starter"] : ["starter", "cand"] });
    const win = r.final.winner; // 0 = a, 1 = b, null/undefined = draw
    games++;
    if (win === mySide) w++; else if (win === null || win === undefined) d++; else l++;
  }
}
const wr = games ? (100 * (w + 0.5 * d) / games) : 0;
console.log(`HEAD2HEAD ${A} vs ${B} seeds ${seeds} games ${games}: W ${w} L ${l} D ${d} score ${wr.toFixed(1)}%  (${Math.round((performance.now() - t0) / games)} ms/game)`);
