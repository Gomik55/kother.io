"use strict";
const http = require("http");
const WebSocket = require("ws");

/* ============================================================
   CONFIG
============================================================ */
const PORT = process.env.PORT || 8081;
const WORLD_RADIUS = 3000;
const ORB_COUNT = 320;
const BOT_COUNT = 6;
const TICK_MS = 40; // 25 ticks/sec

const BASE_SPEED = 3.6;          // world units / tick
const BOOST_MULTIPLIER = 1.9;
const MAX_TURN_RATE = 0.09;      // radians / tick - limits how sharply a snake can turn
const SEGMENT_SPACING_TICKS = 3; // how many head-history points are "behind" each segment
const BASE_SEGMENTS = 8;
const MAX_SEGMENTS = 260;

const START_MASS = 15;
const MASS_PER_SEGMENT = 4;
const ORB_MASS_MIN = 2, ORB_MASS_MAX = 5;

const BOOST_MIN_MASS = 25;   // can't boost below this
const BOOST_DRAIN_PER_TICK = 0.11;
const BOOST_ORB_DROP_EVERY = 5; // ticks

const MAX_CHAT_LEN = 140;
const MAX_DEATH_ORBS = 40;

const ALLOWED_SKINS = [
  "crimson-cape","azure-visor",   // superhero
  "tawny-fox","copper-viper",     // animal
  "chrome-bolt","rivet-drone",    // mech
  "ember-core","frost-shard"      // elemental
];

const COLORS = {
  "crimson-cape": "#e8482c", "azure-visor": "#2b6fe0",
  "tawny-fox": "#ff9f1c", "copper-viper": "#3fae5c",
  "chrome-bolt": "#8a8f99", "rivet-drone": "#5b6b7a",
  "ember-core": "#ff6e40", "frost-shard": "#3ddcff"
};

const BOT_NAMES = ["Wriggler","Noodle","Zippy","Slinky","Cobra","Viper",
  "Squirmy","Dash","Coily","Twister","Ribbon","Loopy"];

function rand(a,b){ return Math.random()*(b-a)+a; }
function dist(a,b){ return Math.hypot(a.x-b.x, a.y-b.y); }
function clamp(v,lo,hi){ return Math.max(lo, Math.min(hi, v)); }
function angDiff(a,b){ let d=(b-a+Math.PI*3)%(Math.PI*2)-Math.PI; return d; }
function headRadiusFromMass(m){ return 9 + Math.sqrt(m)*1.4; }
function segmentsFromMass(m){ return clamp(BASE_SEGMENTS + Math.floor(m/MASS_PER_SEGMENT), BASE_SEGMENTS, MAX_SEGMENTS); }

/* ============================================================
   STATE
============================================================ */
let orbs = new Map();
let snakes = new Map();
let orbIdCounter = 1, snakeIdCounter = 1;
let pendingOrbAdd = [], pendingOrbRemove = [];

function randomPointInWorld(marginFactor) {
  const r = WORLD_RADIUS * (marginFactor || 0.92) * Math.sqrt(Math.random());
  const a = rand(0, Math.PI*2);
  return { x: Math.cos(a)*r, y: Math.sin(a)*r };
}

function spawnOrb(pos) {
  const p = pos || randomPointInWorld();
  const o = { id: orbIdCounter++, x: p.x, y: p.y, mass: rand(ORB_MASS_MIN, ORB_MASS_MAX), color: null };
  o.r = 3 + o.mass*0.6;
  o.color = ["#FFD23C","#FF6E40","#3CFFB0","#00C2FF","#B84DFF","#FF4081"][Math.floor(Math.random()*6)];
  orbs.set(o.id, o);
  pendingOrbAdd.push(o);
  return o;
}
function removeOrb(id) {
  if (orbs.delete(id)) pendingOrbRemove.push(id);
}

function createSnake(name, skin, isBot) {
  const id = "s" + (snakeIdCounter++);
  const spawn = randomPointInWorld(0.6);
  const heading = rand(0, Math.PI*2);
  const sk = ALLOWED_SKINS.includes(skin) ? skin : ALLOWED_SKINS[Math.floor(Math.random()*ALLOWED_SKINS.length)];
  const snake = {
    id, name: (name || "Snake").slice(0,15), isBot: !!isBot,
    skin: sk, color: COLORS[sk],
    x: spawn.x, y: spawn.y, heading,
    mass: START_MASS,
    boosting: false,
    aim: { x: spawn.x + Math.cos(heading)*100, y: spawn.y + Math.sin(heading)*100 },
    path: [{x: spawn.x, y: spawn.y}],
    alive: true,
    ws: null,
    boostTickCounter: 0,
    botTimer: 0
  };
  snakes.set(id, snake);
  return snake;
}

