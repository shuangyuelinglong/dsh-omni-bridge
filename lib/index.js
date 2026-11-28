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
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG = {
  runtime: { provider: '', model: '', cwd: '', annotate: true },
  channels: {
    weixin: { enabled: false, baseUrl: 'https://ilinkai.weixin.qq.com', botToken: '', botId: '', userId: '', defaultTarget: '', allowedUsers: [], allowAll: false, sessionId: '', preset: '' },
    qq: { enabled: false, appId: '', secret: '', allowedUsers: [], allowAll: false, sessionId: '', preset: '' },
    feishu: { enabled: false, appId: '', appSecret: '', domain: 'feishu', requireMention: true, allowedUsers: [], allowAll: false, sessionId: '', preset: '' },
  },
};

const DSH_HOME = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || join(homedir(), '.dsh');
const CONFIG_PATH = join(DSH_HOME, 'omni-bridge-config.json');
/** Media exchange directories (see the bridge prompt): files dropped here are sent to the last chat. */
const OUTBOX_DIR = join(DSH_HOME, 'omni-bridge-outbox');
const INBOX_DIR = join(DSH_HOME, 'omni-bridge-inbox');
const WEIXIN_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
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
function bridgeSystemPrompt() {
  return `## 远程 IM 桥接（omni-bridge）

本会话由 DSH 的 omni-bridge 插件接入即时通讯（微信 ClawBot / QQ / 飞书）。用户是在手机上远程指挥你操作这台电脑，回复会以纯文本发回聊天软件。

- 每条消息可能带简短前缀：\`[微信]\`（账号主人本人）或 \`[微信|xxxxxx]\`（其他被放行的发送者，附 ID 尾号）；发送者不一定是账号主人。
- 回复保持简短：先给结论或结果，再按需列要点；长内容分条发送，不要依赖 Markdown 表格。
- **需要把文件或图片发给用户时，把文件复制到 \`${OUTBOX_DIR}\`，插件会自动把它发到最近一次对话**：图片扩展名（png/jpg/jpeg/webp/gif/bmp）按图片发送，其它按文件发送。发完会被移到 sent/ 子目录；发送失败留在原处，下一轮重试。
- **截图例外**：\`Screenshot\` / \`Snapshot\` 这类桌面截图工具的产出，插件已经自动回传给用户了。直接调用工具就行，**不要**再把截图复制/另存进 outbox，否则用户会收到两张。只有要发别的图片或文件时才走 outbox。
- 用户从手机发来的图片/文件会保存到 \`${INBOX_DIR}\`，消息里会给出本地路径；图片可用 read_image 查看，文件可用对应工具处理。
- 多步骤任务可以分多条消息汇报进度；完成或失败都必须明确说明结果和原因。
- 你运行期间用户追加的消息会以插入（steering）方式进入当前步骤，把它当作对当前任务的补充要求处理，不要从头再来。
- 需要用户确认或补充信息时，优先用普通文字直接提问（用户在手机微信上用文字回复，可能较慢）；不要调用交互式提问工具，除非确有必要。
- 删除/覆盖/外发文件、关机重启、支付、账号或权限变更等不可逆或高风险操作，先说明将执行的动作并等待用户确认，除非用户已经明确授权整类操作。
- 没有新指令时不要主动发起后台任务；用户长时间未回复时保持待命。
- 当前工作目录与文件策略以运行时上下文为准；操作其他目录时使用绝对路径。`;
}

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

  // ------------------------------------------------------ 微信媒体（CDN）
  function aesEcbPaddedSize(size) {
    return Math.ceil((size + 1) / 16) * 16;
  }

  function aesEcbEncrypt(plain, key) {
    const cipher = createCipheriv('aes-128-ecb', key, null);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
  }

  function aesEcbDecrypt(ciphertext, key) {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /** Accept base64(raw16), base64(hex32 ascii) and plain hex32 key encodings. */
  function decodeMediaKey(text) {
    if (typeof text !== 'string' || !text) return null;
    if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex');
    let raw;
    try { raw = Buffer.from(text, 'base64'); } catch (error) { return null; }
    if (raw.length === 16) return raw;
    if (raw.length === 32) {
      const ascii = raw.toString('utf8');
      if (/^[0-9a-fA-F]{32}$/.test(ascii)) return Buffer.from(ascii, 'hex');
    }
    return null;
  }

  function sniffImageExt(buffer) {
    if (buffer && buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
    if (buffer && buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
    if (buffer && buffer.length > 3 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return '.gif';
    if (buffer && buffer.length > 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[8] === 0x57 && buffer[9] === 0x45) return '.webp';
    return '.bin';
  }

  function trustedMediaUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && /(^|\.)cdn\.weixin\.qq\.com$/i.test(parsed.hostname);
    } catch (error) {
      return false;
    }
  }

  /** getuploadurl → AES-128-ECB ciphertext → CDN upload → CDNMedia. */
  async function weixinUploadMedia(channel, toUserId, buffer, mediaType) {
    const key = randomBytes(16);
    const aeskeyHex = key.toString('hex');
    const ciphertext = aesEcbEncrypt(buffer, key);
    const filekey = randomBytes(16).toString('hex');
    const rawfilemd5 = createHash('md5').update(buffer).digest('hex');
    const request = await http({
      method: 'POST',
      url: wxBase(channel) + '/ilink/bot/getuploadurl',
      headers: weixinHeaders(channel.botToken),
      body: {
        filekey: filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize: buffer.length,
        rawfilemd5: rawfilemd5,
        filesize: ciphertext.length,
        no_need_thumb: true,
        aeskey: aeskeyHex,
        base_info: { channel_version: '1.0.2' },
      },
    });
    if (!request.ok) return request;
    if (request.result.status < 200 || request.result.status >= 300) {
      return { ok: false, error: '获取上传地址失败 HTTP ' + request.result.status + ': ' + String(request.result.body || '').slice(0, 200) };
    }
    const uploadBody = safeJson(request.result.body);
    const uploadParam = uploadBody && uploadBody.upload_param;
    if (!uploadParam) return { ok: false, error: '获取上传地址返回异常: ' + String(request.result.body || '').slice(0, 200) };
    const uploadUrl = WEIXIN_CDN_BASE + '/upload?encrypted_query_param=' + encodeURIComponent(uploadParam) + '&filekey=' + filekey;
    let uploadResponse;
    try {
      uploadResponse = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: ciphertext,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      return { ok: false, error: 'CDN 上传失败: ' + ((error && error.message) || String(error)) };
    }
    const encryptedParam = uploadResponse.headers.get('x-encrypted-param');
    if (!uploadResponse.ok || !encryptedParam) {
      return { ok: false, error: 'CDN 上传失败 HTTP ' + uploadResponse.status + ' ' + (uploadResponse.headers.get('x-error-message') || '') };
    }
    return {
      ok: true,
      media: {
        encrypt_query_param: encryptedParam,
        aes_key: Buffer.from(aeskeyHex, 'utf8').toString('base64'),
        encrypt_type: 1,
      },
      encryptedSize: ciphertext.length,
      plaintextSize: buffer.length,
    };
  }

  async function sendWeixinItem(channel, target, contextToken, item) {
    const clientId = 'omni-' + ((Math.random() * 0xffffffff) >>> 0).toString(16) + '-' + Date.now().toString(16);
    const message = { to_user_id: target, message_type: 2, message_state: 2, client_id: clientId, item_list: [item] };
    if (contextToken) message.context_token = contextToken;
    const response = await http({
      method: 'POST',
      url: wxBase(channel) + '/ilink/bot/sendmessage',
      headers: weixinHeaders(channel.botToken),
      body: { msg: message, base_info: { channel_version: '1.0.2' } },
    });
    if (!response.ok) return response;
    if (response.result.status < 200 || response.result.status >= 300) return { ok: false, error: '微信发送失败 HTTP ' + response.result.status };
    const body = safeJson(response.result.body);
    if (body && body.ret !== undefined && body.ret !== 0) return { ok: false, error: '微信返回 ret=' + body.ret + ' errmsg=' + (body.errmsg || '') };
    if (body && body.errcode !== undefined && body.errcode !== 0) return { ok: false, error: '微信返回 errcode=' + body.errcode + ' errmsg=' + (body.errmsg || '') };
    return { ok: true, channel: 'weixin', status: response.result.status };
  }

  async function sendWeixinImageBuffer(channel, target, contextToken, buffer) {
    if (!buffer || buffer.length === 0) return { ok: false, error: '图片为空' };
    if (buffer.length > MAX_MEDIA_BYTES) return { ok: false, error: '图片超过 20MB 上限' };
    const upload = await weixinUploadMedia(channel, target, buffer, 1);
    if (!upload.ok) return upload;
    return sendWeixinItem(channel, target, contextToken, {
      type: 2,
      image_item: { media: upload.media, mid_size: upload.encryptedSize },
    });
  }

  async function sendWeixinFileBuffer(channel, target, contextToken, buffer, fileName) {
    if (!buffer || buffer.length === 0) return { ok: false, error: '文件为空' };
    if (buffer.length > MAX_MEDIA_BYTES) return { ok: false, error: '文件超过 20MB 上限' };
    const upload = await weixinUploadMedia(channel, target, buffer, 3);
    if (!upload.ok) return upload;
    return sendWeixinItem(channel, target, contextToken, {
      type: 4,
      file_item: { media: upload.media, file_name: String(fileName || 'file.bin'), len: String(upload.plaintextSize) },
    });
  }

  /** Send one image/file buffer to the chat that last messaged us. */
  async function sendWeixinMediaToActive(kind, buffer, fileName) {
    const channel = config.channels.weixin;
    if (!channel || !channel.enabled) return { ok: false, error: '微信通道未启用' };
    const target = channelContext.weixin.target || channel.defaultTarget;
    if (!target) return { ok: false, error: '没有可用的微信接收人（先让用户发一条消息）' };
    const contextToken = channelContext.weixin.contextToken;
    const result = kind === 'image'
      ? await sendWeixinImageBuffer(channel, target, contextToken, buffer)
      : await sendWeixinFileBuffer(channel, target, contextToken, buffer, fileName);
    if (result.ok) {
      if (kind === 'image') mediaStats.imagesSent += 1;
      else mediaStats.filesSent += 1;
      mediaStats.lastError = '';
    } else {
      mediaStats.lastError = result.error || '发送失败';
      console.warn('[bridge] 媒体发送失败:', mediaStats.lastError);
    }
    return result;
  }

  /** Download + decrypt (AES-128-ECB) one inbound media item into INBOX_DIR. */
  async function downloadWeixinMedia(item, kind) {
    const media = (item && item.media) || {};
    const aesKeyText = (item && item.aeskey) || media.aes_key || '';
    const url = media.full_url
      || (media.encrypt_query_param ? (WEIXIN_CDN_BASE + '/download?encrypted_query_param=' + encodeURIComponent(media.encrypt_query_param)) : '');
    if (!url) return { ok: false, error: '入站媒体缺少下载地址' };
    if (!trustedMediaUrl(url)) return { ok: false, error: '入站媒体地址不受信任: ' + url };
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) return { ok: false, error: '下载媒体失败 HTTP ' + response.status };
      const ciphertext = Buffer.from(await response.arrayBuffer());
      if (ciphertext.length > MAX_MEDIA_BYTES) return { ok: false, error: '媒体超过 20MB 上限' };
      let plain = ciphertext;
      const key = decodeMediaKey(aesKeyText);
      if (key) {
        try { plain = aesEcbDecrypt(ciphertext, key); } catch (error) {
          console.warn('[bridge] 媒体解密失败:', (error && error.message) || String(error));
        }
      }
      await mkdir(INBOX_DIR, { recursive: true, mode: 0o700 });
      const rawName = kind === 'file'
        ? String(item.file_name || 'file.bin').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)
        : 'image-' + Date.now() + sniffImageExt(plain);
      const targetPath = join(INBOX_DIR, Date.now() + '-' + rawName);
      await writeFile(targetPath, plain, { mode: 0o600 });
      return { ok: true, path: targetPath, bytes: plain.length };
    } catch (error) {
      return { ok: false, error: '下载媒体失败: ' + ((error && error.message) || String(error)) };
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
  const mediaStats = { imagesSent: 0, filesSent: 0, lastError: '' };
  const deliveryStats = { followup: 0, steer: 0 };
  const callNames = new Map();
  const relayedAttachments = new Set();
  /** Last channel that messaged us, so the outbox scanner knows where to send. */
  const lastActiveChannel = { channel: '', target: '' };
  let outboxScanning = false;

  function channelSessionId(channel) {
    const channelConfig = config.channels[channel] || {};
    const configured = typeof channelConfig.sessionId === 'string' ? channelConfig.sessionId.trim() : '';
    return configured || (SESSION_ID_PREFIX + channel);
  }

  function channelPreset(channel) {
    const channelConfig = config.channels[channel] || {};
    return typeof channelConfig.preset === 'string' ? channelConfig.preset.trim() : '';
  }

  function channelOfSessionId(sessionId) {
    if (typeof sessionId !== 'string') return undefined;
    for (const channel of CHANNELS) {
      if (sessionId === channelSessionId(channel)) return channel;
    }
    return undefined;
  }

  const CHANNEL_LABELS = { weixin: '微信', qq: 'QQ', feishu: '飞书' };

  function compactSenderId(senderId) {
    const text = String(senderId || '');
    const at = text.indexOf('@');
    const local = at > 0 ? text.slice(0, at) : text;
    return local.length > 8 ? local.slice(-6) : local;
  }

  /**
   * Short channel prefix: `[微信]` for the signed-in owner (or no sender at
   * all), `[微信|xxxxxx]` only when someone else is allowed to talk to the bot.
   */
  function senderPrefix(channel, senderId) {
    const annotate = !(config.runtime && config.runtime.annotate === false);
    if (!annotate) return '';
    const label = CHANNEL_LABELS[channel] || channel;
    const channelConfig = config.channels[channel] || {};
    const owner = channelConfig.userId || '';
    if (!senderId || (owner && String(senderId) === String(owner))) return '[' + label + '] ';
    return '[' + label + '|' + compactSenderId(senderId) + '] ';
  }

  /** Build the identified user message the 0.2.x Agent API expects. */
  function makeUserMessage(text, channel, senderId) {
    return {
      id: 'bridge-' + channel + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e9),
      role: 'user',
      content: [{ type: 'text', text: senderPrefix(channel, senderId) + text }],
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
          systemPrompt.section({ name: 'omni-bridge-remote-assistant', order: 907, text: bridgeSystemPrompt() });
        }
      } catch (error) {
        console.warn('[bridge] 桥接提示词注册失败:', (error && error.message) || String(error));
      }
    };
    return { agentPreset: resolvedId, setup: setup };
  }

  async function ensureAgent(channel) {
    if (!agents) return null;
    const sessionId = channelSessionId(channel);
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
          const composition = await composeAgentSetup(recordedPreset || channelPreset(channel) || undefined);
          const resumeOptions = { resumeSessionId: sessionId, setup: composition.setup };
          if (hasAgentOptions) resumeOptions.agentOptions = agentOptions;
          handle = await agents.resume(resumeOptions);
        } else {
          const composition = await composeAgentSetup(channelPreset(channel) || undefined);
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

  /**
   * Deliver one inbound message: idle sessions start a new turn (followup),
   * a running session gets the message inserted into its current turn as
   * steering so late WeChat messages join the work instead of waiting.
   */
  function followup(channel, text, senderId) {
    ensureAgent(channel).then(function (agent) {
      if (!agent) return;
      const message = makeUserMessage(text, channel, senderId);
      try {
        if (agent.status === 'running') {
          agent.steer(message);
          deliveryStats.steer += 1;
          console.log('[bridge] 会话运行中，已插入当前轮（steer）', channel);
        } else {
          agent.followup(message);
          deliveryStats.followup += 1;
        }
      } catch (error) {
        console.error('[bridge] 投递失败', channel, (error && error.message) || String(error));
      }
    }).catch(function (error) {
      console.error('[bridge] 投递失败', channel, (error && error.message) || String(error));
    });
  }

  function normalizeCallId(value) {
    return value === undefined || value === null ? '' : String(value);
  }

  function noteActiveChannel(channel, target) {
    lastActiveChannel.channel = channel;
    lastActiveChannel.target = String(target || '');
  }

  function rememberCallName(callId, name) {
    const id = normalizeCallId(callId);
    if (!id) return;
    callNames.set(id, String(name || ''));
    if (callNames.size > 200) {
      const oldest = callNames.keys().next().value;
      if (oldest !== undefined) callNames.delete(oldest);
    }
  }

  /** Relay screenshots produced by desktop-control tools back to the chat. */
  async function relayToolImages(channel, event) {
    if (channel !== 'weixin') return;
    const message = event.data && event.data.message;
    if (!message || !Array.isArray(message.content)) return;
    const callId = normalizeCallId(message.toolCallId || (message.source && message.source.callId));
    const toolName = callNames.get(callId) || '';
    if (!/screenshot|snapshot/i.test(toolName)) return;
    const attachments = ctx.get('attachments');
    if (!attachments || typeof attachments.imageHostPath !== 'function') return;
    for (const block of message.content) {
      if (!block || block.type !== 'image' || !block.attachment) continue;
      const attachment = block.attachment;
      const identity = String(attachment.attachmentId || attachment.id || '');
      if (!identity || relayedAttachments.has(identity)) continue;
      const hostPath = attachments.imageHostPath(attachment);
      if (!hostPath) continue;
      try {
        const buffer = await readFile(hostPath);
        const result = await sendWeixinMediaToActive('image', buffer);
        if (result.ok) {
          relayedAttachments.add(identity);
          if (relayedAttachments.size > 100) {
            const oldest = relayedAttachments.values().next().value;
            if (oldest !== undefined) relayedAttachments.delete(oldest);
          }
          console.log('[bridge] 已回传截图: ' + hostPath);
        }
      } catch (error) {
        console.warn('[bridge] 截图回传失败:', (error && error.message) || String(error));
      }
    }
  }

  // ------------------------------------------- 微信答题 / 审批桥
  let pendingPrompt = null;
  let lastQa = { state: 'idle' };

  function parseQuestionAnswer(item, reply) {
    const text = String(reply || '').trim();
    const options = Array.isArray(item.options) ? item.options : [];
    const selected = [];
    let custom;
    const tokens = text.split(/[,，、|;；\s]+/).filter(Boolean);
    const allNumeric = tokens.length > 0 && tokens.every(function (token) { return /^\d+$/.test(token); });
    if (allNumeric) {
      for (const token of tokens) {
        const index = Number(token) - 1;
        if (index >= 0 && index < options.length) selected.push(options[index].label);
      }
      if (selected.length === 0) custom = text;
    } else {
      const lower = text.toLowerCase();
      for (const option of options) {
        if (lower === String(option.label).toLowerCase() || lower.includes(String(option.label).toLowerCase())) {
          selected.push(option.label);
          break;
        }
      }
      if (selected.length === 0) custom = text;
    }
    if (!item.multiSelect && selected.length > 1) selected.length = 1;
    const answer = { id: String(item.id || ''), selected: selected };
    if (custom !== undefined) answer.custom = custom;
    return answer;
  }

  /** Send a prompt to the chat and wait for the next inbound text as the answer. */
  function askWeixin(channel, text, timeoutMs) {
    return new Promise(function (resolve) {
      const channelConfig = config.channels[channel];
      if (!channelConfig || !channelConfig.enabled) { resolve(null); return; }
      const target = channelContext[channel].target || channelConfig.defaultTarget;
      if (!target) { resolve(null); return; }
      if (pendingPrompt) { resolve(null); return; }
      const entry = { channel: channel, resolve: resolve, timer: null };
      entry.timer = setTimeout(function () {
        if (pendingPrompt === entry) pendingPrompt = null;
        console.log('[bridge] 微信答题超时，回退到 GUI 回答者');
        resolve(null);
      }, Math.max(30_000, timeoutMs || 300_000));
      pendingPrompt = entry;
      sendWeixin(channelConfig, text, target, channelContext[channel].contextToken).then(function (result) {
        if (!result || !result.ok) {
          if (pendingPrompt === entry) {
            clearTimeout(entry.timer);
            pendingPrompt = null;
            resolve(null);
          }
        }
      }).catch(function () {
        if (pendingPrompt === entry) {
          clearTimeout(entry.timer);
          pendingPrompt = null;
          resolve(null);
        }
      });
    });
  }

  /** While a prompt is pending, the next inbound text is the answer. */
  function consumePendingAnswer(channel, text) {
    if (!pendingPrompt || pendingPrompt.channel !== channel) return false;
    const entry = pendingPrompt;
    pendingPrompt = null;
    clearTimeout(entry.timer);
    entry.resolve(text);
    return true;
  }

  // ------------------------------------------- 微信侧会话选择命令
  let sessionCatalog = { at: 0, items: [], shown: [], shownAt: 0 };

  function shortId(id) {
    const text = String(id || '');
    return text.length > 16 ? '…' + text.slice(-8) : text;
  }

  function shortTime(createdAt) {
    if (!createdAt) return '';
    try {
      return new Date(createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (error) {
      return '';
    }
  }

  function cleanTitle(title) {
    const text = String(title || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > 20 ? text.slice(0, 20) + '…' : text;
  }

  async function collectSessions() {
    const registry = ctx.get('workspaceRegistry');
    const archivedIds = new Set(
      registry && Array.isArray(registry.archivedSessionIds)
        ? registry.archivedSessionIds.map(function (id) { return String(id); })
        : [],
    );
    const items = [];
    const seen = new Set();
    if (agents && typeof agents.list === 'function') {
      for (const liveAgent of agents.list()) {
        const session = liveAgent.session;
        if (session && session.header && (session.header.origin === 'subagent' || (session.header.delegationDepth || 0) > 0)) continue;
        const id = String(liveAgent.id);
        if (archivedIds.has(id)) continue;
        seen.add(id);
        items.push({
          id: id,
          live: true,
          status: liveAgent.status,
          cwd: session && session.header ? session.header.cwd : undefined,
          preset: session && session.header ? session.header.agentPreset : undefined,
          createdAt: session && session.header ? session.header.createdAt : undefined,
          eventCount: session && typeof session.snapshotEvents === 'function' ? session.snapshotEvents(0).length : 0,
          liveAgent: liveAgent,
          title: '',
        });
      }
    }
    if (persistence && typeof persistence.list === 'function') {
      let snapshots = [];
      try { snapshots = await persistence.list(); } catch (error) { snapshots = []; }
      for (const snapshot of snapshots) {
        const header = snapshot && snapshot.header;
        if (!header) continue;
        if (header.origin === 'subagent' || (header.delegationDepth || 0) > 0) continue;
        const id = header.id ? String(header.id) : '';
        if (!id || archivedIds.has(id) || seen.has(id)) continue;
        seen.add(id);
        items.push({
          id: id,
          live: false,
          status: 'stored',
          cwd: header.cwd,
          preset: header.agentPreset,
          createdAt: header.createdAt,
          eventCount: snapshot && typeof snapshot.eventCount === 'number' ? snapshot.eventCount : 0,
          liveAgent: undefined,
          title: '',
        });
      }
    }
    items.sort(function (a, b) {
      if (a.live !== b.live) return a.live ? -1 : 1;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    sessionCatalog.at = Date.now();
    sessionCatalog.items = items;
    return items;
  }

  function bridgedSessionIds() {
    const ids = new Set();
    for (const channel of CHANNELS) ids.add(channelSessionId(channel));
    return ids;
  }

  function chooseWorkspace(items, channel) {
    const runtime = config.runtime || {};
    if (typeof runtime.cwd === 'string' && runtime.cwd.trim()) return runtime.cwd.trim();
    const channelConfig = config.channels[channel] || {};
    const boundId = typeof channelConfig.sessionId === 'string' ? channelConfig.sessionId.trim() : '';
    if (boundId) {
      const bound = items.find(function (item) { return item.id === boundId; });
      if (bound && bound.cwd) return bound.cwd;
    }
    const bridged = bridgedSessionIds();
    const gui = items.filter(function (item) { return item.live && !bridged.has(item.id) && item.cwd; });
    gui.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    if (gui.length > 0) return gui[0].cwd;
    return workspaceRoot();
  }

  async function readSessionTitle(item) {
    try {
      if (item.liveAgent && item.liveAgent.session && typeof item.liveAgent.session.snapshotEvents === 'function') {
        const events = item.liveAgent.session.snapshotEvents(0);
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (events[index].type === 'session/title') {
            const title = events[index].data && events[index].data.title;
            if (title) return cleanTitle(title);
          }
        }
        return '';
      }
      if (!persistence || typeof persistence.open !== 'function') return '';
      const handle = await persistence.open(item.id, 'read');
      try {
        const from = Math.max(0, (item.eventCount || 0) - 6);
        const result = await handle.read(from);
        const events = (result && result.events) || [];
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (events[index].type === 'session/title') {
            const title = events[index].data && events[index].data.title;
            if (title) return cleanTitle(title);
          }
        }
        return '';
      } finally {
        try { await handle.close(); } catch (error) { /* ignore */ }
      }
    } catch (error) {
      return '';
    }
  }

  async function decorateTitles(items) {
    const shown = items.slice(0, 15);
    for (const item of shown) {
      if (!item.title) item.title = await readSessionTitle(item);
    }
    return shown;
  }

  function sessionRow(item, index, current) {
    const status = item.live ? (item.status === 'running' ? '▶ 运行中' : '○ 空闲') : '· 存档';
    const title = item.title ? '「' + item.title + '」' : '（未命名）';
    const marks = [];
    if (item.id === current) marks.push('当前');
    const bridged = CHANNELS.filter(function (ch) { return channelSessionId(ch) === item.id; });
    if (bridged.length > 0) marks.push('桥接:' + bridged.join('/'));
    const meta = [status, shortTime(item.createdAt), title, shortId(item.id)];
    if (item.preset) meta.push('preset=' + item.preset);
    return (index + 1) + ') ' + meta.filter(Boolean).join(' · ') + (marks.length > 0 ? '  ←' + marks.join(' ') : '');
  }

  function formatFlatList(shown, total, channel, label) {
    const current = channelSessionId(channel);
    const lines = ['🗂 ' + label + '（共 ' + total + ' 个会话）'];
    if (shown.length === 0) lines.push('没有匹配的会话。', '发 /list 看全部工作区。');
    shown.forEach(function (item, index) { lines.push(sessionRow(item, index, current)); });
    if (total > shown.length) lines.push('…只显示前 ' + shown.length + ' 个');
    lines.push('', '发 /bind 序号 绑定；/list 看全部工作区；/status 看当前绑定。');
    return lines.join('\n');
  }

  async function formatGroupedList(all, channel, currentCwd) {
    const current = channelSessionId(channel);
    const groups = new Map();
    for (const item of all) {
      const key = item.cwd || '(无工作目录)';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const ordered = [];
    for (const entry of groups.entries()) {
      ordered.push({
        cwd: entry[0],
        items: entry[1],
        latest: entry[1].reduce(function (max, item) { return Math.max(max, item.createdAt || 0); }, 0),
      });
    }
    ordered.sort(function (a, b) {
      if (a.cwd === currentCwd) return -1;
      if (b.cwd === currentCwd) return 1;
      return b.latest - a.latest;
    });
    const shown = [];
    const lines = ['🗂 全部工作区（' + ordered.length + ' 个工作区，' + all.length + ' 个会话）'];
    let groupsShown = 0;
    let hiddenGroups = 0;
    let length = lines[0].length;
    for (const group of ordered) {
      const perGroup = group.cwd === currentCwd ? 4 : 3;
      const take = group.items.slice(0, perGroup);
      await decorateTitles(take);
      const header = '📁 ' + group.cwd + (group.cwd === currentCwd ? ' ←当前工作区' : '') + '（' + group.items.length + ' 个）';
      lines.push('', header);
      length += header.length;
      for (const item of take) {
        shown.push(item);
        const row = sessionRow(item, shown.length - 1, current);
        lines.push(row);
        length += row.length;
      }
      if (group.items.length > take.length) {
        const tail = String(group.cwd || '').split(/[\\/]/).filter(Boolean).slice(-1)[0] || '';
        const more = '   …还有 ' + (group.items.length - take.length) + ' 个' + (tail ? '，/list ' + tail + ' 搜索' : '');
        lines.push(more);
        length += more.length;
      }
      groupsShown += 1;
      if (groupsShown >= 5 || length > 1200) {
        hiddenGroups = ordered.length - groupsShown;
        break;
      }
    }
    if (hiddenGroups > 0) lines.push('', '…还有 ' + hiddenGroups + ' 个工作区，用 /list <关键词> 搜索');
    lines.push('', '发 /bind 序号 绑定；/list here 只看当前工作区。');
    let text = lines.join('\n');
    if (text.length > 1800) text = text.slice(0, 1800) + '\n…';
    sessionCatalog.shown = shown;
    sessionCatalog.shownAt = Date.now();
    return text;
  }

  async function bindChannelSession(channel, sessionId) {
    const channelConfig = config.channels[channel];
    if (!channelConfig) return false;
    channelConfig.sessionId = sessionId || '';
    await persistConfig();
    if (sessionId) {
      try { await ensureAgent(channel); } catch (error) { /* prewarm best effort */ }
    }
    return true;
  }

  /** WeChat-side commands: /list /bind /unbind /status /help (also Chinese aliases). */
  async function handleBridgeCommand(channel, text) {
    let raw = String(text || '').trim();
    if (!raw) return null;
    if (raw.startsWith('/') || raw.startsWith('#')) raw = raw.slice(1).trim();
    const spaceIndex = raw.search(/\s/);
    const word = (spaceIndex < 0 ? raw : raw.slice(0, spaceIndex)).toLowerCase();
    const argument = spaceIndex < 0 ? '' : raw.slice(spaceIndex + 1).trim();
    const aliases = {
      list: 'list', sessions: 'list', session: 'list', '列表': 'list', '会话': 'list',
      bind: 'bind', '绑定': 'bind',
      unbind: 'unbind', '解绑': 'unbind', '解绑会话': 'unbind',
      status: 'status', '状态': 'status',
      help: 'help', '帮助': 'help',
    };
    const action = aliases[word];
    if (!action) return null;
    const channelConfig = config.channels[channel];
    if (!channelConfig) return null;
    if (action === 'help') {
      return ['🤖 微信桥接命令',
        '/list — 全部工作区（分组显示，当前工作区排最前）',
        '/list here — 只看当前工作区',
        '/list <关键词> — 按工作区路径搜索',
        '/bind <序号或会话ID> — 把本通道绑定到该会话',
        '/unbind — 取消绑定，回到独立桥接会话',
        '/status — 查看当前绑定、模型与在线状态',
      ].join('\n');
    }
    if (action === 'status') {
      const current = channelSessionId(channel);
      const liveAgent = agents ? agents.get(current) : undefined;
      const route = resolveRoute();
      return ['📌 当前绑定：' + (channelConfig.sessionId ? channelConfig.sessionId : '独立默认 ' + current),
        '在线：' + (liveAgent ? '是（' + liveAgent.status + '）' : '否'),
        'preset：' + ((liveAgent && liveAgent.session && liveAgent.session.header.agentPreset) || channelPreset(channel) || '部署默认'),
        '模型：' + (route.provider || '?') + ' / ' + (route.model || '?'),
        '通道：' + (channelConfig.enabled ? '已启用' : '未启用') + '；已中继回复 ' + relayCount + ' 条',
      ].join('\n');
    }
    if (action === 'unbind') {
      if (!channelConfig.sessionId) return '当前本来就是独立会话 ' + channelSessionId(channel) + '，无需解绑。';
      await bindChannelSession(channel, '');
      return '✅ 已解绑，之后回到独立会话 ' + channelSessionId(channel) + '（下一条消息时重建/恢复）。';
    }
    const all = await collectSessions();
    if (action === 'list') {
      const keyword = argument.toLowerCase();
      const currentWorkspaceCwd = chooseWorkspace(all, channel);
      let text;
      if (keyword === 'here' || keyword === '当前' || keyword === '工作区') {
        const items = all.filter(function (item) { return String(item.cwd || '') === currentWorkspaceCwd; });
        const shown = await decorateTitles(items);
        sessionCatalog.shown = shown;
        sessionCatalog.shownAt = Date.now();
        text = formatFlatList(shown, items.length, channel, '当前工作区：' + currentWorkspaceCwd);
      } else if (keyword && keyword !== 'all' && keyword !== '全部') {
        const items = all.filter(function (item) { return String(item.cwd || '').toLowerCase().includes(keyword); });
        const shown = await decorateTitles(items);
        sessionCatalog.shown = shown;
        sessionCatalog.shownAt = Date.now();
        text = formatFlatList(shown, items.length, channel, '匹配 "' + argument + '"');
      } else {
        text = await formatGroupedList(all, channel, currentWorkspaceCwd);
      }
      return text;
    }
    // bind
    if (!argument) return '用法：/bind 序号（先发 /list）；也可以用 /bind 完整会话ID。';
    let targetId = '';
    if (/^\d+$/.test(argument)) {
      const fresh = sessionCatalog.shown && Date.now() - sessionCatalog.shownAt < 300_000 ? sessionCatalog.shown : [];
      if (fresh.length === 0) return '先发 /list 看看可选会话。';
      const index = Number(argument) - 1;
      if (index < 0 || index >= fresh.length) return '序号超出范围，重新 /list 一下。';
      targetId = fresh[index].id;
    } else {
      const matches = all.filter(function (item) { return item.id === argument || item.id.startsWith(argument); });
      if (matches.length === 1) targetId = matches[0].id;
      else if (matches.length > 1) return '匹配到多个会话，请给更长的前缀：\n' + matches.slice(0, 5).map(function (item) { return '- ' + item.id; }).join('\n');
      else return '找不到会话 "' + argument + '"，先 /list 看看可用列表。';
    }
    await bindChannelSession(channel, targetId);
    const liveAgent = agents ? agents.get(targetId) : undefined;
    const boundItem = sessionCatalog.items.find(function (item) { return item.id === targetId; });
    const title = boundItem && boundItem.title ? '「' + boundItem.title + '」' : '';
    return ['✅ 已绑定会话：' + title + (title ? ' ' : '') + shortId(targetId),
      '在线：' + (liveAgent ? '是（' + liveAgent.status + '）' : '否（下条消息时恢复）'),
      '注意：该会话的历史、权限、preset 都会沿用；GUI 里的对话也会被中继到微信。',
      '发送消息即可继续该上下文；/unbind 可恢复独立会话。',
    ].join('\n');
  }

  // Bridge DSH's structured questions to WeChat for bridge sessions.
  ctx.on('user-questions/request', async function (request, next) {
    try {
      const askAgent = (request && request.agent)
        || (agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined);
      const channel = askAgent ? channelOfSessionId(askAgent.id) : undefined;
      if (channel !== 'weixin') return await next();
      const questions = Array.isArray(request && request.questions) ? request.questions : [];
      if (questions.length === 0) return await next();
      lastQa = { state: 'pending', startedAt: Date.now(), count: questions.length };
      const answers = [];
      for (const item of questions) {
        const lines = ['❓ ' + (item.header ? item.header + '：' : '') + String(item.question || '')];
        if (item.detail) lines.push(String(item.detail));
        const options = Array.isArray(item.options) ? item.options : [];
        options.forEach(function (option, index) {
          lines.push((index + 1) + '. ' + option.label + (option.description ? '（' + option.description + '）' : ''));
        });
        lines.push(options.length > 0
          ? '直接回复数字' + (item.multiSelect ? '（可多选，逗号分隔）' : '') + '或文字；5 分钟不回复回退到电脑端。'
          : '直接回复文字；5 分钟不回复回退到电脑端。');
        const reply = await askWeixin('weixin', lines.join('\n'), 300_000);
        if (reply === null) return await next();
        answers.push(parseQuestionAnswer(item, reply));
      }
      if (answers.length !== questions.length) return await next();
      lastQa = { state: 'answered', answeredAt: Date.now(), answers: answers };
      return { answers: answers };
    } catch (error) {
      console.warn('[bridge] 微信答题失败:', (error && error.message) || String(error));
      lastQa = { state: 'error', error: (error && error.message) || String(error) };
      return await next();
    }
  });

  // Bridge permission approvals to WeChat for bridge sessions.
  ctx.on('approval/request', async function (req, next) {
    try {
      const askAgent = req && req.agent;
      const channel = askAgent ? channelOfSessionId(askAgent.id) : undefined;
      if (channel !== 'weixin') return await next();
      const lines = ['🔐 需要你确认一项操作', '工具：' + String(req.toolName || '未知')];
      const reason = (req.displayReason && (req.displayReason.zh || req.displayReason.en)) || req.reason || '';
      if (reason) lines.push('原因：' + String(reason));
      lines.push('回复「同意」允许一次，回复「拒绝」拒绝；5 分钟不回复回退到电脑端。');
      const reply = await askWeixin('weixin', lines.join('\n'), 300_000);
      if (reply === null) return await next();
      const normalized = String(reply).trim().toLowerCase();
      if (/^(不同意|拒绝|不|no|n|0|取消)/.test(normalized)) return 'rejected';
      if (/^(同意|允许|批准|yes|y|ok|1|确认)/.test(normalized)) return 'allowed-once';
      const channelConfig = config.channels.weixin;
      sendWeixin(channelConfig, '没看懂你的回复，已转回电脑端处理。', channelContext.weixin.target || channelConfig.defaultTarget, channelContext.weixin.contextToken).then(function () {});
      return await next();
    } catch (error) {
      console.warn('[bridge] 微信审批失败:', (error && error.message) || String(error));
      return await next();
    }
  });

  // DSH 0.2.x main path: the post-commit session event feed replaces log polling.
  ctx.on('session/event', function (session, event) {
    try {
      const channel = channelOfSessionId(session && session.id);
      if (!channel || !event) return;
      if (event.type === 'tool/call') {
        rememberCallName(event.data && event.data.callId, event.data && event.data.name);
        return;
      }
      if (event.type === 'tool/result') {
        relayToolImages(channel, event).catch(function (error) {
          console.warn('[bridge] 截图回传失败:', (error && error.message) || String(error));
        });
        return;
      }
      if (event.type !== 'assistant/message') return;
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
      noteActiveChannel('qq', channelContext.qq.target);
      if (event.content) {
        if (isAuthorized('qq', event.openid)) followup('qq', event.content, event.openid);
        else sendUnauthorized('qq', event.openid, false, event.msgId);
      }
    } else if (event.type === 'group') {
      channelContext.qq.target = event.groupId || '';
      channelContext.qq.msgId = event.msgId || '';
      channelContext.qq.isGroup = true;
      noteActiveChannel('qq', channelContext.qq.target);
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
    noteActiveChannel('feishu', channelContext.feishu.target);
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

  async function processWeixinMessage(channelConfig, message) {
    const items = Array.isArray(message.item_list) ? message.item_list : [];
    const parts = [];
    for (const item of items) {
      if (!item) continue;
      if (item.type === 1 && item.text_item && item.text_item.text) {
        parts.push(String(item.text_item.text));
      } else if (item.type === 2 && item.image_item) {
        const saved = await downloadWeixinMedia(item.image_item, 'image');
        if (saved.ok) parts.push('[用户发送了图片，已保存到本机: ' + saved.path + ']');
        else parts.push('[用户发送了一张图片，但下载失败: ' + (saved.error || '未知错误') + ']');
      } else if (item.type === 4 && item.file_item) {
        const saved = await downloadWeixinMedia(item.file_item, 'file');
        if (saved.ok) parts.push('[用户发送了文件，已保存到本机: ' + saved.path + '（原文件名 ' + (item.file_item.file_name || '未知') + '）]');
        else parts.push('[用户发送了一个文件，但下载失败: ' + (saved.error || '未知错误') + ']');
      } else if (item.type === 3 && item.voice_item && item.voice_item.text) {
        parts.push('[用户发送了语音，平台转写: ' + item.voice_item.text + ']');
      }
    }
    const text = parts.join('\n').trim();
    if (!text) return;
    channelContext.weixin.target = message.from_user_id;
    channelContext.weixin.contextToken = message.context_token || '';
    noteActiveChannel('weixin', message.from_user_id);
    if (isAuthorized('weixin', message.from_user_id)) {
      const commandReply = await handleBridgeCommand('weixin', text);
      if (commandReply !== null) {
        if (commandReply) {
          await sendWeixin(config.channels.weixin, commandReply, channelContext.weixin.target, channelContext.weixin.contextToken);
        }
        return;
      }
      if (consumePendingAnswer('weixin', text)) {
        sendWeixin(config.channels.weixin, '已收到你的回答 ✅', channelContext.weixin.target, channelContext.weixin.contextToken).then(function () {});
        return;
      }
      followup('weixin', text, message.from_user_id);
    } else {
      sendUnauthorized('weixin', message.from_user_id, false, message.context_token || '');
    }
  }

  function pollWeixin() {
    const channelConfig = config.channels.weixin;
    if (!channelConfig || !channelConfig.enabled || !channelConfig.botToken) return;
    if (wxPolling) return;
    wxPolling = true;
    getWeixinUpdates(channelConfig, wxCursor).then(async function (response) {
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
          try { await processWeixinMessage(channelConfig, message); } catch (error) {
            console.warn('[bridge] 微信消息处理失败:', (error && error.message) || String(error));
          }
        }
      }
      if (typeof data.get_updates_buf === 'string' && data.get_updates_buf) wxCursor = data.get_updates_buf;
    }).catch(function (error) {
      console.warn('[bridge] 微信轮询失败:', (error && error.message) || String(error));
    }).then(function () {
      wxPolling = false;
    });
  }

  // ------------------------------------------------ 出站媒体 outbox 扫描
  async function scanOutbox() {
    if (outboxScanning) return;
    if (!config.channels.weixin || !config.channels.weixin.enabled) return;
    outboxScanning = true;
    try {
      let entries = [];
      try { entries = await readdir(OUTBOX_DIR, { withFileTypes: true }); } catch (error) {
        if (error && error.code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (!name || name.startsWith('.')) continue;
        const fullPath = join(OUTBOX_DIR, name);
        let info;
        try { info = await stat(fullPath); } catch (error) { continue; }
        if (!info.isFile() || info.size === 0) continue;
        if (Date.now() - info.mtimeMs < 1500) continue;
        let buffer;
        try { buffer = await readFile(fullPath); } catch (error) { continue; }
        const isImage = /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
        console.log('[bridge] 出站媒体: ' + name + ' (' + buffer.length + ' bytes, ' + (isImage ? 'image' : 'file') + ')');
        const result = isImage
          ? await sendWeixinMediaToActive('image', buffer)
          : await sendWeixinMediaToActive('file', buffer, name);
        if (!result.ok) {
          console.warn('[bridge] 出站媒体暂未发送: ' + name + ' — ' + (result.error || '未知错误'));
          continue;
        }
        try {
          const sentDir = join(OUTBOX_DIR, 'sent');
          await mkdir(sentDir, { recursive: true });
          await rename(fullPath, join(sentDir, Date.now() + '-' + name));
        } catch (error) {
          console.warn('[bridge] 出站媒体发送后归档失败:', (error && error.message) || String(error));
        }
      }
    } catch (error) {
      console.warn('[bridge] outbox 扫描失败:', (error && error.message) || String(error));
    } finally {
      outboxScanning = false;
    }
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
      if (pendingPrompt) {
        try {
          clearTimeout(pendingPrompt.timer);
          pendingPrompt.resolve(null);
        } catch (error) { /* ignore */ }
        pendingPrompt = null;
      }
    };
  });

  const timer = ctx.get('timer');
  if (timer) {
    timer.interval(function () {
      pollWeixin();
      scanOutbox().catch(function (error) {
        console.warn('[bridge] outbox 扫描失败:', (error && error.message) || String(error));
      });
    }, 3000);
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
        const sessionId = channelSessionId(channel);
        const liveAgent = agents ? agents.get(sessionId) : undefined;
        const channelConfig = config.channels[channel] || {};
        channels[channel] = {
          sessionId: sessionId,
          boundSessionId: typeof channelConfig.sessionId === 'string' ? channelConfig.sessionId : '',
          preset: channelPreset(channel) || undefined,
          live: Boolean(liveAgent),
          lastUnauthorized: lastUnauthorized[channel] || '',
          agentPreset: liveAgent && liveAgent.session ? liveAgent.session.header.agentPreset : undefined,
        };
      }
      const liveSessions = agents && typeof agents.list === 'function'
        ? agents.list().map(function (liveAgent) {
          return {
            id: liveAgent.id,
            status: liveAgent.status,
            cwd: liveAgent.session ? liveAgent.session.header.cwd : undefined,
            preset: liveAgent.session ? liveAgent.session.header.agentPreset : undefined,
            origin: liveAgent.session ? liveAgent.session.header.origin : undefined,
            bridged: CHANNELS.filter(function (channel) { return channelSessionId(channel) === liveAgent.id; }),
          };
        })
        : [];
      return {
        ok: true,
        route: resolveRoute(),
        runtime: { cwd: workspaceRoot(), annotate: !(config.runtime && config.runtime.annotate === false) },
        relayCount: relayCount,
        media: { imagesSent: mediaStats.imagesSent, filesSent: mediaStats.filesSent, lastError: mediaStats.lastError },
        deliveries: { followup: deliveryStats.followup, steer: deliveryStats.steer },
        qa: { pending: Boolean(pendingPrompt), last: lastQa },
        liveSessions: liveSessions,
        outbox: OUTBOX_DIR,
        inbox: INBOX_DIR,
        lastActive: { channel: lastActiveChannel.channel, target: lastActiveChannel.target },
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
      followup(channel, String((args && args.text) || 'diag'), 'diag');
      return { ok: true, note: '已投递一条诊断消息（运行中会自动插入当前轮）；无模型凭据时下一轮会失败，属预期' };
    });
    // Send one local file through the WeChat media pipeline (upload + send),
    // used to verify image/file delivery end to end.
    register('POST', '/omni-bridge/diag-media', async function (args) {
      const filePath = args && args.path;
      if (!filePath) return { ok: false, error: '缺少 path（要发送的本地文件）' };
      let buffer;
      try { buffer = await readFile(String(filePath)); } catch (error) {
        return { ok: false, error: '读取文件失败: ' + ((error && error.message) || String(error)) };
      }
      const kind = args && args.kind === 'file' ? 'file'
        : args && args.kind === 'image' ? 'image'
          : (/\.(png|jpe?g|webp|gif|bmp)$/i.test(String(filePath)) ? 'image' : 'file');
      return kind === 'image'
        ? sendWeixinMediaToActive('image', buffer)
        : sendWeixinMediaToActive('file', buffer, basename(String(filePath)));
    });
    // Run one bridge command locally (no WeChat egress) for verification.
    register('POST', '/omni-bridge/diag-command', async function (args) {
      const channel = (args && args.channel) || 'weixin';
      if (CHANNELS.indexOf(channel) < 0) return { ok: false, error: '未知通道 ' + channel };
      const reply = await handleBridgeCommand(channel, String((args && args.text) || ''));
      if (reply === null) return { ok: false, error: '不是桥接命令' };
      return { ok: true, reply: reply };
    });
    // Fire one structured question through the user-questions bridge (detached;
    // poll GET /omni-bridge/diag for qa.last).
    register('POST', '/omni-bridge/diag-ask', async function (args) {
      const channel = (args && args.channel) || 'weixin';
      const agent = agents ? agents.get(channelSessionId(channel)) : undefined;
      if (!agent) return { ok: false, error: '桥接会话尚未创建' };
      const userQuestions = ctx.get('userQuestions');
      if (!userQuestions || typeof userQuestions.ask !== 'function') return { ok: false, error: 'userQuestions 服务不可用' };
      const question = String((args && args.question) || '测试问题：请选择 1 还是 2？');
      const option1 = String((args && args.option1) || '选项一');
      const option2 = String((args && args.option2) || '选项二');
      lastQa = { state: 'pending', startedAt: Date.now(), question: question };
      userQuestions.ask({
        agent: agent,
        questions: [{ id: 'diag', question: question, options: [{ label: option1 }, { label: option2 }] }],
      }).then(function (answer) {
        lastQa = { state: 'answered', answeredAt: Date.now(), answers: answer && answer.answers };
      }).catch(function (error) {
        lastQa = { state: 'error', error: (error && error.message) || String(error) };
      });
      return { ok: true, started: true, note: '问题已发到微信；回复后用 GET /omni-bridge/diag 查看 qa.last' };
    });
    // Report the committed prompt and tool schemas of the live bridge agent,
    // to verify it runs with the full deployment preset.
    register('POST', '/omni-bridge/diag-prompt', async function (args) {
      const channel = args && args.channel;
      if (CHANNELS.indexOf(channel) < 0) return { ok: false, error: '未知通道 ' + channel };
      const agent = agents ? agents.get(channelSessionId(channel)) : undefined;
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
    Promise.all([
      mkdir(OUTBOX_DIR, { recursive: true, mode: 0o700 }),
      mkdir(INBOX_DIR, { recursive: true, mode: 0o700 }),
    ]).catch(function (error) {
      console.warn('[bridge] 创建媒体目录失败:', (error && error.message) || String(error));
    });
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
