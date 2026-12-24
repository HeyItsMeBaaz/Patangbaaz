// Patangbaaz Online — Cloud-Ready WebSocket & Static File Server (Render Singapore / LAN)
// Supports two Online modes:
//   1. "festival_fights" — time-bound rooftop duel match with 1st/2nd/3rd podium
//   2. "kite_royale"     — round-based battle royale with last-kite-flying points
// Both modes feature a 30-second post-match Replay lobby with random next map,
// live kite switching, and host parameter tweaking.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const INDEX_FILE = path.join(__dirname, 'index.html');
const WORLD_W = 2400;
const WORLD_H = 1000;
const VALID_MAPS = ['jaipur', 'jibhi', 'shola', 'agonda', 'thar'];
const REPLAY_COUNTDOWN_MS = 30000;
const ANCHOR_Y = 900; // Matches client SKY_FLOOR (640) + 260
const KITE_SHARP = {
  jaipur: 1.04,
  lucknow: 1.0,
  gujarat: 0.96,
  leheriya: 1.06,
  deccan: 1.02
};

function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const rX = bx - ax, rY = by - ay;
  const sX = dx - cx, sY = dy - cy;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-6) return null;
  const qpx = cx - ax, qpy = cy - ay;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t >= 0.03 && t <= 0.97 && u >= 0.03 && u <= 0.97) {
    return { x: ax + t * rX, y: ay + t * rY };
  }
  return null;
}

function updateRoomPowerups(room, dt) {
  if (room.phase !== 'playing' || room.matchOver) {
    room.powerups = [];
    return;
  }
  for (let i = room.powerups.length - 1; i >= 0; i--) {
    room.powerups[i].life -= dt;
    if (room.powerups[i].life <= 0) room.powerups.splice(i, 1);
  }
  room.powerupTimer -= dt;
  if (room.powerupTimer <= 0) {
    room.powerupTimer = 3.2 + Math.random() * 2.4;
    if (room.powerups.length < 8) {
      const r = Math.random();
      // Reduced Vajra Shakti chance (~3%)
      const type = r < 0.03 ? 'vajra'
        : (r < 0.23 ? 'adrishya'
        : (r < 0.48 ? 'aakarshan' : 'energy'));
      room.powerups.push({
        id: 'pu_' + crypto.randomBytes(3).toString('hex'),
        type,
        x: Math.round(200 + Math.random() * 2000),
        y: Math.round(210 + Math.random() * 385),
        r: type === 'energy' ? 14 : 20,
        life: 22
      });
    }
  }
}

function clearPlayerLocks(room, playerId) {
  if (!room || !room.peinchLocks) return;
  room.peinchLocks = room.peinchLocks.filter((l) => l.aId !== playerId && l.bId !== playerId);
}

