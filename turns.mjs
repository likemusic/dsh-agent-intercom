import { createInbox } from './inbox.mjs';

// Пока один корневой агент и один входящий ход. Смена сессии не переносит очередь.
export function bindTurns({ client, allowedPeers, roots, makeMessage, notify = () => {} }) {
  let binding;
  let active;
  let stopped = false;
  let scheduled = false;
  const inbox = createInbox({ allowedPeers, deliver(entry) {
    const [agent] = roots();
    if (!matches(agent) || agent.status !== 'idle') return false;
    const input = makeMessage(entry.text, entry.request);
    active = { entry, inputId: input.id };
    try { agent.followup(input); }
    catch (error) { active = undefined; throw error; }
    return true;
  } });

  function matches(agent) {
    const all = roots();
    return !stopped && all.length === 1 && agent === all[0] && agent === binding?.agent && agent.session === binding.session;
  }

  function pump() {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (stopped) return;
      try { inbox.pump(); }
      catch {
        // Не повторяем followup после исключения: он мог уже поставить сообщение.
        stopped = true;
        client.close();
        notify('delivery-error');
      }
    });
  }

  function finish(state) {
    if (active !== state) return;
    inbox.finish(state.entry);
    active = undefined;
    pump();
  }

  client.on('disconnect', () => { stopped = true; active = undefined; });
  client.on('cancelled', (peerId, id) => {
    inbox.cancel(peerId, id);
    if (active?.entry.peerId === peerId && active?.entry.id === id) active.cancelled = true;
  });

  return {
    receive(from, message, deliveryId) {
      const all = roots();
      if (stopped || all.length !== 1 || !all[0].session || (binding && !matches(all[0]))) return;
      const result = inbox.receive(from, message);
      if (result !== 'accepted' && result !== 'duplicate') return;
      binding ??= { agent: all[0], session: all[0].session };
      client.ack(deliveryId);
      if (result === 'accepted') { pump(); notify('queued'); }
    },
    status({ agent, status }) {
      if (!matches(agent) || status !== 'idle') return;
      // Если ход прервали до claim, запись могла остаться в родной очереди DSH.
      // Не ставим следующий запрос и не повторяем текущий: это могло бы запустить оба позже.
      if (active && active.turn === undefined) {
        stopped = true;
        client.close();
        notify('delivery-error');
        return;
      }
      pump();
    },
    claimed({ agent, message, turn }) {
      if (matches(agent) && active && active.inputId === message.id) active.turn ??= turn;
    },
    event(session, { type, data }) {
      const state = active;
      if (!state || session !== binding?.session || state.turn === undefined) return;
      if (type === 'user/message' && data.id === state.inputId) state.recorded = true;
      if (type !== 'turn/end' || data.turn !== state.turn) return;
      finish(state);
      if (!state.entry.request || state.cancelled || state.replied || !['error', 'aborted'].includes(data.reason?.kind)) return;
      const text = data.reason.error?.code === 'RATE_LIMIT' ? 'DSH: лимит модели (429).' : 'DSH: ход не завершился.';
      void client.send(state.entry.peerId, { text, replyTo: state.entry.id }).then(
        result => notify(result.delivered ? 'reply-delivered' : 'reply-failed'), () => notify('reply-failed'),
      );
    },
    async reply(agent, text) {
      const state = active;
      if (!matches(agent) || !state?.entry.request || !state.recorded || state.cancelled || state.replied) {
        return { status: 'no-active-request' };
      }
      if (typeof text !== 'string' || !text.trim() || text.length > 4000) return { status: 'invalid-text' };
      // Успех доставки может потеряться при обрыве, поэтому не повторяем автоматически.
      state.replied = true;
      try {
        const result = await client.send(state.entry.peerId, { text, replyTo: state.entry.id });
        notify(result.delivered ? 'reply-delivered' : 'reply-failed');
        if (result.delivered) return { status: 'delivered' };
        return result.code ? { status: 'not-delivered', code: result.code } : { status: 'not-delivered' };
      } catch {
        notify('reply-unknown');
        return { status: 'delivery-unknown' };
      }
    },
  };
}