function initWorld() {
  for (let i=0;i<ORB_COUNT;i++) spawnOrb();
  for (let i=0;i<BOT_COUNT;i++) {
    createSnake(BOT_NAMES[Math.floor(Math.random()*BOT_NAMES.length)] + Math.floor(Math.random()*99), null, true);
  }
}

function respawnBotLater() {
  setTimeout(() => {
    createSnake(BOT_NAMES[Math.floor(Math.random()*BOT_NAMES.length)] + Math.floor(Math.random()*99), null, true);
  }, rand(2000,5000));
}

function currentSegments(snake) {
  const desiredCount = segmentsFromMass(snake.mass);
  // never fabricate segments beyond how much real path history exists yet -
  // otherwise a young snake's "tail" segments collapse onto its own head
  // and immediately trigger a false self-collision.
  const maxAvailable = Math.floor((snake.path.length - 1) / SEGMENT_SPACING_TICKS) + 1;
  const count = Math.min(desiredCount, maxAvailable);
  const segs = [];
  for (let i=0;i<count;i++) {
    const idx = Math.min(i*SEGMENT_SPACING_TICKS, snake.path.length-1);
    segs.push(snake.path[idx]);
  }
  return segs;
}

function scatterDeathOrbs(snake) {
  const segs = currentSegments(snake);
  const step = Math.max(1, Math.floor(segs.length / MAX_DEATH_ORBS));
  for (let i=0; i<segs.length; i+=step) {
    const s = segs[i];
    spawnOrb({ x: s.x + rand(-8,8), y: s.y + rand(-8,8) });
  }
}

/* ============================================================
   BOT AI (simple: wander, mild orb-seek, avoid boundary)
============================================================ */
function updateBotAim(snake, dt) {
  snake.botTimer -= dt;
  const distFromCenter = Math.hypot(snake.x, snake.y);

  if (distFromCenter > WORLD_RADIUS*0.85) {
    // steer back toward center
    snake.aim = { x: 0, y: 0 };
    return;
  }

  if (snake.botTimer <= 0) {
    snake.botTimer = rand(600, 1400);
    // occasionally seek a nearby orb
    let nearest = null, nd = Infinity;
    for (const o of orbs.values()) {
      const d = dist(snake, o);
      if (d < 400 && d < nd) { nd = d; nearest = o; }
    }
    if (nearest) {
      snake.aim = { x: nearest.x, y: nearest.y };
    } else {
      const p = randomPointInWorld(0.8);
      snake.aim = p;
    }
  }
}

/* ============================================================
   PHYSICS TICK
============================================================ */
function tick(dt) {
  for (const snake of snakes.values()) {
    if (!snake.alive) continue;
    if (snake.isBot) updateBotAim(snake, dt);

    const desiredHeading = Math.atan2(snake.aim.y - snake.y, snake.aim.x - snake.x);
    const delta = clamp(angDiff(snake.heading, desiredHeading), -MAX_TURN_RATE, MAX_TURN_RATE);
    snake.heading += delta;

    const canBoost = snake.boosting && snake.mass > BOOST_MIN_MASS;
    const speed = BASE_SPEED * (canBoost ? BOOST_MULTIPLIER : 1);

    snake.x += Math.cos(snake.heading) * speed;
    snake.y += Math.sin(snake.heading) * speed;

    snake.path.unshift({ x: snake.x, y: snake.y });
    const requiredLen = segmentsFromMass(snake.mass) * SEGMENT_SPACING_TICKS + 2;
    if (snake.path.length > requiredLen) snake.path.length = requiredLen;

    if (canBoost) {
      snake.mass = Math.max(BOOST_MIN_MASS*0.6, snake.mass - BOOST_DRAIN_PER_TICK);
      snake.boostTickCounter++;
      if (snake.boostTickCounter >= BOOST_ORB_DROP_EVERY) {
        snake.boostTickCounter = 0;
        const tail = snake.path[snake.path.length-1] || snake;
        spawnOrb({ x: tail.x + rand(-4,4), y: tail.y + rand(-4,4) });
      }
    }
  }

  // orb pickup
  for (const snake of snakes.values()) {
    if (!snake.alive) continue;
    const headR = headRadiusFromMass(snake.mass);
    for (const o of orbs.values()) {
      if (dist(snake, o) < headR + o.r) {
        snake.mass += o.mass;
        removeOrb(o.id);
      }
    }
  }
  while (orbs.size < ORB_COUNT) spawnOrb();

  // boundary death
  for (const snake of snakes.values()) {
    if (!snake.alive) continue;
    if (Math.hypot(snake.x, snake.y) > WORLD_RADIUS) {
      killSnake(snake);
    }
  }

  // snake vs snake collision (head vs any segment, including own body beyond the neck)
  const allSnakeSegments = [];
  for (const s of snakes.values()) {
    if (!s.alive) continue;
    allSnakeSegments.push({ snake: s, segs: currentSegments(s) });
  }
  for (const { snake, segs } of allSnakeSegments) {
    if (!snake.alive) continue;
    const headR = headRadiusFromMass(snake.mass);
    outer:
    for (const other of allSnakeSegments) {
      const isSelf = other.snake.id === snake.id;
      const startIdx = isSelf ? 8 : 0; // skip near-neck segments to avoid false self-collision
      for (let i=startIdx; i<other.segs.length; i++) {
        const seg = other.segs[i];
        const segR = headRadiusFromMass(other.snake.mass) * 0.5;
        if (dist(snake, seg) < headR*0.55 + segR) {
          killSnake(snake);
          break outer;
        }
      }
    }
  }
}

