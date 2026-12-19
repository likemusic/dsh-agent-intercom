import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { bindAsks } from '../ask.mjs';
import { bindTurns } from '../turns.mjs';

const tick = () => Promise.resolve();
const peer = { id: 'pi', origin: 'local' };
const message = (id, text) => ({ id, expectsReply: true, content: { text } });

function fixture() {
  const client = new EventEmitter();
  const acks = [], sent = [], delivered = [];
  client.ack = id => acks.push(id);
  client.send = async (target, options) => { sent.push({ target, ...options }); return { delivered: true }; };
  client.close = () => client.emit('disconnect');
  const session = {};
  const agent = { session, status: 'running', followup(input) { delivered.push(input); this.status = 'running'; } };
  let seq = 0;
  const turns = bindTurns({ client, allowedPeers: [peer.id], roots: () => [agent], makeMessage: text => ({ id: ++seq, text }) });
  const idle = () => { agent.status = 'idle'; turns.status({ agent, status: 'idle' }); };
  return { client, agent, session, turns, idle, acks, sent, delivered };
}

test('занятый агент завершает свой ход, затем два запроса обрабатываются по очереди', async () => {
  const { agent, session, turns, idle, acks, sent, delivered } = fixture();
  turns.receive({ id: 'other' }, message('unknown', 'Чужое'), 'd0');
  turns.receive(peer, message('one', 'Первый'), 'd1');
  turns.receive(peer, message('one', 'Первый'), 'd1b');
  turns.receive(peer, message('two', 'Второй'), 'd2');
  await tick();
  assert.deepEqual(acks, ['d1', 'd1b', 'd2']);
  assert.deepEqual(delivered, []);
  idle();
  await tick();
  assert.equal(delivered.length, 1);
  turns.claimed({ agent, message: delivered[0], turn: 8 });
  turns.event({}, { type: 'user/message', data: delivered[0] });
  assert.equal((await turns.reply(agent, 'Не наш ход')).status, 'no-active-request');
  turns.event(session, { type: 'user/message', data: delivered[0] });
  const result = await turns.reply(agent, 'Первый ответ');
  assert.deepEqual(result, { status: 'delivered' });
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
  turns.event(session, { type: 'turn/end', data: { turn: 7 } });
  await tick();
  assert.equal(delivered.length, 1);
  turns.event(session, { type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' } } });
  idle();
  await tick();
  assert.equal(delivered[1].text, 'Второй');
  turns.claimed({ agent, message: delivered[1], turn: 9 });
  turns.event(session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'raw error' } } } });
  assert.deepEqual(sent, [
    { target: 'pi', text: 'Первый ответ', replyTo: 'one' },
    { target: 'pi', text: 'DSH: лимит модели (429).', replyTo: 'two' },
  ]);
});

test('отмена до старта убирает запрос, а смена сессии не переносит очередь', async () => {
  const { client, agent, turns, idle, delivered } = fixture();
  turns.receive(peer, message('cancel', 'Не запускать'), 'd1');
  client.emit('cancelled', peer.id, 'cancel');
  idle();
  await tick();
  assert.equal(delivered.length, 0);
  agent.status = 'running';
  turns.receive(peer, message('other-session', 'Не переносить'), 'd2');
  agent.session = {};
  idle();
  await tick();
  assert.equal(delivered.length, 0);
});

test('исходящий ask связывает ранний ответ и доставку, не принимает чужой ID', async () => {
  const { client, acks } = fixture();
  const asks = bindAsks(client);
  const delivery = Promise.withResolvers();
  let requestId;
  client.send = (_, { id }) => { requestId = id; return delivery.promise; };
  const outcome = asks.ask('pi', 'Запрос');
  const reply = { replyTo: requestId, content: { text: 'Связанный ответ' } };
  asks.receive({ ...peer, id: 'other' }, reply, 'wrong-peer');
  asks.receive(peer, { ...reply, replyTo: 'wrong' }, 'wrong-id');
  asks.receive(peer, { replyTo: requestId }, 'missing-content');
  asks.receive(peer, reply, 'right');
  assert.deepEqual(acks, ['right']);
  delivery.resolve({ delivered: true });
  assert.deepEqual(await outcome, { status: 'reply', text: 'Связанный ответ' });
});

test('отмена ask касается только своего запроса, поздний ответ не принимается', async () => {
  const { client, sent, acks } = fixture();
  const asks = bindAsks(client);
  const signal = new AbortController();
  const cancelled = [];
  client.cancel = async id => { cancelled.push(id); };
  const outcome = asks.ask('pi', 'Запрос', signal.signal);
  signal.abort();
  assert.deepEqual(await outcome, { status: 'aborted' });
  assert.deepEqual(cancelled, [sent[0].id]);
  assert.equal(asks.receive(peer, { replyTo: sent[0].id, content: { text: 'Поздно' } }, 'late'), true);
  assert.deepEqual(acks, []);
});