function resolveOnlinePeinch(room, dt) {
  if (room.phase !== 'playing' || room.matchOver) {
    room.peinchLocks = [];
    return;
  }
  if (room.mode === 'kite_royale' && !room.roundActive) {
    room.peinchLocks = [];
    return;
  }
  const players = Array.from(room.players.values());
  const lockedIds = new Set();

  // Prune invalid locks (disconnected or cut players)
  room.peinchLocks = room.peinchLocks.filter((l) => {
    const a = room.players.get(l.aId);
    const b = room.players.get(l.bId);
    return a && b && a.alive && b.alive;
  });

  for (let i = 0; i < players.length; i++) {
    const a = players[i];
    if (!a.alive) continue;
    for (let j = i + 1; j < players.length; j++) {
      const b = players[j];
      if (!b.alive) continue;

      const aBusyOther = room.peinchLocks.some((l) => (l.aId === a.id && l.bId !== b.id) || (l.bId === a.id && l.aId !== b.id));
      const bBusyOther = room.peinchLocks.some((l) => (l.aId === b.id && l.bId !== a.id) || (l.bId === b.id && l.aId !== a.id));
      if (aBusyOther || bBusyOther) continue;

      let lock = room.peinchLocks.find((l) => (l.aId === a.id && l.bId === b.id) || (l.aId === b.id && l.bId === a.id));
      const hit = segIntersect(a.anchorX, ANCHOR_Y, a.x, a.y, b.anchorX, ANCHOR_Y, b.x, b.y);
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const bodyClose = dist < 54;

      if (lock) {
        lock.age += dt;
        // Always measure relative X in the SAME (lock.aId - lock.bId) order!
        const la = lock.aId === a.id ? a : b;
        const lb = lock.aId === a.id ? b : a;
        const curRelX = la.x - lb.x;
        const curSign = Math.sign(curRelX);
        if (!lock.crossedThrough && curSign === lock.travelDirX && Math.abs(curRelX) > 22) {
          lock.crossedThrough = true;
        }
        // 1) Passed through, AND THEN intentionally returned back across to entry side -> UNLOCK!
        if (lock.crossedThrough && lock.age > 0.65 && curSign === lock.entrySideX && Math.abs(curRelX) > 35 && !hit && !bodyClose) {
          room.peinchLocks = room.peinchLocks.filter((l) => l !== lock);
          continue;
        }
        // 2) Never finished crossing through and pulled clearly back on entry side -> UNLOCK!
        if (!lock.crossedThrough && lock.age > 0.35 && curSign === lock.entrySideX && !hit && !bodyClose && dist > Math.max(105, lock.entryDist + 30)) {
          room.peinchLocks = room.peinchLocks.filter((l) => l !== lock);
          continue;
        }
      }

      if (hit || bodyClose || lock) {
        if (!lock) {
          const relX = a.x - b.x;
          const relVx = (a.vx || 0) - (b.vx || 0);
          // Derive travel direction from incoming relative velocity so tick lag never inverts it!
          const travelDirX = Math.abs(relVx) > 20 ? Math.sign(relVx) : (-Math.sign(relX) || 1);
          const entrySideX = -travelDirX;
          lock = {
            aId: a.id,
            bId: b.id,
            x: hit ? hit.x : (a.x + b.x) / 2,
            y: hit ? hit.y : (a.y + b.y) / 2,
            age: 0,
            crossedThrough: false,
            entrySideX,
            travelDirX,
            entryDist: dist
          };
          room.peinchLocks.push(lock);
        } else if (hit) {
          lock.x += (hit.x - lock.x) * Math.min(1, dt * 16);
          lock.y += (hit.y - lock.y) * Math.min(1, dt * 16);
        } else {
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          lock.x += (mx - lock.x) * Math.min(1, dt * 10);
          lock.y += (my - lock.y) * Math.min(1, dt * 10);
        }

        lockedIds.add(a.id);
        lockedIds.add(b.id);

        // Symmetric, authoritative peinch damage formula
        const aSharp = KITE_SHARP[a.kiteId] || 1.0;
        const bSharp = KITE_SHARP[b.kiteId] || 1.0;
        const aH = a.y < b.y ? 1.1 : 0.94;
        const bH = b.y < a.y ? 1.1 : 0.94;
        const aPow = (a.pulling ? 1.62 : 0.72) * aSharp * aH
          * (a.dash ? 1.8 : 1.0)
          * (a.speed ? 1.25 : 1.0)
          * (a.shield ? 2.1 : 1.0);
        const bPow = (b.pulling ? 1.62 : 0.72) * bSharp * bH
          * (b.dash ? 1.8 : 1.0)
          * (b.speed ? 1.25 : 1.0)
          * (b.shield ? 2.1 : 1.0);

        const aDmg = (a.shield ? 0.14 : 0.72) * (bPow / Math.max(0.45, aPow));
        const bDmg = (b.shield ? 0.14 : 0.72) * (aPow / Math.max(0.45, bPow));

        a.peinchHeat = Math.min(1.0, a.peinchHeat + dt * aDmg);
        b.peinchHeat = Math.min(1.0, b.peinchHeat + dt * bDmg);

        const aDead = a.peinchHeat >= 1.0 && !a.invis;
        const bDead = b.peinchHeat >= 1.0 && !b.invis;
        if (aDead || bDead) {
          // Decide single clean winner if both hit 1.0 on the exact same tick
          let loser = aDead ? a : b;
          let winner = aDead ? b : a;
          if (aDead && bDead) {
            if (aPow >= bPow) { winner = a; loser = b; }
            else { winner = b; loser = a; }
          }
          winner.pench += 1;
          winner.streak += 1;
          winner.peinchHeat = Math.min(0.85, winner.peinchHeat);
          loser.lost += 1;
          loser.streak = 0;
          loser.alive = false;
          loser.peinchHeat = 1.0;
          clearPlayerLocks(room, loser.id);
          broadcast(room, {
            type: 'cut',
            killerId: winner.id,
            killerName: winner.name,
            victimId: loser.id
          });
          if (room.mode === 'kite_royale') {
            checkRoyaleRoundEnd(room);
          }
        }
      }
    }
  }

  // Cool down peinch heat for players not locked in combat
  players.forEach((p) => {
    if (p.alive && !lockedIds.has(p.id) && p.peinchHeat > 0) {
      p.peinchHeat = Math.max(0, p.peinchHeat - dt * 0.24);
    }
  });
}

// Cache index.html in memory for instant cold-response serving after startup
let cachedHtml = null;
function loadIndexHtml() {
  try {
    cachedHtml = fs.readFileSync(INDEX_FILE);
  } catch (err) {
    console.error('Failed to read index.html:', err.message);
    cachedHtml = null;
  }
}
loadIndexHtml();

const rooms = new Map();

function sanitizeRoomCode(code) {
  return String(code || 'JAIPUR').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12) || 'JAIPUR';
}

function clamp(v, min, max, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n < min ? min : (n > max ? max : n);
}

function pickRandomMap(excludeMapId) {
  const pool = VALID_MAPS.filter((m) => m !== excludeMapId);
  const src = pool.length > 0 ? pool : VALID_MAPS;
  return src[Math.floor(Math.random() * src.length)];
}

function getRoom(code) {
  const key = sanitizeRoomCode(code);
  if (!rooms.has(key)) {
    rooms.set(key, {
      code: key,
      hostId: null,
      mapId: 'jaipur',
      nextMapId: null,
      mode: 'festival_fights', // 'festival_fights' | 'kite_royale'
      totalRounds: 5,
      currentRound: 1,
      durationSec: 180,
      matchEndsAt: null,
      timeLeftSec: 180,
      roundActive: false,
      roundEnding: false,
      lastEndedRound: 0,
      phase: 'lobby', // 'lobby' | 'playing' | 'replay'
      matchOver: false,
      replayReady: new Set(),
      replayEndsAt: null,
      peinchLocks: [],
      powerups: [],
      powerupTimer: 3.0,
      nextRoundTimer: null,
      players: new Map(),
      wind: { angle: 0.14, speed: 48, targetAngle: 0.14, targetSpeed: 48, timer: 4 }
    });
  }
  return rooms.get(key);
}

