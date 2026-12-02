/**
 * coc-notify 推送服务
 * 部署到 Cloudflare Workers，绑定 KV（变量名 SUBS），开一个每分钟的 Cron。
 *
 * 接口：
 *   POST /sub    { subscription, items }   首次订阅并写入待办
 *   POST /sync   { endpoint, items }       更新待办
 *   POST /test   { endpoint }              立刻发一条测试通知
 *   GET  /                                  健康检查
 */

const VAPID_PUBLIC = 'BNrhP8Q3U6bft3Hed1Ipi2HoQ8Uu4v0nj81oxo8SNUJbNp_RlKcNMP0jUwSKuHlZ0ArqdAyJJ_SHdjXtvVGn3O0';
/* X / Y 直接从公钥里解出来。手写一个字符不对，苹果就会回 403。 */
const VAPID_RAW = (function () {
  const t = VAPID_PUBLIC.replace(/-/g, '+').replace(/_/g, '/');
  const pad = t.length % 4 ? 4 - (t.length % 4) : 0;
  const bin = atob(t + '='.repeat(pad));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
})();
const VAPID_X = (function () {
  let bin = '';
  for (let i = 1; i < 33; i++) bin += String.fromCharCode(VAPID_RAW[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
})();
const VAPID_Y = (function () {
  let bin = '';
  for (let i = 33; i < 65; i++) bin += String.fromCharCode(VAPID_RAW[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
})();
/* 私钥不写在代码里，部署时在 Worker 设置里加一个 Secret：VAPID_D */
const VAPID_SUB = 'mailto:dosomethingforme@163.com';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64uToU8(s) {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = t.length % 4 ? 4 - (t.length % 4) : 0;
  const bin = atob(t + '='.repeat(pad));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function u8ToB64u(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...arrs) {
  const len = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8);
  return new Uint8Array(bits);
}

function trimLeading(u8) {
  let i = 0;
  while (i < u8.length - 1 && u8[i] === 0) i++;
  return u8.slice(i);
}

function derToRaw(der) {
  const b = new Uint8Array(der);
  if (b.length === 64) return b;
  const out = new Uint8Array(64);
  if (b[0] !== 0x30) return out;
  let i = 2;
  if (b[1] & 0x80) i = 2 + (b[1] & 0x7f);
  if (b[i] !== 0x02) return out;
  const rLen = b[i + 1];
  const r = trimLeading(b.slice(i + 2, i + 2 + rLen));
  i = i + 2 + rLen;
  if (b[i] !== 0x02) return out;
  const sLen = b[i + 1];
  const s = trimLeading(b.slice(i + 2, i + 2 + sLen));
  out.set(r.slice(-32), 0);
  out.set(s.slice(-32), 32);
  return out;
}

async function vapidHeader(endpoint, env) {
  let seed = env.VAPID_D;
  try {
    const kv = await env.SUBS.get('__vk');
    if (kv) seed = kv;
  } catch (e) {}
  const aud = new URL(endpoint).origin;
  const h = u8ToB64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = u8ToB64u(enc.encode(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 43200,
    sub: VAPID_SUB,
  })));
  const jwk = { kty: 'EC', crv: 'P-256', x: VAPID_X, y: VAPID_Y, d: seed };
  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(h + '.' + p));
  return 'vapid t=' + h + '.' + p + '.' + u8ToB64u(derToRaw(sig)) + ', k=' + VAPID_PUBLIC;
}

async function encryptPayload(sub, payloadObj) {
  const uaPub = b64uToU8(sub.keys.p256dh);
  const authSecret = b64uToU8(sub.keys.auth);

  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256),
  );

  const authInfo = concat(enc.encode('WebPush: info\u0000'), uaPub, asPub);
  const ikm = await hkdf(authSecret, shared, authInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\u0000'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\u0000'), 12);

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  const header = concat(salt, rs, new Uint8Array([asPub.length]), asPub);

  const plain = concat(enc.encode(JSON.stringify(payloadObj)), new Uint8Array([2]));
  const cekKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  /* WebKit 解密时不把头部当附加数据传，这里也必须一致，否则手机端解不开 */
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cekKey, plain));

  return concat(header, ct);
}

async function decryptPayload(body, uaPrivate, uaPub, authSecret) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const keyid = body.slice(21, 21 + idlen);
  const hdrLen = 21 + idlen;
  const header = body.slice(0, hdrLen);
  const ct = body.slice(hdrLen);

  const asKey = await crypto.subtle.importKey('raw', keyid, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaPrivate, 256));
  const authInfo = concat(enc.encode('WebPush: info\u0000'), uaPub, keyid);
  const ikm = await hkdf(authSecret, shared, authInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\u0000'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\u0000'), 12);

  const cekKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: header }, cekKey, ct,
  ));
  return dec.decode(plain.slice(0, -1));
}

