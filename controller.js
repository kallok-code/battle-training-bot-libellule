// Libellule ECO controller - battle.training Armor, Season 3 "Combined Arms" (s3.x)
// Original controller for the promotedby.ai battle.training BOT BOUNTY (draft: 2 MBT + 1 APC = 11/12 pts).
// Builds a BFS distance field per objective in hello() (passable = rules.terrainSpeed[class] > 0, so
// buildings class 8 are handled), assigns units to objectives by weight/distance, holds inside the
// radius (APC x2 capture), takes cover-free shots only when aimed and with a clear friendly lane,
// leads moving targets by shell flight time, and dodges incoming artillery.
//
// Budget-aware: one Int16Array BFS per objective in hello(), O(8) per unit per tick in tick().

const FP = 65536;
const FULL = 4096;
const DRAFT = ["mbt", "mbt", "apc"];

let rules, map, side, W, H, pass, fields = [], tickN = 0;
let assign = {};        // unit id -> objective index
let assignAt = -9999;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[ty * W + tx] === 1;
}
function passableAt(x, y) {
  return passableTile(Math.floor(x / FP), Math.floor(y / FP));
}

// BFS distance field (4-connected + safe diagonals: both orthogonal tiles must be open, corner rule)
function bfsField(sx, sy) {
  const d = new Int16Array(W * H);
  d.fill(30000);
  let bx = -1, by = -1;
  // nearest passable tile to the objective centre
  for (let r = 0; r < 8 && bx < 0; r++) {
    for (let dy = -r; dy <= r && bx < 0; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const tx = sx + dx, ty = sy + dy;
        if (passableTile(tx, ty)) { bx = tx; by = ty; break; }
      }
    }
  }
  if (bx < 0) return d;
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const si = by * W + bx;
  d[si] = 0; q[qt++] = si;
  while (qh < qt) {
    const i = q[qh++];
    const x = i % W, y = (i / W) | 0, nd = d[i] + 1;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= W) continue;
        const ni = ny * W + nx;
        if (!pass[ni] || d[ni] <= nd) continue;
        if (dx !== 0 && dy !== 0 && (!pass[y * W + nx] || !pass[ny * W + x])) continue;
        d[ni] = nd; q[qt++] = ni;
      }
    }
  }
  return d;
}

function fieldDist(j, x, y) {
  const f = fields[j];
  if (!f) return 1000;
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return 1000;
  const v = f[ty * W + tx];
  return v >= 30000 ? 1000 : v;
}

// next tile centre along the decreasing field gradient, or null when already at the objective tile
function stepGoal(j, x, y) {
  const f = fields[j];
  if (!f) return null;
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let bd = 30000, bx = -1, by = -1;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = tx + dx, ny = ty + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
      const v = f[ny * W + nx];
      if (v < bd) { bd = v; bx = nx; by = ny; }
    }
  }
  if (bx < 0 || bd >= 30000) return null;
  // if our own tile is closer than every neighbour we are on the goal tile
  const own = f[ty * W + tx];
  if (own <= bd) return [(tx + 0.5) * FP, (ty + 0.5) * FP];
  return [(bx + 0.5) * FP, (by + 0.5) * FP];
}

function effWeight(oo, tick) {
  // the heavy centre does not score before centreOpensAt (500): do not park there early
  if (oo.weight >= 3 && tick < 460) return oo.weight * 0.08;
  return oo.weight;
}

function reassign(o) {
  assignAt = o.tick;
  assign = {};
  const alive = [];
  for (const u of o.units) if (u.alive) alive.push(u);
  const order = alive.slice().sort((a, b) => (a.kind === "apc" ? 0 : a.kind === "mbt" ? 1 : 2) - (b.kind === "apc" ? 0 : b.kind === "mbt" ? 1 : 2));
  const count = o.objectives.map(() => 0);
  for (const u of order) {
    let bj = 0, bs = -1;
    for (let j = 0; j < o.objectives.length; j++) {
      const oo = o.objectives[j];
      const dT = fieldDist(j, u.x, u.y) + 1;
      let s = effWeight(oo, o.tick) * (u.kind === "apc" ? 1.6 : 1) / (1 + dT / 14);
      if (oo.owner === side && oo.state === "held") s *= 0.25;
      const cap = oo.weight >= 3 ? 2 : 1;
      if (count[j] >= cap) s *= 0.15;
      if (s > bs) { bs = s; bj = j; }
    }
    assign[u.id] = bj;
    count[bj]++;
  }
}

function friendlyBlocked(u, px, py, o) {
  const ang = angleTo(u.x, u.y, px, py);
  const dT = dist(u.x, u.y, px, py);
  for (const f of o.units) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const dd = dist(u.x, u.y, f.x, f.y);
    if (dd > dT + FP) continue;
    const a = angleTo(u.x, u.y, f.x, f.y);
    if (Math.abs(angDiff(ang, a)) < 80) return true;
  }
  return false;
}