function pickSpreadSpawn(room, excludeId = null) {
  let bestX = 240 + Math.random() * 1920;
  let bestY = 250 + Math.random() * 310;
  let bestMinDist = -1;
  for (let attempt = 0; attempt < 24; attempt++) {
    const cx = 220 + Math.random() * 1960;
    const cy = 230 + Math.random() * 330;
    let minDist = Infinity;
    room.players.forEach((other, oid) => {
      if (oid === excludeId || other.alive === false) return;
      const d = Math.hypot(cx - other.x, cy - other.y);
      if (d < minDist) minDist = d;
    });
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestX = cx;
      bestY = cy;
    }
  }
  return { x: Math.round(bestX), y: Math.round(bestY) };
}

function broadcast(room, obj) {
  if (room.players.size === 0) return;
  const payload = JSON.stringify(obj);
  room.players.forEach((pl) => {
    if (pl.ws.readyState === 1) {
      try { pl.ws.send(payload); } catch {}
    }
  });
}

function buildStandings(room) {
  const standings = [];
  room.players.forEach((p) => {
    standings.push({
      id: p.id,
      name: p.name,
      kiteId: p.kiteId,
      points: p.points,
      pench: p.pench,
      streak: p.streak,
      lost: p.lost
    });
  });
  if (room.mode === 'kite_royale') {
    standings.sort((a, b) => (b.points - a.points) || (b.pench - a.pench) || a.name.localeCompare(b.name));
  } else {
    standings.sort((a, b) => (b.pench - a.pench) || (b.streak - a.streak) || (a.lost - b.lost) || a.name.localeCompare(b.name));
  }
  return standings;
}

function buildLobbyPlayers(room) {
  const list = [];
  room.players.forEach((p) => {
    list.push({
      id: p.id,
      name: p.name,
      kiteId: p.kiteId,
      isHost: p.id === room.hostId
    });
  });
  return list;
}

function broadcastLobbyUpdate(room) {
  broadcast(room, {
    type: 'lobby_update',
    room: room.code,
    phase: room.phase,
    hostId: room.hostId,
    mapId: room.mapId,
    onlineMode: room.mode,
    totalRounds: room.totalRounds,
    durationSec: room.durationSec,
    players: buildLobbyPlayers(room)
  });
}

function startLobbyMatch(room) {
  if (room.phase !== 'lobby' || room.players.size === 0) return false;
  if (room.mode === 'kite_royale' && room.players.size < 2) return false;
  if (room.nextRoundTimer) {
    clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = null;
  }
  room.phase = 'playing';
  room.matchOver = false;
  room.replayEndsAt = null;
  room.replayReady.clear();
  room.peinchLocks = [];
  room.powerups = [];
  room.powerupTimer = 2.6;
  room.currentRound = 1;
  room.roundEnding = false;
  room.lastEndedRound = 0;

  const spawns = {};
  room.players.forEach((p) => { p.alive = false; });
  room.players.forEach((p) => {
    const sp = pickSpreadSpawn(room, p.id);
    p.x = sp.x;
    p.y = sp.y;
    p.anchorX = sp.x;
    p.vx = 0;
    p.vy = 0;
    p.angle = 0;
    p.pulling = false;
    p.shield = false;
    p.invis = false;
    p.dash = false;
    p.speed = false;
    p.peinchHeat = 0;
    p.score = 0;
    p.points = 0;
    p.pench = 0;
    p.streak = 0;
    p.lost = 0;
    p.alive = true;
    spawns[p.id] = sp;
  });

  if (room.mode === 'kite_royale') {
    room.roundActive = true;
    room.matchEndsAt = null;
    room.timeLeftSec = 0;
  } else {
    room.roundActive = true;
    room.matchEndsAt = Date.now() + room.durationSec * 1000;
    room.timeLeftSec = room.durationSec;
  }

  broadcast(room, {
    type: 'match_started',
    room: room.code,
    phase: room.phase,
    onlineMode: room.mode,
    mapId: room.mapId,
    hostId: room.hostId,
    round: 1,
    totalRounds: room.totalRounds,
    durationSec: room.durationSec,
    timeLeftSec: room.timeLeftSec,
    roundActive: room.roundActive,
    spawns
  });
  return true;
}

function broadcastReplayUpdate(room) {
  const replayLeftSec = room.replayEndsAt
    ? Math.max(0, Math.ceil((room.replayEndsAt - Date.now()) / 1000))
    : 0;
  broadcast(room, {
    type: 'replay_update',
    hostId: room.hostId,
    onlineMode: room.mode,
    totalRounds: room.totalRounds,
    durationSec: room.durationSec,
    nextMapId: room.nextMapId || room.mapId,
    replayLeftSec,
    readyIds: Array.from(room.replayReady),
    readyCount: room.replayReady.size,
    totalCount: room.players.size
  });
}

function endOnlineMatch(room) {
  if (room.matchOver) return;
  if (room.nextRoundTimer) {
    clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = null;
  }
  room.phase = 'replay';
  room.matchOver = true;
  room.roundActive = false;
  room.roundEnding = false;
  room.matchEndsAt = null;
  room.timeLeftSec = 0;
  room.replayReady.clear();
  room.peinchLocks = [];
  room.powerups = [];
  room.replayEndsAt = Date.now() + REPLAY_COUNTDOWN_MS;
  room.nextMapId = pickRandomMap(room.mapId);

  const standings = buildStandings(room);
  broadcast(room, {
    type: 'match_end',
    onlineMode: room.mode,
    mapId: room.mapId,
    nextMapId: room.nextMapId,
    hostId: room.hostId,
    totalRounds: room.totalRounds,
    durationSec: room.durationSec,
    replayLeftSec: Math.round(REPLAY_COUNTDOWN_MS / 1000),
    readyIds: [],
    readyCount: 0,
    totalCount: room.players.size,
    standings
  });
}

