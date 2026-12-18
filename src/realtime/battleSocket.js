const supabase = require('../config/supabase');
const { createNotification, coursePeers, userPrefs } = require('../utils/notifications');

/**
 * Live quiz battles between classmates (app/quiz-battle.tsx). Rides on the
 * authenticated Socket.IO server from liveClassSocket.js.
 *
 * shortcut: rooms live in this process's memory, so a restart ends running
 * battles and a second server process would split them. Move rooms to Redis
 * before running more than one process.
 * shortcut: the app grades its own answers (the questions ship in the app).
 * Fine while battles award no XP; grade on the server before they do.
 *
 * Client -> server, every ack is { ok, error?, room? }:
 *   battle:create { topic }          new room, you are the host
 *   battle:join   { code }
 *   battle:topic  { code, topic }    host only
 *   battle:invite { code, userId }   host only, classmates only: push + bell entry
 *   battle:start  { code }           host only, needs one friend in the room
 *   battle:answer { code, q, right }
 *   battle:leave  { code }
 * Server -> client (room `battle:<code>`):
 *   battle:state  room view
 *   battle:go     { code }           everyone starts the 3-2-1 countdown
 */

const MAX_PLAYERS = 4;
const QUESTIONS = 5;
const INVITES_PER_DAY = 30;
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;

const rooms = new Map();   // code -> room
const invites = new Map(); // userId -> { day, n }

const channel = (code) => `battle:${code}`;
const cleanTopic = (t) => String(t || '').slice(0, 80);

function newCode() {
  let code;
  do code = `RS-${1000 + Math.floor(Math.random() * 9000)}`; while (rooms.has(code));
  return code;
}

// ---- room rules (pure, tested in scripts/battle.test.js)

function createRoom(host, topic) {
  const room = { code: newCode(), hostId: host.id, topic: cleanTopic(topic), state: 'lobby', invited: new Map(), players: new Map(), touched: Date.now() };
  room.players.set(host.id, { ...host, answers: [] });
  rooms.set(room.code, room);
  return room;
}

function joinRoom(room, user) {
  if (room.players.has(user.id)) return null; // reconnect
  if (room.state !== 'lobby') return 'started';
  if (room.players.size >= MAX_PLAYERS) return 'full';
  room.players.set(user.id, { ...user, answers: [] });
  return null;
}

function startRoom(room, userId) {
  if (room.hostId !== userId) return 'not host';
  if (room.players.size < 2) return 'no friends yet';
  room.state = 'quiz';
  room.players.forEach(p => { p.answers = []; });
  return null;
}

function recordAnswer(room, userId, q, right) {
  const p = room.players.get(userId);
  if (!p || room.state !== 'quiz') return 'not playing';
  if (q !== p.answers.length || q >= QUESTIONS) return 'wrong question';
  p.answers.push(right ? 1 : 0);
  // Everyone finished: reopen the room so friends can join the next round.
  if ([...room.players.values()].every(x => x.answers.length >= QUESTIONS)) room.state = 'lobby';
  return null;
}

function leaveRoom(room, userId) {
  room.players.delete(userId);
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  if (room.hostId === userId) room.hostId = room.players.keys().next().value;
}

function view(room) {
  const strip = ({ id, name, avatar_url }) => ({ id, name, avatar_url });
  return {
    code: room.code,
    hostId: room.hostId,
    topic: room.topic,
    state: room.state,
    players: [...room.players.values()].map(p => ({ ...strip(p), answers: p.answers })),
    invited: [...room.invited.values()].filter(p => !room.players.has(p.id)).map(strip),
  };
}

function inviteAllowed(userId, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const cur = invites.get(userId);
  const n = cur && cur.day === day ? cur.n : 0;
  if (n >= INVITES_PER_DAY) return false;
  invites.set(userId, { day, n: n + 1 });
  return true;
}

// ---- socket wiring

async function profileOf(userId) {
  const { data } = await supabase.from('users').select('id, name, avatar_url').eq('id', userId).maybeSingle();
  return { id: userId, name: data?.name || 'Student', avatar_url: data?.avatar_url || null };
}

