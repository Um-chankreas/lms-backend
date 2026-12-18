// Room rules for live quiz battles (src/realtime/battleSocket.js).
require('./notification-tests/fake-supabase').install();
const assert = require('assert');
const B = require('../src/realtime/battleSocket');

const host = { id: 'h', name: 'Daro', avatar_url: null };
const um = { id: 'u', name: 'Um', avatar_url: null };
const room = B.createRoom(host, 'Complex Numbers');
assert.match(room.code, /^RS-\d{4}$/);
assert.equal(B.startRoom(room, 'h'), 'no friends yet');

room.invited.set('u', um);
room.invited.set('x', { id: 'x', name: 'X' });
assert.deepEqual(B.view(room).invited.map(p => p.id), ['u', 'x']);
assert.equal(B.joinRoom(room, um), null);
assert.deepEqual(B.view(room).invited.map(p => p.id), ['x'], 'joined friends leave the invited list');
assert.equal(B.startRoom(room, 'u'), 'not host');
assert.equal(B.startRoom(room, 'h'), null);
assert.equal(B.joinRoom(room, { id: 'late' }), 'started');
assert.equal(B.joinRoom(room, um), null, 'a player can rejoin mid-quiz');

assert.equal(B.recordAnswer(room, 'u', 1, true), 'wrong question', 'no skipping ahead');
assert.equal(B.recordAnswer(room, 'u', 0, true), null);
assert.equal(B.recordAnswer(room, 'u', 0, true), 'wrong question', 'no answering twice');
assert.deepEqual(B.view(room).players.find(p => p.id === 'u').answers, [1]);
for (let q = 1; q < 5; q++) B.recordAnswer(room, 'u', q, false);
for (let q = 0; q < 5; q++) B.recordAnswer(room, 'h', q, true);
assert.equal(room.state, 'lobby', 'reopens once everyone finished');

B.leaveRoom(room, 'h');
assert.equal(room.hostId, 'u', 'host passes on');
B.leaveRoom(room, 'u');
assert.equal(B.rooms.has(room.code), false, 'empty room is gone');

const full = B.createRoom(host, 't');
['a', 'b', 'c'].forEach(id => assert.equal(B.joinRoom(full, { id }), null));
assert.equal(B.joinRoom(full, { id: 'd' }), 'full');

for (let i = 0; i < 30; i++) assert.equal(B.inviteAllowed('spam', 0), true);
assert.equal(B.inviteAllowed('spam', 0), false, 'daily invite cap');
assert.equal(B.inviteAllowed('spam', 86400000), true, 'cap resets next day');

console.log('battle.test.js: all passed');