function startReplayMatch(room) {
  if (room.players.size === 0) return;
  if (room.nextRoundTimer) {
    clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = null;
  }
  room.mapId = VALID_MAPS.includes(room.nextMapId) ? room.nextMapId : pickRandomMap(room.mapId);
  room.nextMapId = null;
  room.phase = 'playing';
  room.matchOver = false;
  room.replayEndsAt = null;
  room.replayReady.clear();
  room.peinchLocks = [];
  room.powerups = [];
  room.powerupTimer = 2.6;
  room.currentRound = 1;
  room.roundEnding = false;
  room.lastEndedRound = 0;

  const spawns = {};
  room.players.forEach((p) => { p.alive = false; });
  room.players.forEach((p) => {
    const sp = pickSpreadSpawn(room, p.id);
    p.x = sp.x;
    p.y = sp.y;
    p.anchorX = sp.x;
    p.vx = 0;
    p.vy = 0;
    p.angle = 0;
    p.pulling = false;
    p.shield = false;
    p.invis = false;
    p.dash = false;
    p.peinchHeat = 0;
    p.score = 0;
    p.points = 0;
    p.pench = 0;
    p.streak = 0;
    p.lost = 0;
    p.alive = true;
    spawns[p.id] = sp;
  });

  if (room.mode === 'kite_royale') {
    room.roundActive = room.players.size >= 2;
    room.matchEndsAt = null;
    room.timeLeftSec = 0;
  } else {
    room.roundActive = true;
    room.matchEndsAt = Date.now() + room.durationSec * 1000;
    room.timeLeftSec = room.durationSec;
  }

  broadcast(room, {
    type: 'match_restart',
    onlineMode: room.mode,
    mapId: room.mapId,
    hostId: room.hostId,
    round: room.currentRound,
    totalRounds: room.totalRounds,
    durationSec: room.durationSec,
    timeLeftSec: room.timeLeftSec,
    roundActive: room.roundActive,
    spawns
  });
}

function checkReplayStart(room) {
  if (!room.matchOver || room.players.size === 0) return;
  let allReady = true;
  room.players.forEach((_, pid) => {
    if (!room.replayReady.has(pid)) allReady = false;
  });
  if (allReady) {
    startReplayMatch(room);
  }
}

function startRoyaleRound(room, roundNum) {
  if (room.nextRoundTimer) {
    clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = null;
  }
  room.currentRound = roundNum;
  room.roundActive = room.players.size >= 2;
  room.roundEnding = false;
  room.matchOver = false;
  room.peinchLocks = [];
  room.powerups = [];
  room.powerupTimer = 2.6;

  const spawns = {};
  room.players.forEach((p) => { p.alive = false; });
  room.players.forEach((p) => {
    const sp = pickSpreadSpawn(room, p.id);
    p.x = sp.x;
    p.y = sp.y;
    p.anchorX = sp.x;
    p.vx = 0;
    p.vy = 0;
    p.angle = 0;
    p.pulling = false;
    p.shield = false;
    p.invis = false;
    p.dash = false;
    p.peinchHeat = 0;
    p.alive = true;
    spawns[p.id] = sp;
  });

  broadcast(room, {
    type: 'royale_round_start',
    round: room.currentRound,
    totalRounds: room.totalRounds,
    spawns
  });
}

function checkRoyaleRoundEnd(room) {
  if (room.mode !== 'kite_royale' || !room.roundActive || room.roundEnding || room.matchOver) return;
  const endedRound = room.currentRound;
  if (room.lastEndedRound === endedRound) return;

  const alivePlayers = [];
  room.players.forEach((p) => {
    if (p.alive) alivePlayers.push(p);
  });

  if (alivePlayers.length <= 1) {
    room.lastEndedRound = endedRound;
    room.roundEnding = true;
    room.roundActive = false;
    room.peinchLocks = [];
    room.players.forEach((p) => {
      p.peinchHeat = 0;
      p.pulling = false;
      p.dash = false;
    });

    let winnerId = null;
    let winnerName = null;
    if (alivePlayers.length === 1) {
      const winner = alivePlayers[0];
      // ONLY the last kite flying is awarded +1 PT
      winner.points += 1;
      winnerId = winner.id;
      winnerName = winner.name;
    }

    broadcast(room, {
      type: 'royale_round_end',
      round: endedRound,
      totalRounds: room.totalRounds,
      winnerId,
      winnerName
    });

    if (room.nextRoundTimer) clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = setTimeout(() => {
      room.nextRoundTimer = null;
      if (room.players.size === 0 || room.matchOver) return;
      if (endedRound >= room.totalRounds) {
        endOnlineMatch(room);
      } else {
        startRoyaleRound(room, endedRound + 1);
      }
    }, 2800);
  }
}

function removePlayer(room, id) {
  if (!room) return;
  room.players.delete(id);
  room.replayReady.delete(id);
  clearPlayerLocks(room, id);
  broadcast(room, { type: 'peer_left', id });
  if (room.hostId === id) {
    const nextHost = room.players.keys().next();
    room.hostId = nextHost.done ? null : nextHost.value;
  }
  if (room.players.size === 0) {
    if (room.nextRoundTimer) {
      clearTimeout(room.nextRoundTimer);
      room.nextRoundTimer = null;
    }
    rooms.delete(room.code);
  } else if (room.phase === 'lobby') {
    broadcastLobbyUpdate(room);
  } else if (room.matchOver) {
    broadcastReplayUpdate(room);
    checkReplayStart(room);
  } else if (room.mode === 'kite_royale') {
    checkRoyaleRoundEnd(room);
  }
}

