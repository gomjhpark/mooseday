// 웹 푸시 보내기: 내용 암호화(RFC 8291, aes128gcm) + 보내는 쪽 증명(VAPID, RFC 8292). Workers 의 WebCrypto 만 씁니다.
const enc = new TextEncoder();
export const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

// 받는 기기의 공개키(p256dh)와 비밀값(auth)으로 내용을 암호화한 요청 본문
export async function encrypt(payload, p256dh, auth) {
  const uaPub = unb64u(p256dh);
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(unb64u(auth), secret, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(payload, Uint8Array.of(2))));
  return concat(salt, Uint8Array.of(0, 0, 16, 0, asPub.length), asPub, body);
}

export async function newVapidKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  return crypto.subtle.exportKey('jwk', pair.privateKey);
}
export const vapidPublic = jwk => b64u(concat(Uint8Array.of(4), unb64u(jwk.x), unb64u(jwk.y)));

async function vapidHeader(jwk, audience, subject) {
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = o => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head));
  return `vapid t=${head}.${b64u(sig)}, k=${vapidPublic(jwk)}`;
}

// 한 기기에 알림 보내기. 돌려주는 값은 푸시 서버의 응답 코드(201 = 성공, 404·410 = 없어진 구독)
export async function sendPush(sub, data, jwk, subject, cache = {}) {
  const audience = new URL(sub.endpoint).origin;
  cache[audience] = cache[audience] || vapidHeader(jwk, audience, subject);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await cache[audience], 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    body: await encrypt(enc.encode(JSON.stringify(data)), sub.p256dh, sub.auth)
  });
  return res.status;
}