function initBattle(io) {
  const broadcast = (room) => io.to(channel(room.code)).emit('battle:state', view(room));

  setInterval(() => {
    const old = Date.now() - ROOM_TTL_MS;
    rooms.forEach((r, code) => { if (r.touched < old) rooms.delete(code); });
  }, 10 * 60 * 1000).unref();

  io.on('connection', (socket) => {
    const me = socket.user.userId;
    const mine = new Set(); // codes this socket is in

    // Every handler: find the room, run, never throw into socket.io.
    const on = (event, fn) => socket.on(event, async (payload = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const room = payload.code ? rooms.get(String(payload.code).toUpperCase()) : null;
        if (payload.code && !room) return reply({ ok: false, error: 'ended' });
        if (room) room.touched = Date.now();
        await fn(room, payload, reply);
      } catch (e) {
        console.error(`${event} failed:`, e.message);
        reply({ ok: false, error: 'server' });
      }
    });

    const enter = (room) => { socket.join(channel(room.code)); mine.add(room.code); };

    on('battle:create', async (_, { topic }, reply) => {
      const room = createRoom(await profileOf(me), topic);
      enter(room);
      reply({ ok: true, room: view(room) });
    });

    on('battle:join', async (room, _, reply) => {
      if (!room) return reply({ ok: false, error: 'ended' });
      const error = joinRoom(room, await profileOf(me));
      if (error) return reply({ ok: false, error });
      enter(room);
      reply({ ok: true, room: view(room) });
      broadcast(room);
    });

    on('battle:topic', async (room, { topic }, reply) => {
      if (!room || room.hostId !== me) return reply({ ok: false, error: 'not host' });
      room.topic = cleanTopic(topic);
      reply({ ok: true });
      broadcast(room);
    });

    on('battle:invite', async (room, { userId }, reply) => {
      if (!room || room.hostId !== me) return reply({ ok: false, error: 'not host' });
      if (room.invited.has(userId) || room.players.has(userId)) return reply({ ok: true });
      if (room.invited.size >= MAX_PLAYERS - 1) return reply({ ok: false, error: 'full' });
      if (!(await coursePeers(me)).includes(userId)) return reply({ ok: false, error: 'not a classmate' });
      const prefs = (await userPrefs([userId])).get(userId);
      if (!prefs?.isActive) return reply({ ok: false, error: 'not a classmate' });
      if (!inviteAllowed(me)) return reply({ ok: false, error: 'too many invites' });

      const host = room.players.get(me);
      room.invited.set(userId, { id: userId, name: prefs.name, avatar_url: (await profileOf(userId)).avatar_url });
      const first = (host?.name || '').split(' ')[0];
      const km = prefs.language !== 'en';
      await createNotification(userId, 'friend_battle', {
        title: km ? `⚡ ${first} ហៅអ្នកមកប្រកួតសំណួរ!` : `⚡ ${first} challenged you to a quiz battle!`,
        body: km ? `${room.topic} · ចុចដើម្បីចូលបន្ទប់ ${room.code}` : `${room.topic} · Tap to join room ${room.code}`,
        data: { battle_code: room.code, actor_id: me, cta: 'challenge' },
      });
      reply({ ok: true });
      broadcast(room);
    });

    on('battle:start', async (room, _, reply) => {
      if (!room) return reply({ ok: false, error: 'ended' });
      const error = startRoom(room, me);
      if (error) return reply({ ok: false, error });
      reply({ ok: true });
      broadcast(room);
      io.to(channel(room.code)).emit('battle:go', { code: room.code });
    });

    on('battle:answer', async (room, { q, right }, reply) => {
      if (!room) return reply({ ok: false, error: 'ended' });
      const error = recordAnswer(room, me, Number(q), !!right);
      if (error) return reply({ ok: false, error });
      reply({ ok: true });
      broadcast(room);
    });

    on('battle:leave', async (room, _, reply) => {
      if (room) {
        socket.leave(channel(room.code)); mine.delete(room.code);
        leaveRoom(room, me);
        if (rooms.has(room.code)) broadcast(room);
      }
      reply({ ok: true });
    });

    // A dropped connection leaves the lobby; mid-quiz the player keeps their
    // seat and answers so the app can rejoin after a network blip.
    socket.on('disconnect', () => {
      mine.forEach(code => {
        const room = rooms.get(code);
        if (!room || room.state !== 'lobby') return;
        leaveRoom(room, me);
        if (rooms.has(code)) broadcast(room);
      });
    });
  });
}

module.exports = { initBattle, createRoom, joinRoom, startRoom, recordAnswer, leaveRoom, view, inviteAllowed, rooms };