// TURN credential generator (supports Metered Open Relay [no card] & Cloudflare TURN)
const METERED_RAW_DOMAIN = (process.env.METERED_DOMAIN || process.env.METERED_APP_NAME || '').trim();
const METERED_DOMAIN = METERED_RAW_DOMAIN
  ? (METERED_RAW_DOMAIN.includes('.') ? METERED_RAW_DOMAIN : `${METERED_RAW_DOMAIN}.metered.live`)
  : '';
const METERED_API_KEY = (process.env.METERED_API_KEY || '').trim();
const CF_TURN_ID = process.env.TURN_TOKEN_ID || process.env.TURN_KEY_ID || '';
const CF_TURN_TOKEN = process.env.TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN || '';
const DEFAULT_STUN_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
];
let cachedIceServers = null;
let cachedIceExpiresAt = 0;
let cachedTurnProvider = null;

async function handleIceServersRequest(req, res) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  const hasMetered = !!(METERED_DOMAIN && METERED_API_KEY);
  const hasCloudflare = !!(CF_TURN_ID && CF_TURN_TOKEN);
  if (!hasMetered && !hasCloudflare) {
    res.writeHead(200, headers);
    res.end(JSON.stringify({ iceServers: DEFAULT_STUN_SERVERS, turnConfigured: false }));
    return;
  }
  const now = Date.now();
  if (cachedIceServers && now < cachedIceExpiresAt) {
    res.writeHead(200, headers);
    res.end(JSON.stringify({ iceServers: cachedIceServers, turnConfigured: true, provider: cachedTurnProvider, cached: true }));
    return;
  }
  try {
    if (hasMetered) {
      const resp = await fetch(
        `https://${METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(METERED_API_KEY)}`
      );
      if (!resp.ok) throw new Error(`Metered TURN HTTP ${resp.status}`);
      const turnServers = await resp.json();
      if (!Array.isArray(turnServers) || turnServers.length === 0) {
        throw new Error('Empty iceServers from Metered');
      }
      cachedIceServers = [...DEFAULT_STUN_SERVERS, ...turnServers];
      cachedIceExpiresAt = now + 6 * 60 * 60 * 1000;
      cachedTurnProvider = 'metered';
    } else {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${CF_TURN_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttl: 86400 })
        }
      );
      if (!resp.ok) throw new Error(`Cloudflare TURN HTTP ${resp.status}`);
      const data = await resp.json();
      const cfServers = Array.isArray(data.iceServers)
        ? data.iceServers
        : (data.iceServers ? [data.iceServers] : []);
      if (cfServers.length === 0) throw new Error('Empty iceServers from Cloudflare');
      cachedIceServers = [...DEFAULT_STUN_SERVERS, ...cfServers];
      cachedIceExpiresAt = now + 12 * 60 * 60 * 1000;
      cachedTurnProvider = 'cloudflare';
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify({ iceServers: cachedIceServers, turnConfigured: true, provider: cachedTurnProvider }));
  } catch (err) {
    console.error('[TURN] Failed to fetch ICE servers:', err && err.message ? err.message : err);
    res.writeHead(200, headers);
    res.end(JSON.stringify({ iceServers: DEFAULT_STUN_SERVERS, turnConfigured: false, error: 'turn_fetch_failed' }));
  }
}

// HTTP server serves cached index.html, /health (Render), and /api/rooms (live lobby list)
const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }
  const pathname = url.pathname;

  if (pathname === '/api/ice-servers') {
    handleIceServersRequest(req, res);
    return;
  }

  if (pathname === '/health') {
    let totalPlayers = 0;
    rooms.forEach((r) => { totalPlayers += r.players.size; });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(JSON.stringify({
      ok: true,
      rooms: rooms.size,
      players: totalPlayers,
      uptime: Math.round(process.uptime())
    }));
    return;
  }

  if (pathname === '/api/rooms') {
    const list = [];
    rooms.forEach((r) => {
      if (r.players.size === 0) return;
      list.push({
        code: r.code,
        phase: r.phase,
        mapId: r.mapId,
        mode: r.mode,
        players: r.players.size,
        currentRound: r.currentRound,
        totalRounds: r.totalRounds,
        durationSec: r.durationSec,
        timeLeftSec: Math.ceil(r.timeLeftSec || 0),
        roundActive: r.roundActive,
        matchOver: r.matchOver
      });
    });
    list.sort((a, b) => b.players - a.players || a.code.localeCompare(b.code));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify({ ok: true, rooms: list }));
    return;
  }

  if (!cachedHtml) loadIndexHtml();
  if (!cachedHtml) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Missing index.html');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=60'
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(cachedHtml);
});

const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 32 * 1024 });

