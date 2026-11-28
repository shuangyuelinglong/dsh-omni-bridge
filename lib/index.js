/**
 * dsh-omni-bridge — Host half.
 *
 * Multi-channel message bridge for DeepSeek Harness (DSH): routes WeChat
 * (ClawBot/iLink), QQ and Feishu (Lark) chat messages to a DSH agent and
 * relays the agent's replies back to the sender.
 *
 * This fork is adapted to DSH 0.2.2-rc.5 (upstream targeted 0.1.x):
 * - `sessionPersistence.readFrom()` no longer exists: sessions are checked
 *   with `stat()` and replies are taken from the post-commit `session/event`
 *   feed instead of polling the log.
 * - HTTP channel calls use the host process `fetch` instead of spawning a
 *   node subprocess per request.
 * - The configuration file is read and written with `node:fs/promises`.
 * - Long-lived QQ / Feishu gateway children are started from `lib/*.cjs` with
 *   fully specified stdio (0.2.x applies no stdio defaults) and line-pumped
 *   from a real pipe.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG = {
  runtime: { provider: '', model: '', cwd: '', annotate: true },
  channels: {
    weixin: { enabled: false, baseUrl: 'https://ilinkai.weixin.qq.com', botToken: '', botId: '', userId: '', defaultTarget: '', allowedUsers: [], allowAll: false },
    qq: { enabled: false, appId: '', secret: '', allowedUsers: [], allowAll: false },
    feishu: { enabled: false, appId: '', appSecret: '', domain: 'feishu', requireMention: true, allowedUsers: [], allowAll: false },
  },
};

const DSH_HOME = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || join(homedir(), '.dsh');
const CONFIG_PATH = join(DSH_HOME, 'omni-bridge-config.json');
const CHANNELS = ['weixin', 'qq', 'feishu'];
const SESSION_ID_PREFIX = 'omni-bridge-';
const GATEWAY_SCRIPTS = {
  qq: fileURLToPath(new URL('./qq-ws.cjs', import.meta.url)),
  feishu: fileURLToPath(new URL('./feishu-ws.cjs', import.meta.url)),
};

/**
 * Per-session system prompt section registered into the bridge agent's scoped
 * context, so a full-capability agent still behaves as a remote assistant.
 */