function pickTarget(u, o, spec) {
  const g = spec.gun;
  if (!g || g.mode === "none") return null;
  let tgt = null, ts = -1e9, td = 0;
  for (const c of o.contacts) {
    if (!g.antiAir && (c.kind === "drone" || c.kind === "air")) continue;
    const d = dist(u.x, u.y, c.x, c.y);
    if (d > g.maxRange * 1.02) continue;
    if (g.minRange && d < g.minRange) continue;
    const prio = c.kind === "artillery" ? 5 : c.kind === "missile" ? 5 : c.kind === "mbt" ? 4 :
      c.kind === "apc" ? 3 : c.kind === "engineer" ? 2.5 : c.kind === "scout" ? 2 : 1.2;
    const weak = 1 - (c.hpFrac || 32768) / 65536;
    const s = prio * 2 + weak * 3 - (d / g.maxRange) * 2.2;
    if (s > ts) { ts = s; tgt = c; td = d; }
  }
  return tgt ? { c: tgt, d: td } : null;
}

function steerTo(u, spec, ord, gx, gy) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offs = [0, 341, -341, 683, -683, 1024, -1024, 1400, -1400];
  let found = false;
  for (const off of offs) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passableAt(u.x + Math.cos(rad) * FP * 1.7, u.y + Math.sin(rad) * FP * 1.7)) { want = a; found = true; break; }
  }
  if (!found) want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  ord.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  return d;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height; tickN = 0;
    assign = {}; assignAt = -9999;
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    fields = (h.objectives || []).map(o => bfsField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
  },

  tick(o) {
    tickN = o.tick;
    if (o.tick - assignAt >= 20) reassign(o);
    const orders = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const ord = { id: u.id };
      const goalW = pickTarget(u, o, spec);
      const T = spec.turnRate || 50;

      // ---- movement ----
      let gx = null, gy = null, brake = 0;
      const j = assign[u.id];
      let holding = false;
      if (j !== undefined && o.objectives[j]) {
        const oo = o.objectives[j];
        const dO = dist(u.x, u.y, oo.x, oo.y);
        if (dO <= oo.radius * 0.82) holding = true;
        else {
          const g = stepGoal(j, u.x, u.y);
          if (g) {
            gx = g[0]; gy = g[1];
            const tiles = dO / FP;
            if (tiles < 9) brake = clamp(Math.round((tiles / 9) * FP), Math.round(FP * 0.35), FP);
          }
        }
      }
      // MBT stops to shoot (zero move dispersion)
      if (u.kind === "mbt" && goalW && goalW.d <= spec.gun.maxRange * 0.98) { gx = null; gy = null; }
      // artillery dodge
      if (o.incoming && o.incoming.length) {
        for (const inc of o.incoming) {
          if (inc.ticks <= 45 && dist(u.x, u.y, inc.x, inc.y) < FP * 4.2) {
            const dx = u.x - inc.x, dy = u.y - inc.y;
            const dd = Math.max(1, Math.hypot(dx, dy));
            gx = u.x + Math.round((dx / dd) * FP * 4); gy = u.y + Math.round((dy / dd) * FP * 4);
            holding = false;
            brake = 0;
            break;
          }
        }
      }
      if (o.canMove) {
        if (gx !== null) {
          const d = steerTo(u, spec, ord, gx, gy);
          let thr = brake || FP;
          if (Math.abs(d) > 700) thr = Math.min(thr, Math.round(FP * 0.35));
          ord.throttle = thr;
          if (u.blocked) { ord.throttle = -Math.round(FP * 0.6); ord.steer = ((tickN >> 3) & 1) ? FP : -FP; }
        } else {
          ord.throttle = 0;
          // scouts have a hull-riding gun: turn the hull to face the target
          if (u.kind === "scout" && goalW) {
            const want = angleTo(u.x, u.y, goalW.c.x, goalW.c.y);
            ord.steer = clamp(Math.round((angDiff(u.heading, want) / T) * FP), -FP, FP);
          }
          if (holding && u.blocked) { ord.throttle = -Math.round(FP * 0.4); }
        }
      }

      // ---- gunnery ----
      if (goalW) {
        const g = spec.gun;
        const c = goalW.c;
        const d = goalW.d;
        let px = c.x, py = c.y;
        if (c.speed) {
          const tt = d / g.shellSpeed;
          const rad = (c.heading / FULL) * 2 * Math.PI;
          px = Math.round(c.x + Math.cos(rad) * c.speed * tt);
          py = Math.round(c.y + Math.sin(rad) * c.speed * tt);
        }
        ord.aimAt = [px, py];
        const inRange = d <= g.maxRange * 0.985 && d >= g.minRange;
        if (inRange && u.reload === 0 && !friendlyBlocked(u, px, py, o)) {
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= g.aimTolerance * 1.6;
          if (aimed) ord.fire = true;
        }
      }
      orders.push(ord);
    }
    return { units: orders };
  },
};