wss.on('connection', (ws) => {
  const id = crypto.randomUUID().slice(0, 8);
  ws.isAlive = true;
  let activeRoom = null;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.send(JSON.stringify({ type: 'welcome', id }));

  ws.on('message', (raw) => {
    ws.isAlive = true;
    let msg = null;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'join') {
      if (activeRoom) {
        removePlayer(activeRoom, id);
      }
      activeRoom = getRoom(msg.room);

      const reqMap = VALID_MAPS.includes(msg.mapId) ? msg.mapId : 'jaipur';
      const reqRole = msg.role === 'host' ? 'host' : 'join';
      const reqMode = msg.onlineMode === 'kite_royale' ? 'kite_royale' : 'festival_fights';
      const reqRounds = Math.max(1, Math.min(20, parseInt(msg.totalRounds, 10) || 5));
      const reqDuration = Math.max(30, Math.min(1800, parseInt(msg.durationSec, 10) || 180));

      if (reqRole === 'host' && activeRoom.players.size > 0 && !activeRoom.matchOver) {
        ws.send(JSON.stringify({
          type: 'host_exists',
          room: activeRoom.code,
          onlineMode: activeRoom.mode,
          totalRounds: activeRoom.totalRounds,
          durationSec: activeRoom.durationSec,
          message: `Room "${activeRoom.code}" already exists — join it or pick another server name.`
        }));
        activeRoom = null;
        return;
      }

      if (activeRoom.players.size === 0) {
        activeRoom.hostId = id;
        activeRoom.mapId = reqMap;
        activeRoom.nextMapId = null;
        activeRoom.mode = reqMode;
        activeRoom.totalRounds = reqRounds;
        activeRoom.durationSec = reqDuration;
        activeRoom.currentRound = 1;
        activeRoom.roundActive = false;
        activeRoom.roundEnding = false;
        activeRoom.lastEndedRound = 0;
        activeRoom.phase = 'lobby';
        activeRoom.matchOver = false;
        activeRoom.replayReady.clear();
        activeRoom.replayEndsAt = null;
        activeRoom.matchEndsAt = null;
        activeRoom.timeLeftSec = reqDuration;
        if (activeRoom.nextRoundTimer) {
          clearTimeout(activeRoom.nextRoundTimer);
          activeRoom.nextRoundTimer = null;
        }
      }

      const sp = pickSpreadSpawn(activeRoom, id);
      const joinAlive = (activeRoom.matchOver || (activeRoom.mode === 'kite_royale' && (activeRoom.roundActive || activeRoom.roundEnding))) ? false : true;

      activeRoom.players.set(id, {
        id,
        ws,
        name: String(msg.name || 'Patangbaaz').trim().slice(0, 16) || 'Patangbaaz',
        kiteId: String(msg.kiteId || 'jaipur').slice(0, 20),
        x: sp.x,
        y: sp.y,
        vx: 0,
        vy: 0,
        angle: 0,
        anchorX: sp.x,
        pulling: false,
        shield: false,
        invis: false,
        dash: false,
        speed: false,
        peinchHeat: 0,
        score: 0,
        points: 0,
        pench: 0,
        streak: 0,
        lost: 0,
        alive: joinAlive
      });

      const replayLeftSec = activeRoom.replayEndsAt
        ? Math.max(0, Math.ceil((activeRoom.replayEndsAt - Date.now()) / 1000))
        : 0;

      const peerIds = [];
      activeRoom.players.forEach((_, pid) => { if (pid !== id) peerIds.push(pid); });
      ws.send(JSON.stringify({
        type: 'joined',
        id,
        peerIds,
        room: activeRoom.code,
        hostId: activeRoom.hostId,
        x: sp.x,
        y: sp.y,
        mapId: activeRoom.mapId,
        nextMapId: activeRoom.nextMapId,
        onlineMode: activeRoom.mode,
        currentRound: activeRoom.currentRound,
        totalRounds: activeRoom.totalRounds,
        durationSec: activeRoom.durationSec,
        timeLeftSec: Math.max(0, activeRoom.timeLeftSec || 0),
        phase: activeRoom.phase,
        lobbyPlayers: activeRoom.phase === 'lobby' ? buildLobbyPlayers(activeRoom) : [],
        roundActive: activeRoom.roundActive,
        matchOver: activeRoom.matchOver,
        replayLeftSec,
        alive: joinAlive
      }));

      if (activeRoom.phase === 'lobby') {
        broadcastLobbyUpdate(activeRoom);
      } else if (activeRoom.matchOver) {
        ws.send(JSON.stringify({
          type: 'match_end',
          onlineMode: activeRoom.mode,
          mapId: activeRoom.mapId,
          nextMapId: activeRoom.nextMapId || activeRoom.mapId,
          hostId: activeRoom.hostId,
          totalRounds: activeRoom.totalRounds,
          durationSec: activeRoom.durationSec,
          replayLeftSec,
          readyIds: Array.from(activeRoom.replayReady),
          readyCount: activeRoom.replayReady.size,
          totalCount: activeRoom.players.size,
          standings: buildStandings(activeRoom)
        }));
        broadcastReplayUpdate(activeRoom);
      }
      return;
    }

    if (!activeRoom) return;
    const p = activeRoom.players.get(id);
    if (!p) return;

    if (msg.type === 'set_kite') {
      p.kiteId = String(msg.kiteId || 'jaipur').slice(0, 20);
      if (activeRoom.phase === 'lobby') broadcastLobbyUpdate(activeRoom);
      return;
    }

    if (msg.type === 'start_match') {
      if (id !== activeRoom.hostId || activeRoom.phase !== 'lobby') return;
      const ok = startLobbyMatch(activeRoom);
      if (!ok) {
        ws.send(JSON.stringify({
          type: 'lobby_error',
          message: 'Need at least 2 players to start Kite Royale.'
        }));
      }
      return;
    }

    if (msg.type === 'update_params') {
      if (id !== activeRoom.hostId || activeRoom.phase === 'playing') return;
      if (msg.onlineMode === 'kite_royale' || msg.onlineMode === 'festival_fights') {
        activeRoom.mode = msg.onlineMode;
      }
      if (activeRoom.phase === 'lobby' && msg.mapId && VALID_MAPS.includes(msg.mapId)) {
        activeRoom.mapId = msg.mapId;
      }
      if (typeof msg.totalRounds !== 'undefined') {
        activeRoom.totalRounds = Math.max(1, Math.min(20, parseInt(msg.totalRounds, 10) || activeRoom.totalRounds));
      }
      if (typeof msg.durationSec !== 'undefined') {
        activeRoom.durationSec = Math.max(30, Math.min(1800, parseInt(msg.durationSec, 10) || activeRoom.durationSec));
      }
      if (activeRoom.phase === 'lobby') broadcastLobbyUpdate(activeRoom);
      else broadcastReplayUpdate(activeRoom);
      return;
    }

    if (msg.type === 'replay_ready') {
      if (!activeRoom.matchOver) return;
      activeRoom.replayReady.add(id);
      broadcastReplayUpdate(activeRoom);
      checkReplayStart(activeRoom);
      return;
    }

    if (msg.type === 'respawn') {
      if (activeRoom.mode !== 'festival_fights' || activeRoom.matchOver) return;
      const sp = pickSpreadSpawn(activeRoom, id);
      p.x = sp.x;
      p.y = sp.y;
      p.anchorX = sp.x;
      p.vx = 0;
      p.vy = 0;
      p.angle = 0;
      p.pulling = false;
      p.shield = false;
      p.invis = false;
      p.dash = false;
      p.peinchHeat = 0;
      p.alive = true;
      clearPlayerLocks(activeRoom, id);
      ws.send(JSON.stringify({ type: 'respawned', x: sp.x, y: sp.y }));
      return;
    }

    if (msg.type === 'pickup_powerup' && msg.id) {
      const idx = activeRoom.powerups.findIndex((pu) => pu.id === String(msg.id));
      if (idx >= 0) {
        activeRoom.powerups.splice(idx, 1);
        broadcast(activeRoom, { type: 'powerup_removed', id: String(msg.id) });
      }
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcast(activeRoom, {
        type: 'chat',
        senderId: id,
        senderName: p.name,
        text,
        ts: Date.now()
      });
      return;
    }

    if (msg.type === 'voice_pcm' && typeof msg.pcm === 'string' && msg.pcm.length > 0 && msg.pcm.length <= 8192) {
      const sr = Math.max(8000, Math.min(24000, parseInt(msg.sr, 10) || 12000));
      const payload = JSON.stringify({
        type: 'voice_pcm',
        fromId: id,
        sr,
        pcm: msg.pcm
      });
      const filterSet = Array.isArray(msg.targetIds) && msg.targetIds.length > 0
        ? new Set(msg.targetIds.map(String))
        : null;
      activeRoom.players.forEach((other, oid) => {
        if (oid !== id && other.ws.readyState === 1 && (!filterSet || filterSet.has(oid))) {
          try { other.ws.send(payload); } catch {}
        }
      });
      return;
    }

    if (msg.type === 'rtc_signal' && msg.targetId && msg.data) {
      const target = activeRoom.players.get(String(msg.targetId));
      if (target && target.ws.readyState === 1 && target.id !== id) {
        try {
          target.ws.send(JSON.stringify({
            type: 'rtc_signal',
            fromId: id,
            data: msg.data
          }));
        } catch {}
      }
      return;
    }

    if (msg.type === 'update') {
      if (activeRoom.matchOver) return;
      p.x = clamp(msg.x, 0, WORLD_W, p.x);
      p.y = clamp(msg.y, 0, WORLD_H, p.y);
      p.vx = clamp(msg.vx, -1200, 1200, 0);
      p.vy = clamp(msg.vy, -1200, 1200, 0);
      p.angle = clamp(msg.angle, -Math.PI * 2, Math.PI * 2, 0);
      p.anchorX = clamp(msg.anchorX, 0, WORLD_W, p.x);
      p.pulling = !!msg.pulling;
      p.shield = !!msg.shield;
      p.invis = !!msg.invis;
      p.dash = !!msg.dash;
      p.speed = !!msg.speed;
      p.score = clamp(msg.score, 0, 9999999, 0);
      // Server is 100% authoritative for alive/dead status in Kite Royale (cuts & Vajra).
      // Ignoring client msg.alive here prevents stale Round N packets from instantly killing
      // a respawned player at the start of Round N+1 and double-advancing rounds/points!
      if (activeRoom.mode !== 'kite_royale') {
        p.alive = msg.alive !== false;
      }
    } else if (msg.type === 'vajra' && msg.victimId) {
      if (activeRoom.matchOver || (activeRoom.mode === 'kite_royale' && (!activeRoom.roundActive || activeRoom.roundEnding))) return;
      const victim = activeRoom.players.get(String(msg.victimId));
      if (!victim || !victim.alive) return;
      const dmg = clamp(msg.damage, 0.15, 0.85, 0.45);
      if (!victim.shield) {
        victim.peinchHeat = Math.min(1.0, victim.peinchHeat + dmg);
      } else {
        victim.shield = false;
      }
      broadcast(activeRoom, {
        type: 'vajra',
        attackerId: id,
        attackerName: p.name,
        victimId: victim.id,
        damage: dmg
      });
      if (victim.peinchHeat >= 1.0 && !victim.invis) {
        p.pench += 1;
        p.streak += 1;
        victim.lost += 1;
        victim.streak = 0;
        victim.alive = false;
        clearPlayerLocks(activeRoom, victim.id);
        broadcast(activeRoom, {
          type: 'cut',
          killerId: p.id,
          killerName: p.name,
          victimId: victim.id
        });
        if (activeRoom.mode === 'kite_royale') {
          checkRoyaleRoundEnd(activeRoom);
        }
      }
    } else if (msg.type === 'cut' && msg.victimId) {
      // Online cuts are 100% server-authoritative to prevent duplicate cuts & double round jumps
      return;
      if (activeRoom.matchOver) return;
      const victim = activeRoom.players.get(String(msg.victimId));
      if (!victim || !victim.alive) return;
      const reportedKiller = msg.killerId ? activeRoom.players.get(String(msg.killerId)) : null;
      const killer = (reportedKiller && reportedKiller.id !== victim.id) ? reportedKiller : p;
      if (killer.id !== victim.id) {
        killer.pench += 1;
        killer.streak += 1;
      }
      victim.lost += 1;
      victim.streak = 0;
      victim.alive = false;
      broadcast(activeRoom, {
        type: 'cut',
        killerId: killer.id,
        killerName: killer.name,
        victimId: victim.id
      });
      if (activeRoom.mode === 'kite_royale') {
        checkRoyaleRoundEnd(activeRoom);
      }
    }
  });

  ws.on('close', () => {
    removePlayer(activeRoom, id);
    activeRoom = null;
  });

  ws.on('error', () => {
    removePlayer(activeRoom, id);
    activeRoom = null;
  });
});

