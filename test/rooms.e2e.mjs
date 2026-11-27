import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { io } from 'socket.io-client';

// Exercise the compiled application, real HTTP, Socket.IO and SQLite together.
process.env.DATABASE_PATH = ':memory:';
delete process.env.OBSERVE_APP_KEY;
delete process.env.OBSERVE_APP_SECRET;
const { AppModule } = await import('../dist/app.module.js');

test('rooms: HTTP and WebSocket flow', { timeout: 30000 }, async t => {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication({ logger: false });
  const sockets = [];
  t.after(async () => { for (const socket of sockets) socket.disconnect(); await app.close(); });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  async function connect() {
    const socket = io(url + '/rooms', { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(socket);
    await once(socket, 'connect', { signal: AbortSignal.timeout(3000) });
    return socket;
  }
  const send = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
  async function rejectsEvent(socket, event, data, pattern) {
    const pending = once(socket, 'exception', { signal: AbortSignal.timeout(3000) });
    socket.emit(event, data);
    const [error] = await pending;
    assert.equal(error.status, 'error');
    assert.match([error.message].flat().join(' '), pattern);
  }
  async function http(path, body) {
    const response = await fetch(url + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    return { status: response.status, body: await response.json() };
  }
  const host = await connect();
  const guest = await connect();
  const outsider = await connect();
  let room;
  await t.test('demo and bundled Socket.IO client are served', async () => {
    const page = await fetch(url + '/rooms/demo');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Salas de jogos/);
    assert.equal((await fetch(url + '/socket.io/socket.io.js')).status, 200);
  });
  await t.test('HTTP validates and persists a room', async () => {
    assert.equal((await http('/rooms', { name: '   ', maxPlayers: 1 })).status, 400);
    const result = await http('/rooms', { name: ' Entrevista ', maxPlayers: 2 });
    assert.equal(result.status, 201); room = result.body;
    assert.equal(room.name, 'Entrevista');
    assert.equal((await http('/rooms/' + room.id)).body.id, room.id);
    assert.equal((await http('/rooms/' + randomUUID())).status, 404);
  });
  await t.test('WebSocket validates invalid payloads and missing rooms', async () => {
    await rejectsEvent(outsider, 'room:join', { roomId: room.id, playerName: '   ' }, /playerName/);
    await rejectsEvent(outsider, 'room:join', { roomId: randomUUID(), playerName: 'Outro' }, /não encontrada/);
    await rejectsEvent(outsider, 'room:create', { name: 'X', maxPlayers: 99 }, /maxPlayers/);
  });
  await t.test('join broadcasts the same state and duplicate joins are idempotent', async () => {
    const joined = await send(host, 'room:join', { roomId: room.id, playerName: 'Gabriel' });
    assert.equal(joined.hostId, host.id);
    const pending = once(host, 'room:updated', { signal: AbortSignal.timeout(3000) });
    const state = await send(guest, 'room:join', { roomId: room.id, playerName: 'Convidado' });
    assert.deepEqual((await pending)[0], state);
    assert.equal((await send(guest, 'room:join', { roomId: room.id, playerName: 'Convidado' })).players.length, 2);
  });
  await t.test('full room, foreign operations and early start are rejected', async () => {
    await rejectsEvent(outsider, 'room:join', { roomId: room.id, playerName: 'Outro' }, /cheia/);
    await rejectsEvent(outsider, 'player:ready', { roomId: room.id, ready: true }, /Entre na sala/);
    await rejectsEvent(host, 'game:start', { roomId: room.id }, /todos prontos/);
    await rejectsEvent(guest, 'game:start', { roomId: room.id }, /anfitrião/);
  });
  await t.test('only members receive room broadcasts', async () => {
    const received = [];
    const listener = state => received.push(state);
    outsider.on('room:updated', listener);
    await send(host, 'player:ready', { roomId: room.id, ready: true });
    // Round trip on the observer flushes messages already queued by the server.
    await send(outsider, 'room:list');
    assert.deepEqual(received, []);
    outsider.off('room:updated', listener);
  });
  await t.test('two ready players can start; late entry is rejected', async () => {
    await send(guest, 'player:ready', { roomId: room.id, ready: true });
    const started = once(guest, 'game:started', { signal: AbortSignal.timeout(3000) });
    assert.equal((await send(host, 'game:start', { roomId: room.id })).status, 'playing');
    assert.equal((await started)[0].status, 'playing');
    await rejectsEvent(outsider, 'room:join', { roomId: room.id, playerName: 'Outro' }, /já começou/);
  });
  await t.test('disconnect releases the slot, transfers host and resets an undersized match', async () => {
    const changed = once(guest, 'room:updated', { signal: AbortSignal.timeout(3000) });
    host.disconnect();
    const [state] = await changed;
    assert.equal(state.hostId, guest.id);
    assert.equal(state.players.length, 1);
    assert.equal(state.status, 'waiting');
    assert.equal(state.players[0].ready, false);
    assert.equal((await send(outsider, 'room:join', { roomId: room.id, playerName: 'Outro' })).players.length, 2);
  });
  await t.test('leave is idempotent and an empty room can be reused', async () => {
    assert.deepEqual(await send(guest, 'room:leave', { roomId: room.id }), { left: true });
    assert.deepEqual(await send(guest, 'room:leave', { roomId: room.id }), { left: false });
    await send(outsider, 'room:leave', { roomId: room.id });
    const state = (await http('/rooms/' + room.id)).body;
    assert.deepEqual(state.players, []); assert.equal(state.hostId, null);
  });
  await t.test('concurrent contenders cannot exceed capacity', async () => {
    const contenders = await Promise.all([connect(), connect(), connect()]);
    const results = await Promise.all(contenders.map(socket => new Promise(resolve => {
      socket.once('exception', () => resolve('rejected'));
      socket.timeout(3000).emit('room:join', { roomId: room.id, playerName: 'Jogador' }, (error, state) => resolve(error ? 'timeout' : state));
    })));
    assert.equal(results.filter(result => result === 'rejected').length, 1);
    assert.equal(results.filter(result => typeof result === 'object').length, 2);
    assert.equal((await http('/rooms/' + room.id)).body.players.length, 2);
  });
  await t.test('a socket cannot occupy two rooms', async () => {
    const second = await send(guest, 'room:create', { name: 'Outra sala', maxPlayers: 2 });
    const first = await send(guest, 'room:join', { roomId: second.id, playerName: 'Visitante' });
    assert.equal(first.hostId, guest.id);
    await rejectsEvent(guest, 'room:join', { roomId: room.id, playerName: 'Visitante' }, /Saia da sala atual/);
  });
});
