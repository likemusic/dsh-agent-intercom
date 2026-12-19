import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { bindAsks } from './ask.mjs';
import { connectIntercom } from './transport.mjs';
import { bindTurns } from './turns.mjs';

export const name = 'dsh-agent-intercom';
export const inject = ['agents', 'tools', 'tuiToast'];
const textParam = description => ({ type: 'string', required: true, description });

export function apply(ctx, config = {}) {
  const configured = config?.allowedPeers;
  if (configured !== undefined && !Array.isArray(configured) && typeof configured !== 'string') {
    throw new Error('DSH Intercom: config.allowedPeers должен быть списком ID или строкой через запятую');
  }
  const peerList = configured !== undefined
    ? (Array.isArray(configured) ? configured : configured.split(','))
    : (process.env.DSH_INTERCOM_ALLOWED_PEERS ?? '').split(',');
  const allowedPeers = new Set(peerList.map(s => typeof s === 'string' ? s.trim() : '').filter(Boolean));
  if (!allowedPeers.size || [...allowedPeers].some(id => !/^[a-zA-Z0-9_-]{1,128}$/.test(id))) {
    throw new Error('Нужен явный список точных ID доверенных сессий: config.allowedPeers или DSH_INTERCOM_ALLOWED_PEERS');
  }
  const name = (typeof config?.name === 'string' && config.name.trim()) || process.env.DSH_INTERCOM_NAME?.trim() || 'dsh-intercom';
  const path = (typeof config?.socket === 'string' && config.socket) || process.env.DSH_INTERCOM_SOCKET || resolve(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi/agent'), 'intercom/broker.sock');
  const scopeId = (typeof config?.scopeId === 'string' && config.scopeId.trim()) || process.env.AGENT_INTERCOM_SCOPE_ID;
  const roots = () => ctx.agents.roots();
  const notify = status => {
    const labels = {
      connected: 'Intercom: подключён', disconnected: 'Intercom: соединение закрыто',
      queued: 'Intercom: входящее в очереди', 'delivery-error': 'Intercom: ход не удалось запустить',
      'reply-delivered': 'Intercom: ответ доставлен', 'reply-failed': 'Intercom: ответ не доставлен',
      'reply-unknown': 'Intercom: доставка ответа не подтверждена',
    };
    try { ctx.tuiToast.show(labels[status], { timeoutMs: 8000 }); } catch { /* TUI может быть недоступен */ }
  };
  let client;
  let asks;
  let turns;
  const visible = async () => (await client.list()).filter(peer => allowedPeers.has(peer.id));
  const register = (suffix, description, parameters, execute) => ctx.tools.register(defineTool({
    name: `dsh_intercom_${suffix}`,
    description,
    parameters,
    output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    timeoutMs: 45_000,
    async execute(args, exec) {
      const all = roots();
      if (all.length !== 1 || exec.agent !== all[0]) return { status: 'not-root' };
      if (!client?.id) return { status: 'disconnected' };
      try { return await execute(args, exec); }
      catch { return { status: 'operation-unknown' }; }
    },
  }));
  const params = { to: textParam('Точный ID локальной сессии из dsh_intercom_list.'), text: textParam('Сообщение без вложений, не более 4000 символов.') };
  async function sendOrAsk({ to, text }, exec, ask) {
    if (!allowedPeers.has(to)) return { status: 'peer-not-allowed' };
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) return { status: 'invalid-text' };
    if (!(await visible()).some(peer => peer.id === to)) return { status: 'peer-not-visible' };
    if (exec.signal?.aborted) return { status: 'aborted' };
    return ask ? asks.ask(to, text, exec.signal) : client.send(to, { text });
  }
  register('list', 'Показать ID своей сессии и разрешённых локальных собеседников в текущей области Intercom.', {}, async () => ({
    id: client.id ?? null,
    peers: (await visible()).map(({ id, name }) => ({ id, ...(typeof name === 'string' ? { name } : {}) })),
  }));
  register('send', 'Отправить сообщение доверенной сессии без ожидания ответа.', params, (args, exec) => sendOrAsk(args, exec, false));
  register('ask', 'Запросить ответ доверенной сессии. Ожидание ограничено 30 секундами.', params, (args, exec) => sendOrAsk(args, exec, true));
  register('reply', 'Ответить на входящий Intercom-запрос текущего хода. Не включай секреты, историю и локальные данные без разрешения.',
    { text: params.text }, ({ text }, exec) => turns.reply(exec.agent, text));

  ctx.on('agent/status', event => turns?.status(event));
  ctx.on('agent/inbox/claimed', event => turns?.claimed(event));
  ctx.on('session/event', (session, event) => turns?.event(session, event));
  ctx.effect(() => {
    const now = Date.now();
    client = connectIntercom({ path, scopeId, session: {
      name, model: 'dsh', cwd: process.cwd(), pid: process.pid, startedAt: now, lastActivity: now,
    } });
    asks = bindAsks(client);
    turns = bindTurns({ client, allowedPeers, roots, notify, makeMessage(text, request) {
      const header = request ? 'Входящий запрос Agent Intercom. Для связанного ответа используй dsh_intercom_reply в этом ходе.' : 'Входящее сообщение Agent Intercom без запроса ответа.';
      return createUserMessage({ source: { kind: 'dsh-agent-intercom' }, content: [{ type: 'text', text: `${header}\n\n${text}` }] });
    } });
    client.on('message', (from, message, deliveryId) => {
      if (!asks.receive(from, message, deliveryId)) turns.receive(from, message, deliveryId);
    });
    client.on('disconnect', () => notify('disconnected'));
    void client.ready.then(() => notify('connected'), () => {});
    return () => client.close();
  });
}
