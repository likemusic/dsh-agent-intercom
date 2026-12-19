import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectIntercom } from '../transport.mjs';

const packet = frame => {
  const body = Buffer.from(JSON.stringify(frame));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
};
const registered = { type: 'registered', protocol: 'pi-intercom', version: 4, sessionId: 'dsh-id' };
const local = { id: 'pi-id', origin: 'local' };

async function mock(t, handle, timeoutMs = 1000) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v4-'));
  const path = join(dir, 'broker.sock');
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE()) {
        const end = 4 + buffer.readUInt32BE();
        const frame = JSON.parse(buffer.toString('utf8', 4, end));
        buffer = buffer.subarray(end);
        handle(frame, socket, value => socket.write(packet(value)));
      }
    });
  });
  let connection;
  t.after(async () => {
    connection?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  server.listen(path);
  await once(server, 'listening');
  connection = connectIntercom({ path, session: { name: 'dsh' }, scopeId: 'local-test-scope', timeoutMs });
  return connection;
}

test('v4: фрагменты, сцепленные кадры, локальные сообщения, ACK и replyTo', async t => {
  let acked = false;
  const client = await mock(t, (frame, socket, send) => {
    if (frame.type === 'register') {
      assert.deepEqual(frame, { type: 'register', protocol: 'pi-intercom', version: 4, scopeId: 'local-test-scope', session: { name: 'dsh' } });
      const full = packet(registered);
      socket.write(full.subarray(0, 2));
      socket.write(full.subarray(2, 9));
      socket.write(full.subarray(9));
    } else if (frame.type === 'list') {
      const sessionList = { type: 'sessions', requestId: frame.requestId, sessions: [local, { id: 'remote-id', origin: 'remote' }] };
      const inbound = { type: 'message', from: local, deliveryId: 'delivery-in', message: { id: 'ask-in', content: { text: 'Привет' } } };
      socket.write(Buffer.concat([packet(sessionList), packet({ ...inbound, from: { ...local, origin: 'remote' } }), packet(inbound)]));
    } else if (frame.type === 'message_received') {
      assert.equal(frame.deliveryId, 'delivery-in');
      acked = true;
    } else if (frame.type === 'send') {
      assert.equal(acked, true);
      assert.equal(frame.to, local.id);
      assert.equal(frame.message.replyTo, 'ask-in');
      send({ type: 'delivered', messageId: 'some-other-message', deliveryId: 'delivery-other' });
      send({ type: 'delivery_failed', messageId: frame.message.id, accepted: false, code: 'INVALID_REPLY_TARGET' });
    }
  });
  const seen = [];
  client.on('message', (from, message, deliveryId) => { seen.push([from, message]); client.ack(deliveryId); });
  assert.equal(await client.ready, 'dsh-id');
  assert.deepEqual(await client.list(), [local]);
  assert.deepEqual(seen, [[local, { id: 'ask-in', content: { text: 'Привет' } }]]);
  assert.deepEqual(await client.send(local.id, { text: 'Ответ', replyTo: 'ask-in' }), {
    accepted: false, delivered: false, code: 'INVALID_REPLY_TARGET',
  });
});

test('другой номер версии не регистрирует сеанс', async t => {
  const client = await mock(t, (_, _socket, send) => send({ ...registered, version: 3 }));
  await assert.rejects(client.ready, /Несовместимый/);
  assert.equal(client.id, undefined);
});

test('слишком большой кадр отклоняется по заголовку', async t => {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(1024 * 1024 + 1);
  const client = await mock(t, (_, socket) => socket.write(header));
  await assert.rejects(client.ready, /Несовместимый/);
});

test('обрыв соединения завершает активную операцию', async t => {
  const client = await mock(t, (frame, socket, send) => {
    if (frame.type === 'register') send(registered);
    else socket.end();
  });
  await client.ready;
  await assert.rejects(client.list(), /закрыто/);
  assert.equal(client.id, undefined);
});

test('отмена связывается по ID операции, ID запроса и действию', async t => {
  const client = await mock(t, (frame, _socket, send) => {
    if (frame.type === 'register') return send(registered);
    assert.equal(frame.type, 'cancel_ask');
    const result = { ...frame, type: 'ask_control_result', action: 'cancel', applied: true };
    send({ ...result, messageId: 'some-other-ask' });
    send({ ...result, action: 'defer' });
    send({ ...result, applied: false });
  });
  await client.ready;
  assert.equal(await client.cancel('my-ask'), false);
});

test('пропавший ответ имеет ограниченное ожидание', async t => {
  const client = await mock(t, (frame, _, send) => {
    if (frame.type === 'register') send(registered);
  }, 50);
  await client.ready;
  await assert.rejects(client.list(), /Тайм-аут операции/);
  assert.equal(client.id, 'dsh-id');
});
