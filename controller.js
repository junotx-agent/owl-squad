// junotx-agent battle.training controller — "owl-squad"
// Original controller: BFS distance fields from objectives (hello), gradient path
// following around impassable terrain, squad focus fire with target leading,
// halt-to-shoot for dispersion, friendly-fire lane checks, contact memory,
// objective split by weight, artillery dodge, low-hp fall-back to objectives.
const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "scout", "scout"];

let rules, map, side, W, H, fields = [], spawnField = null, objectives0 = [];
let memory = new Map(); let stuck = new Map();
let prevPos = new Map();

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
}
function passable(x, y) { return passTile(Math.floor(x / FP), Math.floor(y / FP)); }

// BFS (Dijkstra-lite with terrain cost) distance field from a point, in tiles.
function makeField(gx, gy) {
  const field = new Float32Array(W * H).fill(1e9);
  const start = Math.floor(gy / FP) * W + Math.floor(gx / FP);
  // seed nearest passable tiles in radius
  const q = [];
  for (let r = 0; r <= 6 && q.length === 0; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const tx = Math.floor(gx / FP) + dx, ty = Math.floor(gy / FP) + dy;
      if (passTile(tx, ty)) { const i = ty * W + tx; if (field[i] > r) { field[i] = r; q.push(i); } }
    }
  let head = 0;
  const cost = t => { const s = (rules.terrainSpeed[t] ?? 0) / FP; return s > 0 ? 1 / s : 1e9; };
  while (head < q.length) {
    const i = q[head++], x = i % W, y = (i / W) | 0, d = field[i];
    const nb = [i - 1, i + 1, i - W, i + W];
    for (let n = 0; n < 4; n++) {
      const j = nb[n], nx = j % W, ny = (j / W) | 0;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H || Math.abs(nx - x) + Math.abs(ny - y) !== 1) continue;
      if (!passTile(nx, ny)) continue;
      const nd = d + cost(map.terrain[j]);
      if (nd < field[j] - 0.001) { field[j] = nd; q.push(j); }
    }
  }
  return field;
}
function fieldAt(field, x, y) {
  const tx = Math.max(0, Math.min(W - 1, Math.floor(x / FP)));
  const ty = Math.max(0, Math.min(H - 1, Math.floor(y / FP)));
  return field[ty * W + tx];
}
// steer along field gradient: sample headings, pick lowest field value ahead
function steerAlong(u, field, goalX, goalY, order, speedFrac) {
  const direct = angleTo(u.x, u.y, goalX, goalY);
  const gd = dist(u.x, u.y, goalX, goalY) / FP;
  let want = direct, bestScore = Infinity;
  const look = gd < 3 ? 1.2 : 2.6;
  for (let k = -16; k <= 16; k++) {
    const a = (direct + k * 128) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * look, py = u.y + Math.sin(rad) * FP * look;
    if (gd > 2 && (!passable(px, py) || !passable(u.x + Math.cos(rad) * FP * 1.3, u.y + Math.sin(rad) * FP * 1.3))) continue;
    const score = fieldAt(field, px, py) + Math.abs(k) * 0.18;
    if (score < bestScore) { bestScore = score; want = a; }
  }
  const d = angDiff(u.heading, want);
  const spec = rules.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * speedFrac * (Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1));
  if (u.blocked) { order.throttle = -Math.round(FP * 0.6); order.steer = FP; }
}
// direct steering to a point (short moves, fleeing, dodging)
function steerTo(u, gx, gy, order, speedFrac) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  const spec = rules.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * speedFrac * (Math.abs(d) > 700 ? 0.25 : 1));
  if (u.blocked) { order.throttle = -Math.round(FP * 0.6); order.steer = -FP; }
}
function laneClear(u, tx, ty, friends) {
  // friendly fire: no friendly hull centre within 1.1 tiles of the shot segment (beyond 2 tiles out)
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (len2 === 0) return true;
  for (const f of friends) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    let t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.97) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.15) return false;
  }
  return true;
}
const KIND_VALUE = { missile: 0.75, artillery: 0.8, mbt: 1.0, apc: 0.9, engineer: 0.9, scout: 0.85, drone: 1.6 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    objectives0 = h.objectives || [];
    fields = objectives0.map(o => makeField(o.x, o.y));
    const sp = map.spawns[side];
    spawnField = makeField(sp[0] * FP + FP / 2, sp[1] * FP + FP / 2);
    memory = new Map(); prevPos = new Map(); stuck = new Map();
  },
  tick(o) {
    const friends = o.units.filter(u => u.alive);
    // contact memory + velocity
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      const p = prevPos.get(c.id);
      const vx = p ? c.x - p.x : 0, vy = p ? c.y - p.y : 0;
      memory.set(c.id, { x: c.x, y: c.y, vx, vy, tick: o.tick, kind: c.kind, hpFrac: c.hpFrac });
      prevPos.set(c.id, { x: c.x, y: c.y });
    }
    // squad focus target: weakest valuable contact most of the squad can reach
    let focus = null, focusScore = Infinity;
    const mbts = friends.filter(u => u.kind === "mbt");
    for (const c of o.contacts) {
      if (c.kind === "drone" && mbts.length) { /* mbts can't hit drones; scouts handle */ }
      let reach = 0;
      for (const u of friends) if (dist(u.x, u.y, c.x, c.y) < rules.units[u.kind].gun.maxRange * 1.25) reach++;
      const s = (c.hpFrac / FP) * (KIND_VALUE[c.kind] ?? 1) - reach * 0.22;
      if (s < focusScore) { focusScore = s; focus = c; }
    }
    // objective assignment: heaviest first; mbts to heaviest, scouts split flanks
    const objs = (o.objectives || []).map((ob, i) => ({ ...ob, i }))
      .sort((a, b) => b.weight - a.weight);
    const centreOpen = o.tick >= 500 || !rules.urban;
    const assign = new Map();
    const scouts = friends.filter(u => u.kind === "scout");
    const others = friends.filter(u => u.kind !== "scout" && u.kind !== "mbt");
    if (objs.length) {
      const main = objs.find(ob => centreOpen || ob.weight < 3) || objs[0];
      for (const u of mbts) assign.set(u.id, main);
      for (const u of others) assign.set(u.id, main);
      const flanks = objs.filter(ob => ob !== main);
      if (main.owner === side && main.state === "held") {
        const next = objs.find(ob => ob !== main && ob.owner !== side);
        if (next) {
          if (mbts[1]) assign.set(mbts[1].id, next);
          const freeScout = scouts[1] || scouts[0];
          if (freeScout && scouts.length > 1) assign.set(freeScout.id, next);
        }
      }
      const mySpawn = map.spawns[side], enSpawn = map.spawns[1 - side];
      const nearFlank = flanks.filter(ob =>
        dist(mySpawn[0]*FP, mySpawn[1]*FP, ob.x, ob.y) <= dist(enSpawn[0]*FP, enSpawn[1]*FP, ob.x, ob.y) + FP*4);
      scouts.forEach((u, idx) => {
        assign.set(u.id, idx === 0 && nearFlank.length ? nearFlank[0] : main);
      });
    }
    const lead = o.score[side] - o.score[1 - side];
    const units = [];
    for (const u of friends) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // own target: focus if reachable, else best own contact
      let target = null, bestD = Infinity;
      for (const c of o.contacts) {
        if (u.kind === "mbt" && c.kind === "drone") continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const s = d / FP + (c.hpFrac / FP) * 14 * (KIND_VALUE[c.kind] ?? 1);
        if (s < bestD) { bestD = s; target = c; }
      }
      if (focus && !(u.kind === "mbt" && focus.kind === "drone") &&
          dist(u.x, u.y, focus.x, focus.y) < spec.gun.maxRange * 1.15) target = focus;
      const td = target ? dist(u.x, u.y, target.x, target.y) / FP : Infinity;
      const range = spec.gun.maxRange / FP;
      const myObj = assign.get(u.id);
      const inObj = myObj && dist(u.x, u.y, myObj.x, myObj.y) < myObj.radius;
      const lowHp = u.hp < u.maxHp * 0.3;

      // --- movement ---
      let moved = false;
      // dodge incoming artillery
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4 && o.canMove) {
          const away = angleTo(inc.x, inc.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          steerTo(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, order, 1);
          moved = true; break;
        }
      }
      if (!moved && o.canMove) {
        if (u.kind === "scout") {
          const threat = o.contacts.find(c => (c.kind === "mbt" || c.kind === "apc") &&
            dist(u.x, u.y, c.x, c.y) < FP * 13);
          if (threat && !inObj) {
            // fall back toward nearest friendly mbt / own objective
            const anchor = mbts[0] || myObj;
            if (anchor) { steerTo(u, anchor.x, anchor.y, order, 1); moved = true; }
          }
          if (!moved && myObj && myObj.state === "contested") { steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 1); moved = true; }
          if (!moved && myObj && !inObj) { steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 1); moved = true; }
          if (!moved && inObj && target && td < 10) {
            // kite inside objective radius
            const a = angleTo(target.x, target.y, u.x, u.y), rad = (a / FULL) * 2 * Math.PI;
            steerTo(u, myObj.x + Math.cos(rad) * myObj.radius * 0.6, myObj.y + Math.sin(rad) * myObj.radius * 0.6, order, 0.7);
            moved = true;
          }
        } else if (u.kind === "artillery") {
          const threat = o.contacts.find(c => dist(u.x, u.y, c.x, c.y) < FP * 16);
          const anchor = mbts[0] || myObj;
          if (threat) {
            const a = angleTo(threat.x, threat.y, u.x, u.y), rad = (a / FULL) * 2 * Math.PI;
            steerTo(u, u.x + Math.cos(rad) * FP * 10, u.y + Math.sin(rad) * FP * 10, order, 1); moved = true;
          } else if (anchor && dist(u.x, u.y, anchor.x, anchor.y) > FP * 22) {
            steerTo(u, anchor.x, anchor.y, order, 1); moved = true;
          } else { order.throttle = 0; order.steer = 0; moved = true; }
        } else if (u.kind === "missile") {
          const anchor = mbts[0] || myObj;
          if (target && td < 18) {
            const a = angleTo(target.x, target.y, u.x, u.y), rad = (a / FULL) * 2 * Math.PI;
            steerTo(u, u.x + Math.cos(rad) * FP * 10, u.y + Math.sin(rad) * FP * 10, order, 1); moved = true;
          } else if (anchor && dist(u.x, u.y, anchor.x, anchor.y) > FP * 20) {
            steerTo(u, anchor.x, anchor.y, order, 1); moved = true;
          } else if (myObj && !inObj && (!target || td > 30)) {
            steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 0.9); moved = true;
          } else { order.throttle = 0; order.steer = 0; moved = true; }
        } else if (u.kind === "drone") {
          const threat = o.contacts.find(c => (c.kind === "scout" || c.kind === "apc") && dist(u.x, u.y, c.x, c.y) < FP * 20);
          const anchor = mbts[0] || myObj;
          if (threat && anchor) { steerTo(u, anchor.x, anchor.y, order, 1); moved = true; }
          else if (myObj) {
            // orbit ahead of main objective toward enemy spawn
            const es = map.spawns[1 - side];
            const gx = myObj.x + (es[0] * FP - myObj.x) * 0.18, gy = myObj.y + (es[1] * FP - myObj.y) * 0.18;
            if (dist(u.x, u.y, gx, gy) > FP * 4) steerTo(u, gx, gy, order, 1);
            moved = true;
          }
        } else {
          // mbt / others
          const engage = target && td <= Math.min(range * 0.98, 25) && (inObj || !myObj || myObj.owner === side || td < 14);
          if (engage && !lowHp) {
            if (td < 11 && target.kind === "mbt") {
              // too close: reverse away slowly, keep turret on target (independent turret)
              const a = angleTo(target.x, target.y, u.x, u.y);
              const d = angDiff(u.heading, a);
              order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
              order.throttle = Math.abs(d) < 512 ? Math.round(FP * 0.55) : 0;
            } else {
              order.throttle = 0; // halt: zero dispersion
              const fa = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
              order.steer = Math.abs(fa) > 200 ? Math.max(-FP, Math.min(FP, Math.round((fa / spec.turnRate) * FP))) : 0;
            }
            moved = true;
          } else if (lowHp && myObj && !inObj && lead > 0) {
            steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 0.9); moved = true;
          } else if (myObj && !inObj) {
            steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 1); moved = true;
          } else if (inObj && target && td > range) {
            // hold objective, face threat; shuffle to radius edge toward target
            const a = angleTo(u.x, u.y, target.x, target.y), rad = (a / FULL) * 2 * Math.PI;
            const gx = myObj.x + Math.cos(rad) * myObj.radius * 0.55;
            const gy = myObj.y + Math.sin(rad) * myObj.radius * 0.55;
            if (dist(u.x, u.y, gx, gy) > FP * 1.5) steerTo(u, gx, gy, order, 0.6);
            moved = true;
          } else if (myObj && myObj.state === "contested") {
            // hidden enemy inside radius: sweep the centre
            const off = (u.id % 3 - 1) * FP * 2;
            steerAlong(u, fields[myObj.i], myObj.x + off, myObj.y - off, order, 0.85); moved = true;
          } else if (myObj && inObj && myObj.owner !== side) {
            steerAlong(u, fields[myObj.i], myObj.x, myObj.y, order, 0.85); moved = true;
          } else if (!target && memory.size && lead <= 0) {
            // hunt freshest memory if not winning on points
            let mem = null;
            for (const m of memory.values()) if (o.tick - m.tick < 400 && (!mem || m.tick > mem.tick)) mem = m;
            if (mem && dist(u.x, u.y, mem.x, mem.y) > FP * range * 0.7) {
              steerTo(u, mem.x, mem.y, order, 0.9); moved = true;
            }
          }
        }
      }
      // stuck recovery: commanded to move but barely displaced over 90 ticks
      if (o.canMove && order.throttle && Math.abs(order.throttle) > FP * 0.4) {
        const st = stuck.get(u.id) || { x: u.x, y: u.y, tick: o.tick, until: 0 };
        if (o.tick < st.until) { order.throttle = -Math.round(FP * 0.7); order.steer = (u.id % 2 ? FP : -FP); }
        else if (o.tick - st.tick >= 90) {
          if (dist(u.x, u.y, st.x, st.y) < FP * 1.2) { st.until = o.tick + 35; order.throttle = -Math.round(FP * 0.7); order.steer = (u.id % 2 ? FP : -FP); }
          st.x = u.x; st.y = u.y; st.tick = o.tick;
        }
        stuck.set(u.id, st);
      }
      if (!moved && o.canMove) { order.throttle = 0; order.steer = 0; }

      // --- weapons ---
      if (u.kind === "artillery" && u.reload === 0 && u.ammo !== 0) {
        let aim = null;
        if (focus && focus.kind !== "drone") {
          const m = memory.get(focus.id);
          const fd = dist(u.x, u.y, focus.x, focus.y) / FP;
          const flight = 40 + fd * 1; // ticks approx 2s+0.05/tile
          aim = [Math.round(focus.x + (m ? m.vx * flight * 0.7 : 0)), Math.round(focus.y + (m ? m.vy * flight * 0.7 : 0))];
          if (fd < 11 || fd > 58) aim = null;
        }
        if (!aim && myObj && myObj.state === "contested") aim = [myObj.x, myObj.y];
        if (!aim) {
          let mem = null;
          for (const m of memory.values()) if (o.tick - m.tick < 300 && m.kind !== "drone" && (!mem || m.tick > mem.tick)) mem = m;
          if (mem) { const fd = dist(u.x, u.y, mem.x, mem.y) / FP; if (fd >= 11 && fd <= 58) aim = [mem.x, mem.y]; }
        }
        if (aim && laneClear(u, aim[0], aim[1], friends)) order.fire = aim;
      } else if (u.kind === "missile") {
        const lt = focus && focus.kind !== "drone" ? focus : target;
        if (lt) {
          order.target = lt.id;
          const ld = dist(u.x, u.y, lt.x, lt.y) / FP;
          if (u.reload === 0 && u.ammo !== 0 && ld >= 7 && ld <= 39 && (u.lockTicks || 0) >= (spec.gun.lockTicks || 40)) order.fire = true;
        }
      } else if (target && spec.gun.mode === "direct") {
        const m = memory.get(target.id);
        const shell = spec.gun.shellSpeed || FP * 2;
        const flight = dist(u.x, u.y, target.x, target.y) / shell;
        const ax = Math.round(target.x + (m ? m.vx * flight * 0.9 : 0));
        const ay = Math.round(target.y + (m ? m.vy * flight * 0.9 : 0));
        order.aimAt = [ax, ay];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= spec.gun.aimTolerance;
        const halted = !order.throttle || Math.abs(order.throttle) < FP * 0.15;
        if (u.reload === 0 && aimed && td <= range * 0.99 && laneClear(u, ax, ay, friends)) {
          // mbt ammo is finite in s3: don't waste long shots at fast scouts while moving
          if (u.kind === "mbt" && target.kind === "scout" && td > 22 && !halted) { /* hold */ }
          else order.fire = true;
        }
      } else if (target && spec.secondary && u.reload2 === 0 && td * FP <= spec.secondary.maxRange) {
        order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