function killSnake(snake) {
  if (!snake.alive) return;
  snake.alive = false;
  scatterDeathOrbs(snake);
  if (snake.ws) {
    try { snake.ws.send(JSON.stringify({ t:"death", finalMass: Math.floor(snake.mass), finalLength: segmentsFromMass(snake.mass) })); } catch(e){}
  }
  if (snake.isBot) {
    snakes.delete(snake.id);
    respawnBotLater();
  } else {
    snakes.delete(snake.id);
  }
}

/* ============================================================
   NETWORKING
============================================================ */
function broadcast() {
  const stateSnakes = [];
  for (const s of snakes.values()) {
    if (!s.alive) continue;
    stateSnakes.push({
      id: s.id, name: s.name, color: s.color, skin: s.skin,
      mass: Math.round(s.mass), boosting: s.boosting,
      headR: Math.round(headRadiusFromMass(s.mass)*10)/10,
      heading: Math.round(s.heading*100)/100,
      segs: currentSegments(s).map(p => [Math.round(p.x), Math.round(p.y)])
    });
  }
  const payload = {
    t: "state",
    snakes: stateSnakes,
    orbAdd: pendingOrbAdd.map(o => [o.id, Math.round(o.x), Math.round(o.y), Math.round(o.r*10)/10, o.color]),
    orbRemove: pendingOrbRemove
  };
  pendingOrbAdd = []; pendingOrbRemove = [];
  const msg = JSON.stringify(payload);
  for (const s of snakes.values()) {
    if (s.ws && s.ws.readyState === 1) {
      try { s.ws.send(msg); } catch(e) {}
    }
  }
}

function broadcastChat(fromName, text) {
  const clean = String(text).slice(0, MAX_CHAT_LEN).replace(/[\r\n\t]/g, " ").trim();
  if (!clean) return;
  const msg = JSON.stringify({ t:"chat", name: fromName, msg: clean });
  for (const s of snakes.values()) {
    if (s.ws && s.ws.readyState === 1) { try { s.ws.send(msg); } catch(e){} }
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("PRM GAMES - Slither server running. Snakes: " + snakes.size);
});

const wss = new WebSocket.Server({ server });

wss.on("connection", (ws) => {
  let snake = null;

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch(e) { return; }

    if (msg.t === "join") {
      snake = createSnake(msg.name, msg.skin, false);
      snake.ws = ws;
      ws.send(JSON.stringify({
        t:"welcome", id: snake.id, worldRadius: WORLD_RADIUS, color: snake.color, skin: snake.skin
      }));
      ws.send(JSON.stringify({
        t:"orbInit",
        orbs: Array.from(orbs.values()).map(o => [o.id, Math.round(o.x), Math.round(o.y), Math.round(o.r*10)/10, o.color])
      }));
    } else if (msg.t === "input") {
      if (snake && snake.alive && typeof msg.x === "number" && typeof msg.y === "number") {
        snake.aim = { x: msg.x, y: msg.y };
      }
    } else if (msg.t === "boost") {
      if (snake && snake.alive) snake.boosting = !!msg.on;
    } else if (msg.t === "skin") {
      if (snake && ALLOWED_SKINS.includes(msg.skin)) {
        snake.skin = msg.skin;
        snake.color = COLORS[msg.skin];
      }
    } else if (msg.t === "chat") {
      if (snake && typeof msg.msg === "string") broadcastChat(snake.name, msg.msg);
    }
  });

  ws.on("close", () => {
    if (snake) snakes.delete(snake.id);
  });
});

initWorld();
setInterval(() => tick(TICK_MS), TICK_MS);
setInterval(broadcast, TICK_MS);

server.listen(PORT, () => {
  console.log("Slither server listening on port " + PORT);
});