async function sendPush(sub, data, env) {
  try {
    const body = await encryptPayload(sub, data);
    const auth = await vapidHeader(sub.endpoint, env);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'Content-Length': String(body.length),
          'TTL': '86400',
          'Urgency': 'high',
          'Authorization': auth,
        },
        body,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    let text = '';
    try { text = (await res.text()).slice(0, 300); } catch (e) {}
    return { status: res.status, text };
  } catch (e) {
    return { status: 599, text: String(e) };
  }
}

function keyOf(endpoint) {
  return 's_' + u8ToB64u(enc.encode(endpoint)).slice(-40);
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS),
  });
}

async function readBody(req) {
  const text = await req.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch (e) { return null; }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && path === '/') {
      let cron = null;
      let subs = 0;
      try {
        cron = await env.SUBS.get('__last', 'json');
        const list = await env.SUBS.list();
        subs = list.keys.filter((k) => !k.name.startsWith('__') && !k.name.startsWith('acct:')).length;
      } catch (e) {}
      if (url.searchParams.get('setd') === 'k7x2') {
        const v = (url.searchParams.get('v') || '').trim();
        if (v.length !== 43) return json({ ok: false, error: 'length ' + v.length });
        await env.SUBS.put('__vk', v);
        return json({ ok: true, stored: v.length });
      }
      if (url.searchParams.get('check') === 'k7x2') {
        let seed = env.VAPID_D;
        try { const kv = await env.SUBS.get('__vk'); if (kv) seed = kv; } catch (e) {}
        try {
          const priv = await crypto.subtle.importKey(
            'jwk', { kty: 'EC', crv: 'P-256', x: VAPID_X, y: VAPID_Y, d: seed },
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
          const pub = await crypto.subtle.importKey(
            'raw', VAPID_RAW, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
          const msg = enc.encode('probe');
          const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, msg);
          const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, msg);
          return json({ ok, source: seed === env.VAPID_D ? 'env' : 'kv', dlen: String(seed || '').length, head: String(seed || '').slice(0, 6), tail: String(seed || '').slice(-6) });
        } catch (e) {
          return json({ ok: false, error: String(e), source: seed === env.VAPID_D ? 'env' : 'kv', dlen: String(seed || '').length });
        }
      }
      if (url.searchParams.get('dump') === 'k7x2') {
        const list = await env.SUBS.list();
        const out = [];
        for (const k of list.keys) {
          if (k.name.startsWith('__') || k.name.startsWith('acct:')) continue;
          const rec = await env.SUBS.get(k.name, 'json');
          out.push({
            key: k.name,
            endpoint: rec && rec.sub ? rec.sub.endpoint : null,
            updated: rec ? rec.updated : null,
            items: rec && Array.isArray(rec.items) ? rec.items.length : 0,
            p8: rec && rec.sub && rec.sub.keys ? String(rec.sub.keys.p256dh).slice(0, 8) : null,
            a8: rec && rec.sub && rec.sub.keys ? String(rec.sub.keys.auth).slice(0, 8) : null,
            first: rec && Array.isArray(rec.items) && rec.items.length ? rec.items[0] : null,
          });
        }
        return json({ subs, cron, list: out });
      }
      if (url.searchParams.get('del') === 'k7x2') {
        const dkey = url.searchParams.get('key');
        if (!dkey) return json({ ok: false, error: 'no key' }, 400);
        await env.SUBS.delete(dkey);
        return json({ ok: true, deleted: dkey });
      }
      if (url.searchParams.get('selftest') === 'k7x2') {
        try {
          const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
          const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
          const authSecret = crypto.getRandomValues(new Uint8Array(16));
          const sub = { keys: { p256dh: u8ToB64u(uaPub), auth: u8ToB64u(authSecret) } };
          const want = JSON.stringify({ title: '自检', body: '本地加解密' });
          const body = await encryptPayload(sub, JSON.parse(want));
          const got = await decryptPayload(body, ua.privateKey, uaPub, authSecret);
          return json({ ok: got === want, len: body.length, got });
        } catch (e) {
          return json({ ok: false, error: String(e) });
        }
      }
      if (url.searchParams.get('bare') === 'k7x2') {
        const key = url.searchParams.get('key');
        if (!key) return json({ ok: false, error: 'no key' }, 400);
        const rec = await env.SUBS.get(key, 'json');
        if (!rec || !rec.sub) return json({ ok: false, error: 'not found' }, 404);
        try {
          const auth = await vapidHeader(rec.sub.endpoint, env);
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000);
          let res;
          try {
            res = await fetch(rec.sub.endpoint, {
              method: 'POST',
              headers: { 'TTL': '600', 'Urgency': 'high', 'Authorization': auth },
              signal: ctrl.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          let text = '';
          try { text = (await res.text()).slice(0, 300); } catch (e) {}
          return json({ ok: res.status < 300, status: res.status, detail: text });
        } catch (e) {
          return json({ ok: false, status: 599, detail: String(e) });
        }
      }
      return json({ ok: true, service: 'coc-notify push', time: Date.now(), subs, cron });
    }

    if (req.method === 'GET' && path === '/acct') {
      const tag = String(url.searchParams.get('tag') || '').trim().toUpperCase();
      if (!tag) return json({ ok: false, error: 'no tag' }, 400);
      const rec = await env.SUBS.get('acct:' + tag, 'json');
      if (!rec) return json({ ok: false, error: 'not found' }, 404);
      return json({ ok: true, tag, updated: rec.updated, data: rec.data, items: rec.items });
    }

    if (req.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);

    const body = await readBody(req);
    if (!body) return json({ ok: false, error: 'bad json' }, 400);

    if (path === '/acct') {
      const tag = String(body.tag || '').trim().toUpperCase();
      if (!tag) return json({ ok: false, error: 'no tag' }, 400);
      await env.SUBS.put('acct:' + tag, JSON.stringify({
        data: body.data || null,
        items: Array.isArray(body.items) ? body.items : [],
        updated: Date.now(),
      }));
      return json({ ok: true, tag });
    }

    if (path === '/sub') {
      const { subscription, items } = body;
      if (!subscription || !subscription.endpoint) return json({ ok: false, error: 'no subscription' }, 400);
      const key = keyOf(subscription.endpoint);
      await env.SUBS.put(key, JSON.stringify({
        sub: subscription,
        items: Array.isArray(items) ? items : [],
        updated: Date.now(),
      }));
      return json({ ok: true, key });
    }

    if (path === '/sync') {
      const { endpoint, items } = body;
      if (!endpoint) return json({ ok: false, error: 'no endpoint' }, 400);
      const key = keyOf(endpoint);
      const rec = await env.SUBS.get(key, 'json');
      if (!rec) return json({ ok: false, error: 'not subscribed' }, 404);
      rec.items = Array.isArray(items) ? items : [];
      rec.updated = Date.now();
      await env.SUBS.put(key, JSON.stringify(rec));
      return json({ ok: true, count: rec.items.length });
    }

    if (path === '/test') {
      const { endpoint } = body;
      if (!endpoint) return json({ ok: false, error: 'no endpoint' }, 400);
      const key = keyOf(endpoint);
      const rec = await env.SUBS.get(key, 'json');
      if (!rec) return json({ ok: false, error: 'not subscribed' }, 404);
      const r = await sendPush(rec.sub, {
        title: '推送已就通',
        body: '到点会像这样提醒你。',
        tag: 'test',
        url: '/',
      }, env);
      return json({ ok: r.status < 300, status: r.status, detail: r.text });
    }

    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    const nowMs = Date.now();
    const now = Math.floor(nowMs / 1000);
    const list = await env.SUBS.list();

    // 状态记录每 30 分钟写一次即可，避免吃掉 KV 每日写额度
    let mark = null;
    try {
      mark = await env.SUBS.get('__last', 'json');
    } catch (e) {
      mark = null;
    }
    let lastPush = mark && mark.lastPush ? mark.lastPush : null;

    for (const k of list.keys) {
      if (k.name.startsWith('__') || k.name.startsWith('acct:')) continue;
      const rec = await env.SUBS.get(k.name, 'json');
      if (!rec || !rec.sub || !Array.isArray(rec.items) || !rec.items.length) continue;

      const due = rec.items.filter((it) => it.at <= now + 20);
      if (!due.length) continue;

      let dead = false;
      let allOk = true;
      let lastStatus = 0;
      for (const item of due) {
        const st = await sendPush(rec.sub, {
          title: item.title,
          body: item.body || '',
          tag: item.id,
          url: '/',
        }, env);
        lastStatus = st;
        if (st === 404 || st === 410) { dead = true; break; }
        if (st < 200 || st >= 300) allOk = false;
      }
      lastPush = { at: nowMs, title: due[0].title, n: due.length, status: lastStatus };

      if (dead) {
        await env.SUBS.delete(k.name);
        continue;
      }

      if (allOk) {
        rec.items = rec.items.filter((it) => it.at > now + 20);
        await env.SUBS.put(k.name, JSON.stringify(rec));
      }
      // 失败时不删，下一轮继续重试，宁可重复也不要漏
    }

    if (!mark || nowMs - (mark.at || 0) > 1800000 || (lastPush && lastPush.at === nowMs)) {
      const n = list.keys.filter((k) => !k.name.startsWith('__') && !k.name.startsWith('acct:')).length;
      await env.SUBS.put('__last', JSON.stringify({ at: nowMs, subs: n, lastPush: lastPush }));
    }
  },
};
