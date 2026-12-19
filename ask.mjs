import { randomUUID } from 'node:crypto';

// Синхронный ask ограничен по времени. Истёкшие ответы не запускают новый ход.
export function bindAsks(client, { waitMs = 30_000 } = {}) {
  const pending = new Map();
  client.on('disconnect', () => {
    for (const entry of pending.values()) entry.finish({ status: 'disconnected' });
  });
  client.on('cancelled', (peerId, id) => {
    const entry = pending.get(id);
    if (entry?.peerId === peerId) entry.finish({ status: 'cancelled' });
  });
  return {
    receive(from, message, deliveryId) {
      if (message.replyTo === undefined) return false;
      const entry = pending.get(message.replyTo);
      const text = message.content?.text;
      if (entry && from.id === entry.peerId && from.origin === 'local' &&
          (message.expectsReply === false || message.expectsReply === undefined) && message.control === undefined &&
          typeof text === 'string' && text.trim() && text.length <= 4000 &&
          message.content.team === undefined && (message.content.attachments === undefined ||
            (Array.isArray(message.content.attachments) && !message.content.attachments.length))) {
        client.ack(deliveryId);
        entry.reply ??= text;
        if (entry.delivered) entry.finish({ status: 'reply', text: entry.reply });
      }
      return true;
    },
    ask(peerId, text, signal) {
      if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
      if (pending.size >= 8) return Promise.resolve({ status: 'busy' });
      const id = randomUUID();
      return new Promise(resolve => {
        const finish = outcome => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve(outcome);
        };
        const cancel = status => {
          if (!pending.has(id)) return;
          finish({ status });
          void client.cancel(id).catch(() => {});
        };
        const abort = () => cancel('aborted');
        const timer = setTimeout(() => cancel('timeout'), waitMs);
        const entry = { peerId, finish };
        pending.set(id, entry);
        signal?.addEventListener('abort', abort, { once: true });
        void client.send(peerId, { id, text, expectsReply: true }).then(result => {
          if (!result.delivered) finish({ status: 'not-delivered', ...(result.code ? { code: result.code } : {}) });
          else if (entry.reply !== undefined) finish({ status: 'reply', text: entry.reply });
          else entry.delivered = true;
        }, () => cancel('send-unknown'));
      });
    },
  };
}