// Keep-alive ping every 15s to kill zombie sockets (prevents ghost players on Render/mobile)
const pingTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, 15000);

// Broadcast room wind + timers + player snapshots at 20 Hz
const tickTimer = setInterval(() => {
  const dt = 0.05;
  const now = Date.now();
  rooms.forEach((room) => {
    if (room.players.size === 0) return;

    room.wind.timer -= dt;
    if (room.wind.timer <= 0) {
      room.wind.timer = 4 + Math.random() * 4.5;
      room.wind.targetAngle = (Math.random() - 0.5) * Math.PI * 1.4;
      room.wind.targetSpeed = 36 + Math.random() * 72;
    }
    room.wind.angle += (room.wind.targetAngle - room.wind.angle) * dt * 0.65;
    room.wind.speed += (room.wind.targetSpeed - room.wind.speed) * dt * 0.65;

    if (room.phase === 'replay' || room.matchOver) {
      if (room.replayEndsAt && now >= room.replayEndsAt) {
        startReplayMatch(room);
      }
    } else if (room.phase === 'playing') {
      resolveOnlinePeinch(room, dt);
      updateRoomPowerups(room, dt);
      if (room.mode === 'festival_fights' && room.matchEndsAt) {
        room.timeLeftSec = Math.max(0, (room.matchEndsAt - now) / 1000);
        if (room.timeLeftSec <= 0) {
          endOnlineMatch(room);
        }
      } else if (room.mode === 'kite_royale') {
        checkRoyaleRoundEnd(room);
      }
    }

    const replayLeftSec = room.replayEndsAt
      ? Math.max(0, Math.ceil((room.replayEndsAt - now) / 1000))
      : 0;

    const players = [];
    room.players.forEach((p) => {
      players.push({
        id: p.id,
        name: p.name,
        kiteId: p.kiteId,
        x: Math.round(p.x),
        y: Math.round(p.y),
        vx: Math.round(p.vx),
        vy: Math.round(p.vy),
        angle: Number(p.angle.toFixed(2)),
        anchorX: Math.round(p.anchorX),
        pulling: p.pulling,
        shield: p.shield,
        invis: p.invis,
        dash: p.dash,
        peinchHeat: Number(p.peinchHeat.toFixed(2)),
        score: Math.floor(p.score),
        points: p.points,
        pench: p.pench,
        streak: p.streak,
        lost: p.lost,
        alive: p.alive
      });
    });

    broadcast(room, {
      type: 'state',
      phase: room.phase,
      mapId: room.mapId,
      nextMapId: room.nextMapId,
      hostId: room.hostId,
      onlineMode: room.mode,
      currentRound: room.currentRound,
      totalRounds: room.totalRounds,
      durationSec: room.durationSec,
      timeLeftSec: Number((room.timeLeftSec || 0).toFixed(1)),
      roundActive: room.roundActive,
      matchOver: room.matchOver,
      replayLeftSec,
      readyCount: room.replayReady.size,
      totalCount: room.players.size,
      readyIds: room.matchOver ? Array.from(room.replayReady) : [],
      wind: { angle: Number(room.wind.angle.toFixed(3)), speed: Number(room.wind.speed.toFixed(1)) },
      peinchLocks: (room.peinchLocks || []).map((l) => ({ aId: l.aId, bId: l.bId, x: Math.round(l.x), y: Math.round(l.y) })),
      powerups: (room.powerups || []).map((pu) => ({ id: pu.id, type: pu.type, x: pu.x, y: pu.y, r: pu.r })),
      players
    });
  });
}, 50);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Patangbaaz Online Server listening on http://0.0.0.0:${PORT}`);
});

function shutdown() {
  clearInterval(pingTimer);
  clearInterval(tickTimer);
  rooms.forEach((r) => { if (r.nextRoundTimer) clearTimeout(r.nextRoundTimer); });
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
