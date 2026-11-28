// QQ official bot gateway long-connection child process for omni-bridge.
// Fetches an app access token, opens the bot WebSocket gateway, answers
// heartbeat/op frames, and prints one JSON line per inbound message:
//   { type: 'c2c', openid, msgId, content }
//   { type: 'group', groupId, openid, msgId, content }
// The host pumps those lines; this process is terminated on plugin unload.
const http = require('http');
const https = require('https');

let cfg;
try {
  cfg = JSON.parse(process.argv[2]);
} catch (error) {
  console.error('parse:' + error.message);
  process.exit(1);
}

function httpReq(method, url, headers, body) {
  return new Promise(function (resolve, reject) {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.request(url, { method: method, headers: headers }, function (res) {
      const chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () { resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }); });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function main() {
  let tokenRes;
  try {
    tokenRes = await httpReq('POST', 'https://bots.qq.com/app/getAppAccessToken',
      { 'content-type': 'application/json' },
      JSON.stringify({ appId: cfg.appId, clientSecret: cfg.secret }));
  } catch (error) {
    console.error('token-err:' + error.message);
    process.exit(1);
  }
  let token;
  try {
    token = JSON.parse(tokenRes.body).access_token;
  } catch (error) {
    console.error('token-parse:' + tokenRes.body);
    process.exit(1);
  }
  if (!token) {
    console.error('no-token:' + tokenRes.body);
    process.exit(1);
  }
  let gwRes;
  try {
    gwRes = await httpReq('GET', 'https://api.sgroup.qq.com/gateway', { authorization: 'QQBot ' + token });
  } catch (error) {
    console.error('gw-err:' + error.message);
    process.exit(1);
  }
  let gwUrl;
  try {
    gwUrl = JSON.parse(gwRes.body).url;
  } catch (error) {
    console.error('gw-parse:' + gwRes.body);
    process.exit(1);
  }
  if (!gwUrl) {
    console.error('no-gw:' + gwRes.body);
    process.exit(1);
  }
  const ws = new WebSocket(gwUrl);
  let heartbeatTimer = null;
  let seq = 0;
  ws.onopen = function () {
    ws.send(JSON.stringify({
      op: 2,
      d: {
        token: 'QQBot ' + token,
        intents: (1 << 25) | (1 << 30),
        properties: { os: 'linux', browser: 'omni-bridge', device: 'omni-bridge' },
      },
    }));
  };
  ws.onmessage = function (event) {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (typeof msg.s === 'number' && msg.s !== null) seq = msg.s;
    if (msg.op === 10) {
      const interval = (msg.d && msg.d.heartbeat_interval) || 41250;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(function () {
        try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch (error) { /* socket closed */ }
      }, interval);
    } else if (msg.op === 0) {
      const t = msg.t;
      const d = msg.d || {};
      if (t === 'C2C_MESSAGE_CREATE') {
        const author = d.author || {};
        console.log(JSON.stringify({ type: 'c2c', openid: author.user_openid || '', msgId: d.id || '', content: d.content || '' }));
      } else if (t === 'GROUP_AT_MESSAGE_CREATE') {
        const author = d.author || {};
        console.log(JSON.stringify({ type: 'group', groupId: d.group_openid || '', openid: author.member_openid || '', msgId: d.id || '', content: d.content || '' }));
      }
    }
  };
  ws.onerror = function (event) {
    console.error('ws-error:' + ((event && event.message) || ''));
    process.exit(1);
  };
  ws.onclose = function (event) {
    console.error('ws-close:' + event.code);
    process.exit(1);
  };
}

main();
