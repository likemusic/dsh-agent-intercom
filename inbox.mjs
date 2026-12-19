// Локальная очередь. Транспорт вызывает ACK только для принятых сообщений и дублей.
export function createInbox({ allowedPeers, deliver, limit = 16, maxText = 4000 }) {
  const allowed = new Set(allowedPeers);
  const queued = [];
  const seen = new Map();
  let active;

  function pump() {
    if (active || !queued.length) return false;
    // deliver либо принимает сообщение синхронно, либо возвращает false без побочного эффекта.
    const next = queued[0];
    active = next;
    try {
      if (!deliver(next)) { active = undefined; return false; }
    } catch (error) {
      active = undefined;
      throw error;
    }
    queued.shift();
    return true;
  }

  return {
    receive(from, message) {
      if (!allowed.has(from?.id) || typeof from?.id !== 'string' || from.origin !== 'local') return 'not-allowed';
      const { id, replyTo, expectsReply, content } = message ?? {};
      const text = content?.text;
      if (replyTo !== undefined || typeof id !== 'string' || !id || id.length > 128 ||
          typeof text !== 'string' || !text.trim() || text.length > maxText ||
          (expectsReply !== undefined && typeof expectsReply !== 'boolean') || message.control !== undefined ||
          content.control !== undefined || content.team !== undefined ||
          (content.attachments !== undefined && (!Array.isArray(content.attachments) || content.attachments.length))) return 'unsupported';
      const key = JSON.stringify([from.id, id]);
      const request = expectsReply === true;
      const previous = seen.get(key);
      if (previous) return previous.text === text && previous.request === request ? 'duplicate' : 'conflict';
      if (queued.length + Number(!!active) >= limit) return 'full';
      const entry = Object.freeze({ peerId: from.id, id, text, request });
      queued.push(entry);
      seen.set(key, entry);
      if (seen.size > limit * 8) seen.delete(seen.keys().next().value);
      return 'accepted';
    },
    pump,
    cancel(peerId, id) {
      const index = queued.findIndex(entry => entry.request && entry.peerId === peerId && entry.id === id);
      if (index < 0) return false;
      queued.splice(index, 1);
      return true;
    },
    finish(entry) {
      if (!active || active !== entry) return false;
      active = undefined;
      return true;
    },
    get size() { return queued.length + Number(!!active); },
  };
}
