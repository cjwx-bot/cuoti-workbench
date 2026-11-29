'use strict';
/**
 * 错题工作台 · 视觉识别服务端代理（腾讯云 SCF · 函数 URL）
 * Key 只存服务端环境变量 SILICONFLOW_KEY，页面零配置。
 * 口令可从 header / body / query 三处读取，兼容微信内「简单请求（无预检）」通道。
 */

var ACCESS_TOKEN = 'cuoti-vision-2026';
var UPSTREAM = 'https://api.siliconflow.cn/v1/chat/completions';
var ALLOWED_MODELS = {
  'Qwen/Qwen3-VL-8B-Instruct': true,
  'Qwen/Qwen3-VL-30B-A3B-Instruct': true
};
var MAX_BODY = 6 * 1024 * 1024; // 6MB，压缩后图片几百KB，足够

var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Access-Token',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json'
};

function json(statusCode, obj, extraHeaders) {
  var h = Object.assign({}, CORS, extraHeaders || {});
  return { statusCode: statusCode, headers: h, body: JSON.stringify(obj) };
}

// 兼容事件函数(event,context)与 Web 函数(req,res)两种入口
exports.main_handler = async function (event, context) {
  // Web 函数：入参是 http 请求对象
  if (event && typeof event.getHeader === 'function') {
    return handleWeb(event, context);
  }
  return handleEvent(event, context);
};

function getToken(headers, bodyObj, query) {
  headers = headers || {};
  // header 优先级最高，兼容桌面浏览器旧版
  var t = headers['x-access-token'] || headers['X-Access-Token'] || '';
  if (t) return t;
  // body（简单请求，无自定义头）：微信 WebView 走这条
  if (bodyObj && typeof bodyObj === 'object') {
    if (bodyObj.accessToken) return String(bodyObj.accessToken);
    if (bodyObj.token) return String(bodyObj.token);
  }
  // query 兜底
  if (query) {
    if (query.accessToken) return String(query.accessToken);
    if (query.token) return String(query.token);
  }
  return '';
}

function parseBody(rawBody, isBase64, contentType) {
  var text = rawBody || '';
  if (isBase64 && text) {
    try { text = Buffer.from(text, 'base64').toString('utf8'); } catch (e) {}
  }
  if (!text) return {};
  // 无论 text/plain / application/json，都尝试按 JSON 解析
  try { return JSON.parse(text); } catch (e) { return {}; }
}

async function callUpstream(bodyObj, token) {
  // 剔除代理私有字段，避免转发给上游模型
  var payload = Object.assign({}, bodyObj);
  delete payload.accessToken;
  delete payload.token;

  var key = process.env.SILICONFLOW_KEY;
  if (!key) return json(500, { error: 'Upstream key not configured' });

  try {
    var r = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify(payload)
    });
    var text = await r.text();
    var outHeaders = Object.assign({}, CORS);
    try {
      var parsed = JSON.parse(text);
      return { statusCode: r.status, headers: outHeaders, body: JSON.stringify(parsed) };
    } catch (e) {
      return { statusCode: r.status, headers: outHeaders, body: text };
    }
  } catch (e) {
    return json(502, { error: 'Upstream error: ' + (e && e.message || e) });
  }
}

async function handleEvent(event, context) {
  event = event || {};
  var method = String(event.httpMethod || (event.requestContext && event.requestContext.httpMethod) || 'POST').toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (method !== 'POST') return json(405, { error: 'Method not allowed' });

  var raw = event.body || '';
  if (Buffer.byteLength(String(raw), 'utf8') > MAX_BODY) return json(413, { error: 'Payload too large' });

  var headers = event.headers || {};
  var lowerHeaders = {};
  Object.keys(headers).forEach(function (k) { lowerHeaders[k.toLowerCase()] = headers[k]; });
  var ct = String(lowerHeaders['content-type'] || '');
  var bodyObj = parseBody(raw, !!event.isBase64Encoded, ct);
  var query = event.queryStringParameters || {};

  var token = getToken(lowerHeaders, bodyObj, query);
  if (token !== ACCESS_TOKEN) return json(403, { error: 'Invalid access token' });

  if (!bodyObj.model || !ALLOWED_MODELS[bodyObj.model]) return json(400, { error: 'Model not allowed' });
  if (!Array.isArray(bodyObj.messages) || !bodyObj.messages.length) return json(400, { error: 'Missing messages' });

  return callUpstream(bodyObj, token);
}

async function handleWeb(req, res) {
  // 腾讯云 Web 函数：req/res 类似 Node http；此处返回兼容对象，函数平台会写回
  if (req.method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  var chunks = [];
  var total = 0;
  await new Promise(function (resolve) {
    req.on('data', function (c) { total += c.length; if (total <= MAX_BODY) chunks.push(c); });
    req.on('end', resolve);
  });
  if (total > MAX_BODY) return json(413, { error: 'Payload too large' });

  var raw = Buffer.concat(chunks).toString('utf8');
  var headers = req.headers || {};
  var lowerHeaders = {};
  Object.keys(headers).forEach(function (k) { lowerHeaders[k.toLowerCase()] = headers[k]; });
  var bodyObj = parseBody(raw, false, String(lowerHeaders['content-type'] || ''));
  var query = {};
  try {
    var q = (req.url || '').split('?')[1] || '';
    q.split('&').forEach(function (kv) {
      var p = kv.split('=');
      if (p[0]) query[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
  } catch (e) {}

  var token = getToken(lowerHeaders, bodyObj, query);
  if (token !== ACCESS_TOKEN) return json(403, { error: 'Invalid access token' });

  if (!bodyObj.model || !ALLOWED_MODELS[bodyObj.model]) return json(400, { error: 'Model not allowed' });
  if (!Array.isArray(bodyObj.messages) || !bodyObj.messages.length) return json(400, { error: 'Missing messages' });

  return callUpstream(bodyObj, token);
}
