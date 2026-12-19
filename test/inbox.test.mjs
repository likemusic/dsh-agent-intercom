import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInbox } from '../inbox.mjs';

const peer = { id: 'pi', origin: 'local' };
const message = (id, text = id) => ({ id, expectsReply: true, content: { text } });

test('повторяемая очередь сохраняет порядок и не перекрывает активную доставку', () => {
  const active = [];
  const inbox = createInbox({ allowedPeers: ['pi'], deliver: entry => active.push(entry) });
  assert.equal(inbox.receive(peer, message('one')), 'accepted');
  assert.equal(inbox.pump(), true);
  assert.equal(inbox.receive(peer, message('two')), 'accepted');
  assert.equal(inbox.pump(), false);
  assert.equal(inbox.finish({ ...active[0] }), false);
  assert.equal(inbox.finish(active[0]), true);
  assert.equal(inbox.pump(), true);
  assert.deepEqual(active.map(entry => entry.id), ['one', 'two']);
  assert.equal(inbox.finish(active[1]), true);
  assert.equal(inbox.size, 0);
});

test('повтор не создаёт новый ход, конфликт и переполнение не принимаются', () => {
  const inbox = createInbox({ allowedPeers: ['pi'], limit: 1, deliver: () => true });
  assert.equal(inbox.receive(peer, message('one')), 'accepted');
  assert.equal(inbox.pump(), true);
  assert.equal(inbox.receive(peer, message('one')), 'duplicate');
  assert.equal(inbox.receive(peer, message('one', 'другой текст')), 'conflict');
  assert.equal(inbox.receive(peer, message('two')), 'full');
});

test('не принимает чужого отправителя, удалённое происхождение и ответ вместо запроса', () => {
  const inbox = createInbox({ allowedPeers: ['pi'], deliver: () => true });
  assert.equal(inbox.receive({ id: 'codex' }, message('one')), 'not-allowed');
  assert.equal(inbox.receive({ ...peer, origin: 'remote' }, message('one')), 'not-allowed');
  assert.equal(inbox.receive(peer, { ...message('one'), replyTo: 'ask' }), 'unsupported');
  assert.equal(inbox.size, 0);
});

test('если DSH не принял сообщение, очередь не теряет его', () => {
  let ready = false;
  const inbox = createInbox({ allowedPeers: ['pi'], deliver: () => ready });
  inbox.receive(peer, message('one'));
  assert.equal(inbox.pump(), false);
  assert.equal(inbox.size, 1);
  ready = true;
  assert.equal(inbox.pump(), true);
});