const BRIDGE_SYSTEM_PROMPT = `## 远程 IM 桥接（omni-bridge）

本会话由 DSH 的 omni-bridge 插件接入即时通讯（微信 ClawBot / QQ / 飞书）。用户是在手机上远程指挥你操作这台电脑，回复会以纯文本发回聊天软件。

- 每条消息可能带 \`[渠道|from:<发送者ID>]\` 前缀；发送者不一定是账号主人。
- 回复保持简短：先给结论或结果，再按需列要点；长内容分条发送，不要依赖 Markdown 表格。
- 你截取的屏幕画面、图片和文件无法回传给用户；需要让用户看到时，用文字准确描述关键内容（窗口、文字、位置）。
- 多步骤任务可以分多条消息汇报进度；完成或失败都必须明确说明结果和原因。
- 删除/覆盖/外发文件、关机重启、支付、账号或权限变更等不可逆或高风险操作，先说明将执行的动作并等待用户确认，除非用户已经明确授权整类操作。
- 没有新指令时不要主动发起后台任务；用户长时间未回复时保持待命。
- 当前工作目录与文件策略以运行时上下文为准；操作其他目录时使用绝对路径。`;

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepMerge(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return target;
  const out = {};
  for (const key in target) out[key] = target[key];
  for (const key in patch) {
    if (patch[key] !== null && typeof patch[key] === 'object' && !Array.isArray(patch[key])
      && target[key] !== null && typeof target[key] === 'object' && !Array.isArray(target[key])) {
      out[key] = deepMerge(target[key], patch[key]);
    } else {
      out[key] = patch[key];
    }
  }
  return out;
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new Error('request body too large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (error) { return null; }
}

function extractText(content) {
  if (!Array.isArray(content)) return '';
  return content.map(function (block) { return block && block.type === 'text' ? (block.text || '') : ''; }).join('').trim();
}

export const name = 'dsh-omni-bridge';
export const inject = ['subprocess', 'agents', 'sessionPersistence', 'timer', 'sandboxPolicy'];

export function apply(ctx) {
  const subprocess = ctx.get('subprocess');
  const agents = ctx.get('agents');
  const persistence = ctx.get('sessionPersistence');

  let config = deepClone(DEFAULT_CONFIG);

  function workspaceRoot() {
    const runtime = config.runtime || {};
    if (typeof runtime.cwd === 'string' && runtime.cwd.trim()) return runtime.cwd.trim();
    const policy = ctx.get('sandboxPolicy');
    if (policy && typeof policy.workspaceRoot === 'string' && policy.workspaceRoot) return policy.workspaceRoot;
    return process.cwd();
  }

  /** Absolute executable spec for a helper node process in this host. */
  function spawnSpec(args, stdio) {
    const spec = { argv: [process.execPath, ...args], cwd: workspaceRoot(), stdio, graceMs: 2000 };
    // The Desktop host runs inside Electron: the same binary is a plain Node
    // runtime when ELECTRON_RUN_AS_NODE is set. A CLI host already is node.
    if (typeof process.versions.electron === 'string') {
      spec.env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
    }
    return spec;
  }

  // ---------------------------------------------------------------- HTTP
  async function http(request) {
    const method = (request && request.method) || 'GET';
    const headers = Object.assign({}, (request && request.headers) || {});
    let body;
    if (request && request.body !== undefined) {
      body = JSON.stringify(request.body);
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }
    try {
      const response = await fetch(request.url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      return { ok: true, result: { status: response.status, body: text } };
    } catch (error) {
      return { ok: false, error: '网络请求失败: ' + ((error && error.message) || String(error)) };
    }
  }

  // ------------------------------------------------------------ config IO
  async function loadConfig() {
    try {
      const raw = await readFile(CONFIG_PATH, 'utf8');
      config = deepMerge(config, JSON.parse(raw));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        console.warn('[bridge] 读取配置失败:', (error && error.message) || String(error));
      }
    }
  }

  async function persistConfig() {
    try {
      await mkdir(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
      await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      console.warn('[bridge] 保存配置失败:', (error && error.message) || String(error));
    }
  }

  // ------------------------------------- 微信 ClawBot（iLink，拉模式）
  function randomUin() {
    return btoa(String((Math.random() * 0xffffffff) >>> 0));
  }

  function weixinHeaders(token) {
    const headers = { 'content-type': 'application/json', AuthorizationType: 'ilink_bot_token', 'X-WECHAT-UIN': randomUin() };
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  function wxBase(channel) {
    return (channel && channel.baseUrl) || 'https://ilinkai.weixin.qq.com';
  }

  async function getWeixinQr() {
    const response = await http({ method: 'GET', url: 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3', headers: {} });
    if (!response.ok) return response;
    if (response.result.status < 200 || response.result.status >= 300) return { ok: false, error: '获取二维码失败 HTTP ' + response.result.status };
    const body = safeJson(response.result.body);
    if (!body) return { ok: false, error: '获取二维码返回异常' };
    if (body.ret !== undefined && body.ret !== 0) return { ok: false, error: '获取二维码 ret=' + body.ret };
    return { ok: true, qrcode: body.qrcode, url: body.qrcode_img_content || '' };
  }

  async function pollWeixinQr(qrcode) {
    const response = await http({ method: 'GET', url: 'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=' + qrcode, headers: { 'iLink-App-ClientVersion': '1' } });
    if (!response.ok) return response;
    if (response.result.status < 200 || response.result.status >= 300) return { ok: false, error: '查询二维码状态失败 HTTP ' + response.result.status };
    const body = safeJson(response.result.body);
    if (!body) return { ok: false, error: '查询二维码状态返回异常' };
    return { ok: true, status: body.status || '', botToken: body.bot_token || '', botId: body.ilink_bot_id || body.bot_id || '', userId: body.ilink_user_id || '', baseUrl: body.baseurl || '' };
  }

  async function sendWeixin(channel, text, target, contextToken) {
    if (!channel.botToken) return { ok: false, error: '未配置微信 botToken' };
    const to = target || channel.defaultTarget;
    if (!to) return { ok: false, error: '未指定接收人' };
    const clientId = 'omni-' + ((Math.random() * 0xffffffff) >>> 0).toString(16);
    const message = { to_user_id: to, message_type: 2, message_state: 2, client_id: clientId, item_list: [{ type: 1, text_item: { text: text } }] };
    if (contextToken) message.context_token = contextToken;
    const response = await http({ method: 'POST', url: wxBase(channel) + '/ilink/bot/sendmessage', headers: weixinHeaders(channel.botToken), body: { msg: message, base_info: { channel_version: '1.0.2' } } });
    if (!response.ok) return response;
    if (response.result.status < 200 || response.result.status >= 300) return { ok: false, error: '微信发送失败 HTTP ' + response.result.status };
    const body = safeJson(response.result.body);
    if (body && body.ret !== undefined && body.ret !== 0) return { ok: false, error: '微信返回 ret=' + body.ret + ' errmsg=' + (body.errmsg || '') };
    return { ok: true, channel: 'weixin', status: response.result.status, ret: body ? body.ret : undefined };
  }

  async function getWeixinUpdates(channel, cursor) {
    const response = await http({ method: 'POST', url: wxBase(channel) + '/ilink/bot/getupdates', headers: weixinHeaders(channel.botToken), body: { get_updates_buf: cursor || '', base_info: { channel_version: '1.0.2' } } });
    if (!response.ok) return response;
    if (response.result.status < 200 || response.result.status >= 300) return { ok: false, error: 'getupdates HTTP ' + response.result.status };
    const body = safeJson(response.result.body);
    if (!body) return { ok: false, error: 'getupdates 返回异常' };
    return { ok: true, data: body };
  }

  // ------------------------------------------------------- QQ Bot (官方)
  async function qqToken(channel) {
    if (!channel.appId || !channel.secret) return { ok: false, error: '未配置 QQ appId/secret' };
    const response = await http({ method: 'POST', url: 'https://bots.qq.com/app/getAppAccessToken', headers: { 'content-type': 'application/json' }, body: { appId: channel.appId, clientSecret: channel.secret } });
    if (!response.ok) return response;
    const body = safeJson(response.result.body);
    if (!body || !body.access_token) return { ok: false, error: 'QQ 获取 token 失败: ' + (response.result.body || '').slice(0, 200) };
    return { ok: true, token: body.access_token };
  }

  async function sendQQ(channel, text, target, msgId, isGroup) {
    const token = await qqToken(channel);
    if (!token.ok) return token;
    if (!target) return { ok: false, error: '未指定 QQ 目标 openid/群' };
    const segment = isGroup ? 'groups' : 'users';
    const body = { content: text, msg_type: 0 };
    if (msgId) body.msg_id = msgId;
    const response = await http({ method: 'POST', url: 'https://api.sgroup.qq.com/v2/' + segment + '/' + target + '/messages', headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token.token }, body: body });
    if (!response.ok) return response;
    const status = response.result.status;
    if (status >= 200 && status < 300) return { ok: true, channel: 'qq', status: status };
    return { ok: false, error: 'QQ 返回 HTTP ' + status + ': ' + (response.result.body || '').slice(0, 300) };
  }

  // ------------------------------------------------------ 飞书 Bot (Lark)
  function feishuBase(channel) {
    return (channel && channel.domain === 'lark') ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  }

  async function feishuToken(channel) {
    if (!channel.appId || !channel.appSecret) return { ok: false, error: '未配置飞书 appId/appSecret' };
    const base = feishuBase(channel);
    const response = await http({ method: 'POST', url: base + '/open-apis/auth/v3/tenant_access_token/internal', headers: { 'content-type': 'application/json' }, body: { app_id: channel.appId, app_secret: channel.appSecret } });
    if (!response.ok) return response;
    const body = safeJson(response.result.body);
    if (!body || body.code !== 0 || !body.tenant_access_token) return { ok: false, error: '飞书获取 token 失败: ' + (response.result.body || '').slice(0, 200) };
    return { ok: true, token: body.tenant_access_token, base: base };
  }

  async function sendFeishu(channel, text, target, receiveIdType, msgId) {
    const token = await feishuToken(channel);
    if (!token.ok) return token;
    if (!target) return { ok: false, error: '未指定飞书接收人/群' };
    const base = token.base;
    const body = { content: JSON.stringify({ text: text }), msg_type: 'text' };
    let response;
    if (msgId) {
      response = await http({ method: 'POST', url: base + '/open-apis/im/v1/messages/' + msgId + '/reply', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token.token }, body: body });
    } else {
      response = await http({ method: 'POST', url: base + '/open-apis/im/v1/messages?receive_id_type=' + encodeURIComponent(receiveIdType || 'open_id'), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token.token }, body: Object.assign({ receive_id: target }, body) });
    }
    if (!response.ok) return response;
    const status = response.result.status;
    if (status >= 200 && status < 300) return { ok: true, channel: 'feishu', status: status };
    return { ok: false, error: '飞书发送失败 HTTP ' + status + ': ' + (response.result.body || '').slice(0, 300) };
  }

  // -------------------------------------------------------- 发送者白名单
  function isAuthorized(channel, senderId) {
    const channelConfig = config.channels[channel];
    if (!channelConfig) return false;
    if (channelConfig.allowAll) return true;
    const list = Array.isArray(channelConfig.allowedUsers) ? channelConfig.allowedUsers : [];
    return list.some(function (user) { return String(user) === String(senderId); });
  }

  function sendUnauthorized(channel, target, isGroup, msgId) {
    const channelConfig = config.channels[channel];
    if (!channelConfig) return;
    lastUnauthorized[channel] = String(target || '');
    console.log('[bridge] unauthorized ' + channel + ' sender=' + target);
    const message = '⚠️ 未授权用户，消息已忽略 / Unauthorized sender, message ignored.';
    if (channel === 'weixin') sendWeixin(channelConfig, message, target, msgId).then(function (result) { console.log('[bridge] wx unauth', JSON.stringify(result)); });
    else if (channel === 'qq') sendQQ(channelConfig, message, target, msgId, isGroup).then(function (result) { console.log('[bridge] qq unauth', JSON.stringify(result)); });
    else if (channel === 'feishu') sendFeishu(channelConfig, message, target, isGroup ? 'chat_id' : 'open_id', msgId).then(function (result) { console.log('[bridge] fs unauth', JSON.stringify(result)); });
  }

  // ---------------------------------------------------------- 会话桥接
  const bridgeHandles = [];
  const ensuring = new Map();
  const routeDisposers = [];
  const channelContext = {
    weixin: { target: '', contextToken: '' },
    qq: { target: '', msgId: '', isGroup: false },
    feishu: { target: '', receiveIdType: '', msgId: '' },
  };
  const seenWxMsg = new Set();
  /** Diagnostics for the settings page / support: last rejected sender per channel. */
  const lastUnauthorized = { weixin: '', qq: '', feishu: '' };
  let relayCount = 0;

  function channelOfSessionId(sessionId) {
    if (typeof sessionId !== 'string') return undefined;
    for (const channel of CHANNELS) {
      if (sessionId === SESSION_ID_PREFIX + channel) return channel;
    }
    return undefined;
  }

  const CHANNEL_LABELS = { weixin: '微信', qq: 'QQ', feishu: '飞书' };

  /** Build the identified user message the 0.2.x Agent API expects. */
  function makeUserMessage(text, channel, senderId) {
    const annotate = !(config.runtime && config.runtime.annotate === false);
    const label = CHANNEL_LABELS[channel] || channel;
    const prefix = annotate ? '[' + label + (senderId ? '|from:' + senderId : '') + '] ' : '';
    return {
      id: 'bridge-' + channel + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e9),
      role: 'user',
      content: [{ type: 'text', text: prefix + text }],
      source: { kind: 'user' },
    };
  }

  async function sessionSnapshot(sessionId) {
    if (!persistence || typeof persistence.stat !== 'function') return undefined;
    try {
      return await persistence.stat(sessionId);
    } catch (error) {
      console.warn('[bridge] 查询会话失败:', (error && error.message) || String(error));
      return undefined;
    }
  }

  /** Bridge runtime route: explicit config first, deployment default model second. */
  function resolveRoute() {
    const runtime = config.runtime || {};
    const route = {};
    if (runtime.provider) route.provider = String(runtime.provider);
    if (runtime.model) route.model = String(runtime.model);
    if (route.provider && route.model) return route;
    const defaults = ctx.get('agentDefaultModel');
    if (defaults && typeof defaults.currentSelection === 'function') {
      try {
        const selection = defaults.currentSelection();
        if (selection && selection.provider && selection.model) {
          route.provider = route.provider || selection.provider;
          route.model = route.model || selection.model;
          if (selection.reasoningEffort && !route.reasoningEffort) route.reasoningEffort = selection.reasoningEffort;
        }
      } catch (error) { /* no deployment default yet */ }
    }
    return route;
  }

  /**
   * Mount the deployment's agent preset into the bridge agent, the same
   * composition a GUI session gets, so the bridge keeps the full capability
   * set (file tools, web, subagents, skills, ...) instead of only the bare
   * root plugin composition. A bridge-specific prompt section is registered
   * afterwards to describe the remote-assistant channel.
   */
  async function composeAgentSetup(presetId) {
    let agentPresets;
    let resolvedId;
    let mountPreset;
    try {
      agentPresets = ctx.get('agentPresets');
      if (agentPresets && typeof agentPresets.resolve === 'function' && typeof agentPresets.mount === 'function') {
        const resolved = await agentPresets.resolve(presetId);
        resolvedId = resolved && resolved.id;
        if (resolvedId) mountPreset = function (agentCtx) { return agentPresets.mount(agentCtx, resolvedId); };
      }
    } catch (error) {
      console.warn('[bridge] agent preset 解析失败，使用根组合:', (error && error.message) || String(error));
    }
    const setup = async function (agentCtx) {
      if (mountPreset) {
        try { await mountPreset(agentCtx); } catch (error) { console.error('[bridge] agent preset 挂载失败:', (error && error.message) || String(error)); }
      }
      try {
        const systemPrompt = agentCtx && typeof agentCtx.get === 'function' ? agentCtx.get('systemPrompt') : undefined;
        if (systemPrompt && typeof systemPrompt.section === 'function') {
          systemPrompt.section({ name: 'omni-bridge-remote-assistant', order: 907, text: BRIDGE_SYSTEM_PROMPT });
        }
      } catch (error) {
        console.warn('[bridge] 桥接提示词注册失败:', (error && error.message) || String(error));
      }
    };
    return { agentPreset: resolvedId, setup: setup };
  }

  async function ensureAgent(channel) {
    if (!agents) return null;
    const sessionId = SESSION_ID_PREFIX + channel;
    const live = agents.get(sessionId);
    if (live) return live;
    const pending = ensuring.get(sessionId);
    if (pending) return pending;
    const task = (async function () {
      const agentOptions = resolveRoute();
      const hasAgentOptions = Boolean(agentOptions.provider && agentOptions.model);
      try {
        const snapshot = await sessionSnapshot(sessionId);
        let handle;
        if (snapshot) {
          const recordedPreset = snapshot.header && snapshot.header.agentPreset ? snapshot.header.agentPreset : undefined;
          const composition = await composeAgentSetup(recordedPreset);
          const resumeOptions = { resumeSessionId: sessionId, setup: composition.setup };
          if (hasAgentOptions) resumeOptions.agentOptions = agentOptions;
          handle = await agents.resume(resumeOptions);
        } else {
          const composition = await composeAgentSetup(undefined);
          const createOptions = { sessionId: sessionId, meta: { cwd: workspaceRoot() }, setup: composition.setup };
          if (composition.agentPreset) createOptions.meta.agentPreset = composition.agentPreset;
          if (hasAgentOptions) createOptions.agentOptions = agentOptions;
          handle = await agents.create(createOptions);
        }
        bridgeHandles.push(handle);
        console.log('[bridge] 会话就绪: ' + sessionId + (snapshot ? ' (resume)' : ' (create)'));
        return handle.agent;
      } catch (error) {
        console.error('[bridge] 会话失败', channel, (error && error.message) || String(error));
        return null;
      }
    })();
    ensuring.set(sessionId, task);
    task.finally(function () { ensuring.delete(sessionId); }).catch(function () {});
    return task;
  }

  function relayToChannel(channel, text) {
    const channelConfig = config.channels[channel];
    if (!channelConfig || !channelConfig.enabled) return;
    const context = channelContext[channel] || {};
    if (channel === 'weixin') {
      const target = context.target || channelConfig.defaultTarget;
      if (target) sendWeixin(channelConfig, text, target, context.contextToken).then(function (result) { console.log('[bridge] wx send', JSON.stringify(result)); });
    } else if (channel === 'qq') {
      if (context.target) sendQQ(channelConfig, text, context.target, context.msgId, context.isGroup).then(function (result) { console.log('[bridge] qq send', JSON.stringify(result)); });
    } else if (channel === 'feishu') {
      if (context.target) sendFeishu(channelConfig, text, context.target, context.receiveIdType, context.msgId).then(function (result) { console.log('[bridge] fs send', JSON.stringify(result)); });
    }
  }

  function followup(channel, text, senderId) {
    ensureAgent(channel).then(function (agent) {
      if (!agent) return;
      try {
        agent.followup(makeUserMessage(text, channel, senderId));
      } catch (error) {
        console.error('[bridge] 投递失败', channel, (error && error.message) || String(error));
      }
    }).catch(function (error) {
      console.error('[bridge] 投递失败', channel, (error && error.message) || String(error));
    });
  }

  // DSH 0.2.x main path: the post-commit session event feed replaces log polling.
  ctx.on('session/event', function (session, event) {
    try {
      const channel = channelOfSessionId(session && session.id);
      if (!channel || !event || event.type !== 'assistant/message') return;
      const text = extractText(event.data && event.data.message && event.data.message.content);
      if (text) { relayCount += 1; relayToChannel(channel, text); }
    } catch (error) {
      console.error('[bridge] 中继异常:', (error && error.message) || String(error));
    }
  });

  // ------------------------------------------------- QQ / 飞书长连接子进程
  let qqWsHandle = null;
  let feishuWsHandle = null;

  function stopGateway(name) {
    const handle = name === 'qq' ? qqWsHandle : feishuWsHandle;
    if (!handle) return;
    if (name === 'qq') qqWsHandle = null; else feishuWsHandle = null;
    try { handle.terminate(); } catch (error) { /* already exited */ }
  }

  function pumpLines(handle, label, onLine) {
    const output = handle && handle.stdout;
    if (!output) {
      console.warn('[bridge] ' + label + ' 子进程缺少 stdout 管道');
      return;
    }
    let buffer = '';
    output.setEncoding('utf8');
    output.on('data', function (chunk) {
      buffer += chunk;
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try { onLine(line); } catch (error) { console.error('[bridge] ' + label + ' 事件处理失败:', (error && error.message) || String(error)); }
      }
      if (buffer.length > 1024 * 1024) buffer = '';
    });
    output.on('error', function (error) {
      console.error('[bridge] ' + label + ' 输出流错误:', (error && error.message) || String(error));
    });
    const errorOutput = handle.stderr;
    if (errorOutput) {
      errorOutput.setEncoding('utf8');
      errorOutput.on('data', function (chunk) {
        const text = String(chunk).trim();
        if (text) console.warn('[bridge] ' + label + ' stderr: ' + text.slice(0, 500));
      });
    }
  }

  function spawnGateway(scriptPath, payload) {
    return subprocess.spawn(spawnSpec([scriptPath, JSON.stringify(payload)], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }));
  }

  function handleQQEvent(event) {
    if (event.type === 'c2c') {
      channelContext.qq.target = event.openid || '';
      channelContext.qq.msgId = event.msgId || '';
      channelContext.qq.isGroup = false;
      if (event.content) {
        if (isAuthorized('qq', event.openid)) followup('qq', event.content, event.openid);
        else sendUnauthorized('qq', event.openid, false, event.msgId);
      }
    } else if (event.type === 'group') {
      channelContext.qq.target = event.groupId || '';
      channelContext.qq.msgId = event.msgId || '';
      channelContext.qq.isGroup = true;
      if (event.content) {
        if (isAuthorized('qq', event.openid)) followup('qq', event.content, event.openid);
        else sendUnauthorized('qq', event.groupId, true, event.msgId);
      }
    }
  }

  function startQQ() {
    const channelConfig = config.channels.qq;
    if (!channelConfig || !channelConfig.enabled || !channelConfig.appId || !channelConfig.secret) return;
    if (qqWsHandle || !subprocess) return;
    try {
      const handle = spawnGateway(GATEWAY_SCRIPTS.qq, { appId: channelConfig.appId, secret: channelConfig.secret });
      qqWsHandle = handle;
      console.log('[bridge] QQ 网关子进程已启动');
      pumpLines(handle, 'QQ', function (line) {
        const event = safeJson(line);
        if (event) handleQQEvent(event);
      });
      handle.done.then(function () {
        console.log('[bridge] QQ 网关退出');
        if (qqWsHandle === handle) qqWsHandle = null;
      }).catch(function (error) {
        console.error('[bridge] QQ 网关失败', (error && error.message) || String(error));
        if (qqWsHandle === handle) qqWsHandle = null;
      });
    } catch (error) {
      console.error('[bridge] QQ 网关启动失败', (error && error.message) || String(error));
    }
  }

  function handleFeishuEvent(event) {
    if (event.type !== 'message') return;
    const channelConfig = config.channels.feishu;
    const requireMention = !!(channelConfig && channelConfig.requireMention);
    if (event.chatType === 'group') {
      if (requireMention && !event.mentionCount) return;
      channelContext.feishu.target = event.chatId;
      channelContext.feishu.receiveIdType = 'chat_id';
      channelContext.feishu.msgId = event.messageId || '';
    } else {
      channelContext.feishu.target = event.senderOpenId;
      channelContext.feishu.receiveIdType = 'open_id';
      channelContext.feishu.msgId = event.messageId || '';
    }
    if (!event.content) return;
    const isGroup = channelContext.feishu.receiveIdType === 'chat_id';
    if (isAuthorized('feishu', event.senderOpenId)) followup('feishu', event.content, event.senderOpenId);
    else sendUnauthorized('feishu', channelContext.feishu.target, isGroup, channelContext.feishu.msgId);
  }

  function startFeishu() {
    const channelConfig = config.channels.feishu;
    if (!channelConfig || !channelConfig.enabled || !channelConfig.appId || !channelConfig.appSecret) return;
    if (feishuWsHandle || !subprocess) return;
    try {
      const handle = spawnGateway(GATEWAY_SCRIPTS.feishu, { appId: channelConfig.appId, appSecret: channelConfig.appSecret, domain: channelConfig.domain || 'feishu' });
      feishuWsHandle = handle;
      console.log('[bridge] 飞书网关子进程已启动');
      pumpLines(handle, '飞书', function (line) {
        const event = safeJson(line);
        if (event) handleFeishuEvent(event);
      });
      handle.done.then(function () {
        console.log('[bridge] 飞书网关退出');
        if (feishuWsHandle === handle) feishuWsHandle = null;
      }).catch(function (error) {
        console.error('[bridge] 飞书网关失败', (error && error.message) || String(error));
        if (feishuWsHandle === handle) feishuWsHandle = null;
      });
    } catch (error) {
      console.error('[bridge] 飞书网关启动失败', (error && error.message) || String(error));
    }
  }

  // ------------------------------------------------------- 微信入站轮询
  let wxCursor = '';
  let wxPolling = false;

  function pollWeixin() {
    const channelConfig = config.channels.weixin;
    if (!channelConfig || !channelConfig.enabled || !channelConfig.botToken) return;
    if (wxPolling) return;
    wxPolling = true;
    getWeixinUpdates(channelConfig, wxCursor).then(function (response) {
      if (!response.ok || !response.data) return;
      const data = response.data;
      if (Array.isArray(data.msgs)) {
        for (const message of data.msgs) {
          if (!message || message.message_type !== 1) continue;
          const msgId = String(message.message_id || (message.seq + ':' + message.from_user_id + ':' + message.context_token));
          if (seenWxMsg.has(msgId)) continue;
          seenWxMsg.add(msgId);
          if (seenWxMsg.size > 2000) {
            const iterator = seenWxMsg.values();
            while (seenWxMsg.size > 2000) seenWxMsg.delete(iterator.next().value);
          }
          const text = message.item_list && message.item_list[0] && message.item_list[0].text_item ? message.item_list[0].text_item.text : '';
          if (!text) continue;
          channelContext.weixin.target = message.from_user_id;
          channelContext.weixin.contextToken = message.context_token || '';
          if (isAuthorized('weixin', message.from_user_id)) followup('weixin', text, message.from_user_id);
          else sendUnauthorized('weixin', message.from_user_id, false, message.context_token || '');
        }
      }
      if (typeof data.get_updates_buf === 'string' && data.get_updates_buf) wxCursor = data.get_updates_buf;
    }).catch(function (error) {
      console.warn('[bridge] 微信轮询失败:', (error && error.message) || String(error));
    }).then(function () {
      wxPolling = false;
    });
  }

  // ------------------------------------------------------------ 卸载清理
  ctx.effect(function () {
    return function () {
      for (const handle of bridgeHandles) {
        try { Promise.resolve(handle.dispose()).catch(function () {}); } catch (error) { /* ignore */ }
      }
      bridgeHandles.length = 0;
      stopGateway('qq');
      stopGateway('feishu');
      for (const dispose of routeDisposers) {
        try { dispose(); } catch (error) { /* ignore */ }
      }
      routeDisposers.length = 0;
    };
  });

  const timer = ctx.get('timer');
  if (timer) {
    timer.interval(function () { pollWeixin(); }, 3000);
  } else {
    console.warn('[bridge] timer 服务不可用，微信入站轮询停用');
  }

  // --------------------------------------------------------- 设置页 RPC
  ctx.inject(['webServer'], function (hostCtx) {
    const server = hostCtx.webServer;
    function register(method, path, handler) {
      routeDisposers.push(server.register({
        kind: 'exact',
        path: path,
        handler: async function (request, response) {
          try {
            if (request.method !== method) { sendJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
            const body = method === 'GET' ? {} : await readJsonBody(request);
            const result = await handler(body);
            sendJson(response, 200, result === undefined ? { ok: true } : result);
          } catch (error) {
            sendJson(response, 500, { ok: false, error: (error && error.message) || String(error) });
          }
        },
      }));
    }

    register('GET', '/omni-bridge/get-config', async function () { return config; });
    register('POST', '/omni-bridge/set-config', async function (patch) {
      config = deepMerge(config, patch || {});
      await persistConfig();
      return { ok: true, config: config };
    });
    register('GET', '/omni-bridge/weixin-qr', async function () { return getWeixinQr(); });
    register('POST', '/omni-bridge/weixin-poll', async function (args) {
      const result = await pollWeixinQr(args && args.qrcode);
      if (result && result.ok && result.botToken) {
        config = deepMerge(config, { channels: { weixin: { botToken: result.botToken, botId: result.botId || '', userId: result.userId || '', baseUrl: result.baseUrl || config.channels.weixin.baseUrl, enabled: true } } });
        await persistConfig();
        await ensureAgent('weixin');
      }
      return result;
    });
    register('POST', '/omni-bridge/bridge-send', async function (args) {
      const channel = args && args.channel;
      const channelConfig = config.channels[channel];
      if (!channelConfig || !channelConfig.enabled) return { ok: false, error: '通道未启用' };
      if (channel === 'weixin') return sendWeixin(channelConfig, args.text, args.target, args.contextToken);
      if (channel === 'qq') return sendQQ(channelConfig, args.text, args.target, args.msgId, args.isGroup);
      if (channel === 'feishu') return sendFeishu(channelConfig, args.text, args.target, args.receiveIdType, args.msgId);
      return { ok: false, error: '未知通道 ' + channel };
    });
    register('POST', '/omni-bridge/qq-restart', async function () {
      stopGateway('qq');
      startQQ();
      return { ok: true };
    });
    register('POST', '/omni-bridge/feishu-restart', async function () {
      stopGateway('feishu');
      startFeishu();
      return { ok: true };
    });
    // Diagnostics: what route the bridge would run with, whether each bridge
    // session is live, and the last sender each whitelist rejected.
    register('GET', '/omni-bridge/diag', async function () {
      const channels = {};
      for (const channel of CHANNELS) {
        const sessionId = SESSION_ID_PREFIX + channel;
        const liveAgent = agents ? agents.get(sessionId) : undefined;
        channels[channel] = {
          sessionId: sessionId,
          live: Boolean(liveAgent),
          lastUnauthorized: lastUnauthorized[channel] || '',
          agentPreset: liveAgent && liveAgent.session ? liveAgent.session.header.agentPreset : undefined,
        };
      }
      return {
        ok: true,
        route: resolveRoute(),
        runtime: { cwd: workspaceRoot(), annotate: !(config.runtime && config.runtime.annotate === false) },
        relayCount: relayCount,
        channels: channels,
      };
    });
    // Create or resume one bridge session on demand (used before the first
    // inbound message, and by the settings page's connection check).
    register('POST', '/omni-bridge/ensure-agent', async function (args) {
      const channel = args && args.channel;
      if (CHANNELS.indexOf(channel) < 0) return { ok: false, error: '未知通道 ' + channel };
      const agent = await ensureAgent(channel);
      return { ok: Boolean(agent), live: Boolean(agent), route: resolveRoute() };
    });
    // Report the prompt composition and tool schemas the live bridge agent
    // sees, to verify it runs with the full deployment preset.
    register('POST', '/omni-bridge/diag-turn', async function (args) {
      const channel = args && args.channel;
      if (CHANNELS.indexOf(channel) < 0) return { ok: false, error: '未知通道 ' + channel };
      const agent = await ensureAgent(channel);
      if (!agent) return { ok: false, error: '桥接会话尚未创建' };
      try {
        agent.followup(makeUserMessage(String((args && args.text) || 'diag'), channel, 'diag'));
        return { ok: true, note: '已投递一条诊断消息，下一轮会记录 request/header（无模型凭据时会失败，属预期）' };
      } catch (error) {
        return { ok: false, error: (error && error.message) || String(error) };
      }
    });
    // Report the committed prompt and tool schemas of the live bridge agent,
    // to verify it runs with the full deployment preset.
    register('POST', '/omni-bridge/diag-prompt', async function (args) {
      const channel = args && args.channel;
      if (CHANNELS.indexOf(channel) < 0) return { ok: false, error: '未知通道 ' + channel };
      const agent = agents ? agents.get(SESSION_ID_PREFIX + channel) : undefined;
      if (!agent) return { ok: false, error: '桥接会话尚未创建，请先 ensure-agent' };
      try {
        const session = agent.session;
        const events = session && typeof session.snapshotEvents === 'function' ? session.snapshotEvents(0) : [];
        let systemText = '';
        let tools = [];
        let userMessages = 0;
        let assistantMessages = 0;
        for (const event of events) {
          if (event.type === 'system/message') systemText = extractText(event.data && event.data.message && event.data.message.content);
          if (event.type === 'request/header') {
            const list = event.data && event.data.header && event.data.header.tools;
            if (Array.isArray(list)) tools = list.map(function (tool) { return tool.name; });
          }
          if (event.type === 'user/message') userMessages += 1;
          if (event.type === 'assistant/message') assistantMessages += 1;
        }
        return {
          ok: true,
          agentPreset: session && session.header ? session.header.agentPreset : undefined,
          promptChars: systemText.length,
          hasBridgePrompt: systemText.includes('远程 IM 桥接'),
          toolCount: tools.length,
          tools: tools,
          messages: { user: userMessages, assistant: assistantMessages },
        };
      } catch (error) {
        return { ok: false, error: (error && error.message) || String(error) };
      }
    });
  });

  // ------------------------------------------------------------ 启动
  loadConfig().then(function () {
    for (const channel of CHANNELS) {
      const channelConfig = config.channels[channel];
      if (channelConfig && channelConfig.enabled) ensureAgent(channel);
    }
    startQQ();
    startFeishu();
  }).catch(function (error) {
    console.error('[bridge] 初始化失败:', (error && error.message) || String(error));
  });

  console.log('[bridge] Omni Bridge host ready (DSH 0.2.x): weixin + qq + feishu');
}
