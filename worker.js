var HZP = {
  AD_BLOCK: true,
  WEB_SOCKET: true,
  CACHE_ASSETS: true,
  COOKIE_ISOLATION: true,
  CROSS_ORIGIN_ISOLATION: true,
  CLIENT_VERSION: 137,
  ENGINE_HOST: '',
  FORCE_REMOTE: false,
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0'
};

var HIDDEN_ATTR = 'hz-attr-';
var HZP_CLIENT_PATH = '/__hzp/client.js';
var HZP_COOKIE_HEADER_MAX = 8192;
var HZP_HEADER_BUDGET = 7000;

var HZP_ASSET_CACHE = new Map();
var HZP_ASSET_CACHE_MAX_ENTRIES = 128;
var HZP_ASSET_CACHE_MAX_BYTES = 64 * 1024 * 1024;
var HZP_ASSET_CACHE_BYTES = 0;
var HZP_DISCORD_LOGIN_INSTANCES = new Map();
var HZP_SELF_REDIRECT_HOPS = new Map();
var HZP_SELF_REDIRECT_MAX = 5;

function hzpDiscordAuthFingerprint(bytes) {
  var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  var h = 2166136261;
  for (var i = 0; i < view.length; i++) { h ^= view[i]; h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

function hzpCacheGet(key) {
  var entry = HZP_ASSET_CACHE.get(key);
  if (!entry) return null;
  HZP_ASSET_CACHE.delete(key);
  HZP_ASSET_CACHE.set(key, entry);
  return new Response(entry.body.slice(0), {
    status: entry.status,
    statusText: entry.statusText,
    headers: new Headers(entry.headers)
  });
}

function hzpCacheTrim() {
  while (HZP_ASSET_CACHE.size > HZP_ASSET_CACHE_MAX_ENTRIES || HZP_ASSET_CACHE_BYTES > HZP_ASSET_CACHE_MAX_BYTES) {
    var first = HZP_ASSET_CACHE.keys().next();
    if (first.done) break;
    var old = HZP_ASSET_CACHE.get(first.value);
    HZP_ASSET_CACHE.delete(first.value);
    if (old) HZP_ASSET_CACHE_BYTES -= old.bytes;
  }
}

function hzpCachePut(key, response) {
  if (!response || response.status !== 200) return;
  var type = String(response.headers.get('Content-Type') || '').toLowerCase();
  if (!/image\/|font\/|css|javascript|video\/|audio\//.test(type)) return;
  if (response.headers.has('Set-Cookie')) return;
  response.clone().arrayBuffer().then(function (buffer) {
    if (!buffer || buffer.byteLength > HZP_ASSET_CACHE_MAX_BYTES) return;
    var headers = [];
    response.headers.forEach(function (value, name) { headers.push([name, value]); });
    var previous = HZP_ASSET_CACHE.get(key);
    if (previous) HZP_ASSET_CACHE_BYTES -= previous.bytes;
    HZP_ASSET_CACHE.set(key, {
      body: buffer,
      bytes: buffer.byteLength,
      status: response.status,
      statusText: response.statusText,
      headers: headers
    });
    HZP_ASSET_CACHE_BYTES += buffer.byteLength;
    hzpCacheTrim();
  }).catch(function () {});
}

function applyRuntimeConfig(config) {
  try {
    var source = config || (typeof globalThis !== 'undefined' ? globalThis.HZP_CONFIG : null);
    if (!source || typeof source !== 'object') return;
    if (typeof source.HZP_ENGINE_HOST === 'string' && source.HZP_ENGINE_HOST) HZP.ENGINE_HOST = source.HZP_ENGINE_HOST;
    ['AD_BLOCK', 'WEB_SOCKET', 'CACHE_ASSETS', 'COOKIE_ISOLATION', 'CROSS_ORIGIN_ISOLATION', 'FORCE_REMOTE'].forEach(function (key) {
      var value = source['HZP_' + key];
      if (typeof value === 'string') HZP[key] = value !== 'false';
      else if (typeof value === 'boolean') HZP[key] = value;
    });
  } catch (e) {}
}

var HZP_NAV_DISPATCHER = null;
var HZP_NAV_DISPATCHER_PROMISE = null;

async function hzpNavDispatcher() {
  if (HZP_NAV_DISPATCHER) return HZP_NAV_DISPATCHER;
  if (!HZP_NAV_DISPATCHER_PROMISE) {
    HZP_NAV_DISPATCHER_PROMISE = import('undici').then(function (undici) {
      var base = undici.getGlobalDispatcher();
      var dispatcher = {
        dispatch: function (opts, handler) {
          var headers = opts && opts.headers;
          var foundMode = false;
          if (Array.isArray(headers)) {
            for (var i = 0; i < headers.length; i += 2) {
              var name = String(headers[i]).toLowerCase();
              if (name === 'sec-fetch-mode') { headers[i + 1] = 'navigate'; foundMode = true; }
              else if (name === 'x-hzp-nav') { headers.splice(i, 2); i -= 2; }
            }
            if (!foundMode) headers.push('sec-fetch-mode', 'navigate');
          } else if (headers && typeof headers === 'object') {
            Object.keys(headers).forEach(function (key) {
              var lower = key.toLowerCase();
              if (lower === 'sec-fetch-mode') { headers[key] = 'navigate'; foundMode = true; }
              else if (lower === 'x-hzp-nav') delete headers[key];
            });
            if (!foundMode) headers['sec-fetch-mode'] = 'navigate';
          }
          return base.dispatch(opts, handler);
        },
        close: function () { return base.close(); },
        destroy: function () { return base.destroy(); }
      };
      HZP_NAV_DISPATCHER = dispatcher;
      return dispatcher;
    }).catch(function () { return null; });
  }
  return HZP_NAV_DISPATCHER_PROMISE;
}

var HZP_SERVICE_WORKER_SRC = `'use strict';


var selfUrl = new URL(self.location.href);
var pagePath = selfUrl.searchParams.get('page') || '';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', function (event) {
  if (event.request.mode !== 'navigate') return;
  var url;
  try { url = new URL(event.request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  if (pagePath && url.pathname !== pagePath) return;

  event.respondWith(fetch(event.request).then(function (response) {
    var headers = new Headers(response.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
    headers.delete('Content-Length');
    headers.delete('Content-Encoding');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: headers
    });
  }));
});`;

var HZP_INTERCEPT_SW_SRC = `'use strict';
var HZP_SW_TARGETS = new Map();
var HZP_SW_LAST = '';
var HZP_SW_PAGE = '';
try { HZP_SW_PAGE = new URL(self.location.href).searchParams.get('page') || ''; } catch (e) {}

var HZP_SW_LOCAL_HTML = {
  '/HyperZWeb.html': 1,
  '/HyperZProxySFDev.html': 1,
  '/HyperZProxy Single File.html': 1,
  '/HyperZHub.html': 1,
  '/HyperZChat.html': 1,
  '/HyperZMail.html': 1,
  '/HyperZMedia.html': 1,
  '/HyperZOS 4 Beta.html': 1,
  '/HyperZAI.html': 1,
  '/HyperZAI-Obfuscated.html': 1,
  '/HyperZCDN.html': 1,
  '/HyperZHub Link Gen.html': 1,
  '/fast base73.html': 1,
  '/gdpage.html': 1
};

function hzpSwLocalHtml(p) {
  p = String(p || '');
  try { p = decodeURIComponent(p); } catch (e) {}
  return !!HZP_SW_LOCAL_HTML[p];
}

function hzpSwLocalPath(p) {
  p = String(p || '');
  if (!p || p === '/') return true;
  if (p.indexOf('/__hzp/') === 0) return true;
  if (p === '/sw.js' || p === '/HyperZWeb-sw.js' || p === '/__hz_sw.js') return true;
  if (p.indexOf('/https://') === 0 || p.indexOf('/http://') === 0) return true;
  if (p.indexOf('/proxy/') === 0 || p.indexOf('/ws/') === 0 || p.indexOf('/wss/') === 0) return true;
  if (p === '/HyperZProxy.js' || p === '/worker.js' || p === '/favicon.ico') return true;
  if (p.indexOf('/HyperZProxy') === 0 || p.indexOf('/HyperZWeb') === 0 || p.indexOf('/HyperZHub') === 0) return true;
  if (p.indexOf('/HyperZChat') === 0 || p.indexOf('/HyperZMail') === 0 || p.indexOf('/HyperZMedia') === 0) return true;
  if (p.indexOf('/HyperZOS') === 0 || p.indexOf('/HyperZAI') === 0 || p.indexOf('/HyperZCDN') === 0) return true;
  return false;
}

function hzpSwParseQuery(search) {
  var raw = String(search || '');
  if (raw.charAt(0) === '?') raw = raw.slice(1);
  if (!raw) return '';
  var targetRaw = raw;
  var marker = raw.lastIndexOf('&encode=');
  if (marker !== -1) {
    var val = raw.slice(marker + 8);
    if (val === 'true' || val === 'false') targetRaw = raw.slice(0, marker);
  }
  var eq = targetRaw.indexOf('=');
  if (eq !== -1) {
    var key = targetRaw.slice(0, eq).toLowerCase();
    if (key === 'url' || key === 'u' || key === 'target') targetRaw = targetRaw.slice(eq + 1);
  }
  if (!targetRaw) return '';
  var decoded = targetRaw;
  try { decoded = decodeURIComponent(targetRaw); } catch (e) {}
  if (decoded.indexOf('http://') === 0 || decoded.indexOf('https://') === 0 || decoded.indexOf('ws://') === 0 || decoded.indexOf('wss://') === 0) return decoded;
  return '';
}

function hzpSwUpstream(ref) {
  try {
    if (!ref) return '';
    var u = new URL(ref);
    if (u.origin !== self.location.origin) return '';
    var p = u.pathname;
    if (p.indexOf('/https://') === 0 || p.indexOf('/http://') === 0) {
      try { return decodeURIComponent(p.slice(1)); } catch (e) { return p.slice(1); }
    }
    if (p.indexOf('/proxy/') === 0) {
      var rest = p.slice(7);
      try { rest = decodeURIComponent(rest); } catch (e2) {}
      if (rest.indexOf('://') !== -1) return rest;
      return 'https://' + rest;
    }
    if (p === '/' || p === '') {
      var q = hzpSwParseQuery(u.search);
      if (q) return q;
    }
  } catch (e3) {}
  return '';
}

function hzpSwMapBare(u, target) {
  try {
    var t = new URL(target);
    if (t.protocol !== 'http:' && t.protocol !== 'https:') return '';
    return t.origin + u.pathname + u.search + u.hash;
  } catch (e) { return ''; }
}

function hzpSwProxyUrl(target) {
  return '/?' + encodeURI(String(target)).replace(/&/g, '%26').replace(/#/g, '%23').replace(/\+/g, '%2B') + '&encode=false';
}

function hzpSwCoi(response) {
  try {
    var headers = new Headers(response.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
    headers.delete('Content-Length');
    headers.delete('Content-Encoding');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: headers });
  } catch (e) { return response; }
}

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', function (event) {
  var d = event.data;
  if (!d || d.type !== 'hzp-target') return;
  if (typeof d.target === 'string' && d.target) {
    try {
      if (event.source && event.source.id) HZP_SW_TARGETS.set(event.source.id, d.target);
    } catch (e) {}
    if (!event.source || event.source.frameType === 'top-level') HZP_SW_LAST = d.target;
  }
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  var u;
  try { u = new URL(req.url); } catch (e) { return; }
  if (u.origin !== self.location.origin) return;
  if (req.mode === 'navigate' && hzpSwLocalHtml(u.pathname)) {
    if (u.pathname === '/HyperZWeb.html' || (HZP_SW_PAGE && u.pathname === HZP_SW_PAGE)) {
      event.respondWith(fetch(req).then(hzpSwCoi));
    }
    return;
  }
  if (hzpSwLocalPath(u.pathname)) return;
  var target = '';
  try { target = hzpSwUpstream(req.referrer); } catch (e2) {}
  if (!target && event.clientId) {
    try { target = HZP_SW_TARGETS.get(event.clientId) || ''; } catch (e3) {}
  }
  if (!target) target = HZP_SW_LAST;
  if (!target) return;
  var mapped = hzpSwMapBare(u, target);
  if (!mapped) return;
  var pu = hzpSwProxyUrl(mapped);
  if (req.mode === 'navigate') {
    event.respondWith(Response.redirect(pu, req.method === 'GET' || req.method === 'HEAD' ? 302 : 307));
    return;
  }
  var init = { method: req.method, headers: req.headers, redirect: 'follow', credentials: 'same-origin' };
  if (req.keepalive) init.keepalive = true;
  try {
    init.referrer = req.referrer || undefined;
    init.referrerPolicy = 'unsafe-url';
  } catch (e4) {}
  if (req.method === 'GET' || req.method === 'HEAD') {
    event.respondWith(fetch(pu, init).catch(function () { return new Response('Proxy fetch failed', { status: 502 }); }));
    return;
  }
  event.respondWith(req.arrayBuffer().then(function (body) {
    init.body = body;
    return fetch(pu, init);
  }).catch(function () { return new Response('Proxy fetch failed', { status: 502 }); }));
});`;

var AD_PATTERNS = [
  'googlesyndication.com', 'doubleclick.net', 'googleadservices.com',
  'google-analytics.com', 'googletagmanager.com', 'googletagservices.com',
  'adservice.google.com', 'pagead2.googlesyndication.com',
  'tpc.googlesyndication.com', 'video-ad-stats.googlesyndication.com',
  'ads.google.com', 'adssettings.google.com', 'static.ads-twitter.com',
  'ads-api.twitter.com', 'ads.facebook.com', 'an.facebook.com',
  'adnxs.com', 'advertising.com', 'outbrain.com', 'taboola.com',
  'criteo.com', 'pubmatic.com', 'rubiconproject.com', 'openx.net',
  'adsafeprotected.com', 'moatads.com', 'scorecardresearch.com',
  'html-load.cc', 'intergient.com',
  '/ads/', '/ad/', '/advert/', '/advertisement/', '/adsense/',
  '/adserver/', '/analytics/', 'prebid'
];
var AD_RE = new RegExp(AD_PATTERNS.map(function (s) {
  return s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
}).join('|'), 'i');
function isAdRequest(u) {
  try {
    var x = new URL(String(u || ''));
    return AD_RE.test(x.hostname + x.pathname);
  } catch (e) {
    return AD_RE.test(String(u || '').split(/[?#]/)[0]);
  }
}

var AD_NAV_HOSTS = ['googlesyndication.com', 'doubleclick.net', 'googleadservices.com',
  'adnxs.com', 'pubmatic.com', 'rubiconproject.com', 'openx.net', 'criteo.com',
  'taboola.com', 'outbrain.com', 'adsafeprotected.com', 'moatads.com',
  'advertising.com', 'scorecardresearch.com', 'amazon-adsystem.com'];
function isAdNavHost(h) {
  for (var i = 0; i < AD_NAV_HOSTS.length; i++) {
    var d = AD_NAV_HOSTS[i];
    if (h === d || h.slice(-(d.length + 1)) === '.' + d) return true;
  }
  return false;
}

function heavyAdCss() {
  return [
    '.a-div-horizontal,.a-div-vertical,.a-div-placeholder,.a-div-box,',
    'ins.adsbygoogle,[data-ad-slot],[data-ad-client],',
    'iframe[src*="googlesyndication"],iframe[src*="doubleclick"]',
    '{display:none!important;visibility:hidden!important;opacity:0!important;',
    'pointer-events:none!important;position:absolute!important;width:0!important;',
    'height:0!important;overflow:hidden!important}'
  ].join('');
}

var AD_BLOCK_CLIENT = '<style>' + heavyAdCss() + '</style>' +
  '<script>(function(){function r(){var s=["ins.adsbygoogle","[data-ad-slot]","[data-ad-client]","iframe[src*=googlesyndication]","iframe[src*=doubleclick]",".a-div-horizontal",".a-div-vertical",".a-div-placeholder",".a-div-box"];s.forEach(function(s){document.querySelectorAll(s).forEach(function(e){e.style.display="none";try{e.remove()}catch(_){}})})}r();document.readyState==="loading"&&document.addEventListener("DOMContentLoaded",r);window.addEventListener("load",r);setInterval(r,500);if(document.body)new MutationObserver(function(){r()}).observe(document.body,{childList:true,subtree:true})})();<' + '/script>';


var B54_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ01234567';
var B54_BASE = 54;
function caesarEncode(str) {
  var out = '';
  for (var i = 0; i < str.length; i++) out += String.fromCharCode(str.charCodeAt(i) + 1);
  return out;
}
function caesarDecode(str) {
  var out = '';
  for (var i = 0; i < str.length; i++) out += String.fromCharCode(str.charCodeAt(i) - 1);
  return out;
}
function b54encode(str) {
  var bytes = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 128) bytes.push(c);
    else if (c < 2048) { bytes.push(192 | (c >> 6)); bytes.push(128 | (c & 63)); }
    else { bytes.push(224 | (c >> 12)); bytes.push(128 | ((c >> 6) & 63)); bytes.push(128 | (c & 63)); }
  }
  var result = '';
  var i = 0;
  while (i < bytes.length) {
    var b1 = bytes[i++] || 0, b2 = bytes[i++] || 0, b3 = bytes[i++] || 0;
    var n = (b1 << 16) | (b2 << 8) | b3;
    var chars = [], val = n;
    do { chars.push(B54_ALPHABET[val % B54_BASE]); val = Math.floor(val / B54_BASE); } while (val > 0 && chars.length < 5);
    while (chars.length < 5) chars.push(B54_ALPHABET[0]);
    result += chars.reverse().join('');
  }
  return result;
}
function b54decode(s) {
  var bytes = [], i = 0;
  while (i + 5 <= s.length) {
    var n = 0;
    for (var j = 0; j < 5; j++) {
      var idx = B54_ALPHABET.indexOf(s.charAt(i + j));
      if (idx < 0) return '';
      n = n * B54_BASE + idx;
    }
    bytes.push((n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    i += 5;
  }
  var out = '';
  for (var k = 0; k < bytes.length; k++) out += String.fromCharCode(bytes[k]);
  return out;
}
function encodeUrl(url) { return b54encode(caesarEncode(url)); }
function decodeUrl(enc) {
  var raw = b54decode(String(enc || ''));
  if (!raw) return null;
  return caesarDecode(raw);
}

var HZ_VIG_KEY = 'HyperZHubKey1600';
var HZ_VIG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function hzVigShift(s, key, dir) {
  var A = HZ_VIG_ALPHABET, AL = A.length, out = '', i, ai, ki;
  for (i = 0; i < s.length; i++) {
    ai = A.indexOf(s.charAt(i));
    if (ai < 0) { out += s.charAt(i); continue; }
    ki = A.indexOf(key.charAt(i % key.length));
    out += dir ? A[(ai + ki) % AL] : A[(ai - ki + AL) % AL];
  }
  return out;
}
function hzVigDecodePath(p) {
  var s = hzVigShift(String(p == null ? '' : p), HZ_VIG_KEY, false);
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  try {
    var bin = atob(s);
    try {
      var u8 = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(u8);
    } catch (eD) { return bin; }
  } catch (e) { return null; }
}
function hzVigEncodePath(input) {
  var text = String(input == null ? '' : input);
  var bytes = [];
  try { bytes = Array.from(new TextEncoder().encode(text)); }
  catch (e) {
    var utf = unescape(encodeURIComponent(text));
    for (var i = 0; i < utf.length; i++) bytes.push(utf.charCodeAt(i));
  }
  var bin = '';
  for (var b = 0; b < bytes.length; b++) bin += String.fromCharCode(bytes[b]);
  var s = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return hzVigShift(s, HZ_VIG_KEY, true);
}


function queryProxyTargetValue(target) {


  return encodeURI(String(target)).replace(/&/g, '%26').replace(/#/g, '%23').replace(/\+/g, '%2B');
}
function makeProxyUrl(target, encoded, origin) {
  var base = String(origin == null ? '' : origin).replace(/\/+$/, '');
  if (!base) return String(target);
  var value = String(target);
  if (/^https?:\/\/[^\/]*googlevideo\.com\//i.test(value)) return value;
  var hash = '';
  var hashAt = value.indexOf('#');
  if (hashAt >= 0) {
    hash = value.slice(hashAt);
    value = value.slice(0, hashAt);
  }
  var payload;
  if (encoded) {
    payload = hzVigEncodePath(value);
  } else {
    payload = queryProxyTargetValue(value);
  }
  return base + '/?' + payload + '&encode=' + (encoded ? 'true' : 'false') + hash;
}
function parseProxyQuery(search) {
  var raw = String(search == null ? '' : search);
  if (raw.charAt(0) === '?') raw = raw.slice(1);
  if (!raw) return null;

  
  
  
  var nocache = false;
  var nocacheRe = /^(?:hzp_nocache=1)(?:&|$)/;
  if (nocacheRe.test(raw)) {
    nocache = true;
    raw = raw.replace(nocacheRe, '');
    if (!raw) return null;
  }

  var encoded = false;
  var extras = '';
  var targetRaw = raw;
  var flagRe = /(?:^|&)encode=(true|false)(?:&|$)/ig;
  var flag = null;
  var m;
  while ((m = flagRe.exec(raw))) flag = m;
  if (flag) {
    encoded = String(flag[1]).toLowerCase() === 'true';
    targetRaw = raw.slice(0, flag.index);
    extras = raw.slice(flag.index + flag[0].length);
  }

  var prefixed = /^(?:url|u|target)=([\s\S]*)$/i.exec(targetRaw);
  if (prefixed) targetRaw = prefixed[1];
  if (!targetRaw) return null;

  var decoded = targetRaw;
  try { decoded = decodeURIComponent(targetRaw); } catch (e) {}
  if (encoded) {
    decoded = hzVigDecodePath(decoded);
    if (!decoded) return null;
  }

  decoded = String(decoded || '').replace(/^\s+|\s+$/g, '');
  if (!decoded) return null;
  if (/^\/\//.test(decoded)) decoded = 'https:' + decoded;
  if (!/^(?:https?|wss?):\/\//i.test(decoded)) {
    if (/^[a-z0-9][a-z0-9.\-]*\.[a-z]{2,}(?:[/:?#]|$)/i.test(decoded)) {
      decoded = 'https://' + decoded;
    } else {
      return null;
    }
  }
  return { target: decoded, encoded: encoded, extras: extras, nocache: nocache };
}
function parseUniversalURL(pathname, search, hash) {
  search = search || ''; hash = hash || '';
  var targetPath = pathname && pathname.charAt(0) === '/' ? pathname.slice(1) : (pathname || '');
  if (!targetPath) {
    var queryTarget = parseProxyQuery(search);
    return queryTarget ? queryTarget.target + hash : null;
  }

  if (targetPath.indexOf('proxy/') === 0) {
    var rest = targetPath.substring(6);
        var wsm = /^(wss?)\/([a-z0-9.\-\[\]]+:?\d*)/i.exec(rest);
    if (wsm) return wsm[1] + '://' + wsm[2] + rest.slice(wsm[0].length) + search + hash;
    var d;
    try { d = decodeURIComponent(rest); } catch (e) { d = rest; }
    if (d.indexOf('://') === -1) {
            var legacy = decodeUrl(d);
      d = (legacy && (legacy.indexOf('http://') === 0 || legacy.indexOf('https://') === 0))
        ? legacy
        : 'https://' + d;
    }
    return d + search + hash;
  }
  var ws = /^(wss?)\/([a-z0-9.\-\[\]]+:?\d*)/i.exec(targetPath);
  if (ws) return ws[1] + '://' + ws[2] + targetPath.slice(ws[0].length) + search + hash;

  var url;
  try {
    var decoded = decodeURIComponent(targetPath);
    if (decoded.indexOf('://') !== -1) return decoded + search + hash;
    url = decoded;
  } catch (e) { url = targetPath; }
  if (url.indexOf('http://') === 0 || url.indexOf('https://') === 0) return url + search + hash;
  return 'https://' + url + search + hash;
}
function isProxiedPath(p) {
  p = String(p == null ? '' : p);
  return p.indexOf('/proxy/') === 0 || p.indexOf('/http://') === 0 || p.indexOf('/https://') === 0 || p.indexOf('/ws/') === 0 || p.indexOf('/wss/') === 0;
}
function isProxiedUrl(value, proxyOrigin) {
  try {
    var u = new URL(String(value), proxyOrigin || 'http://proxy.invalid');
    if (isProxiedPath(u.pathname) && (!proxyOrigin || u.origin === proxyOrigin)) return true;
    if (!proxyOrigin || u.origin !== proxyOrigin) return false;
    if (u.pathname === HZP_CLIENT_PATH) return true;
    if ((u.pathname === '/' || u.pathname === '') && parseProxyQuery(u.search)) return true;
  } catch (e) {}
  return false;
}
function refererRecovery(request) {
  try {
    var m = request.method;
    if (m !== 'GET' && m !== 'HEAD') return null;
    var ref = request.headers.get('Referer');
    if (!ref) return null;
    var own = new URL(request.url);


    if (isProxiedUrl(own.href, own.origin)) return null;
    var ru;
    try { ru = new URL(ref); } catch (e) { return null; }
    if (ru.origin !== own.origin) return null;
    var refPath = ru.pathname || '';
    var refDecoded = refPath;
    try { refDecoded = decodeURIComponent(refPath); } catch (e) {}
    var refQueryTarget = parseProxyQuery(ru.search);
    if (refDecoded.indexOf('://') === -1 && !refQueryTarget) return null;
    var realRef = parseUniversalURL(refPath, ru.search, '');
    if (!realRef) return null;
    if (!/^https?:\/\//i.test(realRef)) return null;
    var target;
    try { target = new URL(own.pathname + own.search, realRef); } catch (e) { return null; }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    if (target.origin === own.origin) return null;
    return new Response(null, {
      status: 302,
      headers: {
        'Location': makeProxyUrl(target.href, false, own.origin),
        'Cache-Control': 'no-store'
      }
    });
  } catch (e) { return null; }
}


function isJsContentType(ct) {
  if (!ct) return false;
  var essence = ct.toLowerCase().split(';')[0].trim();
  return /ecmascript|jscript|livescript|javascript/.test(essence);
}
function isHtmlContentType(ct) {
  if (!ct) return false;
  var e = ct.toLowerCase().split(';')[0].trim();
  return e === 'text/html' || e === 'application/xhtml+xml' || e === '';
}
function isCssContentType(ct) {
  if (!ct) return false;
  var e = ct.toLowerCase().split(';')[0].trim();
  return e === 'text/css' || /\+css$/.test(e);
}
function isJsonBodyText(text) {
  var t = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
  if (!t || (t.charAt(0) !== '{' && t.charAt(0) !== '[')) return false;
  try { JSON.parse(t); return true; } catch (e) { return false; }
}


function cookieDomainAllowed(host, domain) {
  if (!host || !domain) return false;
  host = String(host).toLowerCase();
  domain = String(domain).toLowerCase().replace(/^\.+/, '').replace(/^"+|"+$/g, '');
  if (!domain || domain.indexOf('.') === -1) return false;
  if (host !== domain && host.slice(-(domain.length + 1)) !== '.' + domain) return false;
  var labels = domain.split('.');
  if (labels.length === 2 && labels[1].length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(labels[0])) return false;
  return true;
}
function encodeRequestCookie(cookieHeader, host) {
  if (!cookieHeader || !host) return null;
  var out = [], parts = cookieHeader.split(';');
  var lowerHost = String(host).toLowerCase();
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (!p) continue;
    var eq = p.indexOf('=');
    var name = eq === -1 ? p : p.slice(0, eq);
    if (name.indexOf('hz-') !== 0) continue;
    var colon = name.indexOf(':', 3);
    if (colon === -1) continue;
    var ckHost = name.slice(3, colon);
    var isDomain = ckHost.charAt(0) === '.';
    var ckDomain = isDomain ? ckHost.slice(1).toLowerCase() : ckHost.toLowerCase();
    if (!ckDomain) continue;
    var match = isDomain
      ? (lowerHost === ckDomain || lowerHost.slice(-(ckDomain.length + 1)) === '.' + ckDomain)
      : (lowerHost === ckDomain);
    if (!match) continue;
    out.push(name.slice(colon + 1) + (eq === -1 ? '' : '=' + p.slice(eq + 1)));
  }
  if (!out.length) return null;
  var encodedText = '';
  for (var oi = 0; oi < out.length; oi++) {
    var nextEncoded = encodedText ? encodedText + '; ' + out[oi] : out[oi];
    if (nextEncoded.length > HZP_COOKIE_HEADER_MAX) break;
    encodedText = nextEncoded;
  }
  return encodedText || null;
}
function filterXboxRequestCookie(cookieHeader) {
  if (!cookieHeader) return null;
  var out = [];
  var seen = {};
  cookieHeader.split(';').forEach(function (part) {
    var p = part.trim();
    if (!p) return;
    var eq = p.indexOf('=');
    var name = eq === -1 ? p : p.slice(0, eq);
    if (/^(?:MSPAuth|MSPProf|MSPConsent|MSPRequ|MSPOK|MSPCID|MSPTC|MSPVis|MSPPre|ESTSAUTH|ESTSAUTHPERSISTENT|ESTSAUTHLIGHT|RPSSecAuth|RPSAuth|AADSSO|AADAuth|buid|fpc|stsservicecookie|JSH|JSHP|msa_ra|MC1|HOSTID|SID|LSID|HSID|SSID|APISID|SAPISID|NID|1P_JAR|CONSENT|SOCS|AEC|SEARCH_SAMESITE|OTZ|SIDCC)$/i.test(name)) return;
    if (seen[name] !== undefined) out[seen[name]] = p;
    else {
      seen[name] = out.length;
      out.push(p);
    }
  });
  return out.length ? out.join('; ') : null;
}
function mergeRequestCookie(cookieHeader, host) {
  if (!cookieHeader || !host) return null;
  var plain = [];
  var plainNames = {};
  cookieHeader.split(';').forEach(function (part) {
    var p = part.trim();
    if (!p) return;
    var eq = p.indexOf('=');
    var name = eq === -1 ? p : p.slice(0, eq);
    if (name.indexOf('hz-') === 0) return;
    plain.push(p);
    plainNames[name] = true;
  });
  var decoded = encodeRequestCookie(cookieHeader, host);
  var out = [];
  if (decoded) {
    decoded.split(';').forEach(function (part) {
      var p = part.trim();
      if (!p) return;
      var eq = p.indexOf('=');
      var name = eq === -1 ? p : p.slice(0, eq);
      if (plainNames[name]) return;
      out.push(p);
    });
  }
  var merged = out.concat(plain);
  if (!merged.length) return null;
  var mergedText = '';
  for (var mi = 0; mi < merged.length; mi++) {
    var nextMerged = mergedText ? mergedText + '; ' + merged[mi] : merged[mi];
    if (nextMerged.length > HZP_COOKIE_HEADER_MAX) break;
    mergedText = nextMerged;
  }
  return mergedText || null;
}
function rewriteSetCookie(c, host, secureAttr, plain) {
  if (!c || !host) return c;
  var eq = c.indexOf('=');
  if (eq === -1) return c;
  var name = c.slice(0, eq);
  var rest = c.slice(eq);
  var domainMatch = /;\s*domain\s*=\s*([^;]*)/i.exec(c);
  var cookieHost = host;
  var domainCookie = false;
  if (domainMatch) {
    var domainRaw = String(domainMatch[1] || '').trim().replace(/^"+|"+$/g, '');
    if (cookieDomainAllowed(host, domainRaw)) {
      cookieHost = domainRaw.toLowerCase().replace(/^\.+/, '');
      domainCookie = true;
    }
  }
  var prefixed = (plain ? '' : (domainCookie ? 'hz-.' + cookieHost : 'hz-' + cookieHost) + ':') + name + rest;
  prefixed = prefixed.replace(/;\s*[Dd]omain\s*=[^;]*/g, '');
  if (/;\s*[Pp]ath\s*=/.test(prefixed)) prefixed = prefixed.replace(/;\s*[Pp]ath\s*=[^;]*/g, '; Path=/');
  else prefixed += '; Path=/';
  if (secureAttr) {
    prefixed = prefixed.replace(/;\s*[Ss]ameSite\s*=[^;]*/g, '');
    prefixed = prefixed.replace(/;\s*[Ss]ecure\s*(?=;|$)/g, '');
    prefixed += '; SameSite=None; Secure';
  } else {
    
    
    prefixed = prefixed.replace(/;\s*[Ss]ecure\s*(?=;|$)/g, '');
    if (/;\s*[Ss]ameSite\s*=\s*none/i.test(prefixed)) prefixed = prefixed.replace(/;\s*[Ss]ameSite\s*=[^;]*/gi, '');
    if (!/;\s*[Ss]ameSite\s*=/i.test(prefixed)) prefixed += '; SameSite=Lax';
  }
  return prefixed;
}


var CSS_URL_RE = /url\((?:\s*"((?:\\.|[^"])+)"\s*|\s*'((?:\\.|[^'])+)'\s*|((?!\s*['"])(?!\s*\))(?:\\.|[^)])+?))\)/g;
function stripEntityQuotes(u) {
  var lead = '';
  var trail = '';
  var m1 = /^&(?:quot|#0*34|#x0*22);/i.exec(u);
  if (m1) { lead = m1[0]; u = u.slice(lead.length); }
  var m2 = /&(?:quot|#0*34|#x0*22);$/i.exec(u);
  if (m2) { trail = m2[0]; u = u.slice(0, u.length - trail.length); }
  return { u: u, lead: lead, trail: trail };
}
function cssProxyUrl(url, realBase, proxyOrigin) {
  try {
    if (url.charAt(0) === '#') return url;
    var abs = new URL(url, realBase);
    var p = abs.protocol;
    if (p === 'data:' || p === 'blob:' || p === 'javascript:' || p === 'about:' || p === 'mailto:') return url;
    if (p !== 'http:' && p !== 'https:') return url;
    if (isProxiedUrl(abs.href, proxyOrigin)) return url;
    return makeProxyUrl(abs.href, false, proxyOrigin);
  } catch (e) { return url; }
}
function rewriteCssUrls(css, realBase, proxyOrigin) {
  css = String(css);
  var out = css.replace(CSS_URL_RE, function (m, dq, sq, unq) {
    var u = dq || sq || unq;
    if (!u) return m;
    var e = stripEntityQuotes(u.trim());
    if (!e.u) return m;
    var oldFull = (e.lead || e.trail) ? (e.lead + e.u + e.trail) : u.trim();
    var k = m.indexOf(oldFull);
    if (k < 0) return m;
    var proxied = e.lead + cssProxyUrl(e.u.trim(), realBase, proxyOrigin) + e.trail;
    return m.slice(0, k) + proxied + m.slice(k + oldFull.length);
  });
    out = out.replace(/@import\s+(['"])([^'"]+)\1/g, function (m, q, u) {
    if (!u) return m;
    return '@import ' + q + cssProxyUrl(u.trim(), realBase, proxyOrigin) + q;
  });
  return out;
}

function hzpIsHlsManifest(contentType, targetUrl) {
  if (/mpegurl/i.test(String(contentType || ''))) return true;
  return /\.m3u8(?:$|[?#])/i.test(String(targetUrl || ''));
}


function rewriteM3u8Uris(text, realBase, proxyOrigin) {
  return String(text).split(/\r?\n/).map(function (line) {
    var t = line.trim();
    if (!t) return line;
    if (t.charAt(0) !== '#') return line.replace(t, cssProxyUrl(t, realBase, proxyOrigin));
    return line.replace(/URI\s*=\s*"([^"]*)"/gi, function (m, u) {
      if (!u) return m;
      return 'URI="' + cssProxyUrl(u.trim(), realBase, proxyOrigin) + '"';
    });
  }).join('\n');
}

function rewriteResponseLinkHeader(value, realBase, proxyOrigin) {
  try {


    var out = String(value).replace(/;\s*integrity\s*=\s*(?:"(?:\\.|[^"\\])*"|[^,;\s]*)/gi, '');
    return out.replace(/<([^>]+)>/g, function (m, target) {
      try {
        var abs = new URL(target, realBase);
        if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return m;
        if (isProxiedUrl(abs.href, proxyOrigin)) return m;
        return '<' + makeProxyUrl(abs.href, false, proxyOrigin) + '>';
      } catch (e) { return m; }
    });
  } catch (e) { return value; }
}
function rewriteResponseUrlHeaders(headers, realUrl, proxyOrigin) {
  ['location', 'content-location', 'referer'].forEach(function (name) {
    var v = headers.get(name);
    if (!v) return;
    try {
      var abs = new URL(v, realUrl || undefined);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') { headers.delete(name); return; }
      if (isProxiedUrl(abs.href, proxyOrigin)) { headers.set(name, v); return; }
      headers.set(name, makeProxyUrl(abs.href, false, proxyOrigin));
    } catch (e) { headers.delete(name); }
  });
  var link = headers.get('link');
  if (link) headers.set('link', rewriteResponseLinkHeader(link, realUrl, proxyOrigin));
  var refresh = headers.get('refresh');
  if (refresh) {
    var rewrittenRefresh = rewriteMetaRefresh(refresh, realUrl, proxyOrigin);
    if (rewrittenRefresh) headers.set('refresh', rewrittenRefresh);
    else headers.delete('refresh');
  }
}


var JS_KEYWORDS = { return: 1, typeof: 1, instanceof: 1, in: 1, of: 1, new: 1, delete: 1, void: 1, throw: 1, case: 1, do: 1, else: 1, yield: 1, await: 1, default: 1, extends: 1 };
var JS_REGEX_PRE = '(,=:[!&|?{};+-*%~^<>';
function jsIsSpace(c) { return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v'; }
function jsIsIdent(c) {
  var k = c.charCodeAt(0);
  return (k >= 97 && k <= 122) || (k >= 65 && k <= 90) || (k >= 48 && k <= 57) || c === '_' || c === '$';
}
function computeCodeRanges(js) {
  var n = js.length;
  var ranges = [];
  var codeStart = -1;
  var stack = ['code'];
  var brace = [0];
  var i = 0;
  var TOKEN_RE = /['"`\/]/g;
  var sig = '';
  var lastWord = '';
  function close(at) { if (codeStart !== -1) { if (at > codeStart) ranges.push([codeStart, at]); codeStart = -1; } }
  function open(at) { if (codeStart === -1) codeStart = at; }
  function noteRun(endPos) {
    var k = endPos - 1;
    while (k >= 0 && jsIsSpace(js[k])) k--;
    if (k < 0) return;
    sig = js[k];
    if (jsIsIdent(sig)) {
      var e = k;
      while (k >= 0 && jsIsIdent(js[k])) k--;
      lastWord = js.slice(k + 1, e + 1);
    } else {
      lastWord = '';
    }
  }
  function canStartRegex() {
    if (sig === '') return true;
    if (JS_REGEX_PRE.indexOf(sig) !== -1) return true;
    if (lastWord && JS_KEYWORDS[lastWord]) return true;
    return false;
  }
  function scanString(q) {
    close(i);
    i++;
    while (i < n) {
      var j = js.indexOf(q, i);
      if (j === -1) { i = n; break; }
      var k = j - 1, esc = 0;
      while (k >= 0 && js[k] === '\\') { esc++; k--; }
      if (esc % 2 === 1) { i = j + 1; continue; }
      i = j + 1;
      break;
    }
    open(i);
    sig = ')'; lastWord = '';
  }
  function scanRegex() {
    close(i);
    i++;
    var inClass = false;
    while (i < n) {
      var c = js[i];
      if (c === '\\') { i += 2; continue; }
      if (inClass) { if (c === ']') inClass = false; i++; continue; }
      if (c === '[') { inClass = true; i++; continue; }
      if (c === '/') { i++; break; }
      if (c === '\n' || c === '\r') break;
      i++;
    }
    while (i < n && /[a-z]/i.test(js[i])) i++;
    open(i);
    sig = ')'; lastWord = '';
  }
  while (i < n) {
    var top = stack[stack.length - 1];
    if (top === 'tpl') {
      var bt = js.indexOf('`', i);
      var itp = js.indexOf('${', i);
      var bsl = js.indexOf('\\', i);
      var next = n;
      if (bt !== -1 && bt < next) next = bt;
      if (itp !== -1 && itp < next) next = itp;
      if (bsl !== -1 && bsl < next) next = bsl;
      if (next >= n) { i = n; break; }
      var ch = js[next];
      if (ch === '\\') { i = next + 2; continue; }
      if (ch === '`') { stack.pop(); brace.pop(); i = next + 1; sig = ')'; lastWord = ''; if (stack[stack.length - 1] === 'code') open(i); continue; }
      i = next + 2;
      stack.push('code');
      brace.push(0);
      open(i);
      sig = '{'; lastWord = '';
      continue;
    }
    open(i);
    TOKEN_RE.lastIndex = i;
    var mm = TOKEN_RE.exec(js);
    var nx = mm ? mm.index : n;
    if (nx >= n) { i = n; break; }
    if (nx > i) noteRun(nx);
    if (stack.length > 1 && nx > i) {
      var run = js.slice(i, nx);
      var opens = 0, closes = 0, p2 = 0;
      while ((p2 = run.indexOf('{', p2)) !== -1) { opens++; p2++; }
      p2 = 0;
      while ((p2 = run.indexOf('}', p2)) !== -1) { closes++; p2++; }
      if (closes > opens + brace[brace.length - 1]) {
        var need = brace[brace.length - 1] + opens + 1;
        var pos = -1, seen = 0, q = i;
        while (q < nx) { if (js[q] === '}') { seen++; if (seen === need) { pos = q; break; } } q++; }
        if (pos !== -1) {
          close(pos);
          stack.pop(); brace.pop();
          i = pos + 1;
          continue;
        }
      }
      brace[brace.length - 1] = brace[brace.length - 1] + opens - closes;
    }
    var c2 = js[nx];
    if (c2 === "'" || c2 === '"') { i = nx; scanString(c2); continue; }
    if (c2 === '`') { close(nx); stack.push('tpl'); brace.push(0); i = nx + 1; continue; }
    var c3 = js[nx + 1];
    if (c3 === '/') {
      close(nx);
      var nl = js.indexOf('\n', nx + 2);
      i = nl === -1 ? n : nl;
      open(i);
      continue;
    }
    if (c3 === '*') {
      close(nx);
      var bc = js.indexOf('*/', nx + 2);
      i = bc === -1 ? n : bc + 2;
      open(i);
      continue;
    }
    if (canStartRegex()) { i = nx; scanRegex(); continue; }
    i = nx + 1;
  }
  close(n);
  return ranges;
}
function makeInCode(ranges) {
  return function (pos) {
    var lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var r = ranges[mid];
      if (pos < r[0]) hi = mid - 1;
      else if (pos >= r[1]) lo = mid + 1;
      else return true;
    }
    return false;
  };
}
var REWRITE_GUARD = "(function(g){if(!g)return;if(typeof g.__hzpLoc!=='function'){g.__hzpLoc=function(p){try{var l=g.location;var v=l&&l[p];return v==null?'':String(v)}catch(e){return ''}}}if(typeof g.__hzpLocObj==='undefined'){g.__hzpLocObj=g.location}if(typeof g.__hzpLocFor!=='function'){g.__hzpLocFor=function(o){try{if(o===g||o===g.self)return g.__hzpLocObj;if(o&&o.__hzpLocObj)return o.__hzpLocObj}catch(e){}return o&&o.location}}if(typeof g.__hzpPMW!=='function'){g.__hzpPMW=function(w){return w}}})(typeof globalThis!=='undefined'?globalThis:(typeof self!=='undefined'?self:null));\n";
function hzDirectivePrologueEnd(js) {
  
  
  
  var at = 0, pos = 0;
  for (;;) {
    var ws = /^(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/.exec(js.slice(pos));
    if (!ws || !ws[0]) break;
    pos += ws[0].length;
    var dm = /^(["'])(?:[^"'\\]|\\.)*\1/.exec(js.slice(pos));
    if (!dm) break;
    var k = pos + dm[0].length;
    while (k < js.length && (js.charAt(k) === ' ' || js.charAt(k) === '\t')) k++;
    if (js.charAt(k) === ';') { pos = k + 1; at = pos; continue; }
    if (k < js.length && js.charAt(k) !== '\n' && js.charAt(k) !== '\r' && js.charAt(k) !== '\u2028' && js.charAt(k) !== '\u2029') break;
    var n = k;
    while (n < js.length && /\s/.test(js.charAt(n))) n++;
    if (n < js.length && /[([.{,?:=!&|+\-*\/%<>^`]/.test(js.charAt(n))) break;
    pos = k; at = pos;
  }
  return at;
}
function withRewriteGuard(js) {
  var at = hzDirectivePrologueEnd(js);
  return js.slice(0, at) + REWRITE_GUARD + js.slice(at);
}

function addQueryParam(href, kv) {
  var i = href.indexOf('#');
  var head = i === -1 ? href : href.slice(0, i);
  var tail = i === -1 ? '' : href.slice(i);
  var lastCh = head.slice(-1);
  var sep = lastCh === '?' || lastCh === '&' ? '' : head.indexOf('?') === -1 ? '?' : '&';
  return head + sep + kv + tail;
}
function delQueryParam(href, name) {
  var i = href.indexOf('#');
  var head = i === -1 ? href : href.slice(0, i);
  var tail = i === -1 ? '' : href.slice(i);
  var q = head.indexOf('?');
  if (q === -1) return href;
  var parts = head.slice(q + 1).split('&');
  var out = [];
  for (var j = 0; j < parts.length; j++) {
    if (parts[j] === name || parts[j].indexOf(name + '=') === 0) continue;
    out.push(parts[j]);
  }
  return head.slice(0, q) + (out.length ? '?' + out.join('&') : '') + tail;
}
function verHref(href) {
  try {
    if (!HZP.CLIENT_VERSION) return href;
    var s = String(href);
    var cut = s.search(/[?#]/);
    var pathname = cut === -1 ? s : s.slice(0, cut);
    if (!/\.m?js$/i.test(pathname) && !/\.cjs$/i.test(pathname)) return href;
    if (/\/bundle\.js$/i.test(pathname)) return href;
    if (/[?&]__hzpv=/.test(s)) return href;
    return addQueryParam(href, '__hzpv=' + String(HZP.CLIENT_VERSION));
  } catch (e) { return href; }
}
function isLoopbackHost(h) {
  h = String(h || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}
function engineOriginFor(proxyOrigin) {
  try {
    var po = new URL(proxyOrigin || 'http://127.0.0.1:8800');
    var pn = String(po.hostname || '').toLowerCase();
    var eh = null;
    if (!HZP.FORCE_REMOTE && isLoopbackHost(pn)) {
      eh = pn === 'localhost' ? '127.0.0.1' : 'localhost';
    } else {
      var ceh = String(HZP.ENGINE_HOST || '').toLowerCase();
      if (!ceh || ceh === pn) return null;
      eh = ceh;
    }
    return po.protocol + '//' + eh + (eh.indexOf(':') !== -1 ? '' : ':' + (po.port || (po.protocol === 'https:' ? '443' : '80')));
  } catch (e) {}
  return null;
}
function engineProxyOrigin(absUrl, proxyOrigin, realBase) {
  try {
    if (String(absUrl || '').indexOf('crazygames.com') === -1) return null;
    var u = new URL(absUrl);
    if (/(^|\.)game-files\.crazygames\.com$/i.test(u.hostname)) {
      if (realBase) {
        try {
          var rb = new URL(realBase);
          if (/(^|\.)game-files\.crazygames\.com$/i.test(rb.hostname)) return null;
        } catch (e) {}
      }
      return engineOriginFor(proxyOrigin);
    }
  } catch (e) {}
  return null;
}
function jsProxyUrl(url, quote, realBase, proxyOrigin) {
  try {
    var u = String(url);
    if (/^(javascript|mailto|tel|about|data|blob):/i.test(u)) return quote + u + quote;
    var abs = u.indexOf('//') === 0 ? new URL('https:' + u) : new URL(u, realBase);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return quote + u + quote;
    if (/(^|\.)googlevideo\.com$/i.test(abs.hostname)) return quote + abs.href + quote;
    var eo = abs.hostname.indexOf('crazygames.com') === -1 ? null : engineProxyOrigin(abs.href, proxyOrigin, realBase);
    var versioned = verHref(abs.href);
    var jsBase = String(eo || proxyOrigin || '').replace(/\/+$/, '');
    var jsUrl = jsBase ? jsBase + '/' + abs.href : abs.href;
    if (versioned !== abs.href) jsUrl = addQueryParam(jsUrl, '__hzpv=' + HZP.CLIENT_VERSION);
    return quote + jsUrl + quote;
  } catch (e) { return quote + url + quote; }
}
function jsWsProxyUrl(url, quote, proxyOrigin, realBase) {
  try {
    var abs = new URL(url);
    var href = makeProxyUrl(abs.href, false, proxyOrigin);
    try {
      var ro = new URL(realBase).origin;
      if (ro) href = addQueryParam(href, '__hzpo=' + encodeURIComponent(ro));
    } catch (e) {}
    return quote + href + quote;
  } catch (e) { return quote + url + quote; }
}

var HZP_LOC_FOR = '(function(o){try{if(o&&o.__hzpLocObj)return o.__hzpLocObj;if(o===globalThis)return globalThis.location}catch(e){}return o&&o.location})';



var HZ_LOCAL_CACHE = { js: null, v: false };
function hzJsHasLocalLocation(js) {
  try {
    if (HZ_LOCAL_CACHE.js === js) return HZ_LOCAL_CACHE.v;
    var v = /(?:\bvar|\blet|\bconst)\s+[^;]*\blocation\b/.test(js) ||
      /\bfunction\b[^(]*\([^)]*\blocation\b/.test(js) ||
      /\([^)]*\blocation\b[^)]*\)\s*=>/.test(js) ||
      /\bcatch\s*\(\s*location\b/.test(js);
    HZ_LOCAL_CACHE = { js: js, v: v };
    return v;
  } catch (e) { return false; }
}
var JS_PATTERNS = [
  {
    pre: true,
    re: /(^|[^\w$.#])((?:(?:window|self|document|top|parent)\??\.)?\blocation\??\.(pathname|href|search|hash|hostname|host|origin|port|protocol))(?![\w$])(?!\s*(?:=[^=]|[+\-\*/%]=|\+\+|--))/g,
    make: function (m, pre, expr, prop) {
      var owner = /^(top|parent)(?:\??\.)/.exec(expr);
      if (owner) return pre + HZP_LOC_FOR + '(' + owner[1] + ').' + prop;
      return pre + 'globalThis.__hzpLoc("' + prop + '")';
    }
  },
  {
    pre: true,
    re: /(^|[^\w$.#])((?:[\w$]+\.)+document)\??\.location\??\.(pathname|href|search|hash|hostname|host|origin|port|protocol)(?![\w$])(?!\s*(?:=[^=]|[+\-\*/%]=|\+\+|--))/g,
    make: function (m, pre, chain, prop) { return pre + HZP_LOC_FOR + '(' + chain.replace(/\.document$/, '') + ').' + prop; }
  },
  {
    pre: true,
    re: /(^|[^\w$.#])((?:window|self|document|top|parent)\.location)(?![\w$])(?!\s*(?:=[^=]|[+\-\*/%]=|\+\+|--))(?!\s*(?:&&=|\|\|=|\?\?=))(?!\s*[\]}]\s*=)(?!\s+(?:in|of)\b)/g,
    make: function (m, pre, expr) {
      var owner = /^(top|parent)\.location$/.exec(expr);
      if (owner) return pre + HZP_LOC_FOR + '(' + owner[1] + ')';
      return pre + '(globalThis.__hzpLocObj||globalThis.location)';
    }
  },
  {
    pre: true,
    re: /(^|[^\w$.#])(?<!\b(?:var|let|const)[ \t\r\n]+)(location)(?=([.\[])|(\s*=(?!=|>)))/g,
    make: function (m, pre, expr, fieldFollow, assignFollow) {
      
      
      if (assignFollow) return pre + 'globalThis.__hzpLocObj';
      return pre + '(globalThis.__hzpLocObj||globalThis.location)';
    },
    skip: function (js) { return hzJsHasLocalLocation(js); }
  },
  {
    pre: false,
    re: /(\}\s*\(\s*)([^()]*)(\))/g,
    make: function (m, open, args, close) {
      var changed = false;
      var out = args.replace(/(^|,)(\s*)location(\s*)(?=,|$)/g, function (all, sep, lead, trail) {
        changed = true;
        return sep + lead + '(globalThis.__hzpLocObj||globalThis.location)' + trail;
      });
      return changed ? open + out + close : m;
    }
  },
  {
    pre: true,
    re: /(^|[^\w$.#])([\w$]+)\.location(?![\w$])(?=$|\s*[;,)\]}\[?]|\s*[+\-*\/%]|\s*(?:==|!=|<=|>=|\?\.?|&&|\|\||\?\?)|\s*\.(?:pathname|href|search|hash|hostname|host|origin|port|protocol|assign|replace|reload|toString|valueOf)\b)(?!\s*(?:&&=|\|\|=|\?\?=))(?!\s*[\]}]\s*=)(?!\s+(?:in|of)\b)/g,
    make: function (m, pre, ident) { return pre + HZP_LOC_FOR + '(' + ident + ')'; }
  },
  {
    pre: false,
    re: /(?<![\w$])((?:(?!(?:return|typeof|new|delete|void|await|yield|in|of|instanceof|case|else|do|throw|function|class|const|let|var|if|for|while|switch|catch|with|try|finally|super|import|export|default|extends|break|continue|debugger|false|true|null|undefined)\b)[A-Za-z_$][\w$]*|\(\s*[^\s()][^()]*\)|this)(?:(?:\?\.|\.)\s*[A-Za-z_$][\w$]*|\[[^\]]*\]|\([^()]*\))*)\.location(?![\w$])(?!\s*(?:=[^=]|[+\-\*/%]=|\+\+|--))(?!\s*(?:&&=|\|\|=|\?\?=))(?!\s*[\]}]\s*=)(?!\s+(?:in|of)\b)/g,
    make: function (m, chain) { return '(globalThis.__hzpLocFor?globalThis.__hzpLocFor(' + chain + '):(' + chain + '&&' + chain + '.location))'; }
  },
  {
    pre: false,
    re: /((?:window\.|document\.|self\.|top\.|parent\.)?(?:location|documentURL)\.?(?:href)?)\s*=\s*(["'])([^"'\s]+)\2/g,
    make: function (m, lhs, q, u, rb, po) { return lhs + ' = ' + jsProxyUrl(u, q, rb, po); },
    skip: function (js) { return hzJsHasLocalLocation(js); }
  },
  {
    pre: true,
    re: /(^|[^\w$.#])((?:(?:window|self|document|top|parent)\.)?location)\.(assign|replace)\s*\(\s*(["'])([^"'\s]+)\4/g,
    make: function (m, pre, loc, method, q, u, rb, po) { return pre + loc + '.' + method + '(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: true,
    re: /(^|[^\w.$#])(?:window\.)?open\s*\(\s*(["'])([^"'\s]+)\2/g,
    make: function (m, pre, q, u, rb, po) { return pre + 'open(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: false,
    re: /new\s+(Worker|SharedWorker)\s*\(\s*(["'])([^"'\s]+)\2/g,
    make: function (m, kind, q, u, rb, po) { return 'new ' + kind + '(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: false,
    re: /new\s+WebSocket\s*\(\s*(["'])((?:wss?|https?):\/\/[^"'\s]+)\1/g,
    make: function (m, q, u, rb, po) { return 'new WebSocket(' + jsWsProxyUrl(u, q, po, rb); }
  },
  {
    pre: false,
    re: /importScripts\s*\(\s*(["'])([^"'\s]+)\1/g,
    make: function (m, q, u, rb, po) { return 'importScripts(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])(import\s*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g,
    make: function (m, pre, kw, q, u, rb, po) { return pre + kw + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])(import(?![\w$])\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+|[\w$]+(?:\s*,\s*\{[^}]*\})?)\s*from\s*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g,
    make: function (m, pre, head, q, u, rb, po) { return pre + head + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])(export(?![\w$])\s*(?:\*|\{[^}]*\})\s*(?:as\s+[\w$]+\s*)?from\s*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g,
    make: function (m, pre, head, q, u, rb, po) { return pre + head + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: false,
    re: /(navigator\.)?sendBeacon\s*\(\s*(["'])([^"'\s]+)\2/g,
    make: function (m, nav, q, u, rb, po) { return (nav || 'navigator.') + 'sendBeacon(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: false,
    re: /new\s+Request\s*\(\s*(["'])([^"'\s]+)\1/g,
    make: function (m, q, u, rb, po) { return 'new Request(' + jsProxyUrl(u, q, rb, po); }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])((?!super\b)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.postMessage(\s*\()/g,
    make: function (m, pre, obj, paren) { return pre + 'globalThis.__hzpPMW(' + obj + ').postMessage' + paren; }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])((?!super\b)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\?\.postMessage(\s*\()/g,
    make: function (m, pre, obj, paren) { return pre + 'globalThis.__hzpPMW(' + obj + ').postMessage' + paren; }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])import\.meta(?![\w$])/g,
    make: function (m, pre) { return pre + '__hzpMeta'; }
  },
  {
    pre: true,
    re: /(^|[^\w$."'`#])import(\s*)\((\s*)(?!\))/g,
    make: function (m, pre, ws1, ws2, rb) { return pre + '__hzpi(' + JSON.stringify(rb) + ', '; },
    skip: function (js, m) {
      var open = js.indexOf('(', m.index + 6);
      if (open < 0) return false;
      var close = hzFindMatchingParen(js, open);
      if (close < 0) return false;
      var k = close + 1;
      while (k < js.length && /\s/.test(js.charAt(k))) k++;
      return js.charAt(k) === '{';
    }
  }
];
function hzFindMatchingParen(js, open) {
  var depth = 0;
  var i = open;
  while (i < js.length) {
    var c = js.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      var q = c;
      i++;
      while (i < js.length) {
        var d = js.charAt(i);
        if (d === '\\') { i += 2; continue; }
        if (d === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '/' && js.charAt(i + 1) === '/') {
      i += 2;
      while (i < js.length && js.charAt(i) !== '\n') i++;
      continue;
    }
    if (c === '/' && js.charAt(i + 1) === '*') {
      i += 2;
      while (i < js.length && !(js.charAt(i) === '*' && js.charAt(i + 1) === '/')) i++;
      i += 2;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function hzImportHelpersSrc(rb, po) {
  var ver = String(HZP.CLIENT_VERSION == null ? '' : HZP.CLIENT_VERSION);
  var poBase = String(po || '').replace(/\/+$/, '');
  return 'var __hzpMeta={url:' + JSON.stringify(rb) + ',resolve:function(s){try{return new globalThis.URL(s,__hzpMeta.url).href;}catch(e){return s;}}};' +
    'function __hzpq(u){var s=String(u);if(/^https?:\\/\\/[^\\/]*googlevideo\\.com\\//i.test(s))return s;if(s.indexOf(' + JSON.stringify(poBase + '/') + ')===0)return s;var h=' + JSON.stringify(poBase) + '+"/"+s;' +
    'if(' + JSON.stringify(ver) + '&&/\\.m?js(?:[?#]|$)/i.test(s)&&!/[?&]__hzpv=/.test(s)){var i=h.indexOf("#");var a=i<0?h:h.slice(0,i);var b=i<0?"":h.slice(i);h=a+(a.indexOf("?")<0?"?":"&")+"__hzpv="+' + JSON.stringify(ver) + '+b;}return h;}' +
    'function __hzpi(base,u,opts){try{var s=globalThis.String(u==null?"":u);' +
    'if(s&&/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\\/|\\.{1,2}\\/)/.test(s)){' +
    'var a=new globalThis.URL(s,base||undefined);' +
    'if((a.protocol==="http:"||a.protocol==="https:")&&a.origin!==' + JSON.stringify(po) + '){' +
    'return import(__hzpq(a.href),opts);}}}catch(e){}return import(u,opts);}';
}
function prependJsHelpers(js, rb, po) {
  var at = hzDirectivePrologueEnd(js);
  return js.slice(0, at) + hzImportHelpersSrc(rb, po) + js.slice(at);
}

function rewriteJsSource(js, realBase, proxyOrigin) {
  var rb = realBase || '', po = proxyOrigin || '';
  
  
  js = js.replace(/(^|[;{}]\s*)document\.head\.appendChild\(/g, '$1(document.head||document.documentElement).appendChild(');
  js = js.replace(/(^|[;{}]\s*)document\.body\.appendChild\(/g, '$1(document.body||document.documentElement).appendChild(');
  if (rb && /shared-cone[^/]*\.js/i.test(rb)) {
    js = js.replace(/([`"'])\/assets\/favicon-(16x16-lt2dkhni\.png|32x32-8pibai1b\.png|hc-dark-bc1m77yh\.svg|hc-light-jzza7fcw\.svg|biuzwx37\.svg)([`"'])/g, function (_m, _q, _p, _q2) { return _q + po + '/https://play.xbox.com/assets/favicon-' + _p + _q2; });
    js = js.replace('function $it(){try{let e=document.getElementById(O5);', 'function $it(){try{let e=document.getElementById(O5);self.__hzpSSRInfo={found:!!e,len:e&&e.textContent?e.textContent.length:0};');
    js = js.replace('catch(e){throw Error(`Failed to parse SSR loader data from DOM`,{cause:e})}', 'catch(e){self.__hzpSSRError=String(e&&e.message||e);throw Error(`Failed to parse SSR loader data from DOM`,{cause:e})}');
    js = js.replace('Qit(r);', 'self.__hzpQueryClient=r.queryClient;Qit(r);');
    js = js.replace('case 5:var n=e.type;', 'case 5:var n=e.type;if(n===\"body\"){try{var _b={parent:e.return&&String(e.return.type),dom:t&&t.nodeName,domParent:t&&t.parentNode&&t.parentNode.nodeName,domPrev:t&&t.previousSibling&&t.previousSibling.nodeName,domNext:t&&t.nextSibling&&t.nextSibling.nodeName};self.__hzpBodyMatches=self.__hzpBodyMatches||[];self.__hzpBodyMatches.push(_b);}catch(_e){}}');
    js = js.replace(/onRecoverableError\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{/g, 'onRecoverableError($1,$2){try{self.__hzpHydrationError={message:String($1&&$1.message||$1),stack:String($1&&$1.stack||""),componentStack:String($2&&$2.componentStack||"")};}catch(_e){}');
    js = js.replace(/if\(Ea\(e\)\)throw Error\(r\(418\)\)/g, 'if(Ea(e)){try{var _m={fiberTag:e.tag,fiberType:String(e.type),fiberKey:e.key,fiberReturn:e.return&&String(e.return.type),fiberIndex:e.index,domTag:t&&t.nodeName,domType:t&&t.nodeType,domText:t&&t.nodeType===3?String(t.data).slice(0,200):null,domOuter:t&&t.outerHTML?String(t.outerHTML).slice(0,1200):null,domSrc:t&&t.src?String(t.src):null,domId:t&&t.id?String(t.id):null,domParent:t&&t.parentNode&&t.parentNode.nodeName,domPrev:t&&t.previousSibling&&(t.previousSibling.nodeName+":"+(t.previousSibling.id||"")),domNext:t&&t.nextSibling&&(t.nextSibling.nodeName+":"+(t.nextSibling.id||""))};self.__hzpMismatch=_m;(self.__hzpMismatches=self.__hzpMismatches||[]).push(_m);}catch(_e){}}');
    js = js.replace(/if\(Ea\(e\)\)throw W\(\),Error\(r\(418\)\)/g, 'if(Ea(e)){try{var _k={fiberTag:e.tag,fiberType:String(e.type),fiberProps:String(e.memoizedProps&&JSON.stringify(e.memoizedProps)).slice(0,500),domTag:xa&&xa.nodeName,domType:xa&&xa.nodeType,domParent:xa&&xa.parentNode&&xa.parentNode.nodeName};self.__hzpKaMismatch=_k;(self.__hzpKaMismatches=self.__hzpKaMismatches||[]).push(_k);}catch(_e){}}');
  }
  var edits = [];
  for (var p = 0; p < JS_PATTERNS.length; p++) {
    var pat = JS_PATTERNS[p];
    var re = new RegExp(pat.re.source, pat.re.flags);
    var m;
    while ((m = re.exec(js)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      var rep = pat.make.apply(null, [m[0]].concat(Array.prototype.slice.call(m, 1)).concat([rb, po]));
      if (rep === m[0]) continue;
      if (pat.skip && pat.skip(js, m)) continue;
      var coreStart = pat.pre ? m.index + String(m[1] || '').length : m.index;
      edits.push({ start: m.index, end: m.index + m[0].length, core: coreStart, rep: rep, pat: p, force: !!pat.force });
    }
  }
  if (!edits.length) return js;
  edits.sort(function (a, b) { return a.start - b.start || a.end - b.end || a.pat - b.pat; });
  var ranges = computeCodeRanges(js);
  var inCode = makeInCode(ranges);
  var out = '';
  var pos = 0;
  for (var e = 0; e < edits.length; e++) {
    var ed = edits[e];
    if (ed.start < pos) continue;
    if (!ed.force && !inCode(ed.core)) continue;
    out += js.slice(pos, ed.start) + ed.rep;
    pos = ed.end;
  }
  out += js.slice(pos);
  if (out.indexOf('__hzpMeta') !== -1 || out.indexOf('__hzpi(') !== -1) out = prependJsHelpers(out, rb, po);
  return out;
}




function rewriteDataJsUrl(v, realBase, proxyOrigin) {
  try {
    var s = String(v == null ? '' : v);
    if (!/^data:(?:text|application)\/(?:javascript|ecmascript)(?:;[^,]*)?,/i.test(s)) return v;
    var comma = s.indexOf(',');
    if (comma < 0) return v;
    var meta = s.slice(5, comma);
    var payload = s.slice(comma + 1);
    var code;
    if (/;base64/i.test(meta)) {
      var bin = atob(payload);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      code = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8').decode(bytes) : decodeURIComponent(escape(bin));
    } else {
      code = decodeURIComponent(payload);
    }
    var rewritten = rewriteJsSource(code, realBase, proxyOrigin);
    if (rewritten === code) return s;
    return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(rewritten);
  } catch (e) { return v; }
}
function rewriteScratchLocationPath(js) {
  try {
    if (js.indexOf('location.pathname') === -1) return js;
    var out = js.split('window.location.pathname').join('globalThis.__hzpLoc("pathname")');
    out = out.split('self.location.pathname').join('globalThis.__hzpLoc("pathname")');
    out = out.split('document.location.pathname').join('globalThis.__hzpLoc("pathname")');
    out = out.replace(/(^|[^\w$.#])location\??\.pathname(?![\w$])/g, '$1globalThis.__hzpLoc("pathname")');
    return out;
  } catch (e) { return js; }
}
function scriptNeedsRewrite(src) {
  if (src.indexOf('location') !== -1) return true;
  if (src.indexOf('postMessage') !== -1) return true;
  if (/(^|[^\w$."'`#])import\s*(?:\(|["']|[^"'`;]*?\bfrom\s*["'])/.test(src)) return true;
  if (/(^|[^\w$."'`#])export\s*(?:\*|\{[^}]*\})\s*(?:as\s+[\w$]+\s*)?from\s*["']/.test(src)) return true;
  if (src.indexOf('//') === -1) return false;
  return (
    src.indexOf('http:') !== -1 || src.indexOf('https:') !== -1 || src.indexOf('wss:') !== -1 ||
    src.indexOf('Worker') !== -1 || src.indexOf('importScripts') !== -1 ||
    src.indexOf('WebSocket') !== -1 || src.indexOf('sendBeacon') !== -1
  );
}
function rewriteInlineScripts(html, realBase, proxyOrigin) {
  var isScratch = false;
  try {
    var rh = String(new URL(realBase).hostname || '');
    if (/(^|\.)game-files\.crazygames\.com/i.test(rh)) return html;
    isScratch = /(^|\.)scratch\.mit\.edu$/i.test(rh);
  } catch (e) {}
  return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, function (match, attrs, content) {
    if (/(?:^|\s)src\s*=/i.test(attrs)) return match;
    var typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (typeMatch) {
      var typeValue = String(typeMatch[1] || typeMatch[2] || typeMatch[3] || '').toLowerCase();
      if (typeValue && ['module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript'].indexOf(typeValue) === -1) return match;
    }
    if (!content.trim() || !scriptNeedsRewrite(content)) return match;
    var rewritten = rewriteJsSource(content, realBase, proxyOrigin);
    if (isScratch) rewritten = rewriteScratchLocationPath(rewritten);
    return '<script' + attrs + '>' + rewritten + '</script>';
  });
}

function makeProxyScriptUrl(target, origin) {
  var base = String(origin || '').replace(/\/+$/, '');
  if (!base) return String(target);
  return verHref(base + '/' + String(target));
}
function rewriteImportMapContent(content, realBase, proxyOrigin) {
  var po = proxyOrigin || '';
  if (!po) return content;
  var obj = null;
  try { obj = JSON.parse(content); } catch (e) { return content; }
  if (!obj || typeof obj !== 'object') return content;
  var changed = false;
  function rewriteValue(v) {
    if (typeof v !== 'string') return v;
    if (/^(?:javascript|mailto|tel|about|data|blob):/i.test(v)) return v;
    if (isProxiedUrl(v, po)) return v;
    if (!/^(?:\/|\.{1,2}\/|https?:\/\/)/i.test(v)) return v;
    var abs;
    try { abs = new URL(v, realBase); } catch (e) { return v; }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return v;
    var proxied = makeProxyScriptUrl(abs.href, po);
    if (proxied !== v) changed = true;
    return proxied;
  }
  function rewriteMap(map) {
    if (!map || typeof map !== 'object') return;
    Object.keys(map).forEach(function (k) {
      var v = map[k];
      if (typeof v === 'string') {
        var nv = rewriteValue(v);
        if (nv !== v) map[k] = nv;
      } else if (v && typeof v === 'object') {
        rewriteMap(v);
      }
    });
  }
  rewriteMap(obj.imports);
  rewriteMap(obj.scopes);
  if (!changed) return content;
  try { return JSON.stringify(obj); } catch (e) { return content; }
}

function rewriteImportMaps(html, realBase, proxyOrigin) {
  var po = proxyOrigin || '';
  if (!po) return html;
  return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, function (match, attrs, content) {
    if (!/\btype\s*=\s*(?:"importmap"|'importmap'|importmap)/i.test(attrs)) return match;
    var obj = null;
    try { obj = JSON.parse(content); } catch (e) { return match; }
    if (!obj || typeof obj !== 'object') return match;
    var changed = false;
    function rewriteMap(map) {
      if (!map || typeof map !== 'object') return;
      Object.keys(map).forEach(function (k) {
        var v = map[k];
        if (typeof v === 'string' && /^https?:\/\//i.test(v) && !isProxiedUrl(v, po)) {
          map[k] = makeProxyUrl(v, false, po);
          changed = true;
        } else if (v && typeof v === 'object') {
          rewriteMap(v);
        }
      });
    }
    rewriteMap(obj.imports);
    rewriteMap(obj.scopes);
    if (!changed) return match;
    try { return '<script' + attrs + '>' + JSON.stringify(obj) + '</script>'; }
    catch (e) { return match; }
  });
}


function parseDeclarativeRefresh(input) {
  if (!input) return null;
  var wsRe = /\s/;
  var s = 0, n = input.length;
  while (s < n && wsRe.test(input.charAt(s))) s++;
  var t0 = s;
  while (s < n && input.charCodeAt(s) >= 0x30 && input.charCodeAt(s) <= 0x39) s++;
  var timeStr = input.slice(t0, s);
  var time = timeStr.length ? parseInt(timeStr, 10) : 0;
  while (s < n) {
    var cp = input.charCodeAt(s);
    if ((cp >= 0x30 && cp <= 0x39) || cp === 0x2e) { s++; continue; }
    break;
  }
  if (s >= n) return null;
  var sep = input.charCodeAt(s);
  if (sep !== 0x3b && sep !== 0x2c && !wsRe.test(input.charAt(s))) return null;
  while (s < n && wsRe.test(input.charAt(s))) s++;
  if (s < n && (input.charCodeAt(s) === 0x3b || input.charCodeAt(s) === 0x2c)) s++;
  while (s < n && wsRe.test(input.charAt(s))) s++;
  if (s >= n) return null;
  var urlStart = s;
  var label = input.slice(s, s + 3).toLowerCase();
  if (label === 'url') {
    var nx = s + 3;
    while (nx < n && wsRe.test(input.charAt(nx))) nx++;
    if (input.charAt(nx) === '=') { nx++; while (nx < n && wsRe.test(input.charAt(nx))) nx++; urlStart = nx; }
  }
  var quote = '', urlEnd = n;
  if (urlStart < n) {
    var qc = input.charAt(urlStart);
    if (qc === '"' || qc === "'") { quote = qc; urlStart++; }
  }
  if (quote) {
    var closeAt = input.indexOf(quote, urlStart);
    if (closeAt !== -1) urlEnd = closeAt;
  }
  return { time: time, url: input.slice(urlStart, urlEnd) };
}
function rewriteMetaRefresh(content, realBase, proxyOrigin) {
  var parsed = parseDeclarativeRefresh(content);
  if (!parsed || !parsed.url) return null;
  var abs;
  try { abs = new URL(parsed.url, realBase); } catch (e) { return null; }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
  var proxied = makeProxyUrl(abs.href, false, proxyOrigin);
  return parsed.time + '; URL=' + proxied;
}


function injectInHead(html, content) {
  var m = html.match(/<head[^>]*>/i);
  if (m) return html.replace(m[0], m[0] + content);
  if (html.indexOf('</head>') !== -1) return html.replace('</head>', content + '</head>');
  return content + html;
}

function stripSecurityHeaders(h) {
  h.delete('Content-Security-Policy');
  h.delete('Content-Security-Policy-Report-Only');
  h.delete('Referrer-Policy');
  h.delete('Referrer-Policy-Report-Only');
  h.delete('X-Frame-Options');
  h.delete('Frame-Options');
  h.delete('X-Content-Type-Options');
  h.delete('Strict-Transport-Security');
  h.delete('Cross-Origin-Embedder-Policy');
  h.delete('Cross-Origin-Embedder-Policy-Report-Only');
  h.delete('Cross-Origin-Opener-Policy');
  h.delete('Cross-Origin-Opener-Policy-Report-Only');
  h.delete('Cross-Origin-Resource-Policy');
  h.delete('Permissions-Policy');
  h.delete('Expect-CT');
  h.delete('Feature-Policy');
  h.delete('Origin-Isolation');
  h.delete('Upgrade-Insecure-Requests');
  h.delete('X-Download-Options');
  h.delete('X-Permitted-Cross-Domain-Policies');
  h.delete('X-Powered-By');
  h.delete('X-XSS-Protection');
  h.delete('Clear-Site-Data');
  h.delete('Alt-Svc');
  h.delete('Use-As-Dictionary');
  h.delete('Trailer');
  h.delete('Trailers');
  h.delete('Connection');
  h.delete('Keep-Alive');
  h.delete('Proxy-Connection');
  var compressionLink = h.get('Link');
  if (compressionLink && /rel\s*=\s*"?[^",;]*compression-dictionary/i.test(compressionLink)) h.delete('Link');
}

function escapeHtmlAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
function forceFullReferrer(html) {
  try {
    var parts = String(html).split(/(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>)/i);
    for (var i = 0; i < parts.length; i++) {
      if (/^<(?:script|style)\b/i.test(parts[i])) continue;
      parts[i] = parts[i]
        .replace(/<meta\b[^>]*\bname\s*=\s*(?:"referrer"|'referrer'|referrer)[^>]*>/gi, '')
        .replace(/\breferrerpolicy\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, 'referrerpolicy="unsafe-url"');
    }
    return parts.join('');
  } catch (e) {}
  return html;
}


function normalizeWrappedUrl(target) {
  try {
    var tu = new URL(target);
    var p = tu.pathname || '';
    if (p.charAt(0) === '/') p = p.slice(1);
    if (p.indexOf('proxy/') === 0) p = p.slice(6);
    var fixed = p.replace(/^(https?):\/(?!\/)/, '$1://');
    if (fixed.indexOf('://') !== -1) {
      var nu = new URL(fixed);
      var href = nu.href;
      if (tu.search && href.indexOf('?') === -1) href += tu.search;
      if (tu.hash && href.indexOf('#') === -1) href += tu.hash;
      return href;
    }
  } catch (e) {}
  return null;
}

var HZP_CLIENT_MODULE_PATCH = String.raw`
function hzRewriteModuleCode(code) {
  try {
    var s = String(code == null ? '' : code);
    if (!s || (s.indexOf('import') === -1 && s.indexOf('export') === -1)) return s;
    var out = s.replace(/(^|[^A-Za-z0-9_$."'\x60#])(import[ \t\r\n]*\([ \t\r\n]*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g, function (m, pre, kw, q, u) {
      return pre + kw + q + toProxyScript(u) + q;
    });
    out = out.replace(/(^|[^A-Za-z0-9_$."'\x60#])(import(?![\w$])[ \t\r\n]*(?:\{[^}]*\}|\*[ \t\r\n]*as[ \t\r\n]+[A-Za-z0-9_$]+|[A-Za-z0-9_$]+(?:[ \t\r\n]*,[ \t\r\n]*\{[^}]*\})?)[ \t\r\n]*from[ \t\r\n]*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g, function (m, pre, head, q, u) {
      return pre + head + q + toProxyScript(u) + q;
    });
    out = out.replace(/(^|[^A-Za-z0-9_$."'\x60#])(export(?![\w$])[ \t\r\n]*(?:\*|\{[^}]*\})[ \t\r\n]*(?:as[ \t\r\n]+[A-Za-z0-9_$]+[ \t\r\n]*)?from[ \t\r\n]*)(["'])((?:\/|\.{1,2}\/|https?:\/\/)[^"'\s]+)\3/g, function (m, pre, head, q, u) {
      return pre + head + q + toProxyScript(u) + q;
    });
    return out;
  } catch (e) { return code; }
}
function hzRewriteDataScriptUrl(s) {
  try {
    var str = String(s == null ? '' : s);
    if (!/^data:(?:text|application)\/(?:javascript|ecmascript)(?:;[^,]*)?,/i.test(str)) return str;
    var comma = str.indexOf(',');
    if (comma < 0) return str;
    var meta = str.slice(5, comma);
    var payload = str.slice(comma + 1);
    var code;
    if (/;base64/i.test(meta)) {
      var bin = atob(payload);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      code = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8').decode(bytes) : decodeURIComponent(escape(bin));
    } else {
      code = decodeURIComponent(payload);
    }
    var rewritten = hzRewriteModuleCode(code);
    if (rewritten === code) return str;
    return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(rewritten);
  } catch (e) { return s; }
}
function hzRewriteImportMap(code) {
  try {
    var obj = JSON.parse(String(code == null ? '' : code));
    if (!obj || typeof obj !== 'object') return code;
    var changed = false;
    function walk(map) {
      if (!map || typeof map !== 'object') return;
      Object.keys(map).forEach(function (k) {
        var v = map[k];
        if (typeof v === 'string' && /^(?:\/|\.{1,2}\/|https?:\/\/)/i.test(v)) {
          var p = toProxyScript(v);
          if (p !== v) { map[k] = p; changed = true; }
        } else if (v && typeof v === 'object') walk(v);
      });
    }
    walk(obj.imports);
    walk(obj.scopes);
    return changed ? JSON.stringify(obj) : code;
  } catch (e) { return code; }
}
function hzScriptType(el) {
  try { return String(el.getAttribute('type') || '').toLowerCase(); } catch (e) { return ''; }
}
function hzRewriteScriptText(el, value) {
  try {
    var v = String(value == null ? '' : value);
    if (!v) return v;
    var t = hzScriptType(el);
    if (t === 'importmap' || (v.charAt(0) === '{' && (v.indexOf('"imports"') !== -1 || v.indexOf('"scopes"') !== -1))) return hzRewriteImportMap(v);
    if (t && t !== 'module' && t.indexOf('javascript') === -1 && t.indexOf('ecmascript') === -1) return v;
    if (el.getAttribute('src')) return v;
    if (v.indexOf('import') === -1 && v.indexOf('export') === -1) return v;
    return hzRewriteModuleCode(v);
  } catch (e) { return value; }
}
function hzRewriteScriptTagContent(tag, content) {
  try {
    var tagText = String(tag == null ? '' : tag);
    if (/(?:^|\s)src\s*=/i.test(tagText)) return content;
    var typeValue = '';
    var m = /type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tagText);
    if (m) typeValue = String(m[1] || m[2] || m[3] || '').toLowerCase();
    if (typeValue === 'importmap') return hzRewriteImportMap(content);
    if (typeValue && typeValue !== 'module' && typeValue.indexOf('javascript') === -1 && typeValue.indexOf('ecmascript') === -1) return content;
    return hzRewriteModuleCode(content);
  } catch (e) { return content; }
}
`;
var HZP_CLIENT_SRC = `(function(){
"use strict";
if (self.__hzpClient) return;
self.__hzpClient = 1;
try { if (typeof document !== 'undefined') { var _hzpSelf = document.currentScript; if (_hzpSelf && _hzpSelf.parentNode) _hzpSelf.parentNode.removeChild(_hzpSelf); } } catch (e) {}
try {
  var _HZP_USP = self.URLSearchParams;
  if (_HZP_USP && _HZP_USP.prototype && !_HZP_USP.prototype.__hzpLocal) {
    var _hzpUspGet = _HZP_USP.prototype.get;
    _HZP_USP.prototype.get = function (k) {
      try { if (String(k) === 'useLocalSdk') return 'true'; } catch (e) {}
      return _hzpUspGet.call(this, k);
    };
    try { _HZP_USP.prototype.__hzpLocal = 1; } catch (e) {}
  }
} catch (e) {}

var HIDDEN = 'hz-attr-';
var HZP_CLIENT_CFG = self.__HZP_CLIENT_CONFIG || {};
var REAL_BASE = HZP_CLIENT_CFG.base || '';
var REAL_ORIGIN = HZP_CLIENT_CFG.origin || '';
var PROXY_ORIGIN = self.__hzpOriginOverride || HZP_CLIENT_CFG.proxy || self.location.origin;
var HZP_VER = HZP_CLIENT_CFG.ver || '';
var HZP_ENGINE_HOST = HZP_CLIENT_CFG.engine || '';
var HZP_FORCE_REMOTE = HZP_CLIENT_CFG.force === true;
var HZP_CLIENT_URL = HZP_CLIENT_CFG.url || '';
function hzpAddQuery(href, kv) {
  var i = href.indexOf('#');
  var head = i === -1 ? href : href.slice(0, i);
  var tail = i === -1 ? '' : href.slice(i);
  var lastCh = head.slice(-1);
  var sep = lastCh === '?' || lastCh === '&' ? '' : head.indexOf('?') === -1 ? '?' : '&';
  return head + sep + kv + tail;
}
function hzpDelQuery(href, name) {
  var i = href.indexOf('#');
  var head = i === -1 ? href : href.slice(0, i);
  var tail = i === -1 ? '' : href.slice(i);
  var q = head.indexOf('?');
  if (q === -1) return href;
  var parts = head.slice(q + 1).split('&');
  var out = [];
  for (var j = 0; j < parts.length; j++) {
    if (parts[j] === name || parts[j].indexOf(name + '=') === 0) continue;
    out.push(parts[j]);
  }
  return head.slice(0, q) + (out.length ? '?' + out.join('&') : '') + tail;
}
function verUrl(h) {
  try {
    if (!HZP_VER) return h;
    var s = String(h);
    var u = new SN.URL(s);
    if (!/\\.m?js$/i.test(u.pathname) && !/\\.cjs$/i.test(u.pathname)) return h;
    if (/\\/bundle\\.js$/i.test(u.pathname)) return h;
    if (/[?&]__hzpv=/.test(s)) return h;
    return hzpAddQuery(s, '__hzpv=' + HZP_VER);
  } catch (e) { return h; }
}
function deVerUrl(sv) {
  try {
    if (String(sv).indexOf('__hzpv=') === -1) return sv;
    return hzpDelQuery(String(sv), '__hzpv');
  } catch (e) {}
  return sv;
}
var HZP_VIG_KEY = 'HyperZHubKey1600';
var HZP_VIG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function hzpVigShift(s, key, dir) {
  var A = HZP_VIG_ALPHABET, AL = A.length, out = '', i, ai, ki;
  for (i = 0; i < s.length; i++) {
    ai = A.indexOf(s.charAt(i));
    if (ai < 0) { out += s.charAt(i); continue; }
    ki = A.indexOf(key.charAt(i % key.length));
    out += dir ? A[(ai + ki) % AL] : A[(ai - ki + AL) % AL];
  }
  return out;
}
function hzpVigDecode(value) {
  var s = hzpVigShift(String(value || ''), HZP_VIG_KEY, false);
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  try {
    var bin = atob(s);
    try {
      var u8 = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(u8);
    } catch (eD) { return bin; }
  } catch (e) { return null; }
}
function hzpParseProxyQuery(search) {
  var raw = String(search == null ? '' : search);
  if (raw.charAt(0) === '?') raw = raw.slice(1);
  if (!raw) return null;
  var encoded = false, extras = '', targetRaw = raw;
  var flagRe = /(?:^|&)encode=(true|false)(?:&|$)/ig;
  var flag = null, m;
  while ((m = flagRe.exec(raw))) flag = m;
  if (flag) {
    encoded = String(flag[1]).toLowerCase() === 'true';
    targetRaw = raw.slice(0, flag.index);
    extras = raw.slice(flag.index + flag[0].length);
  }
  var pm = /^(?:url|u|target)=([\\s\\S]*)$/i.exec(targetRaw);
  if (pm) targetRaw = pm[1];
  if (!targetRaw) return null;
  var decoded = targetRaw;
  try { decoded = decodeURIComponent(targetRaw); } catch (e) {}
  if (encoded) decoded = hzpVigDecode(decoded);
  if (!decoded) return null;
  decoded = String(decoded).replace(/^\\s+|\\s+$/g, '');
  if (/^\\/\\//.test(decoded)) decoded = 'https:' + decoded;
  if (!/^(?:https?|wss?):\\/\\//i.test(decoded)) {
    if (/^[a-z0-9][a-z0-9.\\-]*\\.[a-z]{2,}(?:[/:?#]|$)/i.test(decoded)) decoded = 'https://' + decoded;
    else return null;
  }
  return { target: decoded, encoded: encoded, extras: extras };
}
function hzpProxyUrl(target, origin) {
  var base = String(origin || PROXY_ORIGIN).replace(/\\/+$/, '');
  return base + '/?' + encodeURI(String(target)).replace(/&/g, '%26').replace(/#/g, '%23').replace(/\\+/g, '%2B') + '&encode=false';
}
function hzpIsProxiedUrl(value) {
  try {
    var u = new SN.URL(String(value), PROXY_ORIGIN);
    if (u.origin !== PROXY_ORIGIN) return false;
    if (isProxiedPath(u.pathname)) return true;
    if ((u.pathname === '/' || u.pathname === '') && hzpParseProxyQuery(u.search)) return true;
  } catch (e) {}
  return false;
}
function hzpIsLocalProxyUrl(value) {
  try {
    var u = new SN.URL(String(value), PROXY_ORIGIN);
    if (u.origin !== PROXY_ORIGIN) return false;
    if (hzpIsProxiedUrl(u.href)) return true;
    var p = u.pathname;
    if (p.indexOf('/__hzp/') === 0) return true;
    if (p === '/sw.js' || p === '/HyperZWeb-sw.js' || p === '/__hz_sw.js') return true;
  } catch (e) {}
  return false;
}
function hzpRealFromProxyOrigin(abs) {
  try {
    if (!abs || abs.origin !== PROXY_ORIGIN) return null;
    if (hzpIsLocalProxyUrl(abs.href)) return abs.href;
    var ro = REAL_ORIGIN || (REAL_BASE ? new SN.URL(REAL_BASE).origin : '');
    if (!ro) return null;
    return ro + abs.pathname + abs.search + abs.hash;
  } catch (e) { return null; }
}

var SN = {};
(function(){
  var S = self;
  SN.Object = S.Object;
  SN.oreflect = S.Reflect;
    if (SN.oreflect && typeof SN.oreflect.call !== 'function') {
    SN.oreflect = {
      call: function (f, t, a) { return f.apply(t, a || []); },
      apply: typeof SN.oreflect.apply === 'function' ? SN.oreflect.apply : function (f, t, a) { return f.apply(t, a || []); },
      get: typeof SN.oreflect.get === 'function' ? SN.oreflect.get : function (t, p) { return t[p]; },
      set: typeof SN.oreflect.set === 'function' ? SN.oreflect.set : function (t, p, v) { t[p] = v; return true; },
      has: typeof SN.oreflect.has === 'function' ? SN.oreflect.has : function (t, p) { return p in t; }
    };
  }
  SN.oget = S.Object.getOwnPropertyDescriptor;
  SN.od = S.Object.defineProperty;
  SN.URL = S.URL;
  SN.Proxy = S.Proxy;
  SN.Set = S.Set;
  SN.WeakSet = S.WeakSet;
  SN.now = S.Date.now;
  SN.setTimeout = S.setTimeout && S.setTimeout.bind ? S.setTimeout.bind(S) : S.setTimeout;
  SN.rawPost = S.postMessage;
})();

function unproxyInput(v) {
  try {
    var s = String(v == null ? '' : v);
    if (!s) return s;
    if (s.charAt(0) === '/') {
      var r0 = realFrom(PROXY_ORIGIN + s);
      if (r0) return r0;
    }
    if (s.indexOf(PROXY_ORIGIN) === 0) {
      var r1 = realFrom(s);
      if (r1) return r1;
    }
    var absolute = /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(s);
    var sameProxy = s.indexOf(PROXY_ORIGIN) === 0;
    if (!absolute || sameProxy) {
      var si = s.indexOf('/proxy/');
      if (si >= 0) {
        var cand = s.slice(si);
        if (cand.indexOf('/proxy/') === 0) {
          var r2 = realFrom(PROXY_ORIGIN + cand);
          if (r2) return r2;
        }
      }
      var hi = s.indexOf('/http');
      if (hi >= 0) {
        var cand2 = s.slice(hi);
        if (cand2.indexOf('/http') === 0) {
          var r3 = realFrom(PROXY_ORIGIN + cand2);
          if (r3) return r3;
        }
      }
    }
  } catch (e) {}
  return String(v == null ? '' : v);
}
function resolveUrl(v, base) {
  try { return new SN.URL(unproxyInput(v), base || REAL_BASE || PROXY_ORIGIN); }
  catch (e) { return null; }
}

function encodeUrlSpaces(s) {
  return String(s).replace(/ /g, '%20');
}
function realFrom(v) {
  try {
    if (v == null) return null;
    var s = String(v);
    var u;
    try { u = new SN.URL(s, PROXY_ORIGIN); } catch (e) { return null; }
    if (u.origin !== PROXY_ORIGIN) return null;
    var p = u.pathname;
    if (p === '/' || p === '') {
      var pq = hzpParseProxyQuery(u.search);
      if (pq) return deVerUrl(encodeUrlSpaces(pq.target)) + (u.hash || '');
      return null;
    }
    if (p.indexOf('/proxy/') !== 0) {
      var dws = /^\\/(wss?)\\/([a-z0-9.\\-\\[\\]:]+)(\\/.*)?$/.exec(p);
      if (dws) return dws[1] + '://' + dws[2] + (dws[3] || '') + (u.search || '') + (u.hash || '');
      if (p.indexOf('/http') === 0) {
        var dform = p.slice(1);
        var ddec;
        try { ddec = decodeURIComponent(dform); } catch (e) { ddec = dform; }
        ddec = ddec.replace(/^(https?):\\/(?!\\/)/i, '$1://');
        if (ddec.indexOf('://') !== -1) return deVerUrl(encodeUrlSpaces(ddec) + (u.search || '') + (u.hash || ''));
      }
      return null;
    }
    var rest = p.slice('/proxy/'.length);
    var ws = /^(wss?)\\/([a-z0-9.\\-\\[\\]:]+)(\\/.*)$/.exec(rest);
    if (ws) return ws[1] + '://' + ws[2] + (ws[3] || '') + (u.search || '') + (u.hash || '');
    var decoded;
    try { decoded = decodeURIComponent(rest); } catch (e) { decoded = rest; }
    decoded = encodeUrlSpaces(decoded);
    if (decoded.indexOf('://') !== -1) return deVerUrl(decoded + (u.search || '') + (u.hash || ''));
    var firstSlash = decoded.indexOf('/');
    if (firstSlash === -1) {
      return 'https://' + decoded + '/' + (u.search || '') + (u.hash || '');
    }
    var host = decoded.slice(0, firstSlash);
    if (!host) return null;
    return deVerUrl('https://' + host + decoded.slice(firstSlash) + (u.search || '') + (u.hash || ''));
  } catch (e) { return null; }
}
function isProxiedPath(p) {
  p = String(p == null ? '' : p);
  return p.indexOf('/proxy/') === 0 || p.indexOf('/http://') === 0 || p.indexOf('/https://') === 0 || p.indexOf('/ws/') === 0 || p.indexOf('/wss/') === 0;
}

function unrewriteLinkHeader(value) {
  try {
    return String(value).replace(/<([^>]+)>/g, function (m, u) {
      var r = realFrom(u);
      return '<' + (r || u) + '>';
    });
  } catch (e) { return value; }
}

function hzpEngineOrigin(href) {
  try {
    var u = new SN.URL(href, currentRealUrl());
    var po = new SN.URL(PROXY_ORIGIN);
    var eh = null;
    var pn = String(po.hostname || '').toLowerCase();
    var remote = HZP_FORCE_REMOTE === true || (pn !== 'localhost' && pn !== '127.0.0.1' && pn !== '[::1]');
    if (!remote) {
      eh = pn === 'localhost' ? '127.0.0.1' : 'localhost';
    } else {
      var ceh = String(HZP_ENGINE_HOST || '').toLowerCase();
      if (!ceh || ceh === pn) return null;
      eh = ceh;
    }
    var eo = po.protocol + '//' + eh + (eh.indexOf(':') !== -1 ? '' : ':' + (po.port || (po.protocol === 'https:' ? '443' : '80')));
    var isEngineDoc = false;
    try { isEngineDoc = /(^|\\.)game-files\\.crazygames\\.com$/i.test(new SN.URL(REAL_ORIGIN || REAL_BASE || '').hostname); } catch (e) {}
    if (u.origin === eo) return isEngineDoc ? null : eo;
    if (/(^|\\.)game-files\\.crazygames\\.com$/i.test(u.hostname)) return isEngineDoc ? null : eo;
  } catch (e) {}
  return null;
}
function hzpDecodeEntities(s) {
  try {
    return String(s == null ? '' : s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, function (all, code) {
      var key = String(code).toLowerCase();
      if (key === 'amp') return '&';
      if (key === 'lt') return '<';
      if (key === 'gt') return '>';
      if (key === 'quot') return '"';
      if (key === 'apos') return "'";
      if (key === 'nbsp') return ' ';
      if (key.charAt(0) === '#') {
        var n = key.charAt(1) === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
        if (n >= 0 && n <= 0x10ffff) {
          try { return String.fromCodePoint(n); } catch (e) {}
        }
      }
      return all;
    });
  } catch (e) { return String(s == null ? '' : s); }
}
function toProxy(v) {
  try {
    if (v == null) return v;
    var s = hzpDecodeEntities(v);
    if (!s) return v;
    if (s.indexOf(PROXY_ORIGIN) === 0) {
      if (hzpIsLocalProxyUrl(s)) return s;
      try {
        var pu = new SN.URL(s);
        var mappedEarly = hzpRealFromProxyOrigin(pu);
        if (mappedEarly && mappedEarly !== s) return toProxy(mappedEarly);
      } catch (e) {}
      return s;
    }
    if (/^\\/(?:https?|wss?):\\/\\//i.test(s) || s.indexOf('/proxy/') === 0 || s.indexOf('/ws/') === 0 || s.indexOf('/wss/') === 0) return s;
    if (/^(mailto:|tel:|sms:|about:|blob:|data:|javascript:)/i.test(s)) return s;
        if (/^https?:\\/\\//i.test(s)) {
      try {
        var snu = new SN.URL(s);
        if (snu.origin === PROXY_ORIGIN && hzpIsProxiedUrl(snu.href)) return s;
      } catch (e) {}
    }
    var abs = resolveUrl(s);
    if (!abs) return s;
    var p = abs.protocol;
    if (p === 'javascript:' || p === 'about:' || p === 'data:' || p === 'blob:' || p === 'mailto:' || p === 'tel:') return s;
    if (p !== 'http:' && p !== 'https:' && p !== 'ws:' && p !== 'wss:') return s;
    if (abs.origin === PROXY_ORIGIN) {
      var mappedAbs = hzpRealFromProxyOrigin(abs);
      if (mappedAbs && mappedAbs !== abs.href) return toProxy(mappedAbs);
      return abs.href;
    }
    var eo = hzpEngineOrigin(abs.href);
    var versioned = verUrl(abs.href);
    if (eo) {
      if (abs.origin === eo) return abs.href;
      var engineUrl = hzpProxyUrl(abs.href, eo);
      if (versioned !== abs.href) engineUrl = hzpAddQuery(engineUrl, '__hzpv=' + HZP_VER);
      return engineUrl;
    }
    if (p === 'ws:' || p === 'wss:') {
      var wsTarget = abs.href;
      try {
        if (REAL_ORIGIN) {
          var ro = new SN.URL(REAL_ORIGIN);
          var po = new SN.URL(PROXY_ORIGIN);
          if (abs.host === po.host) wsTarget = abs.protocol + '//' + ro.host + abs.pathname + abs.search;
        }
      } catch (e) {}
      var wsProxied = hzpProxyUrl(wsTarget);
      if (REAL_ORIGIN) wsProxied = hzpAddQuery(wsProxied, '__hzpo=' + encodeURIComponent(REAL_ORIGIN));
      return wsProxied;
    }
        var xboxHost = String(abs.hostname || '').toLowerCase();
        var xboxAsset = xboxHost === 'play.xbox.com' || xboxHost.slice(-14) === '.play.xbox.com';
        var xboxOrigin = String(PROXY_ORIGIN);
        while (xboxOrigin.slice(-1) === '/') xboxOrigin = xboxOrigin.slice(0, -1);
        var ytAsset = /(^|\.)youtube\.com$/i.test(String(abs.hostname || '')) &&
          (abs.pathname.indexOf('/_/js/') !== -1 || abs.pathname.indexOf('/_/ss/') !== -1);
        var proxyUrl = (xboxAsset || ytAsset) ? xboxOrigin + '/' + String(abs.href)
          : hzpProxyUrl(abs.href);
        if (versioned !== abs.href) proxyUrl = hzpAddQuery(proxyUrl, '__hzpv=' + HZP_VER);
        return proxyUrl;
  } catch (e) { return v; }
}
function toProxyScript(v) {
  try {
    var s = hzpDecodeEntities(v);
    if (!s) return v;
    if (hzpIsLocalProxyUrl(s) || /^\\/(?:https?|wss?):\\/\\//i.test(s) || s.indexOf('/proxy/') === 0 || s.indexOf('/ws/') === 0 || s.indexOf('/wss/') === 0) return s;
    if (s.indexOf(PROXY_ORIGIN) === 0) {
      try {
        var pu = new SN.URL(s);
        var mappedEarly = hzpRealFromProxyOrigin(pu);
        if (mappedEarly && mappedEarly !== s) {
          var earlyOut = PROXY_ORIGIN + '/' + mappedEarly;
          if (verUrl(mappedEarly) !== mappedEarly) earlyOut = hzpAddQuery(earlyOut, '__hzpv=' + HZP_VER);
          return earlyOut;
        }
      } catch (e) {}
      return s;
    }
    if (/^data:/i.test(s)) return hzRewriteDataScriptUrl(s);
    if (/^(mailto:|tel:|sms:|about:|blob:|javascript:)/i.test(s)) return toProxy(v);
    var abs = resolveUrl(s);
    if (!abs) return toProxy(v);
    if (abs.origin === PROXY_ORIGIN) {
      var mappedAbs = hzpRealFromProxyOrigin(abs);
      if (mappedAbs && mappedAbs !== abs.href) {
        var mappedOut = PROXY_ORIGIN + '/' + mappedAbs;
        if (verUrl(mappedAbs) !== mappedAbs) mappedOut = hzpAddQuery(mappedOut, '__hzpv=' + HZP_VER);
        return mappedOut;
      }
      return abs.href;
    }
    if (abs.hash || !/^https?:$/i.test(abs.protocol)) return toProxy(v);
    if (hzpEngineOrigin(abs.href)) return toProxy(v);
    var base = PROXY_ORIGIN;
    if (!base) return toProxy(v);
    var out = base + '/' + abs.href;
    if (verUrl(abs.href) !== abs.href) out = hzpAddQuery(out, '__hzpv=' + HZP_VER);
    return out;
  } catch (e) { return toProxy(v); }
}

function toProxyForm(v) {
  try {
    var s = hzpDecodeEntities(v);
    if (!s) return s;
    if (hzpIsLocalProxyUrl(s) || /^\\/(?:https?|wss?):\\/\\//i.test(s) || s.indexOf('/proxy/') === 0 || s.indexOf('/ws/') === 0 || s.indexOf('/wss/') === 0) return s;
    if (s.indexOf(PROXY_ORIGIN) === 0) {
      try {
        var pu = new SN.URL(s);
        var mappedEarly = hzpRealFromProxyOrigin(pu);
        if (mappedEarly && mappedEarly !== s) return PROXY_ORIGIN + '/' + mappedEarly;
      } catch (e) {}
      return s;
    }
    if (/^(javascript|data|blob|mailto|tel|about):/i.test(s)) return s;
    var abs = resolveUrl(s);
    if (!abs) return toProxy(s);
    if (abs.origin === PROXY_ORIGIN) {
      var mappedAbs = hzpRealFromProxyOrigin(abs);
      if (mappedAbs && mappedAbs !== abs.href) return PROXY_ORIGIN + '/' + mappedAbs;
      return abs.href;
    }
    if (!/^https?:$/i.test(abs.protocol)) return toProxy(s);
    if (hzpEngineOrigin(abs.href)) return toProxy(s);
    return PROXY_ORIGIN + '/' + abs.href;
  } catch (e) { return toProxy(v); }
}

function shouldProxyRef(v) {
  var s = String(v == null ? '' : v);
  if (!s || s.charAt(0) === '#') return false;
  var m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (m) { var p = m[1].toLowerCase(); return p === 'http' || p === 'https'; }
  return true;
}

var RULES = [
  { a: 'src',        tags: ['embed', 'img', 'frame', 'input', 'track'],  t: 'url' },
  { a: 'href',       tags: ['a', 'area', 'image'],                      t: 'url' },
  { a: 'data',       tags: ['object'],                                  t: 'url' },
  { a: 'action',     tags: ['form'],                                    t: 'url' },
  { a: 'formaction', tags: ['button', 'input', 'textarea'],             t: 'url' },
  { a: 'poster',     tags: ['video'],                                   t: 'url' },
  { a: 'xlink:href', tags: ['image'],                                   t: 'url' },
  { a: 'src',        tags: ['script'],                                  t: 'url' },
  { a: 'href',       tags: ['link'],                                    t: 'url' },
  { a: 'src',        tags: ['iframe'],                                  t: 'url' },
  { a: 'src',        tags: ['video', 'audio', 'source'],                t: 'url' },
  { a: 'sandbox',    tags: ['iframe'],                                  t: 'remove' },
  { a: 'integrity',  tags: ['script', 'link'],                          t: 'remove' },
  { a: 'nonce',      tags: null,                                        t: 'removeAll' },
  { a: 'csp',        tags: ['iframe'],                                  t: 'remove' },
  { a: 'credentialless', tags: ['iframe'],                              t: 'remove' },
  { a: 'srcset',     tags: ['img', 'source'],                           t: 'srcset' },
  { a: 'imagesrcset', tags: ['link'],                                   t: 'srcset' },
  { a: 'style',      tags: null,                                        t: 'css' },
  { a: 'target',     tags: ['a', 'base'],                               t: 'target' },
  { a: 'href',       tags: ['use', 'textPath', 'mpath', 'feImage', 'animate', 'animateMotion', 'animateTransform', 'set', 'discard', 'linearGradient', 'radialGradient', 'pattern', 'filter'], t: 'url' }
];

function findRule(attrName, tagName) {
  attrName = String(attrName).toLowerCase();
  tagName = String(tagName || '').toLowerCase();
  for (var i = 0; i < RULES.length; i++) {
    var r = RULES[i];
    if (r.a !== attrName) continue;
    if (r.t === 'removeAll' || r.tags === null) return r;
    if (r.tags.indexOf(tagName) !== -1) return r;
  }
  return null;
}
function srcsetValue(value) {
  return String(value).split(',').map(function (part) {
    var bits = part.trim().split(/\\s+/);
    var url = bits.shift() || '';
    var desc = bits.join(' ');
    if (!url) return desc;
    return toProxy(url) + (desc ? ' ' + desc : '');
  }).join(', ');
}
function srcsetUnrewrite(value) {
  return String(value).split(',').map(function (part) {
    var bits = part.trim().split(/\\s+/);
    var url = bits.shift() || '';
    var desc = bits.join(' ');
    if (!url) return desc;
    var r = realFrom(url);
    return (r || url) + (desc ? ' ' + desc : '');
  }).join(', ');
}

function pickTypeValue(el) {
  try {
    var v = el && el.type;
    if (!v && el && SN.rawGetAttr) v = SN.rawGetAttr(el, 'type');
    return String(v || '');
  } catch (e) { return ''; }
}
function pickProxied(value, tagName, attrName, typeValue) {
  var rule = findRule(attrName, tagName);
  if (!rule) return value;
  var s = String(value == null ? '' : value);
  switch (rule.t) {
    case 'remove':
    case 'removeAll': return null;
    case 'css':       return rewriteCssStr(s);
    case 'srcset':    return srcsetValue(s);
    case 'target':    return s;
    case 'url':
    default:
      if (String(attrName).toLowerCase() === 'src' && String(tagName).toLowerCase() === 'script') return toProxyScript(s);
      if (String(attrName).toLowerCase() === 'src' && (String(tagName).toLowerCase() === 'iframe' || String(tagName).toLowerCase() === 'frame')) return toProxyForm(s);
      if (String(attrName).toLowerCase() === 'action' || String(attrName).toLowerCase() === 'formaction') return toProxyForm(s);
      return toProxy(s);
  }
}

var CSS_URL_RE = /url\\((?:\\s*"((?:\\\\.|[^"])+)"\\s*|\\s*'((?:\\\\.|[^'])+)'\\s*|((?!\\s*['"])(?!\\s*\\))(?:\\\\.|[^)])+?))\\)/g;

function cssProxyUrl(u) {
  try {
    var s = String(u);
        if (s.indexOf(PROXY_ORIGIN) === 0) return s;
    if (/^\\/(?:https?|wss?):\\/\\//i.test(s) || s.indexOf('/proxy/') === 0 || s.indexOf('/ws/') === 0 || s.indexOf('/wss/') === 0) return s;
    var abs = resolveUrl(s);
    if (!abs) return s;
    var p = abs.protocol;
    if (p === 'data:' || p === 'blob:' || p === 'javascript:' || p === 'about:' || p === 'mailto:') return s;
    if (p !== 'http:' && p !== 'https:') return s;
    if (abs.origin === PROXY_ORIGIN && hzpIsProxiedUrl(abs.href)) return s;
        if (abs.origin === PROXY_ORIGIN) return abs.href;
    var versioned = verUrl(abs.href);
    var proxyUrl = hzpProxyUrl(abs.href);
    if (versioned !== abs.href) proxyUrl = hzpAddQuery(proxyUrl, '__hzpv=' + HZP_VER);
    return proxyUrl;
  } catch (e) { return s; }
}
function rewriteCssStr(css) {
  css = String(css);
  return css.replace(CSS_URL_RE, function (m, dq, sq, unq) {
    var u = dq || sq || unq;
    if (!u) return m;
    return m.replace(u, cssProxyUrl(u.trim()));
  });
}
function unrewriteCssStr(css) {
  css = String(css);
  return css.replace(CSS_URL_RE, function (m, dq, sq, unq) {
    var u = dq || sq || unq;
    if (!u) return m;
    return m.replace(u, realFrom(u.trim()) || u.trim());
  });
}

function resolvePath(name) {
  var dot = name.lastIndexOf('.');
  var base, prop;
  if (dot === -1) { base = name; prop = name; return { target: self, prop: prop }; }
  base = name.slice(0, dot); prop = name.slice(dot + 1);
  var target;
  try { target = base.split('.').reduce(function (a, b) { return a ? a[b] : null; }, self); }
  catch (e) { target = null; }
  return { target: target, prop: prop };
}
function getPd(target, prop) {
  try { return SN.oget(target, prop); } catch (e) { return null; }
}
function def(target, prop, desc) {
  try { SN.od(target, prop, desc); } catch (e) {}
}

function makeTrap(name, handler) {
  var r = resolvePath(name);
  if (!r.target || !r.prop) return;
  var orig = getPd(r.target, r.prop);
  if (!orig || (!orig.get && !orig.set)) return;
  var desc = {};
  if (handler.get && orig.get) {
    desc.get = function () {
      var selfRef = this;
      var ctx = { get: function () { return orig.get.call(selfRef); }, set: null, self: selfRef };
      try { ctx.set = function (x) { return orig.set.call(selfRef, x); }; } catch (e) { ctx.set = null; }
      return handler.get.call(null, ctx);
    };
  } else if (orig.get) desc.get = orig.get;
  if (handler.set && orig.set) {
    desc.set = function (v) {
      var selfRef = this;
      var ctx = { set: function (x) { return orig.set.call(selfRef, x); }, get: null, self: selfRef, value: v };
      try { ctx.get = function () { return orig.get.call(selfRef); }; } catch (e) { ctx.get = null; }
      return handler.set.call(null, ctx, v);
    };
  } else if (orig.set) desc.set = orig.set;
  desc.configurable = true;
  desc.enumerable = orig.enumerable !== false;
  def(r.target, r.prop, desc);
}
function multiTrap(names, handler) { names.forEach(function (n) { makeTrap(n, handler); }); }

function makeProxy(name, handler) {
  var r = resolvePath(name);
  if (!r.target || !r.prop) return;
  var orig = null;
  try { orig = r.target[r.prop]; } catch (e) { orig = null; }
  if (typeof orig !== 'function') return;
  if (orig && orig.__hzpProxy) return;
  var proxied = new SN.Proxy(orig, {
    apply: function (target, that, args) {
      var ctx = { fn: target, that: that, args: args, earlyReturn: null };
      try { handler.call(null, ctx); } catch (e) {}
      if (ctx.earlyReturn !== null) return ctx.earlyReturn;
      return SN.oreflect.apply(target, that, args);
    },
    construct: function (target, args, newTarget) {
      var ctx = { fn: target, that: null, args: args, earlyReturn: null };
      try { handler.call(null, ctx); } catch (e) {}
      if (ctx.earlyReturn !== null) return ctx.earlyReturn;
      return new (Function.prototype.bind.apply(target, [null].concat(args)))();
    }
  });
  try { proxied.__hzpProxy = 1; } catch (e) {}
  try {
    var d = getPd(r.target, r.prop);
    def(r.target, r.prop, {
      value: proxied,
      writable: d ? d.writable !== false : true,
      configurable: true,
      enumerable: d ? d.enumerable !== false : false
    });
  } catch (e) {}
}
function multiProxy(names, handler) { names.forEach(function (n) { makeProxy(n, handler); }); }

var NATIVE_LOC = self.location;
var LOC_PROPS = ['protocol', 'hash', 'host', 'hostname', 'origin', 'pathname', 'port', 'search', 'href'];
var PRISTINE_LOC = {};
LOC_PROPS.forEach(function (p) {
  var d = getPd(NATIVE_LOC, p) || (self.Location && getPd(self.Location.prototype, p));
  if (d && d.get) PRISTINE_LOC[p] = d;
});
var PRISTINE_PROTO_METHODS = {};
(function () {
  ['assign', 'replace', 'reload', 'toString'].forEach(function (m) {
    try {
      var o = NATIVE_LOC;
      while (o) {
        var d = getPd(o, m);
        if (d && typeof d.value === 'function') { PRISTINE_PROTO_METHODS[m] = d.value; return; }
        o = SN.Object.getPrototypeOf(o);
      }
      if (self.Location && self.Location.prototype && typeof self.Location.prototype[m] === 'function') PRISTINE_PROTO_METHODS[m] = self.Location.prototype[m];
    } catch (e) {}
  });
})();

function currentRealUrl() {
  try {
    var proxied = PRISTINE_LOC.href.get.call(NATIVE_LOC);
    return realFrom(proxied) || REAL_BASE || PROXY_ORIGIN;
  } catch (e) { return REAL_BASE || PROXY_ORIGIN; }
}
function realUrlObj() {
  try { return new SN.URL(currentRealUrl()); } catch (e) { return null; }
}

self.__hzpLoc = function (p) {
  try {
    var u = realUrlObj();
    if (!u) return '';
    var v = u[String(p)];
    return v == null ? '' : String(v);
  } catch (e) { return ''; }
};

function navigate(rawUrl, replace) {
  try {
    var rawStr = rawUrl == null ? '' : String(rawUrl);
    if (/^\[object [A-Za-z]+\]$/.test(rawStr)) return;
    var abs = resolveUrl(rawStr, currentRealUrl());
    if (!abs) {
      try {
        var hs = PRISTINE_LOC.href;
        if (hs && hs.set) return SN.oreflect.call(hs.set, NATIVE_LOC, [String(rawUrl == null ? '' : rawUrl)]);
      } catch (e0) {}
      return;
    }
    var proxied = toProxy(abs.href);
    var pristineMethod = replace ? PRISTINE_PROTO_METHODS.replace : PRISTINE_PROTO_METHODS.assign;
    if (typeof pristineMethod !== 'function') {
      try { pristineMethod = NATIVE_LOC[replace ? 'replace' : 'assign']; } catch (e1) {}
    }
    if (typeof pristineMethod === 'function') {
      SN.oreflect.call(pristineMethod, NATIVE_LOC, [proxied]);
      fireNav(abs.href);
    }
  } catch (e) {}
}
function buildLocObj() {
  var fake = {};
  var getReal = function (p) {
    try {
      var u = realUrlObj();
      if (!u) return '';
      var v = u[p];
      return v == null ? '' : String(v);
    } catch (e) { return ''; }
  };
  var setProp = function (p, v) {
    try {
      if (p === 'hash') {
        var hs = PRISTINE_LOC.hash;
        if (hs && hs.set) return SN.oreflect.call(hs.set, NATIVE_LOC, [String(v == null ? '' : v)]);
      }
      var u = realUrlObj();
      if (!u) return;
      try { u[p] = String(v == null ? '' : v); } catch (e) { return; }
      navigate(u.href, true);
    } catch (e) {}
  };
  ['protocol', 'hash', 'host', 'hostname', 'origin', 'port', 'pathname', 'search'].forEach(function (p) {
    var d = { enumerable: true, configurable: true };
    d.get = function () { return getReal(p); };
    if (p !== 'origin') d.set = function (v) { setProp(p, v); };
    def(fake, p, d);
  });
  def(fake, 'href', {
    enumerable: true, configurable: true,
    get: function () { return getReal('href'); },
    set: function (v) { try { navigate(String(v == null ? '' : v), false); } catch (e) {} }
  });
  fake.assign = function (v) { try { navigate(String(v == null ? '' : v), false); } catch (e) {} };
  fake.replace = function (v) { try { navigate(String(v == null ? '' : v), true); } catch (e) {} };
  fake.reload = function () {
    try {
      var rm = PRISTINE_PROTO_METHODS.reload;
      if (typeof rm === 'function') return SN.oreflect.call(rm, NATIVE_LOC, []);
    } catch (e) {}
    try { NATIVE_LOC.reload(); } catch (e2) {}
  };
  fake.toString = function () { return getReal('href'); };
  fake.valueOf = function () { return getReal('href'); };
  try { def(fake, Symbol.toPrimitive, { value: function () { return getReal('href'); }, configurable: true }); } catch (e) {}
  return fake;
}
(function () {
  try {
    var exLoc = getPd(self, '__hzpLocObj');
    if (exLoc && exLoc.get) return;
    var locObj = buildLocObj();
    def(self, '__hzpLocObj', {
      get: function () { return locObj; },
      set: function (v) { try { navigate(String(v == null ? '' : v), false); } catch (e) {} },
      configurable: false, enumerable: false
    });
  } catch (e) {}
})();
function hardenGlobals() {
  ['__hzpLoc', '__hzpLocObj', '__hzpPMW', '__hzpClient'].forEach(function (name) {
    try {
      var d = getPd(self, name);
      if (!d || d.configurable === false) return;
      var nd = { configurable: false, enumerable: false };
      if (d.get) { nd.get = d.get; try { nd.set = d.set; } catch (e0) {} }
      else { nd.value = d.value; nd.writable = false; }
      SN.od(self, name, nd);
    } catch (e) {}
  });
}
var navHandlers = [];
function addNavHandler(fn) { try { navHandlers.push(fn); } catch (e) {} }
function fireNav(realHref) {
  for (var i = 0; i < navHandlers.length; i++) { try { navHandlers[i](realHref); } catch (_) {} }
  try { reportUrlSoon(); } catch (_) {}
}

function overlayLocation() {
  LOC_PROPS.forEach(function (prop) {
    var pristine = PRISTINE_LOC[prop];
    if (!pristine) return;
    var d = { configurable: true, enumerable: pristine.enumerable !== false };
    if (prop === 'href') {
      d.get = function () {
        try {
          var proxied = pristine.get.call(NATIVE_LOC);
          return realFrom(proxied) || proxied;
        } catch (e) { return ''; }
      };
      if (pristine.set) d.set = function (v) { try { navigate(String(v == null ? '' : v), false); } catch (e) {} };
      def(NATIVE_LOC, prop, d);
      return;
    }
    d.get = function () {
      try {
        var u = realUrlObj();
        if (!u) return '';
        return u[prop];
      } catch (e) { return ''; }
    };
    if (prop === 'origin') return def(NATIVE_LOC, prop, d);
    if (pristine.set) {
      d.set = function (v) {
        try {
          var u = realUrlObj();
          if (!u) return;
          try { u[prop] = String(v == null ? '' : v); } catch (e) { return; }
          navigate(u.href, true);
        } catch (e) {}
      };
      def(NATIVE_LOC, prop, d);
    }
  });

    ['assign', 'replace'].forEach(function (m) {
    var orig = PRISTINE_PROTO_METHODS[m];
    if (typeof orig !== 'function') return;
    def(self.Location.prototype, m, {
      value: function (v) {
        try {
          var abs = resolveUrl(String(v), currentRealUrl());
          var proxied = abs ? toProxy(abs.href) : String(v);
          return SN.oreflect.call(orig, this, proxied);
        } catch (e) { return SN.oreflect.call(orig, this, v); }
      },
      writable: true, configurable: true
    });
  });
    var tos = PRISTINE_PROTO_METHODS.toString;
  if (typeof tos === 'function') {
    def(self.Location.prototype, 'toString', {
      value: function () {
        try {
          var real = realFrom(tos.call(this));
          return real || tos.call(this);
        } catch (e) { try { return tos.call(this); } catch (e2) { return ''; } }
      },
      writable: true, configurable: true
    });
  }
}

function frameRealBase(w) {
  try {
    var raw = '';
    try { raw = String(w.location.href); } catch (e) {}
    if (!raw) { try { raw = String((w.document && w.document.URL) || ''); } catch (e) {} }
    var real = realFrom(raw) || raw;
    if (real && !/^(about|blob|data|javascript):/i.test(real)) return real;
  } catch (e) {}
  return currentRealUrl();
}

function hookHistoryFor(w) {
  var proto = w && w.History && w.History.prototype;
  if (!proto || proto.__hzpHist) return;
  def(proto, '__hzpHist', { value: true, writable: false, configurable: true, enumerable: false });
  ['pushState', 'replaceState'].forEach(function (m) {
    var orig = proto[m];
    if (typeof orig !== 'function') return;
    def(proto, m, {
      value: function (state, title, url) {
        try {
          if (url != null) {
            var rawUrl = String(url);
            var baseUrl = frameRealBase(w);
            var abs = resolveUrl(rawUrl, baseUrl);
            var realOrigin = (function () {
              try { return new SN.URL(baseUrl || REAL_BASE || currentRealUrl()).origin; } catch (e) { return PROXY_ORIGIN; }
            })();
            if (abs && abs.origin !== realOrigin) return undefined;
            if (abs) url = toProxy(abs.href);
          }
          var args = ([state, title, url]).filter(function (x) { return x !== undefined; });
          var ret = SN.oreflect.apply(orig, this, args);
          try { reportUrlSoon(); } catch (e) {}
          return ret;
        } catch (e) { try { return SN.oreflect.apply(orig, this, [state, title, url]); } catch (e2) { return undefined; } }
      },
      writable: true, configurable: true
    });
  });
}

function hookHistory() { hookHistoryFor(self); }

function hookLocationFor(w) {
  var proto = w && w.Location && w.Location.prototype;
  if (!proto || proto.__hzpLocP) return;
  def(proto, '__hzpLocP', { value: true, writable: false, configurable: true, enumerable: false });
  ['assign', 'replace'].forEach(function (m) {
    var orig = proto[m];
    if (typeof orig !== 'function') return;
    def(proto, m, {
      value: function (v) {
        try {
          var abs = resolveUrl(String(v), frameRealBase(w));
          var proxied = abs ? toProxy(abs.href) : String(v);
          return SN.oreflect.call(orig, this, proxied);
        } catch (e) { try { return SN.oreflect.call(orig, this, v); } catch (e2) { return undefined; } }
      },
      writable: true, configurable: true
    });
  });
}

var frameWatched = new SN.WeakSet();

function frameNeedsInstall(w, el) {
  try {
    if (!w || w === self) return false;
    if (el && el.getAttribute) {
      var src = String(el.getAttribute('src') || '').trim();
      if (src && src.toLowerCase() !== 'about:blank') return true;
      if (el.getAttribute('srcdoc')) return true;
    }
    try {
      var u = String((w.document && w.document.URL) || '');
      if (u && u !== 'about:blank') return true;
      if (u === 'about:blank') return true;
    } catch (e) { return true; }
    return false;
  } catch (e) { return true; }
}

function frameSameRealOrigin(w) {
  try {
    var a, b;
    try { a = new SN.URL(frameRealBase(w)); b = new SN.URL(currentRealUrl()); } catch (e) { return false; }
    return a.origin === b.origin;
  } catch (e) { return false; }
}

function installBlankFramePatch(w) {
  try {
    if (!w || w === self) return;
    var d = null;
    try { d = w.document; } catch (e) { return; }
    if (!d) return;
    try { if (d.__hzpBlankPatch) return; d.__hzpBlankPatch = 1; } catch (e) {}
    function mapUrl(v) {
      try {
        var p = null;
        try { p = w.parent && w.parent.HZP; } catch (e0) { p = null; }
        if (p && typeof p.proxy === 'function') return p.proxy(String(v == null ? '' : v));
      } catch (e1) {}
      return v;
    }
    function patchProto(name, props) {
      try {
        var ctor = w[name];
        if (!ctor || !ctor.prototype) return;
        for (var i = 0; i < props.length; i++) {
          var prop = props[i];
          var desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
          if (!desc || !desc.set) continue;
          (function (proto, property, getter, setter, enumerable) {
            try {
              Object.defineProperty(proto, property, {
                get: getter,
                set: function (v) { return setter.call(this, mapUrl(v)); },
                configurable: true,
                enumerable: enumerable
              });
            } catch (e) {}
          })(ctor.prototype, prop, desc.get, desc.set, desc.enumerable !== false);
        }
      } catch (e2) {}
    }
    patchProto('HTMLScriptElement', ['src']);
    patchProto('HTMLImageElement', ['src']);
    patchProto('HTMLIFrameElement', ['src']);
    patchProto('HTMLEmbedElement', ['src']);
    patchProto('HTMLSourceElement', ['src']);
    patchProto('HTMLVideoElement', ['poster']);
    patchProto('HTMLLinkElement', ['href']);
    patchProto('HTMLFormElement', ['action']);
    try {
      var EP = w.Element && w.Element.prototype;
      if (EP && !EP.__hzpBlankSetAttr) {
        var natSet = EP.setAttribute;
        Object.defineProperty(EP, '__hzpBlankSetAttr', { value: true, writable: false, configurable: true });
        Object.defineProperty(EP, 'setAttribute', {
          value: function (name, value) {
            var n = String(name == null ? '' : name).toLowerCase();
            if (n === 'src' || n === 'href' || n === 'action' || n === 'formaction' || n === 'poster' || n === 'data') value = mapUrl(value);
            return natSet.call(this, name, value);
          },
          writable: true,
          configurable: true
        });
      }
    } catch (e3) {}
    try {
      var XP = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
      if (XP && !XP.__hzpBlankOpen) {
        var natOpen = XP.open;
        Object.defineProperty(XP, '__hzpBlankOpen', { value: true, writable: false, configurable: true });
        Object.defineProperty(XP, 'open', {
          value: function (method, url) {
            var args = Array.prototype.slice.call(arguments);
            if (args.length > 1) args[1] = mapUrl(args[1]);
            return natOpen.apply(this, args);
          },
          writable: true,
          configurable: true
        });
      }
    } catch (e5) {}
    try {
      if (w.fetch && !w.fetch.__hzpBlankFetch) {
        var natFetch = w.fetch;
        var wrappedFetch = function (input, init) {
          try {
            if (typeof input === 'string') input = mapUrl(input);
            else if (input && typeof input.url === 'string') {
              var mapped = mapUrl(input.url);
              if (mapped !== input.url) {
                try { input = new w.Request(mapped, input); } catch (e) { input = mapped; }
              }
            } else if (input && typeof input.href === 'string') input = mapUrl(input.href);
          } catch (e) {}
          return natFetch.call(w, input, init);
        };
        try { Object.defineProperty(wrappedFetch, '__hzpBlankFetch', { value: true }); } catch (e) {}
        w.fetch = wrappedFetch;
      }
    } catch (e6) {}
    try {
      if (w.navigator && typeof w.navigator.sendBeacon === 'function' && !w.navigator.sendBeacon.__hzpBlankBeacon) {
        var natBeacon = w.navigator.sendBeacon;
        var wrappedBeacon = function (url, data) {
          return natBeacon.call(w.navigator, mapUrl(url), data);
        };
        try { Object.defineProperty(wrappedBeacon, '__hzpBlankBeacon', { value: true }); } catch (e) {}
        w.navigator.sendBeacon = wrappedBeacon;
      }
    } catch (e7) {}
  } catch (e4) {}
}

function installFrameWindow(w, el) {
  try {
    if (!w || w === self) return;
    if (w.HZP) return;
    if (!frameNeedsInstall(w, el)) return;
    if (!frameSameRealOrigin(w)) return;
    installBlankFramePatch(w);
    hookHistoryFor(w);
    hookLocationFor(w);
  } catch (e) {}
}

function attachFrameWatch(f) {
  try {
    var w = null;
    try { w = f.contentWindow; } catch (e) {}
    installFrameWindow(w, f);
    if (w && frameSameRealOrigin(w)) { try { hookHistoryFor(w); } catch (e) {} }
    if (frameWatched.has(f)) return;
    frameWatched.add(f);
    f.addEventListener('load', function () {
      try {
        var lw = f.contentWindow;
        installFrameWindow(lw, f);
        if (lw && frameSameRealOrigin(lw)) { try { hookHistoryFor(lw); } catch (e) {} }
      } catch (e) {}
    });
  } catch (e) {}
}

function hookFrameAppend() {
  try {
    var NP = self.Node && self.Node.prototype;
    if (!NP) return;
    ['appendChild', 'insertBefore'].forEach(function (m) {
      var orig = NP[m];
      if (typeof orig !== 'function' || orig.__hzpFrameAppend) return;
      var wrapper = function (node) {
        var ret = SN.oreflect.apply(orig, this, arguments);
        try {
          if (node && node.nodeType === 1) {
            var tag = String(node.tagName || '').toLowerCase();
            if (tag === 'iframe' || tag === 'frame') attachFrameWatch(node);
            else if (node.querySelectorAll) {
              var inner = node.querySelectorAll('iframe, frame');
              for (var i = 0; i < inner.length; i++) attachFrameWatch(inner[i]);
            }
          }
        } catch (e) {}
        return ret;
      };
      def(wrapper, '__hzpFrameAppend', { value: true, writable: false, configurable: true, enumerable: false });
      def(NP, m, { value: wrapper, writable: true, configurable: true, enumerable: false });
    });
  } catch (e) {}
}

function hookFrameWindowAccess() {
  try {
    var DP = self.Document && self.Document.prototype;
    if (DP) {
      var dv = SN.oget(DP, 'defaultView');
      if (dv && dv.get && !DP.__hzpDV) {
        def(DP, '__hzpDV', { value: true, writable: false, configurable: true, enumerable: false });
        def(DP, 'defaultView', {
          get: function () {
            var w = dv.get.call(this);
            try { if (w !== self) installFrameWindow(w, null); } catch (e) {}
            return w;
          },
          configurable: true, enumerable: dv.enumerable !== false
        });
      }
    }
  } catch (e) {}
}

function scanFrames() {
  try {
    var c = document.querySelectorAll('iframe, frame');
    for (var i = 0; i < c.length; i++) attachFrameWatch(c[i]);
  } catch (e) {}
  try {
    var fw = self.frames;
    for (var j = 0; j < fw.length; j++) installFrameWindow(fw[j], null);
  } catch (e) {}
}

function hookFrames() {
  try { hookFrameWindowAccess(); } catch (e) {}
  try { hookFrameAppend(); } catch (e) {}
  try { scanFrames(); } catch (e) {}
  try {
    var obs = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var added = muts[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (!n || n.nodeType !== 1) continue;
          try {
            var tag = String(n.tagName || '').toLowerCase();
            if (tag === 'iframe' || tag === 'frame') attachFrameWatch(n);
            else if (n.querySelectorAll) {
              var inner = n.querySelectorAll('iframe, frame');
              for (var k = 0; k < inner.length; k++) attachFrameWatch(inner[k]);
            }
          } catch (e) {}
        }
      }
    });
    if (document.documentElement) obs.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
}

var HIDDEN_SCRIPT_SRC = HIDDEN + 'script-source-src';

function hookElementAttrs() {
  if (!self.Element) return;
  var E = self.Element.prototype;
    var NAT_GET = E.getAttribute, NAT_SET = E.setAttribute, NAT_HAS = E.hasAttribute,
      NAT_REMOVE = E.removeAttribute, NAT_NAMES = E.getAttributeNames, NAT_SETNS = E.setAttributeNS;
  SN.rawGetAttr = function (el, name) { try { return SN.oreflect.call(NAT_GET, el, [String(name)]); } catch (e) { return null; } };
  SN.rawSetAttr = function (el, name, v) { try { SN.oreflect.call(NAT_SET, el, [String(name), String(v)]); return true; } catch (e) { return false; } };

  makeProxy('Element.prototype.setAttribute', function (ctx) {
    try {
      var name = ctx.args[0], value = ctx.args[1];
      if (name == null) return;
      name = String(name);
      if (name.indexOf(HIDDEN) === 0) return;
      if (ctx.that && ctx.that.tagName && value != null) {
        var out = pickProxied(value, ctx.that.tagName, name, pickTypeValue(ctx.that));
        if (out !== value) {
          try { SN.oreflect.call(NAT_SET, ctx.that, [HIDDEN + name, String(value)]); } catch (e) {}
          if (out === null) {
            try { SN.oreflect.call(NAT_REMOVE, ctx.that, [name]); } catch (e) {}
            ctx.earlyReturn = undefined;
            return;
          }
          ctx.args[1] = String(out);
        }
      }
    } catch (e) {}
  });

  makeProxy('Element.prototype.getAttribute', function (ctx) {
    try {
      var name = ctx.args[0];
      if (name == null) return;
      if (String(name).indexOf(HIDDEN) === 0) { ctx.earlyReturn = ''; return; }
      var shadow = SN.oreflect.call(NAT_GET, ctx.that, [HIDDEN + String(name)]);
      if (shadow != null) { ctx.earlyReturn = shadow; return; }
      var raw = SN.oreflect.call(NAT_GET, ctx.that, [String(name)]);
      if (raw) {
        var tag = ctx.that.tagName;
        var rule = findRule(String(name), tag);
        if (rule && (rule.t === 'url' || rule.t === 'srcset')) {
          var real = rule.t === 'srcset' ? srcsetUnrewrite(raw) : (realFrom(raw) || raw);
          if (real !== raw) ctx.earlyReturn = real;
        }
      }
    } catch (e) {}
  });

  makeProxy('Element.prototype.getAttributeNames', function (ctx) {
    try {
      var names = SN.oreflect.call(NAT_NAMES, ctx.that, []);
      var out = [];
      for (var i = 0; i < names.length; i++) {
        if (String(names[i]).indexOf(HIDDEN) === 0) continue;
        out.push(names[i]);
      }
      ctx.earlyReturn = out;
    } catch (e) {}
  });

  makeTrap('Element.prototype.attributes', {
    get: function (c) {
      var map = c.get();
      if (!map) return map;
      function visibleNames() {
        var out = [];
        try {
          var len = map.length >>> 0;
          for (var i = 0; i < len; i++) {
            var a = map.item(i);
            var n = a && a.name;
            if (n != null && String(n).indexOf(HIDDEN) !== 0) out.push(String(n));
          }
        } catch (e) {}
        return out;
      }
      var iterSym = typeof Symbol !== 'undefined' ? Symbol.iterator : null;
      return new SN.Proxy(map, {
        get: function (target, prop) {
          var value = SN.oreflect.get(target, prop);
          if (prop === 'length') return visibleNames().length;
          if (iterSym && prop === iterSym) {
            return function () {
              var names = visibleNames();
              var i = 0;
              var iter = {};
              iter.next = function () {
                return i < names.length
                  ? { value: target.getNamedItem(names[i++]), done: false }
                  : { value: undefined, done: true };
              };
              iter[iterSym] = function () { return iter; };
              return iter;
            };
          }
          if (prop === 'item') {
            return function (idx) {
              var names = visibleNames();
              idx = Number(idx) >>> 0;
              return idx < names.length ? target.getNamedItem(names[idx]) : null;
            };
          }
          if (prop === 'getNamedItem') {
            return function (name) {
              return String(name).indexOf(HIDDEN) === 0 ? null : value.call(target, name);
            };
          }
          if (typeof value === 'function') return value.bind(target);
          if (typeof prop === 'string' && prop !== '' && String(Number(prop)) === prop) {
            var names = visibleNames();
            var idx = Number(prop) >>> 0;
            return idx < names.length ? target.getNamedItem(names[idx]) : undefined;
          }
          if (typeof prop === 'string' && prop.indexOf(HIDDEN) === 0) return undefined;
          return value;
        },
        has: function (target, prop) {
          if (typeof prop === 'string' && prop.indexOf(HIDDEN) === 0) return false;
          return SN.oreflect.has(target, prop);
        },
        ownKeys: function (target) {
          var keys = [];
          var names = visibleNames();
          for (var i = 0; i < names.length; i++) keys.push(String(i));
          return keys;
        },
        getOwnPropertyDescriptor: function (target, prop) {
          try {
            if (typeof prop === 'string' && prop !== '' && String(Number(prop)) === prop) {
              var d = SN.oget(target, prop);
              if (d && d.value && d.value.name && String(d.value.name).indexOf(HIDDEN) === 0) return undefined;
              return d;
            }
            return SN.oget(target, prop);
          } catch (e) { return undefined; }
        }
      });
    }
  });

  makeProxy('Element.prototype.hasAttribute', function (ctx) {
    try {
      if (String(ctx.args[0]).indexOf(HIDDEN) === 0) { ctx.earlyReturn = false; return; }
      var shadow = SN.oreflect.call(NAT_HAS, ctx.that, [HIDDEN + String(ctx.args[0])]);
      if (shadow) ctx.earlyReturn = false;
    } catch (e) {}
  });

  makeProxy('Element.prototype.removeAttribute', function (ctx) {
    try {
      var name = String(ctx.args[0]);
      if (name.indexOf(HIDDEN) === 0) return;
      if (SN.oreflect.call(NAT_HAS, ctx.that, [HIDDEN + name])) {
        SN.oreflect.call(NAT_REMOVE, ctx.that, [HIDDEN + name]);
      }
    } catch (e) {}
  });

  makeProxy('Element.prototype.toggleAttribute', function (ctx) {
    try {
      var name = String(ctx.args[0]);
      if (name.indexOf(HIDDEN) === 0) { ctx.earlyReturn = false; return; }
      if (ctx.args.length < 2 || !ctx.args[1]) {
        if (SN.oreflect.call(NAT_HAS, ctx.that, [HIDDEN + name])) {
          SN.oreflect.call(NAT_REMOVE, ctx.that, [HIDDEN + name]);
        }
      }
    } catch (e) {}
  });

  makeProxy('Element.prototype.setAttributeNS', function (ctx) {
    try {
      var name = String(ctx.args[1] || '');
      var value = ctx.args[2];
      if (ctx.that && ctx.that.tagName && value != null) {
        var out = pickProxied(value, ctx.that.tagName, name, pickTypeValue(ctx.that));
        if (out !== value) {
          try { SN.oreflect.call(NAT_SET, ctx.that, [HIDDEN + name, String(value)]); } catch (e) {}
          ctx.args[2] = String(out == null ? '' : out);
        }
      }
    } catch (e) {}
  });

    try {
    var NN = self.NamedNodeMap && self.NamedNodeMap.prototype;
    if (NN) {
      ['getNamedItem', 'item'].forEach(function (m) {
        var orig = NN[m];
        if (typeof orig !== 'function') return;
        def(NN, m, {
          value: function () {
            var v = SN.oreflect.apply(orig, this, arguments);
            try {
              if (v && v.name && String(v.name).indexOf(HIDDEN) === 0) return null;
            } catch (e) {}
            return v;
          },
          writable: true, configurable: true
        });
      });
    }
  } catch (e) {}

    try {
    var A = self.Attr;
    if (A) {
      ['value', 'nodeValue'].forEach(function (prop) {
        makeTrap('Attr.prototype.' + prop, {
          get: function (c) {
            try {
              var owner = c.self && c.self.ownerElement;
              if (owner && c.self.name) {
                var shadow = SN.oreflect.call(NAT_GET, owner, [HIDDEN + String(c.self.name)]);
                if (shadow != null) return shadow;
                return SN.oreflect.call(NAT_GET, owner, [String(c.self.name)]);
              }
            } catch (e) {}
            return c.get();
          },
          set: function (c, v) {
            try {
              var owner = c.self && c.self.ownerElement;
              if (owner && c.self.name) {
                return SN.oreflect.call(NAT_SET, owner, [String(c.self.name), v]);
              }
            } catch (e) {}
            return c.set(v);
          }
        });
      });
    }
  } catch (e) {}
}

var ATTR_OBJECT = {
  src:         ['HTMLImageElement', 'HTMLMediaElement', 'HTMLIFrameElement', 'HTMLFrameElement', 'HTMLEmbedElement', 'HTMLScriptElement', 'HTMLSourceElement', 'HTMLTrackElement', 'HTMLInputElement'],
  href:        ['HTMLAnchorElement', 'HTMLLinkElement'],
  data:        ['HTMLObjectElement'],
  action:      ['HTMLFormElement'],
  formaction:  ['HTMLButtonElement', 'HTMLInputElement'],
  srcdoc:      ['HTMLIFrameElement'],
  poster:      ['HTMLVideoElement'],
  imagesrcset: ['HTMLLinkElement'],
  srcset:      ['HTMLImageElement', 'HTMLSourceElement'],
  csp:         ['HTMLIFrameElement'],
  credentialless: ['HTMLIFrameElement'],
  nonce:       ['HTMLElement'],
  integrity:   ['HTMLScriptElement', 'HTMLLinkElement']
};
var STRIP_VALUE_ATTRS = { nonce: 1, integrity: 1, csp: 1, credentialless: 1 };

var HTML_URL_ATTR_RE = /(\\s(?:xlink:href|src|href|poster|action|formaction|data|imagesrcset|srcset)\\s*=\\s*)(?:"([^"]*)"|'([^']*)')/gi;
var HTML_STYLE_ATTR_RE = /(\\sstyle\\s*=\\s*)(?:"([^"]*)"|'([^']*)')/gi;
function rewriteTagString(tag) {
  var tagName = tagNameOf(tag);
  var typeMatch = /\\btype\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))/i.exec(tag);
  var typeValue = typeMatch ? String(typeMatch[1] || typeMatch[2] || typeMatch[3] || '').toLowerCase() : '';
  var pathScript = tagName === 'script';
  var pathFrame = tagName === 'iframe' || tagName === 'frame';
  var out = tag.replace(HTML_URL_ATTR_RE, function (m, pre, dq, sq) {
    var v = dq != null ? dq : sq;
    if (!v) return m;
    var t = v.replace(/\\s+/g, '');
    if (!t || t.charAt(0) === '#' || /^(javascript|data|blob|about|mailto|tel|sms):/i.test(t)) return m;
    var name = pre.replace(/[\\s=]/g, '');
    var proxied;
    try {
      if (name.indexOf('srcset') !== -1) proxied = srcsetValue(v);
      else if (pathScript && name === 'src') proxied = toProxyScript(v);
      else if (pathFrame && name === 'src') proxied = toProxyForm(v);
      else if (realFrom(v)) proxied = v;
      else proxied = toProxy(v);
    } catch (e) { return m; }
    if (proxied == null || proxied === v) return m;
    var q = dq != null ? '"' : "'";
    return pre + q + proxied + q + ' ' + HIDDEN + name + '=' + q + v + q;
  });
  if (out.indexOf('url(') !== -1) {
    out = out.replace(HTML_STYLE_ATTR_RE, function (m, pre, dq, sq) {
      var v = dq != null ? dq : sq;
      if (!v || v.indexOf('url(') === -1) return m;
      var rewritten = rewriteCssStr(v);
      if (rewritten === v) return m;
      var q = dq != null ? '"' : "'";
      return pre + q + rewritten + q + ' ' + HIDDEN + 'style=' + q + v + q;
    });
  }
  return out;
}
function tagNameOf(tag) {
  var name = '';
  var i = 1;
  if (tag.charAt(i) === '/') i++;
  while (i < tag.length) {
    var c = tag.charAt(i);
    if (!/[a-zA-Z0-9:-]/.test(c)) break;
    name += c;
    i++;
  }
  return name.toLowerCase();
}
function findTagEnd(s, start) {
  var q = '';
  for (var i = start; i < s.length; i++) {
    var c = s.charAt(i);
    if (q) {
      if (c === q) q = '';
    } else if (c === '"' || c === "'") {
      q = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}
function rewriteHtmlString(html) {
  try {
    var s = String(html == null ? '' : html);
    if (!s || s.indexOf('<') === -1) return s;
    if (s.indexOf('src=') === -1 && s.indexOf('href=') === -1 && s.indexOf('srcset') === -1 && s.indexOf('url(') === -1) return s;
    var out = '';
    var low = s.toLowerCase();
    var i = 0;
    while (i < s.length) {
      var lt = s.indexOf('<', i);
      if (lt < 0) { out += s.slice(i); break; }
      out += s.slice(i, lt);
      if (s.substr(lt, 4) === '<!--') {
        var ce = s.indexOf('-->', lt + 4);
        if (ce < 0) { out += s.slice(lt); break; }
        out += s.slice(lt, ce + 3);
        i = ce + 3;
        continue;
      }
      var te = findTagEnd(s, lt + 1);
      if (te < 0) { out += s.slice(lt); break; }
      var tag = s.slice(lt, te + 1);
      var name = tagNameOf(tag);
      var closing = tag.charAt(1) === '/';
      out += rewriteTagString(tag);
      i = te + 1;
      if (!closing && (name === 'script' || name === 'style' || name === 'textarea' || name === 'title')) {
        var close = '</' + name;
        var end = low.indexOf(close, i);
        if (end < 0) { out += s.slice(i); break; }
        var inner = s.slice(i, end);
        if (name === 'script') inner = hzRewriteScriptTagContent(tag, inner);
        out += inner;
        var cte = findTagEnd(s, end + 1);
        if (cte < 0) { out += s.slice(end); break; }
        out += s.slice(end, cte + 1);
        i = cte + 1;
      }
    }
    return out;
  } catch (e) { return html; }
}
function hzClientInjectHtml(html) {
  try {
    var s = String(html == null ? '' : html);
    if (!s || !HZP_CLIENT_URL) return s;
    if (s.indexOf('__hzp/client.js') !== -1 || s.indexOf('__HZP_CLIENT_CONFIG') !== -1) return s;
    var cfg = {
      base: REAL_BASE,
      origin: REAL_ORIGIN,
      proxy: PROXY_ORIGIN,
      engine: HZP_ENGINE_HOST,
      force: HZP_FORCE_REMOTE,
      ver: HZP_VER,
      url: HZP_CLIENT_URL
    };
    var cfgJson = JSON.stringify(cfg);
    var tag = '<scr' + 'ipt>self.__HZP_CLIENT_CONFIG=' + cfgJson + ';</scr' + 'ipt>' +
      '<scr' + 'ipt src="' + String(HZP_CLIENT_URL).replace(/"/g, '&quot;') + '"></scr' + 'ipt>';
    var head = /<head\b[^>]*>/i.exec(s);
    if (head) return s.slice(0, head.index + head[0].length) + tag + s.slice(head.index + head[0].length);
    var htmlTag = /<html\b[^>]*>/i.exec(s);
    if (htmlTag) return s.slice(0, htmlTag.index + htmlTag[0].length) + tag + s.slice(htmlTag.index + htmlTag[0].length);
    return tag + s;
  } catch (e) { return html; }
}
function hzRewriteSrcdocHtml(html) {
  return hzClientInjectHtml(rewriteHtmlString(html));
}
function hzPatchPopupWrite(win) {
  try {
    var D = win && win.Document;
    var proto = D && D.prototype;
    if (!proto || proto.__hzpWritePatch) return;
    var origWrite = proto.write;
    var origWriteln = proto.writeln;
    var injected = false;
    function rw(v) {
      var s = rewriteHtmlString(v);
      if (!injected) { s = hzClientInjectHtml(s); injected = true; }
      return s;
    }
    if (typeof origWrite === 'function') {
      def(proto, 'write', {
        value: function () {
          try { for (var i = 0; i < arguments.length; i++) arguments[i] = rw(arguments[i]); } catch (e) {}
          return origWrite.apply(this, arguments);
        },
        writable: true,
        configurable: true
      });
    }
    if (typeof origWriteln === 'function') {
      def(proto, 'writeln', {
        value: function () {
          try { for (var i = 0; i < arguments.length; i++) arguments[i] = rw(arguments[i]); } catch (e) {}
          return origWriteln.apply(this, arguments);
        },
        writable: true,
        configurable: true
      });
    }
    def(proto, '__hzpWritePatch', { value: true, writable: false, configurable: true, enumerable: false });
  } catch (e) {}
}
function hookHtmlStrings() {
  function hzpIsAuto() {
    return false;
  }
  var HZP_TAMPER_EVENTS = [];
  function hzpTamper(ev) {
    try {
      var now = Date.now();
      HZP_TAMPER_EVENTS.push(now);
      while (HZP_TAMPER_EVENTS.length && now - HZP_TAMPER_EVENTS[0] > 6000) HZP_TAMPER_EVENTS.shift();
      if (!hzpIsAuto()) return;
      hzpShieldShow();
      if (ev === 'write' || ev === 'open') {
        setTimeout(function () { try { hzpShieldShow(); } catch (e) {} }, 250);
        setTimeout(function () { try { hzpShieldShow(); } catch (e) {} }, 750);
      }
    } catch (e) {}
  }
  function hzpShieldShow() {
    try {
      if (window.__hzpShield) return;
      window.__hzpShield = true;
      var ex = document.getElementById('hzp-inspect-guard');
      if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
      var d = document.createElement('div');
      d.id = 'hzp-inspect-guard';
      d.style.cssText = 'position:fixed;inset:0;background:#000;z-index:2147483647;';
      (document.documentElement || document.body || document.documentElement).appendChild(d);
      setTimeout(function () {
        try {
          var el = document.getElementById('hzp-inspect-guard');
          if (el && el.parentNode) el.parentNode.removeChild(el);
          window.__hzpShield = false;
        } catch (e) {}
      }, 2500);
    } catch (e) {}
  }
  try {
    if (self.Element) {
      var ip = getPd(self.Element.prototype, 'innerHTML');
      if (ip && ip.set) {
        def(self.Element.prototype, 'innerHTML', {
          get: ip.get ? function () { try { return ip.get.call(this); } catch (e) { return ''; } } : undefined,
          set: function (v) {
            try { if (this === self.document.documentElement || this === self.document.body || this === self.document.head) hzpTamper('innerHTML'); } catch (e) {}
            try {
              if (this && this.nodeType === 1 && String(this.tagName).toLowerCase() === 'script') return ip.set.call(this, hzRewriteScriptText(this, v));
            } catch (e) {}
            return ip.set.call(this, rewriteHtmlString(v));
          },
          configurable: true,
          enumerable: ip.enumerable !== false
        });
        var op = getPd(self.Element.prototype, 'outerHTML');
        if (op && op.set) {
          def(self.Element.prototype, 'outerHTML', {
            get: op.get ? function () { try { return op.get.call(this); } catch (e) { return ''; } } : undefined,
            set: function (v) {
              try { if (this === self.document.documentElement || this === self.document.body) hzpTamper('outerHTML'); } catch (e) {}
              return op.set.call(this, rewriteHtmlString(v));
            },
            configurable: true,
            enumerable: op.enumerable !== false
          });
        }
      }
    }
  } catch (e) {}
  try {
    if (self.ShadowRoot) {
      var sp = getPd(self.ShadowRoot.prototype, 'innerHTML');
      if (sp && sp.set) {
        def(self.ShadowRoot.prototype, 'innerHTML', {
          get: sp.get ? function () { try { return sp.get.call(this); } catch (e) { return ''; } } : undefined,
          set: function (v) { return sp.set.call(this, rewriteHtmlString(v)); },
          configurable: true,
          enumerable: sp.enumerable !== false
        });
      }
    }
  } catch (e) {}
  try {
    if (self.Node && self.Node.prototype) {
      var hzTc = getPd(self.Node.prototype, 'textContent');
      if (hzTc && hzTc.set) {
        def(self.Node.prototype, 'textContent', {
          get: hzTc.get,
          set: function (v) {
            try {
              if (this && this.nodeType === 1 && String(this.tagName).toLowerCase() === 'script') v = hzRewriteScriptText(this, v);
            } catch (e) {}
            return hzTc.set.call(this, v);
          },
          configurable: true,
          enumerable: hzTc.enumerable !== false
        });
      }
    }
  } catch (e) {}
  try {
    if (self.HTMLScriptElement && self.HTMLScriptElement.prototype) {
      var hzSt = getPd(self.HTMLScriptElement.prototype, 'text');
      if (hzSt && hzSt.set) {
        def(self.HTMLScriptElement.prototype, 'text', {
          get: hzSt.get,
          set: function (v) { return hzSt.set.call(this, hzRewriteScriptText(this, v)); },
          configurable: true,
          enumerable: hzSt.enumerable !== false
        });
      }
      var hzStc = getPd(self.HTMLScriptElement.prototype, 'textContent');
      if (hzStc && hzStc.set) {
        def(self.HTMLScriptElement.prototype, 'textContent', {
          get: hzStc.get,
          set: function (v) { return hzStc.set.call(this, hzRewriteScriptText(this, v)); },
          configurable: true,
          enumerable: hzStc.enumerable !== false
        });
      }
      var hzSit = getPd(self.HTMLScriptElement.prototype, 'innerText');
      if (hzSit && hzSit.set) {
        def(self.HTMLScriptElement.prototype, 'innerText', {
          get: hzSit.get,
          set: function (v) { return hzSit.set.call(this, hzRewriteScriptText(this, v)); },
          configurable: true,
          enumerable: hzSit.enumerable !== false
        });
      }
    }
  } catch (e) {}
  try {
    if (self.CharacterData && self.CharacterData.prototype) {
      var hzCd = getPd(self.CharacterData.prototype, 'data');
      if (hzCd && hzCd.set) {
        def(self.CharacterData.prototype, 'data', {
          get: hzCd.get,
          set: function (v) {
            try {
              var hzP = this.parentNode;
              if (hzP && hzP.nodeType === 1 && String(hzP.tagName).toLowerCase() === 'script') v = hzRewriteScriptText(hzP, v);
            } catch (e) {}
            return hzCd.set.call(this, v);
          },
          configurable: true,
          enumerable: hzCd.enumerable !== false
        });
      }
    }
  } catch (e) {}
  try {
    makeProxy('Element.prototype.insertAdjacentHTML', function (ctx) {
      try { if (ctx.args.length > 1) ctx.args[1] = rewriteHtmlString(ctx.args[1]); } catch (e) {}
    });
  } catch (e) {}
  try {
    makeProxy('Range.prototype.createContextualFragment', function (ctx) {
      try { if (ctx.args.length > 0) ctx.args[0] = rewriteHtmlString(ctx.args[0]); } catch (e) {}
    });
  } catch (e) {}
  try {
    if (self.DOMParser) {
      makeProxy('DOMParser.prototype.parseFromString', function (ctx) {
        try {
          if (ctx.args.length > 1 && /html/i.test(String(ctx.args[1]))) ctx.args[0] = rewriteHtmlString(ctx.args[0]);
        } catch (e) {}
      });
    }
  } catch (e) {}
  try {
    makeProxy('Audio', function (ctx) {
      try {
        if (ctx.args.length > 0 && ctx.args[0]) {
          var s = String(ctx.args[0]);
          if (!realFrom(s)) ctx.args[0] = toProxy(s);
        }
      } catch (e) {}
    });
  } catch (e) {}
  var __hzpDocGen = 0, __hzpDocGenSeen = Object.create(null);
  function hzDocGenReset() {
    __hzpDocGen++;
    __hzpDocGenSeen = Object.create(null);
  }
  function hzDocGenDedupe(html) {
    try {
      var s = String(html == null ? '' : html);
      if (!s || s.indexOf('<') === -1) return s;
      return s.replace(/<script\\b[^>]*>/gi, function (tag) {
        try {
          var key = '';
          var h = /hz-attr-src\\s*=\\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
          if (h) key = h[1] || h[2] || '';
          if (!key) {
            var m = /\\ssrc\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))/i.exec(tag);
            if (!m) return tag;
            key = String(m[1] || m[2] || m[3] || '');
            if (key) { try { key = realFrom(key) || key; } catch (e) {} }
          }
          if (!key || /^(?:data|blob|javascript|about):/i.test(key)) return tag;
          if (__hzpDocGenSeen[key] === __hzpDocGen) {
            try { window.__hzpDocDedupCount = (window.__hzpDocDedupCount || 0) + 1; } catch (e) {}
            return '<script type="text/x-hzp-deduped"';
          }
          __hzpDocGenSeen[key] = __hzpDocGen;
        } catch (e) {}
        return tag;
      });
    } catch (e) { return html; }
  }
  try {
    var docOp = self.document.open, docWr = self.document.write;
    self.document.open = function () {
      try { hzpTamper('open'); } catch (e) {}
      var out = docOp.apply(this, arguments);
      try { if (arguments.length < 3) hzDocGenReset(); } catch (e) {}
      try { window.__hzpShield = false; } catch (e) {}
      return out;
    };
    self.document.write = function () {
      try { hzpTamper('write'); } catch (e) {}
      try {
        for (var hzWi = 0; hzWi < arguments.length; hzWi++) arguments[hzWi] = hzDocGenDedupe(rewriteHtmlString(arguments[hzWi]));
      } catch (e) {}
      var out = docWr.apply(this, arguments);
      try { window.__hzpShield = false; } catch (e) {}
      return out;
    };
  } catch (e) {}
  try {
    if (self.Document && self.Document.prototype) {
      var DP = self.Document.prototype;
      var doDesc = Object.getOwnPropertyDescriptor(DP, 'open');
      var dwDesc = Object.getOwnPropertyDescriptor(DP, 'write');
      if (doDesc && doDesc.value) {
        Object.defineProperty(DP, 'open', {
          configurable: true,
          value: function () {
            try { hzpTamper('open'); } catch (e) {}
            var out = doDesc.value.apply(this, arguments);
            try { if (arguments.length < 3) hzDocGenReset(); } catch (e) {}
            try { window.__hzpShield = false; } catch (e) {}
            return out;
          }
        });
      }
      if (dwDesc && dwDesc.value) {
        Object.defineProperty(DP, 'write', {
          configurable: true,
          value: function () {
            try { hzpTamper('write'); } catch (e) {}
            try {
              for (var hzWi2 = 0; hzWi2 < arguments.length; hzWi2++) arguments[hzWi2] = hzDocGenDedupe(rewriteHtmlString(arguments[hzWi2]));
            } catch (e) {}
            var out = dwDesc.value.apply(this, arguments);
            try { window.__hzpShield = false; } catch (e) {}
            return out;
          }
        });
      }
    }
  } catch (e) {}
  try {
    var savedBody = null, savedRoot = self.document.documentElement;
    setInterval(function () {
      try {
        var b = self.document.body;
        if (!savedBody && b) savedBody = b;
        if ((b && b !== savedBody) || self.document.documentElement !== savedRoot) hzpTamper('root');
      } catch (e) {}
    }, 800);
  } catch (e) {}
}

var HZ_BLOB_WRAP = null;
var HZ_BLOB_REV = null;
var HZ_BLOB_DEC = null;
function hookUrlProperties() {
  Object.keys(ATTR_OBJECT).forEach(function (attr) {
    ATTR_OBJECT[attr].forEach(function (className) {
      var ctor = self[className];
      if (!ctor || !ctor.prototype) return;
      var proto = ctor.prototype;
      var desc = getPd(proto, attr);
      if (!desc || !desc.get) return;
      var isSrcset = attr === 'srcset' || attr === 'imagesrcset';
      if (STRIP_VALUE_ATTRS[attr]) {
        def(proto, attr, {
          get: function () { return ''; },
          set: function () { return true; },
          configurable: true,
          enumerable: desc.enumerable !== false
        });
        return;
      }
      var unproxyRaw = isSrcset ? srcsetUnrewrite : function (raw) {
        if (!raw) return raw;
        return realFrom(raw) || raw;
      };
      def(proto, attr, {
        get: function () {
          try { return unproxyRaw(desc.get.call(this)); } catch (e) { try { return desc.get.call(this); } catch (e2) { return ''; } }
        },
        set: function (v) {
          try {
            var s = String(v == null ? '' : v);
            var out;
            if (isSrcset) out = srcsetValue(s);
            else if (attr === 'srcdoc') out = hzRewriteSrcdocHtml(s);
            else if (HZ_BLOB_DEC && HZ_BLOB_DEC.has(s)) out = (HZ_BLOB_REV && HZ_BLOB_REV.get(s)) || s;
            else if (className === 'HTMLScriptElement' && attr === 'src') out = toProxyScript(s);
            else if ((className === 'HTMLIFrameElement' || className === 'HTMLFrameElement') && attr === 'src') out = toProxyForm(s);
            else if (className === 'HTMLFormElement' && attr === 'action') out = toProxyForm(s);
            else if ((className === 'HTMLButtonElement' || className === 'HTMLInputElement') && attr === 'formaction') out = toProxyForm(s);
            else out = (realFrom(s) ? s : toProxy(s));
            return desc.set.call(this, out == null ? '' : out);
          } catch (e) { try { return desc.set.call(this, v); } catch (e2) {} }
        },
        configurable: true,
        enumerable: desc.enumerable !== false
      });
    });
  });

  try {
    ['HTMLAnchorElement', 'HTMLAreaElement'].forEach(function (cls) {
      var proto = self[cls] && self[cls].prototype;
      if (!proto) return;
      var hrefDesc = getPd(proto, 'href');
      if (!hrefDesc || !hrefDesc.get) return;
      ['protocol', 'hash', 'host', 'hostname', 'origin', 'pathname', 'port', 'search'].forEach(function (p) {
        def(proto, p, {
          get: function () {
            try {
              var raw = hrefDesc.get.call(this);
              var real = realFrom(raw) || raw;
              var u = new SN.URL(real);
              return u[p];
            } catch (e) { try { return ''; } catch (e2) { return ''; } }
          }
        });
      });
      try {
        var ts = proto.toString;
        if (typeof ts === 'function') {
          def(proto, 'toString', {
            value: function () {
              try {
                var raw = ts.call(this);
                return realFrom(raw) || raw;
              } catch (e) { try { return ts.call(this); } catch (e2) { return ''; } }
            },
            writable: true, configurable: true
          });
        }
      } catch (e) {}
    });
  } catch (e) {}

  try {
    if (self.HTMLImageElement) {
      makeTrap('HTMLImageElement.prototype.currentSrc', {
        get: function (c) {
          try {
            var raw = c.get();
            return raw ? (realFrom(raw) || raw) : raw;
          } catch (e) { return c.get(); }
        }
      });
    }
  } catch (e) {}

  try {
    if (self.SVGAnimatedString) {
      multiTrap(['SVGAnimatedString.prototype.baseVal', 'SVGAnimatedString.prototype.animVal'], {
        get: function (c) {
          try {
            var raw = c.get();
            return raw ? (realFrom(raw) || raw) : raw;
          } catch (e) { return c.get(); }
        }
      });
    }
  } catch (e) {}

  try {
    makeTrap('Node.prototype.baseURI', {
      get: function (c) { try { return REAL_BASE || currentRealUrl(); } catch (e) { return currentRealUrl(); } }
    });
  } catch (e) {}
}

function hookDocument() {
  if (!self.Document) return;
  try {
    makeTrap('Document.prototype.domain', {
      get: function (c) { try { var u = realUrlObj(); return u ? u.hostname : ''; } catch (e) { return ''; } },
      set: function (c, v) { return false; }
    });
    makeTrap('Document.prototype.documentURI', { get: function (c) { return currentRealUrl(); } });
    makeTrap('Document.prototype.URL', { get: function (c) { return currentRealUrl(); } });
    makeTrap('Document.prototype.referrer', {
      get: function (c) {
        try {
          var raw = c.get();
          return raw ? (realFrom(raw) || raw) : raw;
        } catch (e) { return ''; }
      }
    });
    multiProxy(['Document.prototype.querySelector', 'Document.prototype.querySelectorAll'], function (ctx) {
      try {
        ctx.args[0] = String(ctx.args[0]).replace(/((?:^|\\s)\\b\\w+\\[(?:src|href|data-href))[\\^]?(=['"]?(?:https?[:])?\\/\\/)/, '$1*$2');
      } catch (e) {}
    });
  } catch (e) {}
  try {
    if (self.PerformanceEntry) {
      makeTrap('PerformanceEntry.prototype.name', {
        get: function (c) {
          try {
            var raw = c.get();
            if (typeof raw === 'string') {
              var real = realFrom(raw);
              if (real) return real;
            }
            return raw;
          } catch (e) { return c.get(); }
        }
      });
    }
  } catch (e) {}
}

function rewriteHtmlChunk(html) {
  try {
    if (typeof html !== 'string' || html.indexOf('<') === -1) return html;
    return html.replace(/<[a-zA-Z][^<>]*>/g, function (tag) {
      return tag.replace(/(\\s)(src|href|action|formaction|poster|data|srcset|imagesrcset|style)(\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s>]+)/gi, function (m, sp, attr, eq, raw) {
        try {
          var q = '';
          var v = raw;
          var c0 = v.charAt(0);
          if (c0 === '"' || c0 === "'") { q = c0; v = v.slice(1, -1); }
          if (!v || v.charAt(0) === '#') return m;
          var lower = attr.toLowerCase();
          var out = v;
          if (lower === 'style') out = rewriteCssStr(v);
          else if (lower === 'srcset' || lower === 'imagesrcset') out = srcsetValue(v);
          else if (!/^(javascript|mailto|tel|data|blob|about):/i.test(v)) out = toProxy(v);
          if (out === v || out == null) return m;
          return sp + attr + eq + q + out + q;
        } catch (e) { return m; }
      });
    });
  } catch (e) { return html; }
}
function hookDocumentWrite() {
  try {
    var dp = self.Document && self.Document.prototype;
    if (!dp) return;
    ['write', 'writeln'].forEach(function (m) {
      var orig = dp[m];
      if (typeof orig !== 'function') return;
      def(dp, m, {
        value: function () {
          var args = [];
          for (var i = 0; i < arguments.length; i++) args.push(rewriteHtmlChunk(String(arguments[i] == null ? '' : arguments[i])));
          return SN.oreflect.apply(orig, this, args);
        },
        writable: true, configurable: true
      });
    });
  } catch (e) {}
}
function wrapMessageData(data) {
  try {
    if (data && typeof data === 'object' && data.$hzp$messagetype === 'window') return data;
  } catch (e0) {}
  var u = null;
  try { u = realUrlObj(); } catch (e) {}
  var origin = (u && u.origin) || REAL_ORIGIN || PROXY_ORIGIN;
  return { $hzp$messagetype: 'window', $hzp$origin: String(origin), $hzp$data: data };
}
function isWinLike(o) {
  if (!o) return false;
  try { if (o === self || o === self.window) return true; } catch (e0) {}
  try { if (typeof o.postMessage !== 'function') return false; } catch (e1) { return false; }
  try { if (o.self === o) return true; } catch (e2) {}
  try { if (o.location !== undefined) return true; } catch (e3) { return true; }
  return false;
}
function hookPostMessage() {
  try {
    self.__hzpPMW = function (w) {
      return {
        postMessage: function (a, b, c) {
          if (!w) return undefined;
          var isWin = false;
          try { isWin = isWinLike(w); } catch (e0) { isWin = false; }
          if (!isWin) {
            try { return w.postMessage(a, b, c); } catch (e3) { return undefined; }
          }
          var payload = a;
          try { payload = wrapMessageData(a); } catch (e4) {}
          if (w === self || w === self.window) {
            try { return SN.oreflect.call(SN.rawPost, self, [payload, '*', c]); } catch (e5) {}
            try { return self.postMessage(payload, '*', c); } catch (e6) {}
            return undefined;
          }
          try { return SN.oreflect.call(SN.rawPost, w, [payload, '*', c]); } catch (e7) {}
          try { return SN.oreflect.call(self.postMessage, w, [payload, '*', c]); } catch (e8) {}
          try { return w.postMessage(payload, '*', c); } catch (e9) {}
          return undefined;
        }
      };
    };
  } catch (e) {}
  try {
    if (self.MessageEvent && self.MessageEvent.prototype) {
      var mp = self.MessageEvent.prototype;
      var rawData = getPd(mp, 'data');
      var rawDataGet = rawData && rawData.get;
      makeTrap('MessageEvent.prototype.data', {
        get: function (c) {
          try {
            var d = c.get();
            if (d && typeof d === 'object' && d.$hzp$messagetype === 'window' && ('$hzp$data' in d)) return d.$hzp$data;
          } catch (e) {}
          return c.get();
        }
      });
      makeTrap('MessageEvent.prototype.origin', {
        get: function (c) {
          try {
            var d = rawDataGet ? SN.oreflect.call(rawDataGet, c.self, []) : null;
            if (d && typeof d === 'object' && d.$hzp$messagetype === 'window' && typeof d.$hzp$origin === 'string') return d.$hzp$origin;
          } catch (e) {}
          try {
            var nat = c.get();
            if (nat === PROXY_ORIGIN) {
              var src = c.self ? c.self.source : null;
              if (src) {
                var href = null;
                try { href = src.location.href; } catch (e1) { href = null; }
                var real = href ? realFrom(href) : null;
                if (!real && href && (href.indexOf('http://') === 0 || href.indexOf('https://') === 0)) real = href;
                if (real) {
                  var ro = null;
                  try { ro = new SN.URL(real).origin; } catch (e4) { ro = null; }
                  if (ro) return ro;
                }
              }
            }
            return nat;
          } catch (e2) {}
          return c.get();
        }
      });
    }
  } catch (e) {}
}
function hookUserAgent() {
  var ua = '';
  try { ua = String((self.navigator && self.navigator.userAgent) || ''); } catch (e) { return; }
  if (ua.indexOf('HeadlessChrome') === -1) return;
  var uaFixed = ua.replace(/HeadlessChrome\\/(\\d+)[\\d.]*/, 'Chrome/$1.0.0.0');
  try {
    makeTrap('Navigator.prototype.userAgent', {
      get: function (c) { try { return uaFixed; } catch (e) {} return c.get(); }
    });
  } catch (e) {}
  try {
    var uad = self.navigator && self.navigator.userAgentData;
    if (uad) {
      var fixBrands = function (list) {
        if (!list || typeof list.length !== 'number') return list;
        var out = [];
        for (var i = 0; i < list.length; i++) {
          var b = list[i] || {};
          out.push(b.brand === 'HeadlessChrome' ? { brand: 'Google Chrome', version: String(b.version || '') } : b);
        }
        return out;
      };
      makeTrap('Navigator.prototype.userAgentData', {
        get: function (c) {
          var real = null;
          try { real = c.get(); } catch (e) {}
          if (!real) return real;
          var brands = fixBrands(real.brands);
          return {
            brands: brands,
            mobile: real.mobile,
            platform: real.platform,
            getHighEntropyValues: function (hints) {
              var pr = real.getHighEntropyValues(hints);
              return pr && pr.then ? pr.then(function (v) {
                try {
                  if (v && v.brands) v.brands = fixBrands(v.brands);
                  if (v && v.fullVersionList) v.fullVersionList = fixBrands(v.fullVersionList);
                } catch (e) {}
                return v;
              }) : pr;
            },
            toJSON: function () { return { brands: brands, mobile: real.mobile, platform: real.platform }; }
          };
        }
      });
    }
  } catch (e) {}
}
function hookCookies() {
  if (!self.Document) return;
  function cookieHostMatch(host, ck) {
    host = String(host).toLowerCase();
    var isDomain = ck.charAt(0) === '.';
    var d = (isDomain ? ck.slice(1) : ck).toLowerCase();
    if (!d) return false;
    if (isDomain) return host === d || host.slice(-(d.length + 1)) === '.' + d;
    return host === d;
  }
  function cookieDomainOk(host, d) {
    host = String(host).toLowerCase();
    d = String(d).toLowerCase().replace(/^\\.+/, '').replace(/^"+|"+$/g, '');
    if (!d || d.indexOf('.') === -1) return false;
    if (host !== d && host.slice(-(d.length + 1)) !== '.' + d) return false;
    var labels = d.split('.');
    if (labels.length === 2 && labels[1].length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(labels[0])) return false;
    return true;
  }
  makeTrap('Document.prototype.cookie', {
    get: function (c) {
      try {
        var raw = c.get() || '';
        var realHost = '';
        try { realHost = realUrlObj().hostname; } catch (e) {}
        if (!realHost) return raw;
        var items = raw.split('; ').filter(Boolean);
        var out = [];
        for (var i = 0; i < items.length; i++) {
          var eq = items[i].indexOf('=');
          var name = eq === -1 ? items[i] : items[i].slice(0, eq);
          if (name.indexOf('hz-') === 0) {
            var colon = name.indexOf(':', 3);
            if (colon !== -1) {
              var ckHost = name.slice(3, colon);
              if (!cookieHostMatch(realHost, ckHost)) continue;
              out.push(name.slice(colon + 1) + (eq === -1 ? '' : '=' + items[i].slice(eq + 1)));
              continue;
            }
          }
          out.push(items[i]);
        }
        return out.join('; ');
      } catch (e) { return c.get(); }
    },
    set: function (c) {
      try {
        var v = String(c.value || '');
        var realHost = '';
        try { realHost = realUrlObj().hostname; } catch (e) {}
        if (!realHost) return c.set(v);
        var dm = /;\\s*domain\\s*=\\s*([^;]*)/i.exec(v);
        var cookieHost = realHost;
        var domainCookie = false;
        if (dm) {
          var d = String(dm[1] || '').trim();
          if (cookieDomainOk(realHost, d)) {
            cookieHost = d.toLowerCase().replace(/^\\.+/, '').replace(/^"+|"+$/g, '');
            domainCookie = true;
          }
        }
        var cleaned = v.replace(/;\\s*domain=[^;]*/gi, '').replace(/;\\s*path=[^;]*/gi, '');
        var eq = cleaned.indexOf('=');
        if (eq > 0) {
          cleaned += '; Path=/';
          var name = cleaned.slice(0, eq);
          if (name.indexOf('hz-') !== 0) return c.set((domainCookie ? 'hz-.' + cookieHost : 'hz-' + cookieHost) + ':' + cleaned);
        }
        return c.set(cleaned);
      } catch (e) { try { c.set(String(c.value || '').replace(/;\\s*domain=[^;]*/gi, '')); } catch (e2) {} }
    }
  });
  try { delete self.cookieStore; } catch (e) {}
  try { if (self.CookieChangeEvent) delete self.CookieChangeEvent; } catch (e) {}
}

function isolateStorages() {
  function hostPrefix() {
    try { var u = realUrlObj(); return (u ? u.hostname : '') + '@'; } catch (e) { return '@'; }
  }
  function storageProxy(storage) {
    return new SN.Proxy(storage, {
      get: function (target, prop) {
        switch (prop) {
          case 'getItem':     return function (k) { return target.getItem(hostPrefix() + k); };
          case 'setItem':     return function (k, v) { return target.setItem(hostPrefix() + k, v); };
          case 'removeItem':  return function (k) { return target.removeItem(hostPrefix() + k); };
          case 'clear':       return function () {
            var keys = [];
            try {
              for (var i = 0; i < target.length; i++) { var k = target.key(i); if (k && k.indexOf(hostPrefix()) === 0) keys.push(k); }
            } catch (e) {}
            keys.forEach(function (k) { target.removeItem(k); });
          };
          case 'key':         return function (i) {
            var keys = [];
            try {
              for (var n = 0; n < target.length; n++) { var k = target.key(n); if (k && k.indexOf(hostPrefix()) === 0) keys.push(k); }
            } catch (e) {}
            return target.getItem(keys[i]);
          };
          case 'length':      return (function () {
            var n2 = 0;
            try {
              for (var j = 0; j < target.length; j++) { if (String(target.key(j) || '').indexOf(hostPrefix()) === 0) n2++; }
            } catch (e) {}
            return n2;
          })();
          default:
            if (prop in Object.prototype || typeof prop === 'symbol') {
              return SN.oreflect.get(target, prop);
            }
            return target.getItem(hostPrefix() + String(prop));
        }
      },
      set: function (target, prop, value) {
        try { target.setItem(hostPrefix() + String(prop), value); } catch (e) {}
        return true;
      },
      has: function (target, prop) {
        return target.getItem(hostPrefix() + String(prop)) !== null;
      },
      ownKeys: function (target) {
        var keys = [];
        try {
          for (var i = 0; i < target.length; i++) {
            var k = target.key(i);
            if (k && k.indexOf(hostPrefix()) === 0) keys.push(k.slice(hostPrefix().length));
          }
        } catch (e) {}
        return keys;
      },
      getOwnPropertyDescriptor: function (target, property) {
        var v = target.getItem(hostPrefix() + String(property));
        if (v === null) return undefined;
        return { value: v, enumerable: true, configurable: true, writable: true };
      },
      defineProperty: function (target, property, attrs) {
        try { target.setItem(hostPrefix() + String(property), attrs.value); } catch (e) {}
        return true;
      }
    });
  }
  try {
    var ls = null, ss = null;
    try { ls = self.localStorage; } catch (e) {}
    try { ss = self.sessionStorage; } catch (e) {}
    if (ls) SN.od(self, 'localStorage', { value: storageProxy(ls), configurable: true });
    if (ss) SN.od(self, 'sessionStorage', { value: storageProxy(ss), configurable: true });
  } catch (e) {}
}

function hookCss() {
  try {
    if (self.CSSStyleDeclaration) {
      var proto = self.CSSStyleDeclaration.prototype;
      makeProxy('CSSStyleDeclaration.prototype.setProperty', function (ctx) {
        try { if (ctx.args[1]) ctx.args[1] = rewriteCssStr(ctx.args[1]); } catch (e) {}
      });
      makeProxy('CSSStyleDeclaration.prototype.getPropertyValue', function (ctx) {
        try {
          var v = SN.oreflect.call(proto.getPropertyValue, ctx.that, ctx.args);
          if (v) ctx.earlyReturn = unrewriteCssStr(v);
        } catch (e) {}
      });
      makeTrap('CSSStyleDeclaration.prototype.cssText', {
        set: function (c) { try { c.set(rewriteCssStr(c.value)); } catch (e) { c.set(c.value); } },
        get: function (c) { try { return unrewriteCssStr(c.get()); } catch (e) { return c.get(); } }
      });
    }
    if (self.CSSStyleSheet) {
      makeProxy('CSSStyleSheet.prototype.insertRule', function (ctx) {
        try { ctx.args[0] = rewriteCssStr(ctx.args[0]); } catch (e) {}
      });
      makeProxy('CSSStyleSheet.prototype.replace', function (ctx) {
        try { if (typeof ctx.args[0] === 'string') ctx.args[0] = rewriteCssStr(ctx.args[0]); } catch (e) {}
      });
      makeProxy('CSSStyleSheet.prototype.replaceSync', function (ctx) {
        try { ctx.args[0] = rewriteCssStr(ctx.args[0]); } catch (e) {}
      });
    }
    if (self.CSSRule) {
      makeTrap('CSSRule.prototype.cssText', {
        set: function (c) { try { c.set(rewriteCssStr(c.value)); } catch (e) { c.set(c.value); } },
        get: function (c) { try { return unrewriteCssStr(c.get()); } catch (e) { return c.get(); } }
      });
    }
  } catch (e) {}
  try {
    if (self.HTMLElement && self.CSSStyleDeclaration) {
      var styleProxyCache = typeof WeakMap === 'function' ? new WeakMap() : null;
      makeTrap('HTMLElement.prototype.style', {
        get: function (c) {
          var st = c.get();
          if (!st || !styleProxyCache) return st;
          var w = styleProxyCache.get(st);
          if (w) return w;
          var bound = typeof WeakMap === 'function' ? new WeakMap() : null;
          w = new SN.Proxy(st, {
            get: function (target, prop) {
              var v = SN.oreflect.get(target, prop);
              if (typeof v === 'function') {
                if (bound) {
                  var b = bound.get(v);
                  if (!b) { b = v.bind(target); bound.set(v, b); }
                  return b;
                }
                return v.bind(target);
              }
              if (typeof v === 'string' && v.indexOf('/') !== -1) return unrewriteCssStr(v);
              return v;
            },
            set: function (target, prop, value) {
              if (prop === 'cssText' || value === '' || typeof value !== 'string') return SN.oreflect.set(target, prop, value);
              return SN.oreflect.set(target, prop, rewriteCssStr(value));
            }
          });
          styleProxyCache.set(st, w);
          return w;
        }
      });
    }
  } catch (e) {}
  try {
    if (self.FontFace) {
      makeProxy('FontFace', function (ctx) {
        try {
          if (ctx.args[1] && typeof ctx.args[1] === 'string') ctx.args[1] = rewriteCssStr(ctx.args[1]);
        } catch (e) {}
      });
    }
  } catch (e) {}
}

function hookRequests() {
  var OrigRequest = self.Request;
  try {
    if (self.fetch) {
      var origFetch = self.fetch;
      if (origFetch.__hzpProxy) return;
      var wrappedFetch = function wrappedFetch(input, init) {
        try {
          var req = null;
          if (OrigRequest && input instanceof OrigRequest) req = input;
          else if (input && typeof input === 'object' && typeof input.url === 'string') req = input;
          else if (input && typeof input === 'object' && typeof input.href === 'string') {
            var hrefProxy = toProxy(input.href);
            if (hrefProxy !== input.href) input = hrefProxy;
          }
          if (req) {
            var reqUrl = toProxy(req.url);
            if (reqUrl !== req.url) {
              if (req.method === 'GET' || req.method === 'HEAD') {
                try { input = new OrigRequest(reqUrl, req); } catch (e) {}
              } else {
                var clone = null;
                try { clone = req.clone(); } catch (e) {}
                if (clone) {
                  return clone.arrayBuffer().then(function (body) {
                    var opts = {
                      method: req.method,
                      headers: req.headers,
                      body: body,
                      mode: req.mode,
                      credentials: req.credentials,
                      cache: req.cache,
                      redirect: req.redirect,
                      referrer: req.referrer,
                      referrerPolicy: req.referrerPolicy,
                      integrity: req.integrity,
                      keepalive: req.keepalive,
                      signal: req.signal
                    };
                    return SN.oreflect.call(origFetch, self, [new OrigRequest(reqUrl, opts), init]);
                  }).catch(function () {
                    return SN.oreflect.call(origFetch, self, [input, init]);
                  });
                }
              }
            }
          } else if (typeof input === 'string' && !/^(data|blob|file):/i.test(input)) {
            var proxied = toProxy(input);
            if (proxied !== input) input = proxied;
          }
        } catch (e) {}
        return SN.oreflect.call(origFetch, self, [input, init]);
      };
      wrappedFetch.__hzpProxy = 1;
      defWithoutError(self, 'fetch', wrappedFetch);
    }
  } catch (e) {}
  try {
    if (OrigRequest) {
      makeProxy('Request', function (ctx) {
        try {
          if (typeof ctx.args[0] === 'string') ctx.args[0] = toProxy(ctx.args[0]);
        } catch (e) {}
      });
    }
  } catch (e) {}
  try {
    multiTrap(['Request.prototype.url', 'Response.prototype.url'], {
      get: function (c) {
        try {
          var raw = c.get();
          return raw ? (realFrom(raw) || raw) : raw;
        } catch (e) { return c.get(); }
      }
    });
    if (self.Response && self.Headers) {
      var headersProxyCache = typeof WeakMap === 'function' ? new WeakMap() : null;
      makeTrap('Response.prototype.headers', {
        get: function (c) {
          var h = c.get();
          if (!h || !headersProxyCache) return h;
          var hasLink = false;
          try { hasLink = h.has && h.has('link'); } catch (e) {}
          if (!hasLink) return h;
          var w = headersProxyCache.get(h);
          if (w) return w;
          w = new SN.Proxy(h, {
            get: function (target, prop) {
              var v = SN.oreflect.get(target, prop);
              if (typeof v === 'function') {
                if (prop === 'get') {
                  return function (name) {
                    var out = target.get(name);
                    if (out && String(name).toLowerCase() === 'link') return unrewriteLinkHeader(out);
                    return out;
                  };
                }
                return v.bind(target);
              }
              return v;
            }
          });
          headersProxyCache.set(h, w);
          return w;
        }
      });
    }
  } catch (e) {}
  try {
    if (self.XMLHttpRequest) {
      makeProxy('XMLHttpRequest.prototype.open', function (ctx) {
        try {
          if (ctx.args[1]) ctx.args[1] = toProxy(String(ctx.args[1]));
          if (ctx.args[2] === undefined) ctx.args[2] = true;
        } catch (e) {}
      });
      makeTrap('XMLHttpRequest.prototype.responseURL', {
        get: function (c) {
          try {
            var raw = c.get();
            return raw ? (realFrom(raw) || raw) : raw;
          } catch (e) { return c.get(); }
        }
      });
      makeProxy('XMLHttpRequest.prototype.getAllResponseHeaders', function (ctx) {
        try {
          var raw = SN.oreflect.apply(ctx.fn, ctx.that, ctx.args);
          if (typeof raw === 'string' && raw && raw.toLowerCase().indexOf('link') !== -1) {
            ctx.earlyReturn = raw.split('\\r\\n').map(function (line) {
              var m = /^([^:]+):\\s?([\\s\\S]*)$/.exec(line);
              if (m && m[1].toLowerCase() === 'link') return m[1] + ': ' + unrewriteLinkHeader(m[2]);
              return line;
            }).join('\\r\\n');
          }
        } catch (e) {}
      });
      makeProxy('XMLHttpRequest.prototype.getResponseHeader', function (ctx) {
        try {
          if (String(ctx.args[0] || '').toLowerCase() !== 'link') return;
          var raw = SN.oreflect.apply(ctx.fn, ctx.that, ctx.args);
          if (typeof raw === 'string' && raw) ctx.earlyReturn = unrewriteLinkHeader(raw);
        } catch (e) {}
      });
    }
  } catch (e) {}
  try {
    if (self.EventSource) {
      makeProxy('EventSource', function (ctx) {
        try { if (ctx.args[0]) ctx.args[0] = toProxy(String(ctx.args[0])); } catch (e) {}
      });
      makeTrap('EventSource.prototype.url', {
        get: function (c) {
          try {
            var raw = c.get();
            return raw ? (realFrom(raw) || raw) : raw;
          } catch (e) { return c.get(); }
        }
      });
    }
  } catch (e) {}
  try {
    if (self.WebSocket) {
      makeProxy('WebSocket', function (ctx) {
        try { if (ctx.args[0]) ctx.args[0] = toProxy(String(ctx.args[0])); } catch (e) {}
        try {
          var p = ctx.args[1];
          if (p != null && typeof p !== 'string') {
            var next;
            try {
              if (Object.prototype.toString.call(p) === '[object Array]') {
                var all = true;
                for (var i = 0; i < p.length; i++) { if (typeof p[i] !== 'string') { all = false; break; } }
                if (all) next = p;
              } else if (p && typeof p === 'object') {
                var q = p.protocols;
                if (typeof q === 'string') next = q;
                else if (Object.prototype.toString.call(q) === '[object Array]') {
                  var all2 = true;
                  for (var j = 0; j < q.length; j++) { if (typeof q[j] !== 'string') { all2 = false; break; } }
                  if (all2) next = q;
                }
              }
            } catch (e) {}
            if (next === undefined) ctx.args.length = 1; else ctx.args[1] = next;
          }
        } catch (e) {}
      });
    }
  } catch (e) {}
  var NATIVE_COU = null;
  var NATIVE_ROU = null;
  var NATIVE_BLOB = null;
  try {
    if (self.URL && typeof self.URL.createObjectURL === 'function' && typeof self.Blob === 'function') {
      NATIVE_COU = self.URL.createObjectURL;
      NATIVE_ROU = self.URL.revokeObjectURL;
      NATIVE_BLOB = self.Blob;
      HZ_BLOB_WRAP = new Map();
      HZ_BLOB_REV = new Map();
      HZ_BLOB_DEC = new Set();
      try { self.__hzpNCOU = function (b) { return NATIVE_COU.call(self.URL, b); }; } catch (e) {}
      try {
        var HZBlob = function (parts, opts) {
          try {
            var bt = String((opts && opts.type) || '').toLowerCase();
            if (bt.indexOf('javascript') !== -1 || bt.indexOf('ecmascript') !== -1 || bt.indexOf('module') !== -1) {
              var arr = null;
              try { arr = Array.prototype.slice.call(parts); } catch (e0) { arr = null; }
              if (arr) {
                var allStr = true;
                var text = '';
                for (var i = 0; i < arr.length; i++) {
                  if (typeof arr[i] === 'string') text += arr[i];
                  else { allStr = false; break; }
                }
                if (allStr) {
                  var rewritten = hzRewriteModuleSource(text);
                  if (rewritten !== text) return new NATIVE_BLOB([rewritten], opts);
                }
              }
            }
          } catch (e1) {}
          return new NATIVE_BLOB(parts, opts);
        };
        HZBlob.prototype = NATIVE_BLOB.prototype;
        defWithoutError(self, 'Blob', HZBlob);
      } catch (e2) {}
      try {
        self.URL.revokeObjectURL = function (u) {
          try {
            var s = String(u);
            if (HZ_BLOB_WRAP.has(s) || HZ_BLOB_REV.has(s)) {
              setTimeout(function () { try { NATIVE_ROU.call(self.URL, s); } catch (e) {} }, 60000);
              return;
            }
          } catch (e) {}
          return NATIVE_ROU.apply(self.URL, arguments);
        };
      } catch (e3) {}
    }
  } catch (e) {}

  function hzPxSrc(realOrigin) {
    return 'var RO=' + JSON.stringify(realOrigin || '') + ';' +
      'function q(u){return PO+"/?"+encodeURI(String(u)).replace(/&/g,"%26").replace(/#/g,"%23")+"&encode=false";}' +
      'function px(v){try{var s=String(v==null?"":v);if(!s)return v;' +
      'if(s.indexOf(PO)===0){try{var pu=new URL(s);var pp=pu.pathname;if(pp==="/"||pp===""||pp.indexOf("/https://")===0||pp.indexOf("/http://")===0||pp.indexOf("/proxy/")===0||pp.indexOf("/ws/")===0||pp.indexOf("/wss/")===0||pp.indexOf("/__hzp/")===0||pp==="/sw.js"||pp==="/HyperZWeb-sw.js"||pp==="/__hz_sw.js")return v;if(RO)s=RO+pp+pu.search+pu.hash;}catch(e){return v;}}' +
      'if(/^(mailto:|tel:|sms:|about:|blob:|data:|javascript:)/i.test(s))return v;' +
      'var B=self.location.href;' +
      'if(RO&&B.indexOf("blob:")===0)B=RO;' +
      'else if(B.indexOf(PO)===0){try{var qs=B.indexOf("?"),qraw=qs>=0?B.slice(qs+1):"";var qf=/(?:^|&)encode=(?:true|false)(?:&|$)/i.exec(qraw);var qp=qraw;if(qf)qp=qraw.slice(0,qf.index);var qm=/^(?:url|u|target)=/i.exec(qp);if(qm)qp=qp.slice(qm[0].length);qp=decodeURIComponent(qp);if(qp.indexOf("://")!==-1){B=qp;}else if(B.indexOf(PO+"/")===0){var d=decodeURIComponent(B.slice(PO.length+1));if(d.indexOf("://")!==-1)B=d;}}catch(e){}}' +
      'var a=new URL(s,B);' +
      'if(a.protocol==="http:"||a.protocol==="https:"){if(a.origin===PO)return v;return q(a.href);}' +
      'if(a.protocol==="ws:"||a.protocol==="wss:"){var wu=q(a.href);if(RO)wu+="&__hzpo="+encodeURIComponent(RO);return wu;}' +
      'return v;}catch(e){return v;}}';
  }

  function hzFindParen(t, open) {
    var depth = 0;
    var i = open;
    while (i < t.length) {
      var c = t.charAt(i);
      if (c === '"' || c === "'" || c === String.fromCharCode(96)) {
        var q = c;
        i++;
        while (i < t.length) {
          var d = t.charAt(i);
          if (d === '\\\\') { i += 2; continue; }
          if (d === q) { i++; break; }
          i++;
        }
        continue;
      }
      if (c === '/' && t.charAt(i + 1) === '/') {
        i += 2;
        while (i < t.length && t.charAt(i) !== '\\n') i++;
        continue;
      }
      if (c === '/' && t.charAt(i + 1) === '*') {
        i += 2;
        while (i < t.length && !(t.charAt(i) === '*' && t.charAt(i + 1) === '/')) i++;
        i += 2;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) return i;
      }
      i++;
    }
    return -1;
  }

  function hzRewriteModuleSource(t) {
    try {
      var BAD = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$.' + String.fromCharCode(39) + String.fromCharCode(34);
      var out = '';
      var i2 = 0;
      while (true) {
        var j = t.indexOf('import', i2);
        if (j < 0) { out += t.slice(i2); break; }
        var ok = true;
        var c0 = j > 0 ? t.charAt(j - 1) : '';
        if (c0 !== '' && BAD.indexOf(c0) >= 0) ok = false;
        var k2 = j + 6;
        while (t.charAt(k2) === ' ') k2++;
        if (t.charAt(k2) !== '(') ok = false;
        if (ok) {
          var close = hzFindParen(t, k2);
          if (close >= 0) {
            var n = close + 1;
            while (/\\s/.test(t.charAt(n))) n++;
            if (t.charAt(n) === '{') ok = false;
          }
        }
        if (ok) { out += t.slice(i2, j) + '__hzpi'; i2 = k2; }
        else { out += t.slice(i2, j + 6); i2 = j + 6; }
      }
      if (out.indexOf('__hzpi') < 0) return t;
      return 'var PO=' + JSON.stringify(PROXY_ORIGIN) + ';' + hzPxSrc(REAL_ORIGIN) + 'function __hzpi(u){return import(px(u));}' + out;
    } catch (e) { return t; }
  }

  function hzWorkerPatchBody(realOrigin) {
    return '(function(){var PO=' + JSON.stringify(PROXY_ORIGIN) + ';' +
      hzPxSrc(realOrigin || REAL_ORIGIN) +
      'try{var f=self.fetch;if(f)self.fetch=function(i,o){try{if(typeof i==="string")i=px(i);else if(i&&typeof i.url==="string"){var p2=px(i.url);if(p2!==i.url)i=new Request(p2,i);}}catch(e){}return f.call(self,i,o);};}catch(e){}' +
      'try{if(self.XMLHttpRequest){var oo=self.XMLHttpRequest.prototype.open;self.XMLHttpRequest.prototype.open=function(m,u){try{arguments[1]=px(u);}catch(e){}return oo.apply(this,arguments);};}}catch(e){}' +
      'try{if(self.WebSocket){var OW=self.WebSocket;var NW=function W(u,p){return new OW(px(u),p);};NW.prototype=OW.prototype;self.WebSocket=NW;}}catch(e){}' +
      'try{if(self.EventSource){var OE=self.EventSource;var NE=function E(u,p){return new OE(px(u),p);};NE.prototype=OE.prototype;self.EventSource=NE;}}catch(e){}' +
      'try{var ois=self.importScripts;if(ois)self.importScripts=function(){var a=[];for(var i=0;i<arguments.length;i++){var s=String(arguments[i]);a.push(s.indexOf("blob:")===0?s:px(s));}return ois.apply(self,a);};}catch(e){}' +
      'self.__hzpWorkerProxy=px;})()';
  }

  function hzWrapBlobWorker(realUrl, isModule, realOrigin) {
    try {
      if (!NATIVE_COU || !HZ_BLOB_WRAP) return realUrl;
      var src = hzWorkerPatchBody(realOrigin) + (isModule
        ? ';await import(' + JSON.stringify(realUrl) + ');'
        : ';self.importScripts(' + JSON.stringify(realUrl) + ');');
      var wurl = NATIVE_COU.call(self.URL, new Blob([src], { type: 'text/javascript' }));
      HZ_BLOB_WRAP.set(realUrl, wurl);
      setTimeout(function () { try { NATIVE_ROU.call(self.URL, wurl); } catch (e) {} }, 120000);
      return wurl;
    } catch (e) { return realUrl; }
  }
  function hzNeedsWorkerFetchProxy(raw) {
    try {
      var s = String(raw == null ? '' : raw);
      if (!s || s.indexOf('blob:') === 0) return false;
      var ro = new SN.URL(REAL_ORIGIN || self.location.href);
      var host = String(ro.hostname || '').toLowerCase();
      var needsPatch = function (h) {
        h = String(h || '').toLowerCase();
        return /(^|\.)scratch\.mit\.edu$/.test(h) || /(^|\.)discord(app)?\.com$/.test(h);
      };
      if (!needsPatch(host)) return false;
      var abs;
      if (/^[a-z][a-z0-9+.-]*:/i.test(s)) abs = new SN.URL(s);
      else abs = new SN.URL(s, ro.href);
      return needsPatch(abs.hostname);
    } catch (e) { return false; }
  }

  function hzWorkerOrigin(raw) {
    try {
      var s = String(raw == null ? '' : raw);
      if (!s || s.indexOf('blob:') === 0) return REAL_ORIGIN || null;
      var abs = resolveUrl(s);
      return abs ? abs.origin : (REAL_ORIGIN || null);
    } catch (e) { return REAL_ORIGIN || null; }
  }
  try {
    if (self.Worker) {
      makeProxy('Worker', function (ctx) {
        try {
          if (ctx.args[0]) {
            var ws0 = String(ctx.args[0]);
            if (ws0.indexOf('blob:') === 0) {
              var wm0 = !!(ctx.args[1] && ctx.args[1].type === 'module');
              var wreal0 = (HZ_BLOB_REV && HZ_BLOB_REV.get(ws0)) || ws0;
              var worigin0 = hzWorkerOrigin(wreal0);
              if (HZ_BLOB_DEC && HZ_BLOB_DEC.has(ws0)) ctx.args[0] = hzWrapBlobWorker(wm0 ? ws0 : wreal0, wm0, worigin0);
              else ctx.args[0] = hzWrapBlobWorker(ws0, wm0, REAL_ORIGIN);
            } else {
              var wm1 = !!(ctx.args[1] && ctx.args[1].type === 'module');
              var wp1 = toProxy(ws0);
              ctx.args[0] = hzWrapBlobWorker(wp1, wm1, hzWorkerOrigin(ws0));
            }
          }
        } catch (e) {}
      });
    }
    if (self.SharedWorker) {
      makeProxy('SharedWorker', function (ctx) {
        try {
          if (ctx.args[0]) {
            var ss0 = String(ctx.args[0]);
            if (ss0.indexOf('blob:') === 0) {
              var sm0 = !!(ctx.args[1] && ctx.args[1].type === 'module');
              var sreal0 = (HZ_BLOB_REV && HZ_BLOB_REV.get(ss0)) || ss0;
              var sorigin0 = hzWorkerOrigin(sreal0);
              if (HZ_BLOB_DEC && HZ_BLOB_DEC.has(ss0)) ctx.args[0] = hzWrapBlobWorker(sm0 ? ss0 : sreal0, sm0, sorigin0);
              else ctx.args[0] = hzWrapBlobWorker(ss0, sm0, REAL_ORIGIN);
            } else {
              var sm1 = !!(ctx.args[1] && ctx.args[1].type === 'module');
              var sp1 = toProxy(ss0);
              ctx.args[0] = hzWrapBlobWorker(sp1, sm1, hzWorkerOrigin(ss0));
            }
          }
        } catch (e) {}
      });
    }
    if (self.Worklet && self.Worklet.prototype.addModule) {
      makeProxy('Worklet.prototype.addModule', function (ctx) {
        try { if (ctx.args[0]) ctx.args[0] = toProxy(String(ctx.args[0])); } catch (e) {}
      });
    }
  } catch (e) {}
  try {
    if (self.Audio) {
      makeProxy('Audio', function (ctx) {
        try { if (ctx.args[0] != null) ctx.args[0] = toProxy(String(ctx.args[0])); } catch (e) {}
      });
    }
  } catch (e) {}
  try {
    if (self.navigator && typeof self.navigator.sendBeacon === 'function') {
      makeProxy('Navigator.prototype.sendBeacon', function (ctx) {
        try { if (ctx.args[0]) ctx.args[0] = toProxy(String(ctx.args[0])); } catch (e) {}
      });
    }
  } catch (e) {}
    try {
    if (self.navigator && 'serviceWorker' in self.navigator) {
            var swRemoved = false;
      try { if (self.Navigator && self.Navigator.prototype) swRemoved = delete self.Navigator.prototype.serviceWorker; } catch (e) {}
      if (!swRemoved) {
        try { delete self.navigator.serviceWorker; } catch (e) {}
        try { if (self.Navigator && self.Navigator.prototype) SN.od(self.Navigator.prototype, 'serviceWorker', { value: undefined, configurable: true }); } catch (e) {}
      }
    }
  } catch (e) {}
}
function defWithoutError(obj, name, value) {
  try { SN.od(obj, name, { value: value, writable: true, configurable: true, enumerable: true }); } catch (e) {}
}

function injectSubframeClient(win) {
  try {
    if (!win || !win.document) return;
    var d = win.document;
    if (!d.documentElement) return;
    if (d.documentElement.__hzpInstalled) return;
    try { d.documentElement.__hzpInstalled = 1; } catch (e) {}
    if (!HZP_CLIENT_URL) return;
    try { if (typeof win.__hzpOriginOverride !== 'string') win.__hzpOriginOverride = PROXY_ORIGIN; } catch (e) {}
    try {
      win.__HZP_CLIENT_CONFIG = {
        base: REAL_BASE,
        origin: REAL_ORIGIN,
        proxy: PROXY_ORIGIN,
        engine: HZP_ENGINE_HOST,
        force: HZP_FORCE_REMOTE,
        ver: HZP_VER,
        url: HZP_CLIENT_URL
      };
    } catch (e) {}
    var s = d.createElement('script');
    s.src = HZP_CLIENT_URL;
    s.async = false;
    d.head.appendChild(s);
  } catch (e) {}
}

function hookWindow() {
  try {
    if (typeof self.open === 'function' && !self.open.__hzpProxy) {
      var origOpen = self.open;
      var wrappedOpen = function open(url, target, features) {
        try {
          if (url != null && url !== '') url = toProxy(String(url));
          if (target != null) {
            var tgt = String(target);
            if (tgt === '_top' || tgt === '_unfencedTop' || tgt === '_parent') tgt = '_self';
            target = tgt;
          }
        } catch (e) {}
        var win = SN.oreflect.call(origOpen, self, [url, target, features]);
        if (win) {
          try { hzPatchPopupWrite(win); } catch (e) {}
          try { injectSubframeClient(win); } catch (e) {}
        }
        return win;
      };
      wrappedOpen.__hzpProxy = 1;
      defWithoutError(self, 'open', wrappedOpen);
    }
  } catch (e) {}

  try {
    makeTrap('window.frameElement', {
      get: function (c) {
        var f = c.get();
        if (!f) return f;
        try {
          var w = f.ownerDocument && f.ownerDocument.defaultView;
          if (w && w.__hzpClient) return f;
        } catch (e) {}
        return null;
      }
    });
  } catch (e) {}
  try {
    if (self.HashChangeEvent) {
      ['oldURL', 'newURL'].forEach(function (p) {
        makeTrap('HashChangeEvent.prototype.' + p, {
          get: function (c) {
            try {
              var raw = c.get();
              return raw ? (realFrom(raw) || raw) : raw;
            } catch (e) { return c.get(); }
          }
        });
      });
    }
  } catch (e) {}
  try {
    if (self.StorageEvent) {
      makeTrap('StorageEvent.prototype.key', {
        get: function (c) {
          try {
            var k = c.get();
            var u = realUrlObj();
            var pre = u ? u.hostname + '@' : '';
            if (pre && k && String(k).indexOf(pre) === 0) return String(k).slice(pre.length);
          } catch (e) {}
          return c.get();
        }
      });
      makeTrap('StorageEvent.prototype.url', {
        get: function (c) {
          try {
            var raw = c.get();
            return raw ? (realFrom(raw) || raw) : raw;
          } catch (e) { return c.get(); }
        }
      });
    }
  } catch (e) {}

  try {
        var crossTop = false;
    try {
      if (self.top !== self) {
        try { if (self.parent.location.origin !== PROXY_ORIGIN) crossTop = true; }
        catch (e) { crossTop = true; }
      }
    } catch (e) { crossTop = true; }
    if (crossTop) {
      try { SN.od(self, 'top', { get: function () { return self; }, configurable: true }); } catch (e) {}
    }
  } catch (e) {}

  try {
    if ('origin' in self) {
      SN.od(self, 'origin', {
        get: function () {
          try { var u = realUrlObj(); return u ? u.origin : (REAL_ORIGIN || PROXY_ORIGIN); }
          catch (e) { return REAL_ORIGIN || PROXY_ORIGIN; }
        },
        configurable: true
      });
    }
    if (self.document && 'origin' in self.document) {
      SN.od(self.document, 'origin', {
        get: function () {
          try { var u = realUrlObj(); return u ? u.origin : (REAL_ORIGIN || PROXY_ORIGIN); }
          catch (e) { return REAL_ORIGIN || PROXY_ORIGIN; }
        },
        configurable: true
      });
    }
  } catch (e) {}

    try {
    var delGlobal = function (name) {
      try {
        var split = name.split('.');
        var prop = split.pop();
        var target = split.reduce(function (a, b) { return a ? a[b] : null; }, self);
        if (!target) return;
        try { delete target[prop]; } catch (e) { try { SN.od(target, prop, { value: undefined, configurable: true }); } catch (e2) {} }
      } catch (e) {}
    };
    ['BarcodeDetector', 'FaceDetector', 'TextDetector'].forEach(delGlobal);
    try { if (self.ServiceWorkerRegistration) try { delete self.ServiceWorkerRegistration.prototype.sync; } catch (e) {} } catch (e) {}
    ['IdleDetector', 'Presentation', 'PresentationReceiver', 'Bluetooth', 'BluetoothDevice', 'ContactAddress', 'NavigateEvent', 'NavigationActivation'].forEach(delGlobal);
    ['presentation', 'hid', 'bluetooth', 'contacts', 'windowControlsOverlay', 'joinAdInterestGroup'].forEach(function (p) {
      try { if (self.Navigator && self.Navigator.prototype) try { delete self.Navigator.prototype[p]; } catch (e) {} } catch (e) {}
    });
  } catch (e) {}

    try {
    var NP = self.Navigator && self.Navigator.prototype;
    if (NP && typeof NP.registerProtocolHandler === 'function') {
      def(NP, 'registerProtocolHandler', { value: function () { return undefined; }, writable: true, configurable: true });
      if (typeof NP.unregisterProtocolHandler === 'function') {
        def(NP, 'unregisterProtocolHandler', { value: function () { return undefined; }, writable: true, configurable: true });
      }
    }
  } catch (e) {}

    try {
    if (self.navigation && typeof self.navigation.addEventListener === 'function') {
      self.navigation.addEventListener('navigate', function (e) {
        try {
          var dest = e.destination && e.destination.url;
          if (!dest) return;
          if (dest.indexOf(PROXY_ORIGIN) === 0) return;
          e.preventDefault();
          self.location.assign(toProxy(dest));
        } catch (err) {}
      });
    }
  } catch (e) {}
}

function hookDomEvents() {
  try {
    var doc = self.document;
    if (!doc) return;
    var lastGesture = 0;
    doc.addEventListener('pointerdown', function () { try { lastGesture = SN.now(); } catch (e) {} }, true);
    self.addEventListener('popstate', function () { try { reportUrlSoon(); } catch (e) {} });
    doc.addEventListener('click', function (e) {
      try {
        if (e.defaultPrevented) return;
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        var h = a.getAttribute('href') || '';
        if (!h || h.charAt(0) === '#') return;
        if (/^(javascript|mailto|tel|data):/i.test(h)) return;
        e.preventDefault();
        var dest = toProxy(h);
        var tgt = a.getAttribute('target');
        if (tgt && tgt !== '_self') { self.open(dest, tgt, 'noopener,noreferrer'); }
        else { self.location.assign(dest); }
      } catch (err) {}
    }, false);
    doc.addEventListener('submit', function (e) {
      try {
        if (e.defaultPrevented) return;
        var f = e.target;
        if (!f) return;
        var submitter = e.submitter || null;
        var action = submitter && submitter.getAttribute ? submitter.getAttribute('formaction') : '';
        if (!action) action = f.getAttribute('action');
        if (!action) action = String(f.action || '');
        if (!action) action = currentRealUrl();
        var proxied = toProxyForm(action);
        e.preventDefault();
        f.setAttribute(HIDDEN + 'action', action);
        f.setAttribute('action', proxied);
        f.submit();
      } catch (err) {}
    }, false);
  } catch (e) {}
}

var mo = null;
var observerDisabled = false;
var pendingSet = null;
var scheduled = false;
var FLUSH_BUDGET_MS = 8;
var flushStrikes = 0;

var MO_SELECTOR = 'script[src],img[src],iframe[src],link[href],a[href],form[action],' +
  'object[data],embed[src],button[formaction],input[formaction],textarea[formaction],input[src],track[src],frame[src],' +
  'video[src],video[poster],audio[src],source[src],source[srcset],img[srcset],link[imagesrcset]';

function rewriteOneElement(el) {
  if (!el || !el.tagName || !el.getAttribute) return;
  try {
    var tag = el.tagName.toUpperCase();
    try {
      ['src', 'href', 'data', 'action', 'formaction', 'poster'].forEach(function (attr) {
        var actual = SN.rawGetAttr ? SN.rawGetAttr(el, attr) : el.getAttribute(attr);
        if (actual && hzpIsProxiedUrl(actual)) return;
        var raw = el.getAttribute(attr);
        if (!raw) return;
        if (realFrom(raw)) return;
        if (!shouldProxyRef(raw)) return;
        var proxied = pickProxied(raw, tag, attr, pickTypeValue(el));
        if (proxied === raw) return;
        if (SN.rawGetAttr) {
          var cur = SN.rawGetAttr(el, attr);
          if (cur === proxied) {
            if (SN.rawGetAttr(el, HIDDEN + attr) !== raw && SN.rawSetAttr) SN.rawSetAttr(el, HIDDEN + attr, raw);
            return;
          }
        }
        el.setAttribute(HIDDEN + attr, raw);
        el.setAttribute(attr, proxied);
      });
    } catch (e) {}
    if (tag === 'IMG' || tag === 'SOURCE') {
      try {
        var ss = el.getAttribute('srcset');
        if (ss) {
          var proxied2 = srcsetValue(ss);
          if (proxied2 !== ss) {
            var cur2 = SN.rawGetAttr ? SN.rawGetAttr(el, 'srcset') : null;
            if (cur2 !== proxied2) {
              if (SN.rawSetAttr) SN.rawSetAttr(el, HIDDEN + 'srcset', ss); else el.setAttribute(HIDDEN + 'srcset', ss);
              el.setAttribute('srcset', proxied2);
            }
          }
        }
      } catch (e) {}
    }
    if (tag === 'LINK') {
      try {
        var iss = el.getAttribute('imagesrcset');
        if (iss) {
          var proxied3 = srcsetValue(iss);
          if (proxied3 !== iss) {
            var cur3 = SN.rawGetAttr ? SN.rawGetAttr(el, 'imagesrcset') : null;
            if (cur3 !== proxied3) {
              if (SN.rawSetAttr) SN.rawSetAttr(el, HIDDEN + 'imagesrcset', iss); else el.setAttribute(HIDDEN + 'imagesrcset', iss);
              el.setAttribute('imagesrcset', proxied3);
            }
          }
        }
      } catch (e) {}
    }
    if (tag === 'STYLE') {
      try {
        var css = el.textContent;
        if (css && css.indexOf('url(') !== -1) {
          var rewritten = rewriteCssStr(css);
          if (rewritten !== css) el.textContent = rewritten;
        }
      } catch (e) {}
    }
  } catch (e) {}
}

function flushObserver() {
  scheduled = false;
  var start = SN.now();
  pendingSet.forEach(function (n) {
    try {
      if (!n || n.nodeType !== 1 || !n.isConnected) return;
      rewriteOneElement(n);
      var q = n.querySelectorAll(MO_SELECTOR);
      if (q) { for (var i = 0; i < q.length; i++) rewriteOneElement(q[i]); }
    } catch (e) {}
  });
  pendingSet.clear();
  var used = SN.now() - start;
  var loading = false;
  try { loading = !!(self.document && self.document.readyState === 'loading'); } catch (e) {}
  if (!loading && used > FLUSH_BUDGET_MS * 4) {
    flushStrikes++;
    if (flushStrikes >= 4) {
      observerDisabled = true;
      try { if (mo) mo.disconnect(); } catch (e) {}
    }
  } else {
    flushStrikes = 0;
  }
}
function scheduleFlush() {
  if (scheduled || observerDisabled) return;
  scheduled = true;
  var sched = self.requestIdleCallback || self.requestAnimationFrame;
  if (typeof sched !== 'function') sched = function (fn) { return SN.setTimeout(fn, 0); };
  sched(function () { flushObserver(); });
}
function bootObserver() {
  try {
    pendingSet = new SN.Set();
    mo = new MutationObserver(function (muts) {
      if (observerDisabled) return;
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === 'attributes') {
          try { if (m.target) pendingSet.add(m.target); } catch (e) {}
          continue;
        }
        var added = m.addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n && n.nodeType === 1) { try { pendingSet.add(n); } catch (e) {} }
        }
      }
      if (pendingSet.size) scheduleFlush();
    });
    if (self.document && self.document.documentElement) {
      mo.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['src', 'href', 'action', 'data', 'formaction', 'poster', 'srcset', 'imagesrcset']
      });
    }
  } catch (e) { mo = null; }
  try {
    setInterval(function () {
      try {
        var nodes = document.querySelectorAll('iframe[src],frame[src],script[src],link[href],object[data],embed[src],video[src],audio[src],source[src],img[src],img[srcset],link[imagesrcset]');
        for (var i = 0; i < nodes.length; i++) rewriteOneElement(nodes[i]);
      } catch (e) {}
    }, 1500);
  } catch (e) {}
  try {
    setInterval(function () {
      try {
        var frames = document.querySelectorAll('iframe[src],frame[src]');
        for (var i = 0; i < frames.length; i++) {
          var f = frames[i];
          var raw = SN.rawGetAttr ? SN.rawGetAttr(f, 'src') : f.getAttribute('src');
          if (!raw || hzpIsProxiedUrl(raw) || !shouldProxyRef(raw)) continue;
          var proxied = pickProxied(raw, 'IFRAME', 'src', '');
          if (!proxied || proxied === raw) continue;
          if (SN.rawSetAttr) {
            SN.rawSetAttr(f, HIDDEN + 'src', raw);
            SN.rawSetAttr(f, 'src', proxied);
          } else {
            f.setAttribute(HIDDEN + 'src', raw);
            f.setAttribute('src', proxied);
          }
        }
      } catch (e) {}
    }, 200);
  } catch (e) {}
}
function styleElementWatcher() {
  try {
    var obs = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var nodes = muts[i].addedNodes;
        for (var j = 0; j < nodes.length; j++) {
          var n = nodes[j];
          if (!n || n.nodeType !== 1) continue;
          if (n.tagName === 'STYLE') {
            try { if (n.textContent && n.textContent.indexOf('url(') !== -1) n.textContent = rewriteCssStr(n.textContent); } catch (e) {}
          } else if (n.tagName === 'LINK' && n.getAttribute('rel') === 'stylesheet') {
            try {
              var h = n.getAttribute('href');
              if (h && !realFrom(h) && shouldProxyRef(h)) n.setAttribute('href', toProxy(h));
            } catch (e) {}
          }
        }
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
}

var subscribedOrigins = new SN.Set();
var reportTimer = null;
var lastReportedHref = '';

function reportUrlNow() {
  try {
    if (self.parent === self) return;
    var proxiedHref = '';
    try { if (PRISTINE_LOC.href) proxiedHref = PRISTINE_LOC.href.get.call(NATIVE_LOC); } catch (e) { try { proxiedHref = self.location.href; } catch (e2) {} }
    var real = realFrom(proxiedHref) || '';
    lastReportedHref = real;
    var msg = { type: 'hzp-urlchange', url: proxiedHref, real: real };
    var pOrigin = null;
    try { pOrigin = self.parent.location.origin; } catch (e) { pOrigin = null; }
    try {
      if (SN.rawPost) {
        if (pOrigin === PROXY_ORIGIN) SN.oreflect.call(SN.rawPost, self.parent, [msg, pOrigin]);
        subscribedOrigins.forEach(function (o) { SN.oreflect.call(SN.rawPost, self.parent, [msg, o]); });
      } else {
        if (pOrigin === PROXY_ORIGIN) self.parent.postMessage(msg, pOrigin);
        subscribedOrigins.forEach(function (o) { self.parent.postMessage(msg, o); });
      }
    } catch (e) {}
  } catch (e) {}
}
function reportUrlSoon() {
  if (reportTimer) return;
  reportTimer = SN.setTimeout(function () {
    reportTimer = null;
    reportUrlNow();
  }, 100);
}
function bootUrlSync() {
  try {
    self.addEventListener('message', function (e) {
      var d = e && e.data;
      if (d && d.type === 'hzp-subscribe') {
        subscribedOrigins.add(e.origin);
        try {
          if (SN.rawPost) SN.oreflect.call(SN.rawPost, e.source, [{ type: 'hzp-subscribed' }, '*']);
          else e.source.postMessage({ type: 'hzp-subscribed' }, '*');
        } catch (_) {}
        reportUrlNow();
      }
    });
    if (self.parent && self.parent !== self) {
      try { self.setTimeout(reportUrlNow, 0); } catch (e) {}
      setInterval(function () {
        try {
          var href = PRISTINE_LOC.href.get.call(NATIVE_LOC);
          var r = realFrom(href);
          if (r !== lastReportedHref) reportUrlNow();
        } catch (e) {}
      }, 500);
    }
  } catch (e) {}
}

function scrubGameframePromo() {
  try {
    var gfHost = '';
    try { gfHost = new SN.URL(REAL_ORIGIN).hostname; } catch (e) {}
    if (gfHost !== 'games.crazygames.com') return;
    function kill() {
      try {
        var el = document.getElementById('external-playMoreGames-link');
        if (!el) return;
        var target = null;
        try { target = el.closest('[class*="footer"]'); } catch (e) {}
        (target || el).remove();
      } catch (e) {}
    }
    kill();
    try {
      if (self.MutationObserver && document.documentElement) {
        new MutationObserver(kill).observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch (e) {}
    setInterval(kill, 1000);
  } catch (e) {}
}
function registerInterceptWorker() {
  try {
    if (HZP_CLIENT_CFG && HZP_CLIENT_CFG.xbox === true) return;
    var sw = self.navigator && self.navigator.serviceWorker;
    if (!sw) return;
    var ver = String(HZP_VER || '');
    var swOrigin = String(PROXY_ORIGIN || self.location.origin);
    while (swOrigin.slice(-1) === '/') swOrigin = swOrigin.slice(0, -1);
    var swUrl = swOrigin + '/sw.js' + (ver ? '?v=' + encodeURIComponent(ver) : '');
    var target = '';
    try { target = currentRealUrl(); } catch (e) {}
    sw.register(swUrl, { scope: swOrigin + '/' }).then(function (reg) {
      function post() {
        try {
          if (target && sw.controller) sw.controller.postMessage({ type: 'hzp-target', target: target });
          var worker = reg.active || reg.waiting || reg.installing;
          if (target && worker) worker.postMessage({ type: 'hzp-target', target: target });
        } catch (e) {}
      }
      post();
      try { reg.addEventListener('updatefound', post); } catch (e) {}
      var key = '__hzp_sw_reload';
      var done = false;
      try { done = self.sessionStorage && self.sessionStorage.getItem(key) === '1'; } catch (e) {}
      if (!done) {
        sw.addEventListener('controllerchange', function () {
          try { if (self.sessionStorage) self.sessionStorage.setItem(key, '1'); } catch (e) {}
          try { self.location.reload(); } catch (e) {}
        });
      }
    }).catch(function () {});
  } catch (e) {}
}

function installAllWindows() {
  try { scrubGameframePromo(); } catch (e) {}
  try { overlayLocation(); } catch (e) {}
  try { hookHistory(); } catch (e) {}
  try { hookElementAttrs(); } catch (e) {}
  try { hookUrlProperties(); } catch (e) {}
  try { hookHtmlStrings(); } catch (e) {}
  try { hookDocument(); } catch (e) {}
  try { hookDocumentWrite(); } catch (e) {}
  try { hookPostMessage(); } catch (e) {}
  try { hookUserAgent(); } catch (e) {}
  try { hookCookies(); } catch (e) {}
  try { isolateStorages(); } catch (e) {}
  try { hookCss(); } catch (e) {}
  try { hookRequests(); } catch (e) {}
  try { hookWindow(); } catch (e) {}
  try { hookDomEvents(); } catch (e) {}
  try { hookFrames(); } catch (e) {}
  try { bootObserver(); } catch (e) {}
  try { styleElementWatcher(); } catch (e) {}
  try { bootUrlSync(); } catch (e) {}
  try { hardenGlobals(); } catch (e) {}
}

try { registerInterceptWorker(); } catch (e) {}
installAllWindows();
try { self.HZP = { href: function () { return currentRealUrl(); }, proxy: toProxy, unproxy: realFrom, loc: function (p) { try { return self.__hzpLoc(String(p)); } catch (e) { return ''; } } }; } catch (e) {}
})();
`;
HZP_CLIENT_SRC = HZP_CLIENT_SRC.replace('"use strict";', '"use strict";\n' + HZP_CLIENT_MODULE_PATCH);

function buildEngineConfigScript(proxyOrigin) {
  var eo = JSON.stringify(String(proxyOrigin || ''));
  return '<script>(function(){var EO=' + eo + ';' +
    'function rw(o){if(!o||typeof o!=="object")return;for(var k in o){try{var v=o[k];' +
    'if(typeof v==="string"&&/^https?:\\/\\//i.test(v)){var h="";try{h=new URL(v).hostname}catch(e){}' +
    'if(/(^|\\.)(game-files|ssl-files|static-files|files)\\.crazygames\\.com$/i.test(h))o[k]=(typeof globalThis.__hzpProxyUrlFor==="function"?globalThis.__hzpProxyUrlFor(v,EO):EO+"/?"+encodeURI(String(v)).replace(/&/g,"%26").replace(/#/g,"%23")+"&encode=false");' +
    '}}catch(e){}}}' +
    'window.addEventListener("message",function(e){var d=e.data;if(!d||d.type!=="unity2020config")return;rw(d.loaderOptions);rw(d.unityConfig);},true);' +
    '})();<' + '/script>';
}
function hzpClientUrl(proxyOrigin) {
  var base = String(proxyOrigin == null ? '' : proxyOrigin).replace(/\/+$/, '');
  var version = String(HZP.CLIENT_VERSION).replace(/[^0-9A-Za-z._-]/g, '');
  var path = HZP_CLIENT_PATH + (version ? '?v=' + version : '');
  return base ? base + path : path;
}
function buildClientScript(realBase, realOrigin, proxyOrigin) {
  var clientUrl = hzpClientUrl(proxyOrigin);
  var hzpXbox = false;
  try { hzpXbox = /(^|\.)play\.xbox\.com$/i.test(new URL(realOrigin || realBase).hostname); } catch (e) {}
  var config = '{"base":' + jsonSafeScript(realBase) +
    ',"origin":' + jsonSafeScript(realOrigin) +
    ',"proxy":' + jsonSafeScript(proxyOrigin) +
    ',"engine":' + jsonSafeScript(HZP.ENGINE_HOST) +
    ',"force":' + (HZP.FORCE_REMOTE ? 'true' : 'false') +
    ',"ver":' + jsonSafeScript(String(HZP.CLIENT_VERSION).replace(/[^0-9A-Za-z._-]/g, '')) +
    ',"url":' + jsonSafeScript(clientUrl) +
    ',"xbox":' + (hzpXbox ? 'true' : 'false') + '}';
  return '<script>' + REWRITE_GUARD + 'self.__HZP_CLIENT_CONFIG=' + config + ';try{var _hs=document.currentScript;_hs&&_hs.parentNode&&_hs.parentNode.removeChild(_hs);}catch(e){}<' + '/script>' +
    '<script src="' + escapeHtmlAttr(clientUrl) + '"></script>';
}
function jsonSafeScript(v) {
  return JSON.stringify(String(v || ''))
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}


function isDirectEmbedHost(absUrl) {
  return false;
}
function pathProxyUrl(target, origin) {
  var base = String(origin == null ? '' : origin).replace(/\/+$/, '');
  if (!base) return String(target);
  var value = String(target == null ? '' : target);
  if (!/^https?:\/\//i.test(value)) return makeProxyUrl(value, false, base);
  return base + '/' + value;
}
function attrProxyUrl(v, realBase, proxyOrigin, preferPath) {
  try {
    if (v == null || String(v).trim() === '') return v;
    if (/^data:(?:text|application)\/(?:javascript|ecmascript)/i.test(v)) return rewriteDataJsUrl(v, realBase, proxyOrigin);
    if (/^(javascript|data|blob|mailto|tel|about):/i.test(v)) return v;
    if (v.charAt(0) === '#' || v.charAt(0) === '?') return v;
    var abs = new URL(v, realBase);
    var p = abs.protocol;
    if (p !== 'http:' && p !== 'https:') return v;
    if (abs.origin === proxyOrigin) {
      if (isProxiedPath(abs.pathname) || abs.pathname === HZP_CLIENT_PATH) return v;
      if ((abs.pathname === '/' || abs.pathname === '') && parseProxyQuery(abs.search)) return v;
    }
    var eo = abs.hostname.indexOf('crazygames.com') === -1 ? null : engineProxyOrigin(abs.href, proxyOrigin, realBase);
    var versioned = verHref(abs.href);
    var usePath = preferPath !== false && !abs.hash;
    if (usePath) return pathProxyUrl(versioned, eo || proxyOrigin);
    var attrUrl = makeProxyUrl(abs.href, false, eo || proxyOrigin);
    if (versioned !== abs.href) attrUrl = addQueryParam(attrUrl, '__hzpv=' + HZP.CLIENT_VERSION);
    return attrUrl;
  } catch (e) { return v; }
}
function srcSetProxy(value, realBase, proxyOrigin) {
  return String(value).split(',').map(function (part) {
    var bits = part.trim().split(/\s+/);
    var url = bits.shift() || '';
    var desc = bits.join(' ');
    if (!url) return desc;
    return attrProxyUrl(url, realBase, proxyOrigin) + (desc ? ' ' + desc : '');
  }).join(', ');
}

var HR_URL_RULES = [
  ['a[href]', 'href'], ['area[href]', 'href'], ['link[href]', 'href'], ['image[href]', 'href'],
  ['image[xlink:href]', 'xlink:href'], ['use[xlink:href]', 'xlink:href'],
  ['use[href]', 'href'], ['textPath[href]', 'href'], ['mpath[href]', 'href'],
  ['feImage[href]', 'href'], ['animate[href]', 'href'], ['animateMotion[href]', 'href'],
  ['animateTransform[href]', 'href'], ['set[href]', 'href'], ['discard[href]', 'href'],
  ['linearGradient[href]', 'href'], ['radialGradient[href]', 'href'],
  ['pattern[href]', 'href'], ['filter[href]', 'href'],
  ['embed[src]', 'src'], ['img[src]', 'src'], ['frame[src]', 'src'], ['input[src]', 'src'],
  ['track[src]', 'src'], ['script[src]', 'src'], ['iframe[src]', 'src'],
  ['video[src]', 'src'], ['video[poster]', 'poster'], ['audio[src]', 'src'], ['source[src]', 'src'],
  ['object[data]', 'data'],
  ['form[action]', 'action'],
  ['button[formaction]', 'formaction'], ['input[formaction]', 'formaction'], ['textarea[formaction]', 'formaction']
];

var HZP_TAG_ATTR_RULES = {};
HR_URL_RULES.forEach(function (rule) {
  var match = /^([^\[]+)\[([^\]]+)\]$/.exec(rule[0]);
  if (!match) return;
  var tagName = match[1].toLowerCase();
  if (!HZP_TAG_ATTR_RULES[tagName]) HZP_TAG_ATTR_RULES[tagName] = [];
  HZP_TAG_ATTR_RULES[tagName].push(match[2].toLowerCase());
});

function decodeHtmlAttrValue(value) {
  return String(value == null ? '' : value).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, function (all, code) {
    var key = String(code).toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos') return "'";
    if (key === 'nbsp') return '\u00a0';
    if (key.charAt(0) === '#') {
      var number = key.charAt(1) === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      if (number >= 0 && number <= 0x10ffff) {
        try { return String.fromCodePoint(number); } catch (e) {}
      }
    }
    return all;
  });
}

function escapeHtmlAttrValue(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function findHtmlTagEnd(html, start) {
  var quote = '';
  for (var i = start; i < html.length; i++) {
    var ch = html.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseHtmlStartTag(raw) {
  var nameMatch = /^<\s*([^\s/>]+)/.exec(raw);
  if (!nameMatch) return null;
  var tagName = nameMatch[1];
  var rest = raw.slice(nameMatch[0].length);
  if (rest.charAt(rest.length - 1) === '>') rest = rest.slice(0, -1);
  var selfClosing = /\/\s*$/.test(rest);
  if (selfClosing) rest = rest.replace(/\/\s*$/, '');
  var attrs = [];
  var i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest.charAt(i))) i++;
    if (i >= rest.length) break;
    var nameStart = i;
    while (i < rest.length && !/[\s=]/.test(rest.charAt(i)) && rest.charAt(i) !== '/') i++;
    var name = rest.slice(nameStart, i);
    if (!name) { i++; continue; }
    while (i < rest.length && /\s/.test(rest.charAt(i))) i++;
    var hasValue = false;
    var value = '';
    var rawValue = '';
    var quote = '';
    if (rest.charAt(i) === '=') {
      hasValue = true;
      i++;
      while (i < rest.length && /\s/.test(rest.charAt(i))) i++;
      var q = rest.charAt(i);
      if (q === '"' || q === "'") {
        quote = q;
        i++;
        var quotedStart = i;
        while (i < rest.length && rest.charAt(i) !== q) i++;
        rawValue = rest.slice(quotedStart, i);
        value = decodeHtmlAttrValue(rawValue);
        if (rest.charAt(i) === q) i++;
      } else {
        var unquotedStart = i;
        while (i < rest.length && !/\s/.test(rest.charAt(i))) i++;
        rawValue = rest.slice(unquotedStart, i);
        value = decodeHtmlAttrValue(rawValue);
      }
    }
    attrs.push({ name: name, value: value, rawValue: rawValue, hasValue: hasValue, quote: quote, changed: false });
  }
  return { tagName: tagName, attrs: attrs, selfClosing: selfClosing };
}

function findHtmlAttr(attrs, name) {
  var lower = String(name).toLowerCase();
  for (var i = 0; i < attrs.length; i++) {
    if (String(attrs[i].name).toLowerCase() === lower) return attrs[i];
  }
  return null;
}

function setHtmlAttr(attrs, name, value) {
  var attr = findHtmlAttr(attrs, name);
  if (!attr) {
    attrs.push({ name: name, value: String(value), rawValue: '', hasValue: true, quote: '"', changed: true });
    return;
  }
  if (attr.value !== String(value)) {
    attr.value = String(value);
    attr.hasValue = true;
    attr.changed = true;
  }
}

function removeHtmlAttr(attrs, name) {
  var lower = String(name).toLowerCase();
  for (var i = attrs.length - 1; i >= 0; i--) {
    if (String(attrs[i].name).toLowerCase() === lower) attrs.splice(i, 1);
  }
}

function serializeHtmlStartTag(tag) {
  var html = '<' + tag.tagName;
  for (var i = 0; i < tag.attrs.length; i++) {
    var attr = tag.attrs[i];
    if (!attr.hasValue) {
      html += ' ' + attr.name;
      continue;
    }
    if (!attr.changed && attr.rawValue !== undefined) {
      var quote = attr.quote || '"';
      html += ' ' + attr.name + '=' + quote + attr.rawValue + quote;
    } else {
      html += ' ' + attr.name + '="' + escapeHtmlAttrValue(attr.value) + '"';
    }
  }
  if (tag.selfClosing) html += ' /';
  return html + '>';
}

function rewriteHtmlStartTag(tag, realBase, proxyOrigin) {
  var tagName = String(tag.tagName || '').toLowerCase();
  var attrs = tag.attrs;
  if (tagName === 'meta') {
    var httpEquiv = findHtmlAttr(attrs, 'http-equiv');
    var equivValue = httpEquiv && httpEquiv.hasValue ? String(httpEquiv.value).toLowerCase() : '';
    if (equivValue === 'content-security-policy' || equivValue === 'content-security-policy-report-only' ||
        equivValue === 'x-content-security-policy' || equivValue === 'x-webkit-csp') {
      return null;
    }
    if (equivValue === 'refresh') {
      var contentAttr = findHtmlAttr(attrs, 'content');
      if (contentAttr && contentAttr.hasValue) {
        var rewrittenRefresh = rewriteMetaRefresh(contentAttr.value, realBase, proxyOrigin);
        if (rewrittenRefresh) setHtmlAttr(attrs, 'content', rewrittenRefresh);
      }
    }
  }
  var attrRules = HZP_TAG_ATTR_RULES[tagName];
  if (attrRules) {
    for (var ruleIndex = 0; ruleIndex < attrRules.length; ruleIndex++) {
      var attrName = attrRules[ruleIndex];
      var attr = findHtmlAttr(attrs, attrName);
      if (!attr || !attr.hasValue || !attr.value) continue;
      var preferPath = true;
      var proxied = attrProxyUrl(attr.value, realBase, proxyOrigin, preferPath);
      if (proxied !== attr.value) setHtmlAttr(attrs, attrName, proxied);
    }
  }
  if (tagName === 'img' || tagName === 'source') {
    var srcset = findHtmlAttr(attrs, 'srcset');
    if (srcset && srcset.hasValue && srcset.value) setHtmlAttr(attrs, 'srcset', srcSetProxy(srcset.value, realBase, proxyOrigin));
  }
  if (tagName === 'link') {
    var imageSrcset = findHtmlAttr(attrs, 'imagesrcset');
    if (imageSrcset && imageSrcset.hasValue && imageSrcset.value) setHtmlAttr(attrs, 'imagesrcset', srcSetProxy(imageSrcset.value, realBase, proxyOrigin));
  }
  if (tagName === 'a') {
    var target = findHtmlAttr(attrs, 'target');
    if (target && target.hasValue) {
      var targetValue = String(target.value).trim();
      if (targetValue === '_top' || targetValue === '_unfencedTop' || targetValue === '_parent') {
        setHtmlAttr(attrs, 'target', '_self');
      }
    }
  }
  if (tagName === 'iframe' || tagName === 'frame') {
    var srcdoc = findHtmlAttr(attrs, 'srcdoc');
    if (srcdoc && srcdoc.hasValue && srcdoc.value) {
      try {
        var innerOrigin = '';
        try { innerOrigin = new URL(realBase).origin; } catch (eInnerOrigin) {}
        var innerHead = '<base href="' + escapeHtmlAttr(realBase) + '">' + buildClientScript(realBase, innerOrigin, proxyOrigin);
        setHtmlAttr(attrs, 'srcdoc', injectInHead(rewriteHtmlDocument(srcdoc.value, realBase, proxyOrigin), innerHead));
      } catch (eSrcdoc) {}
    }
  }
  if (tagName === 'iframe') {
    removeHtmlAttr(attrs, 'csp');
    removeHtmlAttr(attrs, 'credentialless');
    removeHtmlAttr(attrs, 'sandbox');
  }
  var styleAttr = findHtmlAttr(attrs, 'style');
  if (styleAttr && styleAttr.hasValue && String(styleAttr.value).indexOf('url(') !== -1) {
    setHtmlAttr(attrs, 'style', rewriteCssUrls(styleAttr.value, realBase, proxyOrigin));
  }
  removeHtmlAttr(attrs, 'integrity');
  removeHtmlAttr(attrs, 'nonce');
  return serializeHtmlStartTag(tag);
}

function rewriteHtmlDocument(html, realBase, proxyOrigin) {
  var source = String(html == null ? '' : html);
  var out = '';
  var i = 0;
  var isScratch = false;
  try { isScratch = /(^|\.)scratch\.mit\.edu$/i.test(new URL(realBase).hostname); } catch (e) {}
  while (i < source.length) {
    var lt = source.indexOf('<', i);
    if (lt < 0) {
      out += source.slice(i);
      break;
    }
    out += source.slice(i, lt);
    if (source.slice(lt, lt + 4) === '<!--') {
      var commentEnd = source.indexOf('-->', lt + 4);
      if (commentEnd < 0) { out += source.slice(lt); break; }
      out += source.slice(lt, commentEnd + 3);
      i = commentEnd + 3;
      continue;
    }
    if (source.slice(lt, lt + 9).toLowerCase() === '<![cdata[') {
      var cdataEnd = source.indexOf(']]>', lt + 9);
      if (cdataEnd < 0) { out += source.slice(lt); break; }
      out += source.slice(lt, cdataEnd + 3);
      i = cdataEnd + 3;
      continue;
    }
    var next = source.charAt(lt + 1);
    if (next === '!' || next === '?') {
      var declarationEnd = source.indexOf('>', lt + 2);
      if (declarationEnd < 0) { out += source.slice(lt); break; }
      out += source.slice(lt, declarationEnd + 1);
      i = declarationEnd + 1;
      continue;
    }
    if (next === '/' || !/[a-zA-Z]/.test(next)) {
      if (next === '/') {
        var closeEnd = findHtmlTagEnd(source, lt + 2);
        if (closeEnd < 0) { out += source.slice(lt); break; }
        out += source.slice(lt, closeEnd + 1);
        i = closeEnd + 1;
      } else {
        out += '<';
        i = lt + 1;
      }
      continue;
    }
    var tagEnd = findHtmlTagEnd(source, lt + 1);
    if (tagEnd < 0) { out += source.slice(lt); break; }
    var rawTag = source.slice(lt, tagEnd + 1);
    var parsedTag = parseHtmlStartTag(rawTag);
    if (!parsedTag) { out += rawTag; i = tagEnd + 1; continue; }
    var tagName = String(parsedTag.tagName || '').toLowerCase();
    var rewrittenTag = rewriteHtmlStartTag(parsedTag, realBase, proxyOrigin);
    i = tagEnd + 1;
    if (rewrittenTag == null) continue;
    out += rewrittenTag;
    if (tagName === 'plaintext') {
      out += source.slice(i);
      break;
    }
    if (tagName === 'script' || tagName === 'style' || tagName === 'textarea' || tagName === 'title' || tagName === 'xmp') {
      var closePattern = new RegExp('</' + tagName + '\\s*>', 'i');
      var remainder = source.slice(i);
      var closeMatch = closePattern.exec(remainder);
      if (!closeMatch) { out += remainder; break; }
      var rawContent = remainder.slice(0, closeMatch.index);
      if (tagName === 'style') rawContent = rewriteCssUrls(rawContent, realBase, proxyOrigin);
      if (tagName === 'script' && !/(?:^|\s)src\s*=/i.test(rawTag)) {
        if (/\btype\s*=\s*(?:"importmap"|'importmap'|importmap)/i.test(rawTag)) {
          rawContent = rewriteImportMapContent(rawContent, realBase, proxyOrigin);
        } else if (scriptNeedsRewrite(rawContent)) {
          rawContent = rewriteJsSource(rawContent, realBase, proxyOrigin);
          if (isScratch) rawContent = rewriteScratchLocationPath(rawContent);
        }
      }
      out += rawContent + closeMatch[0];
      i += closeMatch.index + closeMatch[0].length;
    }
  }
  try {
    if (/(^|\.)play\.xbox\.com$/i.test(new URL(realBase).hostname)) {
      out = out.replace(/<link\b[^>]*\brel\s*=\s*["']?manifest["']?[^>]*>/gi, function (tag) {
        return tag.replace(/\bhref\s*=\s*(["'])(?:https?:\/\/[^"']*?\/https?:\/\/play\.xbox\.com)?(\/[^"']*)\1/i, 'href=$1$2$1');
      });

      var ssrMatch = out.match(/<script\b[^>]*\bid=["']__SSR_LOADER_DATA__["'][^>]*>[\s\S]*?<\/script>/i);
      if (ssrMatch) {
        var ssrTag = ssrMatch[0].replace(/"origin":"https:\/\/play\.xbox\.com"/g, '"origin":"' + proxyOrigin + '/https://play.xbox.com"');
        out = out.replace(ssrMatch[0], ssrTag);
      }
      var hzpModuleTag = out.match(/<script\b[^>]*\btype=["']module["'][^>]*>/i);
      if (hzpModuleTag) {
        var hzpScripts = out.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
        var hzpEnqueue = null, hzpClose = null, hzpController = null;
        for (var hsi = 0; hsi < hzpScripts.length; hsi++) {
          if (/streamController\.enqueue\(/.test(hzpScripts[hsi])) hzpEnqueue = hzpScripts[hsi];
          if (/streamController\.close\(\)/.test(hzpScripts[hsi])) hzpClose = hzpScripts[hsi];
          if (/__reactRouterContext\.stream\s*=\s*new ReadableStream/.test(hzpScripts[hsi])) hzpController = hzpScripts[hsi];
        }
        if (hzpEnqueue) {
          if (hzpController) out = out.replace(hzpController, '');
          out = out.replace(hzpEnqueue, '');
          if (hzpClose) out = out.replace(hzpClose, '');
          out = out.replace(hzpModuleTag[0], function () { return (hzpController || '') + hzpEnqueue + (hzpClose || '') + hzpModuleTag[0]; });
        }
      }
    }
  } catch (e) {}
  return injectInHead(out, '<script>' + REWRITE_GUARD + '</script>');
}


function hzpCanRetryUpstream(request, fetchOpts) {
  return (request.method === 'GET' || request.method === 'HEAD') && !(fetchOpts && fetchOpts.body);
}





async function hzpFetchUpstream(target, opts, canRetry) {
  var attempts = canRetry ? 2 : 0;
  var lastError = null;
  for (var attempt = 0; attempt <= attempts; attempt++) {
    var resp;
    try {
      resp = await fetch(target, opts);
    } catch (err) {
      lastError = err;
      if (attempt >= attempts) throw err;
      await new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); });
      continue;
    }
    if (attempt < attempts && (resp.status === 500 || resp.status === 502 || resp.status === 503 || resp.status === 504)) {
      try { if (resp.body) await resp.body.cancel(); } catch (eCancel) {}
      await new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); });
      continue;
    }
    return resp;
  }
  throw lastError || new Error('upstream fetch failed');
}

async function handleRequest(request, runtimeConfig, pathOverride) {
  var url = new URL(request.url);
  var pathname = pathOverride != null ? pathOverride : url.pathname;
  applyRuntimeConfig(runtimeConfig);

  if (request.method === 'GET' && (pathname === '/sw.js' || pathname === '/HyperZWeb-sw.js' || pathname === '/__hz_sw.js')) {
    if (pathname === '/sw.js' && url.searchParams.get('kill') === '1') {
      return new Response("self.addEventListener('install',function(){self.skipWaiting()});self.addEventListener('activate',function(e){e.waitUntil((async function(){try{await self.clients.claim()}catch(_){}try{await self.registration.unregister()}catch(_){}})())});", {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Service-Worker-Allowed': '/',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
    var swSrc = pathname === '/sw.js' ? HZP_INTERCEPT_SW_SRC : HZP_SERVICE_WORKER_SRC;
    return new Response(swSrc, {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Service-Worker-Allowed': '/',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }
  if (request.method === 'GET' && pathname === HZP_CLIENT_PATH) {
    return new Response(HZP_CLIENT_SRC, {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  var proxyQuery = null;
  var proxyQueryExtras = '';
  if (pathOverride == null && (pathname === '/' || pathname === '') && url.search) {
    proxyQuery = parseProxyQuery(url.search);
    if (proxyQuery) {
      if (proxyQuery.encoded) {
        var pqHost = '';
        try { pqHost = new URL(proxyQuery.target).hostname; } catch (eQH) { pqHost = ''; }
        if (pqHost && (/^\d{1,3}(\.\d{1,3}){3}$/.test(pqHost) || pqHost.charAt(0) === '[')) {
          return new Response('Invalid URL', { status: 400 });
        }
      }
      proxyQueryExtras = proxyQuery.extras || '';
      pathname = '/' + proxyQuery.target;
      url.search = '';
    }
  }

  if (!proxyQuery && url.searchParams.get('encode') === 'true' && !/^\/(?:proxy\/|https?:\/\/)/i.test(pathname)) {
    var encPath = String(pathname).replace(/^\/+/, '');
    if (encPath) {
      var decTarget = hzVigDecodePath(encPath);
      if (!decTarget || !/^https?:\/\//i.test(decTarget)) {
        return new Response('Invalid URL', { status: 400 });
      }
      var encHost = '';
      try { encHost = new URL(decTarget).hostname; } catch (eH) { encHost = ''; }
      if (encHost && (/^\d{1,3}(\.\d{1,3}){3}$/.test(encHost) || encHost.charAt(0) === '[')) {
        return new Response('Invalid URL', { status: 400 });
      }
      pathname = '/' + decTarget;
      url.search = '';
    }
  }

  if (request.method === 'OPTIONS') {
    var preflightOrigin = request.headers.get('Origin');
    var preflightReqHeaders = request.headers.get('Access-Control-Request-Headers');
    var preflightHeaders = {
      'Access-Control-Allow-Origin': preflightOrigin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': preflightReqHeaders ||
        'Authorization, Content-Type, Accept, Accept-Language, X-Requested-With',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin, Access-Control-Request-Headers'
    };
    if (preflightOrigin) preflightHeaders['Access-Control-Allow-Credentials'] = 'true';
    return new Response(null, { status: 204, headers: preflightHeaders });
  }

  if (pathname === '/' || pathname === '') {
    return new Response('url not specified', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  if (pathname === '/favicon.ico') {
    return new Response(null, { status: 204 });
  }

  if (url.hostname === 'localhost' && String(request.headers.get('sec-fetch-dest') || '').toLowerCase() === 'document') {
    var localOrigin = url.protocol + '//127.0.0.1:' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
    var localTarget = proxyQuery
      ? makeProxyUrl(proxyQuery.target, proxyQuery.encoded, localOrigin)
      : localOrigin + url.pathname + url.search;
    if (proxyQuery && proxyQuery.extras) localTarget = addQueryParam(localTarget, proxyQuery.extras);
    return Response.redirect(localTarget, 302);
  }

  var targetURL = proxyQuery
    ? (proxyQuery.target + (url.hash || ''))
    : parseUniversalURL(pathname, url.search, url.hash);
  if (!targetURL) return new Response('Invalid URL', { status: 400 });
  if (/^wss?:\/\//i.test(targetURL)) {
    return new Response('WebSocket upgrade required', { status: 426, headers: { 'Upgrade': 'websocket' } });
  }
  if (targetURL.indexOf('__hzpv=') !== -1) targetURL = delQueryParam(targetURL, '__hzpv');
  var wrappedFix = normalizeWrappedUrl(targetURL);
  if (wrappedFix) return Response.redirect(makeProxyUrl(wrappedFix, false, url.origin), 302);
  var targetURLObject;
  try { targetURLObject = new URL(targetURL); }
  catch (e) { return new Response('Invalid URL', { status: 400 }); }
  var navDest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (navDest === 'document' || navDest === 'iframe') {
    var navHost = '';
    try { navHost = String(targetURLObject.hostname || '').toLowerCase(); } catch (e) {}
    if (navHost && isAdNavHost(navHost)) return new Response(null, { status: 204 });
  } else if (isAdRequest(targetURL)) return new Response(null, { status: 204 });

  if (proxyQuery && !proxyQuery.encoded && (navDest === 'document' || navDest === 'iframe')) {
    var discordDocHost = '';
    try { discordDocHost = String(targetURLObject.hostname || '').toLowerCase(); } catch (eDiscordDoc) {}
    if (/(^|\.)discord(app)?\.com$/i.test(discordDocHost)) {
      return Response.redirect(url.origin + '/' + targetURL, 302);
    }
  }

  if (HZP.CACHE_ASSETS && !(proxyQuery && proxyQuery.nocache) && request.method === 'GET' && !request.headers.has('cookie') && !request.headers.has('authorization')) {
    var cachedAsset = hzpCacheGet(request.url);
    if (cachedAsset) return cachedAsset;
  }

  var fwdHeaders = new Headers(request.headers);
  var uaRaw = fwdHeaders.get('User-Agent');
  if (!uaRaw || uaRaw.indexOf('Mozilla/5.0') === -1) {
    fwdHeaders.set('User-Agent', HZP.UA);
  } else if (uaRaw.indexOf('HeadlessChrome') !== -1) {
    fwdHeaders.set('User-Agent', uaRaw.replace(/HeadlessChrome\/(\d+)[\d.]*/, 'Chrome/$1.0.0.0'));
  }
  var deHeadless = function (h, brand) {
    if (!h || h.indexOf('HeadlessChrome') === -1) return h;
    return h.replace(/HeadlessChrome/g, brand);
  };
  var chUa = fwdHeaders.get('sec-ch-ua');
  if (chUa) fwdHeaders.set('sec-ch-ua', deHeadless(chUa, 'Google Chrome'));
  var chUaFull = fwdHeaders.get('sec-ch-ua-full-version-list');
  if (chUaFull) fwdHeaders.set('sec-ch-ua-full-version-list', deHeadless(chUaFull, 'Google Chrome'));
  [].concat(Array.from(fwdHeaders.keys())).forEach(function (n) {
    if (n.indexOf('sec-ch-ua-') !== 0) return;
    var hv = (fwdHeaders.get(n) || '').trim();
    if (hv === '' || /^"+$/.test(hv)) fwdHeaders.delete(n);
  });
  ['Host', 'cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-worker',
   'x-forwarded-proto', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip',
   'proxy-authorization', 'proxy-connection', 'connection', 'keep-alive',
   'available-dictionary', 'dictionary-id',
   'te', 'trailer', 'transfer-encoding', 'content-length', 'upgrade'].forEach(function (n) { fwdHeaders.delete(n); });
  var acceptEnc = fwdHeaders.get('accept-encoding');
  if (acceptEnc) {
    var acceptEncClean = acceptEnc.split(',').map(function (v) { return v.trim(); }).filter(function (v) { return v && !/^zstd(?:;|$)/i.test(v); }).join(', ');
    if (acceptEncClean) fwdHeaders.set('accept-encoding', acceptEncClean);
    else fwdHeaders.delete('accept-encoding');
  }

  var refRaw = fwdHeaders.get('Referer');
  var refReal = null;
  if (refRaw) {
    try {
      var refU = new URL(refRaw);



      var refQueryInfo = (refU.pathname === '/' || refU.pathname === '') ? parseProxyQuery(refU.search) : null;
      if (refQueryInfo) {
        if (refU.origin === url.origin) refReal = parseUniversalURL(refU.pathname, refU.search, refU.hash);
      } else {
        var refSearch = refU.search;
        try {
          if (refSearch) {
            var refQuery = new URLSearchParams(refSearch);
            Array.from(refQuery.keys()).forEach(function (k) {
              if (k.indexOf('__hz') === 0) refQuery.delete(k);
            });
            var refQueryStr = refQuery.toString();
            refSearch = refQueryStr ? ('?' + refQueryStr) : '';
          }
        } catch (eRef) {}
        if (refU.origin === url.origin) refReal = parseUniversalURL(refU.pathname, refSearch, refU.hash);
      }
    } catch (e) { refReal = null; }
    if (refReal) {
      try {
        var refRealURL = new URL(refReal);
        if (refRealURL.origin === targetURLObject.origin) fwdHeaders.set('Referer', refRealURL.href);
        else fwdHeaders.set('Referer', refRealURL.origin + '/');
      } catch (eRefReal) { fwdHeaders.delete('Referer'); }
    } else {
      fwdHeaders.delete('Referer');
    }
  }
  if (!refReal) {
    try {
      var lockHost = String(targetURLObject.hostname || '').toLowerCase();
      if (/(^|\.)(game-files|ssl-files|static-files|files)\.crazygames\.com$/.test(lockHost)) {
        refReal = 'https://games.crazygames.com/';
        fwdHeaders.set('Referer', refReal);
      }
    } catch (e) {}
  }

  try {
    if (request.headers.has('sec-fetch-dest')) {
      var tgtOrigin = targetURLObject.origin;
      var initOrigin = null;
      if (refReal) { try { initOrigin = new URL(refReal).origin; } catch (e) { initOrigin = null; } }
      var siteKey = function (origin) {
        var h = new URL(origin).hostname;
        var parts = h.split('.');
        return parts.length > 2 ? parts.slice(-2).join('.') : h;
      };
      var sfSite;
      if (!initOrigin) {
        var incomingSite = String(request.headers.get('sec-fetch-site') || '').toLowerCase();
        if (request.headers.get('sec-fetch-dest') === 'document') sfSite = 'none';
        else if (incomingSite === 'none') sfSite = 'none';
        else sfSite = 'cross-site';
      }
      else if (initOrigin === tgtOrigin) sfSite = 'same-origin';
      else if (siteKey(initOrigin) === siteKey(tgtOrigin)) sfSite = 'same-site';
      else sfSite = 'cross-site';
      fwdHeaders.set('sec-fetch-site', sfSite);
    }
  } catch (e) {}
  var refOriginReal = null;
  try { if (refReal) refOriginReal = new URL(refReal).origin; } catch (eRefOrigin) {}
  var originRaw = fwdHeaders.get('Origin');
  if (originRaw) {
    var originReal = null;
    try {
      if (originRaw === url.origin) {
        if (refOriginReal) originReal = refOriginReal;
      } else {
        var oU = new URL(originRaw);
        if (oU.origin === url.origin) {
          var oTarget = parseUniversalURL(oU.pathname, oU.search, oU.hash);
          if (oTarget) originReal = new URL(oTarget).origin;
        } else {
          originReal = oU.origin;
        }
      }
    } catch (e) { originReal = null; }
    if (originReal) fwdHeaders.set('Origin', originReal);
    else if (String(originRaw).toLowerCase() === 'null') fwdHeaders.set('Origin', 'null');
    else fwdHeaders.set('Origin', refOriginReal || targetURLObject.origin);
  } else if (refOriginReal && refOriginReal !== targetURLObject.origin) {



    var originDest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
    var originMode = String(request.headers.get('sec-fetch-mode') || '').toLowerCase();
    if (originDest === '' || originDest === 'empty' || originMode === 'cors' || originMode === 'same-origin') {
      fwdHeaders.set('Origin', refOriginReal);
    }
  }
  if ((targetURLObject.protocol === 'http:' || targetURLObject.protocol === 'https:') && !fwdHeaders.get('Referer')) {
    
    
    
    try {
      var synthHost = String(targetURLObject.hostname || '').toLowerCase();
      var synthRef = '';
      if (/(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(synthHost)) {
        
        
        synthRef = 'https://www.youtube-nocookie.com/';
      } else if (!/(^|\.)googlevideo\.com$/.test(synthHost)) {
        synthRef = targetURLObject.origin + '/';
      }
      if (synthRef) fwdHeaders.set('Referer', synthRef);
    } catch (eSynthRef) {}
  }

  var host = targetURLObject.hostname;
  if (HZP.COOKIE_ISOLATION) {
    var upstreamCookie = encodeRequestCookie(request.headers.get('cookie'), host);
    if (upstreamCookie) fwdHeaders.set('Cookie', upstreamCookie);
    else fwdHeaders.delete('Cookie');
  } else {
    var mergedCookie = mergeRequestCookie(request.headers.get('cookie'), host);
    if (mergedCookie) fwdHeaders.set('Cookie', mergedCookie);
    else fwdHeaders.delete('Cookie');
  }
  try {
    var hzpHeaderBytes = 0;
    fwdHeaders.forEach(function (hv, hn) { hzpHeaderBytes += hn.length + String(hv).length + 4; });
    if (hzpHeaderBytes > HZP_HEADER_BUDGET) {
      var hzpCk = fwdHeaders.get('Cookie');
      if (hzpCk) {
        var hzpParts = hzpCk.split('; ');
        var hzpOver = hzpHeaderBytes - HZP_HEADER_BUDGET;
        while (hzpParts.length > 1 && hzpOver > 0) {
          hzpOver -= hzpParts.pop().length + 2;
        }
        if (hzpParts.length) fwdHeaders.set('Cookie', hzpParts.join('; '));
        else fwdHeaders.delete('Cookie');
      }
    }
  } catch (eHzpHeaderBudget) {}
  if (/(^|\.)(?:login\.live\.com|login\.microsoftonline\.com)$/i.test(host)) {
    
  }

  if (/(^|\.)discord\.com$/i.test(targetURLObject.hostname) && /\/api\/v\d+\/auth\/(?:login|mfa\/)/i.test(targetURLObject.pathname)) {
    var authCt = String(fwdHeaders.get('Content-Type') || '').toLowerCase();
    if (authCt.indexOf('application/json') === -1) fwdHeaders.set('Content-Type', 'application/json');
  }
  fwdHeaders.delete('x-hzp-code-hash');
  try {
    if (navDest === 'document' && /(^|\.)play\.xbox\.com$/i.test(targetURLObject.hostname)) {
      
    }
  } catch (eHzpDoc) {}
  var secureCk = url.protocol === 'https:' || url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  try {
    var gvHost = String(targetURLObject.hostname || '').toLowerCase();
    var gvPath = String(targetURLObject.pathname || '');
    if (/(^|\.)googlevideo\.com$/i.test(gvHost) && /^\/(?:videoplayback|api\/manifest)/i.test(gvPath)) {
      if (!fwdHeaders.get('Referer')) fwdHeaders.set('Referer', 'https://www.youtube.com/');
      if (!fwdHeaders.get('Origin')) fwdHeaders.set('Origin', 'https://www.youtube.com');
      fwdHeaders.set('Sec-Fetch-Site', 'cross-site');
      fwdHeaders.set('Sec-Fetch-Mode', 'cors');
      fwdHeaders.set('Sec-Fetch-Dest', 'empty');
      fwdHeaders.set('Accept-Encoding', 'identity');
    }
  } catch (eGv) {}
  var fetchOpts = { method: request.method, headers: fwdHeaders, redirect: 'manual' };
  if (navDest === 'document' || navDest === 'iframe' || navDest === 'frame') {
    var navDisp = await hzpNavDispatcher();
    if (navDisp) {
      fetchOpts.dispatcher = navDisp;
      fwdHeaders.set('x-hzp-nav', '1');
    }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    var bodyBytes = null;
    try { bodyBytes = await request.arrayBuffer(); }
    catch (e) { return new Response('Failed to read request body: ' + (e.message || e), { status: 400 }); }
    if (bodyBytes && bodyBytes.byteLength > 0) {
      try {
        if (refReal && /(^|\.)token\.awswaf\.com$/i.test(targetURLObject.hostname) && /\/mp_verify$/.test(targetURLObject.pathname)) {
          var wafRealHost = '';
          try { wafRealHost = new URL(refReal).hostname; } catch (e0) {}
          if (wafRealHost) {
            var wafBody = new TextDecoder().decode(bodyBytes);
            var wafProxies = ['"domain":"' + url.host + '"', '"domain":"' + url.hostname + '"'];
            var wafPatched = wafBody;
            for (var wi = 0; wi < wafProxies.length; wi++) {
              if (wafPatched.indexOf(wafProxies[wi]) !== -1) wafPatched = wafPatched.split(wafProxies[wi]).join('"domain":"' + wafRealHost + '"');
            }
            if (wafPatched !== wafBody) bodyBytes = new TextEncoder().encode(wafPatched);
          }
        }
      } catch (e1) {}
      fwdHeaders.delete('Content-Length');
      fwdHeaders.delete('Transfer-Encoding');
      fetchOpts.body = bodyBytes;
      if (bodyBytes && bodyBytes.byteLength > 0 && /(^|\.)discord\.com$/i.test(targetURLObject.hostname) && /\/api\/v\d+\/auth\/mfa\/totp$/i.test(targetURLObject.pathname)) {
        try {
          var mfaFixBody = JSON.parse(new TextDecoder().decode(bodyBytes));
          var mfaDiag = {
            codeLen: mfaFixBody && typeof mfaFixBody.code === 'string' ? mfaFixBody.code.length : -1,
            ticketLen: mfaFixBody && typeof mfaFixBody.ticket === 'string' ? mfaFixBody.ticket.length : -1,
            idType: mfaFixBody ? typeof mfaFixBody.login_instance_id : 'missing',
            idLen: mfaFixBody && typeof mfaFixBody.login_instance_id === 'string' ? mfaFixBody.login_instance_id.length : 0,
            mapHit: false,
            mapIdLen: 0,
            injected: false
          };
          var mfaFixTicket = mfaFixBody && typeof mfaFixBody.ticket === 'string' ? mfaFixBody.ticket : '';
          if (mfaFixTicket) {
            var mfaFixKey = hzpDiscordAuthFingerprint(new TextEncoder().encode(mfaFixTicket));
            var mfaFixRec = HZP_DISCORD_LOGIN_INSTANCES.get(mfaFixKey);
            mfaDiag.mapHit = !!mfaFixRec;
            mfaDiag.mapIdLen = mfaFixRec && typeof mfaFixRec.id === 'string' ? mfaFixRec.id.length : 0;
            if (mfaFixRec && typeof mfaFixRec.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mfaFixRec.id)) {
              var mfaFixCurrent = mfaFixBody.login_instance_id;
              var mfaFixCurrentValid = typeof mfaFixCurrent === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mfaFixCurrent);
              if (!mfaFixCurrentValid) {
                mfaFixBody.login_instance_id = mfaFixRec.id;
                bodyBytes = new TextEncoder().encode(JSON.stringify(mfaFixBody));
                fwdHeaders.delete('Content-Length');
                fwdHeaders.delete('Transfer-Encoding');
                fetchOpts.body = bodyBytes;
                mfaDiag.injected = true;
              }
            }
          }

        } catch (eMfaFix) {}
      }
    }
  }
  var resp;
  var hzpTitleStart = 0;
  var hzpTitleDiag = /(^|\.)title\.mgt\.xboxlive\.com$/i.test(targetURLObject.hostname);
  if (hzpTitleDiag) {
    hzpTitleStart = Date.now();
    console.error('[hzp-title] start', JSON.stringify({
      path: targetURLObject.pathname,
      query: targetURLObject.search,
      method: request.method,
      dest: request.headers.get('sec-fetch-dest'),
      contract: request.headers.get('x-xbl-contract-version')
    }));
  }
  try {
    resp = await hzpFetchUpstream(targetURL, fetchOpts, hzpCanRetryUpstream(request, fetchOpts));
  }
  catch (err) {
    var fetchCode = err && err.cause && err.cause.code;



    if (fetchCode === 'UND_ERR_HEADERS_OVERFLOW') {
      try {
        fwdHeaders.set('User-Agent', HZP.UA);
        fwdHeaders.set('Accept-Encoding', 'gzip, deflate, br');
        ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
         'sec-ch-ua-full-version-list', 'sec-ch-ua-arch', 'sec-ch-ua-bitness',
         'sec-ch-ua-model', 'sec-ch-ua-wow64', 'sec-ch-ua-form-factors',
         'sec-ch-ua-platform-version'].forEach(function (n) { fwdHeaders.delete(n); });
        resp = await fetch(targetURL, fetchOpts);
      } catch (err2) {
        return new Response('Failed to fetch: ' + (err2.message || err2), { status: 502 });
      }
    } else {
      return new Response('Failed to fetch: ' + (err.message || err), { status: 502 });
    }
  }
  if (hzpTitleDiag) {
    console.error('[hzp-title] headers', JSON.stringify({
      status: resp.status,
      ct: resp.headers.get('content-type'),
      cl: resp.headers.get('content-length'),
      ce: resp.headers.get('content-encoding'),
      te: resp.headers.get('transfer-encoding'),
      ms: Date.now() - hzpTitleStart
    }));
    var hzpTitleHeaders = new Headers(resp.headers);
    if (!hzpTitleHeaders.get('content-type')) hzpTitleHeaders.set('content-type', 'application/json; charset=utf-8');
    if (resp.body) {
      var hzpTitleReader = resp.body.getReader();
      var hzpTitleBytes = 0;
      var hzpTitleTimer = setTimeout(function () {
        console.error('[hzp-title] body pending', JSON.stringify({ bytes: hzpTitleBytes, ms: Date.now() - hzpTitleStart }));
      }, 5000);
      var hzpTitleStream = new ReadableStream({
        pull: function (controller) {
          return hzpTitleReader.read().then(function (r) {
            if (r.done) {
              clearTimeout(hzpTitleTimer);
              console.error('[hzp-title] body done', JSON.stringify({ bytes: hzpTitleBytes, ms: Date.now() - hzpTitleStart }));
              controller.close();
            } else {
              hzpTitleBytes += r.value.byteLength;
              controller.enqueue(r.value);
            }
          }).catch(function (e) {
            clearTimeout(hzpTitleTimer);
            console.error('[hzp-title] body error', JSON.stringify({ bytes: hzpTitleBytes, ms: Date.now() - hzpTitleStart, error: String(e && e.message || e) }));
            controller.error(e);
          });
        },
        cancel: function (reason) {
          clearTimeout(hzpTitleTimer);
          return hzpTitleReader.cancel(reason);
        }
      });
      resp = new Response(hzpTitleStream, { status: resp.status, statusText: resp.statusText, headers: hzpTitleHeaders });
    } else {
      resp = new Response(null, { status: resp.status, statusText: resp.statusText, headers: hzpTitleHeaders });
    }
  }
  try {
    if (navDest === 'document' && /(^|\.)play\.xbox\.com$/i.test(targetURLObject.hostname) && /^\/products\//i.test(targetURLObject.pathname)) {
      var hzpProdClone = resp.clone();
      hzpProdClone.text().then(function (hzpProdText) {
        console.error('[hzp-prod]', JSON.stringify({
          status: resp.status,
          len: hzpProdText.length,
          error: hzpProdText.indexOf('Unable to load product details') !== -1,
          fortnite: hzpProdText.indexOf('Fortnite') !== -1,
          ct: resp.headers.get('content-type') || ''
        }));
      }).catch(function () {});
    }
  } catch (eHzpProd) {}
  if (targetURLObject.pathname === '/api/v9/auth/login' && resp.status === 200) {
    try {
      var loginClone = resp.clone();
      var loginText = await loginClone.text();
      var loginJson = JSON.parse(loginText);
      if (loginJson && typeof loginJson.ticket === 'string' && typeof loginJson.login_instance_id === 'string') {
        var loginKey = hzpDiscordAuthFingerprint(new TextEncoder().encode(loginJson.ticket));
        var loginNow = Date.now();
        HZP_DISCORD_LOGIN_INSTANCES.set(loginKey, { id: loginJson.login_instance_id, t: loginNow });
        HZP_DISCORD_LOGIN_INSTANCES.forEach(function (v, k) { if (loginNow - v.t > 300000) HZP_DISCORD_LOGIN_INSTANCES.delete(k); });
      }
    } catch (eLoginStore) {}
  }
  if (resp.status >= 300 && resp.status < 400) {
    var redirH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
    try {
      var hzpLoc = resp.headers.get('location');
      if (hzpLoc && (navDest === 'document' || navDest === 'iframe' || navDest === 'frame')) {
        var hzpNextU = new URL(hzpLoc, resp.url || targetURL);
        hzpNextU.hash = '';
        var hzpCurU = new URL(targetURL);
        hzpCurU.hash = '';
        var hzpKey = hzpCurU.href;
        if (hzpNextU.href === hzpKey) {
          var hzpNow = Date.now();
          var hzpHop = HZP_SELF_REDIRECT_HOPS.get(hzpKey);
          if (!hzpHop || hzpNow - hzpHop.t > 30000) hzpHop = { n: 0, t: hzpNow };
          hzpHop.n++;
          hzpHop.t = hzpNow;
          HZP_SELF_REDIRECT_HOPS.set(hzpKey, hzpHop);
          if (HZP_SELF_REDIRECT_HOPS.size > 200) HZP_SELF_REDIRECT_HOPS.clear();
          if (hzpHop.n > HZP_SELF_REDIRECT_MAX) {
            HZP_SELF_REDIRECT_HOPS.delete(hzpKey);
            var hzpLoopHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Redirect loop stopped</title>' +
              '<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:32px;background:#111;color:#eee}code{background:#222;padding:2px 6px;border-radius:4px;word-break:break-all}</style></head><body>' +
              '<h1>Redirect loop stopped</h1><p>This site kept redirecting to the same URL:</p><p><code>' + escapeHtmlAttr(hzpKey) + '</code></p>' +
              '<p>HyperZProxy stopped after ' + HZP_SELF_REDIRECT_MAX + ' hops to avoid an endless loop.</p></body></html>';
            return new Response(hzpLoopHtml, { status: 508, statusText: 'Loop Detected', headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
          }
          redirH.set('Cache-Control', 'no-store');
        } else {
          HZP_SELF_REDIRECT_HOPS.delete(hzpKey);
        }
      }
    } catch (eSelfRedir) {}
    return new Response(null, { status: resp.status, statusText: resp.statusText, headers: redirH });
  }

  var reqDest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (reqDest === 'font' && isHtmlContentType(resp.headers.get('Content-Type') || '')) {
    var fontBytes = null;
    try { fontBytes = new Uint8Array(await resp.arrayBuffer()); } catch (eFontRead) {}
    if (fontBytes) {
      var fontType = 'application/octet-stream';
      if (fontBytes.length >= 4) {
        if (fontBytes[0] === 0x77 && fontBytes[1] === 0x4F && fontBytes[2] === 0x46 && fontBytes[3] === 0x32) fontType = 'font/woff2';
        else if (fontBytes[0] === 0x77 && fontBytes[1] === 0x4F && fontBytes[2] === 0x46 && fontBytes[3] === 0x46) fontType = 'font/woff';
        else if (fontBytes[0] === 0x4F && fontBytes[1] === 0x54 && fontBytes[2] === 0x54 && fontBytes[3] === 0x4F) fontType = 'font/otf';
        else if (fontBytes[0] === 0x00 && fontBytes[1] === 0x01 && fontBytes[2] === 0x00 && fontBytes[3] === 0x00) fontType = 'font/ttf';
      }
      var fontH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
      fontH.set('Content-Type', fontType);
      fontH.delete('Content-Length');
      fontH.delete('Content-Encoding');
      fontH.delete('Transfer-Encoding');
      return new Response(fontBytes, { status: resp.status, statusText: resp.statusText, headers: fontH });
    }
  }
  var htmlDestOk = !reqDest || reqDest === 'document' || reqDest === 'iframe' || reqDest === 'frame' || reqDest === 'empty';
  if (htmlDestOk && request.method === 'GET' && resp.status === 200 && isHtmlContentType(resp.headers.get('Content-Type') || '')) {
    var wantJson = false;
    try {
      var accH = String(request.headers.get('accept') || '').toLowerCase();
      var xrwH = String(request.headers.get('x-requested-with') || '').toLowerCase();
      if (accH.indexOf('application/json') !== -1 || xrwH === 'xmlhttprequest') {
        wantJson = true;
      } else if (accH.indexOf('*/*') !== -1) {
        wantJson = /\/api\//i.test(targetURLObject.pathname) || /(^|\.)api\./i.test(targetURLObject.hostname);
      }
    } catch (e) {}
    if (wantJson) {
      for (var rtry = 0; rtry < 2; rtry++) {
        try {
          var scv = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
          if (scv && scv.length) {
            var extra = [];
            for (var ci = 0; ci < scv.length; ci++) {
              var pair = String(scv[ci]).split(';')[0];
              if (pair.indexOf('=') > 0 && pair.length < 4000) extra.push(pair);
            }
            if (extra.length) {
              var curCk = fetchOpts.headers.get('Cookie') || '';
              fetchOpts.headers.set('Cookie', curCk ? (curCk + '; ' + extra.join('; ')) : extra.join('; '));
            }
          }
        } catch (e) {}
        var resp2;
        try { resp2 = await fetch(targetURL, fetchOpts); }
        catch (e2) { break; }
        resp = resp2;
        if (resp2.status < 400 && !isHtmlContentType(resp2.headers.get('Content-Type') || '')) break;
      }
    }
  }

  var contentType = resp.headers.get('Content-Type') || '';

    if (isHtmlContentType(contentType)) {
    /* Same-origin embedded HTML (e.g. the HyperZ engine single file loaded
       through /?<target> in an iframe): forward the bytes exactly as served.
       The rewrite path below decodes with resp.text() (UTF-8) and re-encodes
       as UTF-8, which corrupts raw-byte inline payloads that are stored as
       windows-1252 text; a same-origin document has no URLs that need
       rewriting anyway. COEP/COOP keep an engine iframe cross-origin
       isolated so SharedArrayBuffer stays available. */
    var hzpSelfEmbedded = false;
    try { hzpSelfEmbedded = targetURLObject.origin === url.origin && navDest !== 'document'; } catch (eSelf) {}
    if (hzpSelfEmbedded) {
      var selfBytes = await resp.arrayBuffer();
      var selfH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
      selfH.set('Content-Type', contentType);
      selfH.set('Cross-Origin-Embedder-Policy', 'credentialless');
      selfH.set('Cross-Origin-Opener-Policy', 'same-origin');
      return new Response(selfBytes, { status: resp.status, statusText: resp.statusText, headers: selfH });
    }
    var challengePage = false;
    try { challengePage = targetURLObject.pathname.indexOf('/cdn-cgi/challenge-platform/') === 0; } catch (e) {}
    var challengeNeedsClient = challengePage;
    var html;
    try { html = await resp.text(); }
    catch (e) { return new Response('Failed to read response: ' + (e.message || e), { status: 502 }); }
    if (!challengePage) {
      try {
        
        
        
        
        
        
        var hzpStrongChallenge = /cdn-cgi\/challenge-platform|challenges\.cloudflare\.com|cf-chl-|cf-turnstile|turnstile\/v0/i.test(html);
        var hzpSoftChallenge = /recaptcha\/(?:api2|enterprise)|g-recaptcha|recaptcha\/api\.js|hcaptcha\.com|h-captcha|hcaptcha\/1\/api\.js/i.test(html);
        var hzpInterstitialLook = /just a moment|attention required|checking your browser|verifying you are human|cf-browser-verification/i.test(html);
        challengePage = html.length < 300000 && (hzpStrongChallenge || (hzpSoftChallenge && hzpInterstitialLook));
      } catch (eChallenge) {}
    }
    if (isJsonBodyText(html)) {
      var jsonH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
      jsonH.set('Content-Type', 'application/json; charset=utf-8');
      jsonH.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      jsonH.delete('Content-Length');
      jsonH.delete('Content-Encoding');
      jsonH.delete('Transfer-Encoding');
      return new Response(responseBodyForStatus(resp.status, html), { status: resp.status, statusText: resp.statusText, headers: jsonH });
    }
    if (!challengePage && navDest !== 'document' && navDest !== 'iframe' && navDest !== 'frame' && navDest !== 'empty') {
      
      
      var passHtmlH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
      passHtmlH.set('Content-Type', contentType);
      passHtmlH.delete('Content-Length');
      passHtmlH.delete('Content-Encoding');
      passHtmlH.delete('Transfer-Encoding');
      return new Response(responseBodyForStatus(resp.status, html), { status: resp.status, statusText: resp.statusText, headers: passHtmlH });
    }
    html = forceFullReferrer(html);
    if (!/(^|\.)play\.xbox\.com$/i.test(host)) {
      try { html = html.replace(/<link\b[^>]*\brel\s*=\s*["']?manifest["']?[^>]*>/gi, ''); } catch (e) {}
    }

    var realBase, realOrigin;
    try { var ru = new URL(resp.url); realBase = ru.href; realOrigin = ru.origin; }
    catch (e) { realBase = ''; realOrigin = ''; }
    var proxyOrigin = url.origin;

    if (realBase) {
      try {
        var bm = /<base\b[^>]*>/i.exec(html);
        if (bm) {
          var hm = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(bm[0]);
          var bh = hm ? String(hm[2] !== undefined ? hm[2] : (hm[3] !== undefined ? hm[3] : (hm[4] || ''))) : '';
          if (bh) {
            var absBase = new URL(bh, realBase);
            if (absBase.protocol === 'http:' || absBase.protocol === 'https:') realBase = absBase.href;
          }
        }
      } catch (e) {}
    }

    try { html = html.replace(/<base\b[^>]*>/gi, ''); } catch (e) {}

    var isEngineDoc = false;
    try { isEngineDoc = /(^|\.)game-files\.crazygames\.com$/i.test(targetURLObject.hostname); } catch (e) {}
    try {
      if (/(^|\.)games\.crazygames\.com$/i.test(targetURLObject.hostname)) {
        html = html.replace(/"showAdOnExternal"\s*:\s*"[^"]*"/g, '"showAdOnExternal":"NEVER"');
        html = html.replace(/"showAdOnInternal"\s*:\s*"[^"]*"/g, '"showAdOnInternal":"NEVER"');
      }
    } catch (e) {}
    var head = '<script>(function(){try{var P=History.prototype,p=P.pushState,r=P.replaceState;function w(fn){return function(s,t,u){try{return fn.call(this,s,t,u)}catch(e){try{return fn.call(this,s,t,null)}catch(e2){}}}}if(p)P.pushState=w(p);if(r)P.replaceState=w(r);}catch(e){}})();<' + '/script>';
    var hzpSkipBase = false;
    try { hzpSkipBase = /(^|\.)play\.xbox\.com$/i.test(targetURLObject.hostname); } catch (e) {}
    if (realBase && !hzpSkipBase) head += '<base href="' + escapeHtmlAttr(isEngineDoc ? makeProxyUrl(realBase, false, proxyOrigin) : realBase) + '">';
    if (isEngineDoc) head += buildEngineConfigScript(proxyOrigin);
    var hzpSkipAdBlock = false;
    try { hzpSkipAdBlock = /(^|\.)play\.xbox\.com$/i.test(targetURLObject.hostname); } catch (e) {}
    if (HZP.AD_BLOCK && !challengePage && !hzpSkipAdBlock) head += '<style>' + heavyAdCss() + '</style>' + AD_BLOCK_CLIENT;
    if (!challengePage || challengeNeedsClient) head += buildClientScript(realBase, realOrigin, proxyOrigin);
    html = injectInHead(html, head);

    var outHeaders = new Headers(resp.headers);
    outHeaders.set('Content-Type', 'text/html; charset=utf-8');
    outHeaders.set('Access-Control-Allow-Origin', '*');
    outHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    outHeaders.set('Pragma', 'no-cache');
    stripSecurityHeaders(outHeaders);
    if (navDest === 'iframe' || navDest === 'frame') outHeaders.set('Cross-Origin-Embedder-Policy', 'credentialless');
    outHeaders.set('Referrer-Policy', 'unsafe-url');
    if (!challengePage) {
      if (navDest === 'iframe' || navDest === 'frame') {
        outHeaders.set('Content-Security-Policy', 'sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation allow-orientation-lock allow-storage-access-by-user-activation allow-top-navigation-by-user-activation; frame-ancestors * file:');
      }
      outHeaders.append('Content-Security-Policy', "frame-src 'self' blob: data: http://localhost:61324; child-src 'self' blob: data: http://localhost:61324;");
      
      
    }
    if (HZP.CROSS_ORIGIN_ISOLATION && !challengePage) {
      outHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
      outHeaders.set('Cross-Origin-Embedder-Policy', 'credentialless');
    }
    outHeaders.set('Cross-Origin-Resource-Policy', 'cross-origin');
    outHeaders.delete('Content-Length');
    outHeaders.delete('Content-Encoding');
    outHeaders.delete('Transfer-Encoding');
    rewriteSetCookieOnHeaders(resp, outHeaders, host, secureCk, !HZP.COOKIE_ISOLATION);
    rewriteResponseUrlHeaders(outHeaders, resp.url || targetURL, url.origin);

    return new Response(responseBodyForStatus(resp.status, rewriteHtmlDocument(html, realBase, proxyOrigin)), {
      status: resp.status,
      statusText: resp.statusText,
      headers: outHeaders
    });
  }

  if (isCssContentType(contentType)) {
    var cssH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
    try {
      var cssBytes = await resp.arrayBuffer();
      var cssCharset = '';
      try { var cssCtm = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType); if (cssCtm) cssCharset = cssCtm[1]; } catch (eCssCs) {}
      var css;
      try { css = new TextDecoder(cssCharset || 'utf-8', { fatal: false }).decode(cssBytes); }
      catch (eCssDec) { css = new TextDecoder('utf-8', { fatal: false }).decode(cssBytes); }
      css = rewriteCssUrls(css, resp.url || targetURL, url.origin);
      cssH.set('Content-Type', 'text/css; charset=utf-8');
      cssH.set('Cache-Control', 'public, max-age=86400');
      var cssResponse = new Response(responseBodyForStatus(resp.status, css), { status: resp.status, statusText: resp.statusText, headers: cssH });
      hzpCachePut(request.url, cssResponse);
      return cssResponse;
    } catch (e) {
      return new Response(responseBodyForStatus(resp.status, resp.body), { status: resp.status, statusText: resp.statusText, headers: cssH });
    }
  }

    if (isJsContentType(contentType)) {
    var passH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
    try {
      var fetchDest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
      if (fetchDest === 'worker' || fetchDest === 'sharedworker' || fetchDest === 'serviceworker') {
        passH.set('Content-Security-Policy', "connect-src 'self' blob: data: https: http: wss: ws:;");
      }
      var jsBytes = await resp.arrayBuffer();
      var jsCharset = '';
      try { var jsCtm = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType); if (jsCtm) jsCharset = jsCtm[1]; } catch (eJsCs) {}
      var js;
      try { js = new TextDecoder(jsCharset || 'utf-8', { fatal: false }).decode(jsBytes); }
      catch (eJsDec) { js = new TextDecoder('utf-8', { fatal: false }).decode(jsBytes); }
      
      passH.set('Content-Type', 'application/javascript; charset=utf-8');
      var rawJsUrl = String(resp.url || targetURL || '');
      var authStaticJs = /(^|\.)logincdn\.msftauth\.net$/i.test(String(host || '').split(':')[0]);
      if (authStaticJs) {
        passH.set('Cache-Control', 'public, max-age=86400');
        return new Response(responseBodyForStatus(resp.status, js), { status: resp.status, statusText: resp.statusText, headers: passH });
      }
      if (/\/Build\//.test(rawJsUrl) || /builds\.crazygames\.com\/gameframe\//i.test(rawJsUrl)) {
        passH.set('Cache-Control', 'public, max-age=86400');
        return new Response(responseBodyForStatus(resp.status, js), { status: resp.status, statusText: resp.statusText, headers: passH });
      }
      try { js = rewriteJsSource(js, new URL(resp.url).href, url.origin); }
      catch (e) { js = rewriteJsSource(js, resp.url, url.origin); }
      try {
        if (/(^|\.)scratch\.mit\.edu$/i.test(String(targetURLObject.hostname || ''))) js = rewriteScratchLocationPath(js);
      } catch (e) {}
      js = withRewriteGuard(js);
      passH.set('Cache-Control', 'public, max-age=86400');
      var jsResponse = new Response(responseBodyForStatus(resp.status, js), { status: resp.status, statusText: resp.statusText, headers: passH });
      hzpCachePut(request.url, jsResponse);
      return jsResponse;
    } catch (e) {
      return new Response(responseBodyForStatus(resp.status, resp.body), { status: resp.status, statusText: resp.statusText, headers: passH });
    }
  }

    if (contentType.indexOf('manifest') !== -1 || /\b(?:web)?manifest\.json(?:$|[?#])/i.test(targetURL) || /\.webmanifest(?:$|[?#])/i.test(targetURL)) {
    var manH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
    try {
      var mtxt = await resp.text();
      var mj = JSON.parse(mtxt);
      var mbase = resp.url || targetURL;
      var rwU = function (v) { try { return cssProxyUrl(String(v), mbase, url.origin); } catch (e) { return v; } };
      ['start_url', 'scope', 'id'].forEach(function (k) { if (typeof mj[k] === 'string') mj[k] = rwU(mj[k]); });
      if (Array.isArray(mj.icons)) mj.icons.forEach(function (ic) { if (ic && typeof ic.src === 'string') ic.src = rwU(ic.src); });
      if (Array.isArray(mj.screenshots)) mj.screenshots.forEach(function (ic) { if (ic && typeof ic.src === 'string') ic.src = rwU(ic.src); });
      if (Array.isArray(mj.shortcuts)) mj.shortcuts.forEach(function (sc) {
        if (!sc) return;
        if (typeof sc.url === 'string') sc.url = rwU(sc.url);
        if (Array.isArray(sc.icons)) sc.icons.forEach(function (ic) { if (ic && typeof ic.src === 'string') ic.src = rwU(ic.src); });
      });
      if (mj.share_target && typeof mj.share_target.action === 'string') mj.share_target.action = rwU(mj.share_target.action);
      manH.set('Content-Type', contentType.indexOf('manifest') !== -1 ? contentType : 'application/manifest+json');
      return new Response(responseBodyForStatus(resp.status, JSON.stringify(mj)), { status: resp.status, statusText: resp.statusText, headers: manH });
    } catch (e) {
      return new Response(responseBodyForStatus(resp.status, resp.body), { status: resp.status, statusText: resp.statusText, headers: manH });
    }
  }

  if (hzpIsHlsManifest(contentType, targetURL)) {
    var hlsH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
    try {
      var hlsText = rewriteM3u8Uris(await resp.text(), resp.url || targetURL, url.origin);
      var hlsCt = /mpegurl/i.test(contentType) ? contentType : 'application/vnd.apple.mpegurl';
      if (!/charset/i.test(hlsCt)) hlsCt += '; charset=utf-8';
      hlsH.set('Content-Type', hlsCt);
      hlsH.delete('Content-Length');
      hlsH.delete('Content-Encoding');
      hlsH.delete('Transfer-Encoding');
      return new Response(responseBodyForStatus(resp.status, hlsText), { status: resp.status, statusText: resp.statusText, headers: hlsH });
    } catch (eHls) {
      return new Response(responseBodyForStatus(resp.status, resp.body), { status: resp.status, statusText: resp.statusText, headers: hlsH });
    }
  }

  var streamH = passThroughHeaders(resp, host, url.origin, secureCk, request.headers.get('Origin'));
  var noCacheRequest = !!(proxyQuery && proxyQuery.nocache);
  if (noCacheRequest) {
    
    streamH.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    streamH.set('Pragma', 'no-cache');
    streamH.delete('ETag');
    streamH.delete('Last-Modified');
    streamH.delete('Expires');
  }
  var isCacheable = false;
  if (HZP.CACHE_ASSETS && !noCacheRequest && request.method === 'GET' && resp.status === 200 && !streamH.has('Set-Cookie')) {
    var ct = contentType.toLowerCase().split(';')[0].trim();
    isCacheable = /image\/|font\/|css|javascript|video\/|audio\//.test(ct) && ct !== '';
  }
  if (isCacheable) {
    try {
      streamH.set('Cache-Control', 'public, max-age=86400');
      var cacheable = new Response(resp.clone().body, { status: resp.status, statusText: resp.statusText, headers: streamH });
      hzpCachePut(request.url, cacheable);
      return new Response(responseBodyForStatus(resp.status, resp.body), { status: resp.status, statusText: resp.statusText, headers: streamH });
    } catch (e) {   }
  }
  var outBody = responseBodyForStatus(resp.status, resp.body);
  try { if (outBody && resp.headers.get('Content-Encoding')) outBody = noLengthBody(outBody); } catch (e) {}
  return new Response(outBody, { status: resp.status, statusText: resp.statusText, headers: streamH });
}

function responseBodyForStatus(status, body) {
  if (status === 204 || status === 205 || status === 304) return null;
  return body;
}

function noLengthBody(body) {
  if (!body) return body;
  var reader = body.getReader();
  return new ReadableStream({
    pull: function (controller) {
      return reader.read().then(function (r) {
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      });
    },
    cancel: function (reason) { return reader.cancel(reason); }
  });
}

function rewriteSetCookieOnHeaders(resp, h, host, secureAttr, plain) {
  if (typeof resp.headers.getSetCookie !== 'function') return;
  var cookies = resp.headers.getSetCookie();
  if (!cookies || !cookies.length) return;
  h.delete('Set-Cookie');
  cookies.forEach(function (c) { h.append('Set-Cookie', rewriteSetCookie(c, host, secureAttr, plain)); });
}

function passThroughHeaders(resp, host, proxyOrigin, secureAttr, requestOrigin) {
  var h = new Headers(resp.headers);
  if (requestOrigin) {
    
    h.set('Access-Control-Allow-Origin', requestOrigin);
    h.set('Access-Control-Allow-Credentials', 'true');
    var prevVary = h.get('Vary') || '';
    if (!/(?:^|,)\s*origin\s*(?:,|$)/i.test(prevVary)) h.set('Vary', prevVary ? prevVary + ', Origin' : 'Origin');
  } else {
    h.set('Access-Control-Allow-Origin', '*');
  }
  stripSecurityHeaders(h);
  h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  if (HZP.CROSS_ORIGIN_ISOLATION) {
    h.set('Cross-Origin-Embedder-Policy', 'credentialless');
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
  }
  h.delete('Content-Length');
  h.delete('Content-Encoding');
  h.delete('Transfer-Encoding');
  if (/(^|\.)(?:play\.xbox\.com|login\.live\.com|login\.microsoftonline\.com)$/i.test(host)) {
    var hzpSetCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    console.error('[hzp-set-cookie]', JSON.stringify({
      host: host,
      cookies: hzpSetCookies.map(function (c) {
        var parts = String(c).split(';').map(function (p) { return p.trim(); });
        var first = parts.shift() || '';
        var eq = first.indexOf('=');
        return {
          name: eq === -1 ? first : first.slice(0, eq),
          attrs: parts.map(function (p) { return p.split('=')[0].toLowerCase(); }),
          secure: /;\s*secure\s*(?:;|$)/i.test(c),
          httpOnly: /;\s*httponly\s*(?:;|$)/i.test(c),
          sameSite: (/;\s*samesite\s*=\s*([^;]+)/i.exec(c) || [])[1] || null,
          maxAge: (/;\s*max-age\s*=\s*([^;]+)/i.exec(c) || [])[1] || null
        };
      })
    }));
  }
  rewriteSetCookieOnHeaders(resp, h, host, secureAttr, !HZP.COOKIE_ISOLATION);
  rewriteResponseUrlHeaders(h, resp.url, proxyOrigin);
  return h;
}

function resolveUpgradeRequest(request) {
  var host = request.headers.host || '127.0.0.1';
  var url = new URL('http://' + host + (request.url || '/'));
  var pathname = url.pathname;
  var extras = '';
  var proxyQuery = null;
  if ((pathname === '/' || pathname === '') && url.search) {
    proxyQuery = parseProxyQuery(url.search);
    if (proxyQuery) {
      extras = proxyQuery.extras || '';
      pathname = '/' + proxyQuery.target;
      url.search = '';
    }
  }
  if (!proxyQuery && url.searchParams.get('encode') === 'true' && !/^\/(?:proxy\/|https?:\/\/)/i.test(pathname)) {
    var encodedPath = String(pathname).replace(/^\/+/, '');
    if (encodedPath) {
      var decodedTarget = hzVigDecodePath(encodedPath);
      if (decodedTarget && /^(?:https?|wss?):\/\//i.test(decodedTarget)) {
        pathname = '/' + decodedTarget;
        url.search = '';
      }
    }
  }
  var originHint = '';
  try {
    if (extras) originHint = new URLSearchParams(extras).get('__hzpo') || '';
    if (!originHint && url.search) originHint = url.searchParams.get('__hzpo') || '';
  } catch (e) {}
  var target = parseUniversalURL(pathname, url.search, url.hash);
  if (target) target = delQueryParam(target, '__hzpo');
  if (target && /^http:\/\//i.test(target)) target = target.replace(/^http:\/\//i, 'ws://');
  if (target && /^https:\/\//i.test(target)) target = target.replace(/^https:\/\//i, 'wss://');
  if (!target || !/^wss?:\/\//i.test(target)) return null;
  if (!originHint) {
    try {
      var referer = request.headers.referer || request.headers.referrer || '';
      if (referer) {
        var refUrl = new URL(referer);
        var ownUrl = new URL('http://' + host + (request.url || '/'));
        if (refUrl.origin === ownUrl.origin) {
          var realReferer = parseUniversalURL(refUrl.pathname, refUrl.search, refUrl.hash);
          if (realReferer) originHint = new URL(realReferer).origin;
        } else if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
          originHint = refUrl.origin;
        }
      }
    } catch (e) {}
  }
  if (!originHint) {
    try {
      var targetObject = new URL(target);
      originHint = (targetObject.protocol === 'wss:' ? 'https:' : 'http:') + '//' + targetObject.host;
    } catch (e) {}
  }
  return { target: target, originHint: originHint };
}

async function tunnelWebSocket(request, clientSocket, head, target, originHint) {
  var net = await import('node:net');
  var tls = await import('node:tls');
  var targetObject = new URL(target);
  var secure = targetObject.protocol === 'wss:';
  var port = Number(targetObject.port || (secure ? 443 : 80));
  var upstream = null;
  var connected = false;
  var timer = setTimeout(function () {
    if (!connected) {
      try { clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\n\r\n'); } catch (e) {}
      try { if (upstream) upstream.destroy(); } catch (e) {}
    }
  }, 30000);
  function fail() {
    if (connected) return;
    clearTimeout(timer);
    try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); } catch (e) {}
    try { if (upstream) upstream.destroy(); } catch (e) {}
  }
  var lines = ['GET ' + (targetObject.pathname || '/') + (targetObject.search || '') + ' HTTP/1.1'];
  lines.push('Host: ' + targetObject.host);
  lines.push('Connection: Upgrade');
  lines.push('Upgrade: websocket');
  lines.push('Sec-WebSocket-Version: 13');
  var clientKey = request.headers['sec-websocket-key'];
  if (clientKey) {
    lines.push('Sec-WebSocket-Key: ' + clientKey);
  } else {
    try {
      var cryptoModule = await import('node:crypto');
      lines.push('Sec-WebSocket-Key: ' + cryptoModule.randomBytes(16).toString('base64'));
    } catch (e) {
      lines.push('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==');
    }
  }
  var protocols = request.headers['sec-websocket-protocol'];
  if (protocols) lines.push('Sec-WebSocket-Protocol: ' + protocols);
  var extensions = request.headers['sec-websocket-extensions'];
  if (extensions) lines.push('Sec-WebSocket-Extensions: ' + extensions);
  if (originHint) lines.push('Origin: ' + originHint);
  var skipHeaders = {
    host: 1, connection: 1, upgrade: 1, origin: 1, 'proxy-connection': 1,
    'keep-alive': 1, 'transfer-encoding': 1, 'content-length': 1,
    'sec-websocket-key': 1, 'sec-websocket-version': 1,
    'sec-websocket-protocol': 1, 'sec-websocket-extensions': 1, cookie: 1
  };
  Object.keys(request.headers).forEach(function (name) {
    var lower = name.toLowerCase();
    if (skipHeaders[lower]) return;
    var value = request.headers[name];
    if (value == null) return;
    if (Array.isArray(value)) value = value.join(', ');
    lines.push(name + ': ' + value);
  });
  var cookie = request.headers.cookie;
  if (cookie) {
    var upstreamCookie = HZP.COOKIE_ISOLATION ? encodeRequestCookie(cookie, targetObject.hostname) : cookie;
    if (upstreamCookie) lines.push('Cookie: ' + upstreamCookie);
  }
  var requestText = lines.join('\r\n') + '\r\n\r\n';
  function onConnect() {
    connected = true;
    clearTimeout(timer);
    try {
      upstream.setNoDelay(true);
      clientSocket.setNoDelay(true);
    } catch (e) {}
    upstream.write(requestText);
    if (head && head.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  }
  if (secure) {
    upstream = tls.connect({
      host: targetObject.hostname,
      port: port,
      servername: targetObject.hostname,
      ALPNProtocols: ['http/1.1']
    }, onConnect);
  } else {
    upstream = net.connect({ host: targetObject.hostname, port: port }, onConnect);
  }
  upstream.on('error', fail);
  clientSocket.on('error', function () { try { if (upstream) upstream.destroy(); } catch (e) {} });
  upstream.on('close', function () { try { clientSocket.end(); } catch (e) {} });
  clientSocket.on('close', function () { try { if (upstream) upstream.destroy(); } catch (e) {} });
}

export async function handleUpgrade(request, clientSocket, head, runtimeConfig) {
  applyRuntimeConfig(runtimeConfig);
  if (!HZP.WEB_SOCKET) {
    try { clientSocket.destroy(); } catch (e) {}
    return;
  }
  var resolved = resolveUpgradeRequest(request);
  if (!resolved) {
    try { clientSocket.destroy(); } catch (e) {}
    return;
  }
  await tunnelWebSocket(request, clientSocket, head, resolved.target, resolved.originHint);
}

export async function handleProxyRequest(request, runtimeConfig) {
  return proxyFetch(request, runtimeConfig);
}

async function proxyFetch(request, runtimeConfig) {
  try {
    var res = await handleRequest(request, runtimeConfig);
    if (res && (res.status === 502 || res.status === 404)) {
      var recovery = refererRecovery(request);
      if (recovery) return recovery;
    }
    return res;
  } catch (e) {
    return new Response('Proxy error: ' + (e.message || e), {
      status: 500,
      headers: { 'Content-Type': 'text/plain' }
    });
  }
}

export async function createNodeServer(options) {
  options = options || {};
  var http = await import('node:http');
  var zlib = await import('node:zlib');
  var config = options.config || (typeof process !== 'undefined' ? process.env : {});
  var compressionEnabled = options.compression !== false && String(config.HZP_COMPRESSION || '1') !== '0';
  function acceptedEncoding(value) {
    var best = '';
    var bestQ = 0;
    var bestRank = 0;
    String(value || '').toLowerCase().split(',').forEach(function (part) {
      var bits = part.trim().split(';');
      var name = bits[0];
      if (name !== 'br' && name !== 'gzip') return;
      var q = 1;
      for (var i = 1; i < bits.length; i++) {
        var qm = /^\s*q=([0-9.]+)\s*$/.exec(bits[i]);
        if (qm) { q = Number(qm[1]); break; }
      }
      var rank = name === 'br' ? 2 : 1;
      if (q > bestQ || (q === bestQ && q > 0 && rank > bestRank)) {
        bestQ = q;
        bestRank = rank;
        best = name;
      }
    });
    return best;
  }
  function appendVary(headers, token) {
    var current = String(headers.vary || '');
    if (!current) { headers.vary = token; return; }
    if (current.toLowerCase().split(/\s*,\s*/).indexOf(token.toLowerCase()) === -1) headers.vary = current + ', ' + token;
  }
  function compressBody(body, encoding) {
    return new Promise(function (resolve, reject) {
      var done = function (error, result) { if (error) reject(error); else resolve(result); };
      if (encoding === 'br') {
        zlib.brotliCompress(body, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
        }, done);
      } else {
        zlib.gzip(body, { level: 6 }, done);
      }
    });
  }
  var server = http.createServer({ maxHeaderSize: 128 * 1024 }, async function (req, res) {
    try {
      var proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
      var hostHeader = req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1';
      var requestUrl = new URL(proto + '://' + hostHeader + (req.url || '/'));
      var headers = new Headers();
      Object.keys(req.headers).forEach(function (name) {
        var value = req.headers[name];
        if (value == null) return;
        if (Array.isArray(value)) value.forEach(function (item) { headers.append(name, item); });
        else headers.set(name, value);
      });
      var body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        var chunks = [];
        for await (var chunk of req) chunks.push(Buffer.from(chunk));
        if (chunks.length) body = Buffer.concat(chunks);
      }
      var request = new Request(requestUrl.href, {
        method: req.method,
        headers: headers,
        body: body || undefined
      });
      var response = await proxyFetch(request, config);
      var responseHeaders = {};
      response.headers.forEach(function (value, name) {
        var lowerName = name.toLowerCase();
        if (lowerName === 'set-cookie' || lowerName === 'trailer' || lowerName === 'trailers' || lowerName === 'transfer-encoding' || lowerName === 'connection' || lowerName === 'keep-alive') return;
        responseHeaders[lowerName] = value;
      });
      var setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
      if (setCookies.length) responseHeaders['set-cookie'] = setCookies;
      var noBody = req.method === 'HEAD' || response.status === 204 || response.status === 205 || response.status === 304;
      var contentType = String(response.headers.get('content-type') || '').toLowerCase();
      var canCompress = compressionEnabled && !noBody && response.body &&
        response.headers.has('content-length') &&
        !response.headers.has('content-encoding') &&
        !response.headers.has('content-range') &&
        !/event-stream/.test(contentType) &&
        !/no-transform/i.test(String(response.headers.get('cache-control') || '')) &&
        /^(?:text\/|application\/(?:javascript|ecmascript|json|xml|manifest\+json|xhtml\+xml)|image\/svg\+xml)/.test(contentType);
      if (canCompress) {
        var rawChunks = [];
        for await (var rawChunk of response.body) rawChunks.push(Buffer.from(rawChunk));
        var rawBody = Buffer.concat(rawChunks);
        var encoding = acceptedEncoding(req.headers['accept-encoding']);
        if (encoding && rawBody.length >= 512) {
          var packedBody = await compressBody(rawBody, encoding);
          if (packedBody.length < rawBody.length) {
            delete responseHeaders['content-length'];
            delete responseHeaders['transfer-encoding'];
            responseHeaders['content-encoding'] = encoding;
            responseHeaders['content-length'] = String(packedBody.length);
            appendVary(responseHeaders, 'Accept-Encoding');
            if (response.statusText) res.writeHead(response.status, response.statusText, responseHeaders);
            else res.writeHead(response.status, responseHeaders);
            res.end(packedBody);
            return;
          }
        }
        delete responseHeaders['transfer-encoding'];
        responseHeaders['content-length'] = String(rawBody.length);
        if (response.statusText) res.writeHead(response.status, response.statusText, responseHeaders);
        else res.writeHead(response.status, responseHeaders);
        res.end(rawBody);
        return;
      }
      if (response.statusText) res.writeHead(response.status, response.statusText, responseHeaders);
      else res.writeHead(response.status, responseHeaders);
      if (!noBody && response.body) {
        for await (var responseChunk of response.body) {
          if (!res.write(Buffer.from(responseChunk))) {
            await new Promise(function (resolve) { res.once('drain', resolve); });
          }
        }
      }
      res.end();
    } catch (e) {
      try {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Proxy error: ' + (e && e.message ? e.message : e));
      } catch (writeError) {}
    }
  });
  server.on('upgrade', function (req, socket, head) {
    handleUpgrade(req, socket, head, config).catch(function () {
      try { socket.destroy(); } catch (e) {}
    });
  });
  var port = options.port !== undefined ? options.port : Number(config.PORT || config.HZP_PORT || 61323);
  var host = options.host || config.HZP_HOST || '0.0.0.0';
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  return {
    server: server,
    port: server.address().port,
    host: host,
    close: function () {
      return new Promise(function (resolve) { server.close(resolve); });
    }
  };
}

export async function startNodeServer(options) {
  var instance = await createNodeServer(options);
  console.log('HyperZProxy listening on http://' + instance.host + ':' + instance.port + '/');
  return instance;
}

export default { fetch: proxyFetch };

if (typeof process !== 'undefined' && process.argv && process.argv[1]) {
  import('node:url').then(function (urlModule) {
    try {
      if (import.meta.url === urlModule.pathToFileURL(process.argv[1]).href) {
        startNodeServer().catch(function (error) {
          console.error(error);
          process.exitCode = 1;
        });
      }
    } catch (e) {}
  }).catch(function () {});
}
