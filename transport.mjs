import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';

const protocol = 'pi-intercom';
const version = 4;
const maxFrame = 1024 * 1024;
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const invalid = () => new Error('Несовместимый кадр Agent Intercom v4');

// Читаем заголовок и тело отдельно: память ограничена размером одного кадра.
function decoder(accept) {
  const header = Buffer.alloc(4);
  let body;
  let offset = 0;
  return chunk => {
    while (chunk.length) {
      const target = body ?? header;
      const size = Math.min(chunk.length, target.length - offset);
      chunk.copy(target, offset, 0, size);
      chunk = chunk.subarray(size);
      offset += size;
      if (offset !== target.length) continue;
      offset = 0;
      if (!body) {
        const length = header.readUInt32BE();
        if (!length || length > maxFrame) throw invalid();
        body = Buffer.allocUnsafe(length);
      } else {
        const payload = body;
        body = undefined;
        let frame;
        try { frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); }
        catch { throw invalid(); }
        if (!accept(frame)) return;
      }
    }
  };
}

// Один экземпляр — одно соединение. Нет автозапуска брокера, TCP или повторной отправки.
export function connectIntercom({ path, scopeId, session, timeoutMs = 10_000 }) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || process.platform === 'win32') {
    throw new TypeError('Нужен абсолютный путь к локальному Unix-сокету');
  }
  if (scopeId !== undefined && (typeof scopeId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(scopeId))) {
    throw new TypeError('Некорректный Agent Intercom scope');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RangeError('Некорректный тайм-аут');
  const socket = createConnection({ path });
  const events = new EventEmitter();
  const pending = new Map();
  let id;
  let closed = false;
  const ready = Promise.withResolvers();
  const handshake = setTimeout(() => stop(new Error('Тайм-аут регистрации Agent Intercom')), timeoutMs);

  function write(frame) {
    const payload = Buffer.from(JSON.stringify(frame));
    if (closed || payload.length > maxFrame || socket.writableLength + payload.length + 4 > 2 * maxFrame) {
      throw new Error('Сокет Agent Intercom недоступен или перегружен');
    }
    const packet = Buffer.allocUnsafe(4 + payload.length);
    packet.writeUInt32BE(payload.length);
    payload.copy(packet, 4);
    socket.write(packet);
  }

  function stop(error = new Error('Соединение Agent Intercom закрыто')) {
    if (closed) return;
    closed = true;
    socket.destroy();
    clearTimeout(handshake);
    ready.reject(error);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    events.emit('disconnect');
  }

  function settle(key, value) {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }

  function request(key, frame) {
    if (closed || !id) return Promise.reject(new Error('Нет регистрации Agent Intercom'));
    if (pending.size >= 32 || pending.has(key)) return Promise.reject(new Error('Очередь операций Agent Intercom занята'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(new Error('Тайм-аут операции Agent Intercom'));
      }, timeoutMs);
      pending.set(key, { resolve, reject, timer, frame });
      try { write(frame); }
      catch (error) {
        pending.delete(key);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  const consume = decoder(frame => {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') throw invalid();
    if (!id) {
      if (frame.type !== 'registered' || frame.protocol !== protocol || frame.version !== version ||
          !isId(frame.sessionId) || frame.access !== undefined || frame.remoteAccess !== undefined || frame.boss !== undefined) throw invalid();
      id = frame.sessionId;
      clearTimeout(handshake);
      ready.resolve(id);
    } else {
      switch (frame.type) {
        case 'registered':
        case 'error':
          throw invalid();
        case 'sessions':
          if (!isId(frame.requestId) || !Array.isArray(frame.sessions)) throw invalid();
          settle(`list:${frame.requestId}`, frame.sessions.filter(peer => peer?.origin === 'local' && isId(peer.id)));
          break;
        case 'message':
          if (!isId(frame.deliveryId) || !isId(frame.from?.id) || !isId(frame.message?.id)) throw invalid();
          if (frame.from.origin === 'local') events.emit('message', frame.from, frame.message, frame.deliveryId);
          break;
        case 'delivered':
        case 'delivery_failed': {
          const delivered = frame.type === 'delivered';
          if (!isId(frame.messageId) || (delivered ? !isId(frame.deliveryId) :
            typeof frame.accepted !== 'boolean' || typeof frame.code !== 'string')) throw invalid();
          settle(`send:${frame.messageId}`, {
            accepted: delivered || frame.accepted,
            delivered,
            ...(delivered ? {} : { code: /^[A-Z][A-Z_]{1,63}$/.test(frame.code) ? frame.code : 'DELIVERY_FAILED' }),
          });
          break;
        }
        case 'ask_control_result': {
          const key = `cancel:${frame.requestId}`;
          const entry = pending.get(key);
          if (entry && frame.action === 'cancel' && frame.messageId === entry.frame.messageId && typeof frame.applied === 'boolean') {
            settle(key, frame.applied);
          }
          break;
        }
        case 'ask_cancelled':
          if (isId(frame.fromSessionId) && isId(frame.messageId)) events.emit('cancelled', frame.fromSessionId, frame.messageId);
          break;
      }
    }
    return !closed;
  });
  socket.once('connect', () => {
    try { write({ type: 'register', protocol, version, session, scopeId }); }
    catch (error) { stop(error); }
  });
  socket.on('data', data => {
    try { consume(data); } catch { stop(invalid()); }
  });
  socket.on('error', () => stop(new Error('Ошибка локального сокета Agent Intercom')));
  socket.once('close', () => stop());

  return {
    ready: ready.promise,
    get id() { return closed ? undefined : id; },
    on: events.on.bind(events),
    list() {
      const requestId = randomUUID();
      return request(`list:${requestId}`, { type: 'list', requestId });
    },
    send(to, { id: messageId = randomUUID(), text, replyTo, expectsReply = false }) {
      if (!isId(to) || !isId(messageId) || typeof text !== 'string' || !text.trim() || text.length > 4000 ||
          (replyTo !== undefined && (!isId(replyTo) || expectsReply)) || typeof expectsReply !== 'boolean') {
        return Promise.reject(new TypeError('Некорректное сообщение Agent Intercom'));
      }
      return request(`send:${messageId}`, {
        type: 'send', to, message: { id: messageId, timestamp: Date.now(), replyTo, expectsReply, content: { text } },
      });
    },
    ack(deliveryId) {
      if (!closed && id && isId(deliveryId)) write({ type: 'message_received', deliveryId });
    },
    cancel(messageId) {
      if (!isId(messageId)) return Promise.reject(new TypeError('Некорректный ID запроса'));
      const requestId = randomUUID();
      return request(`cancel:${requestId}`, { type: 'cancel_ask', requestId, messageId });
    },
    close() { stop(); },
  };
}
