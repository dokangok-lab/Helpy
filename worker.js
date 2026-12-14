// =====================================================================
//  Erledigt! – Push-Server (Cloudflare Worker, kostenloser Plan)
//  Schickt Erinnerungen als Mitteilung, auch wenn die App geschlossen ist.
//
//  Benötigt in Cloudflare:
//   • D1-Datenbank, verbunden unter dem Namen  DB
//   • Cron-Trigger  * * * * *   (jede Minute)
//  Die Schlüssel (VAPID) erzeugt der Server beim ersten Aufruf selbst.
// =====================================================================

const KONTAKT = 'mailto:erledigt@users.noreply.github.com';

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return antwort(null, 204);
    const url = new URL(req.url);
    try {
      await tabellen(env);
      if (url.pathname === '/' ) return antwort({ ok: true, app: 'erledigt-push', zeit: Date.now() });
      if (url.pathname === '/vapid' && req.method === 'GET') return antwort({ key: (await vapid(env)).publicB64 });
      if (req.method !== 'POST') return antwort({ fehler: 'nicht gefunden' }, 404);

      const d = await req.json().catch(() => ({}));
      const geraet = String(d.geraet || '');
      if (!/^[a-z0-9-]{16,64}$/i.test(geraet)) return antwort({ fehler: 'geraet fehlt' }, 400);

      if (url.pathname === '/sync') {
        if (d.abo) {
          const abo = d.abo;
          if (!abo.endpoint || !abo.keys || !abo.keys.p256dh || !abo.keys.auth) return antwort({ fehler: 'abo ungueltig' }, 400);
          await env.DB.prepare('INSERT INTO geraete (id, abo, aktualisiert) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET abo = ?2, aktualisiert = ?3')
            .bind(geraet, JSON.stringify(abo), Date.now()).run();
        }
        const liste = Array.isArray(d.erinnerungen) ? d.erinnerungen.slice(0, 500) : [];
        const befehle = [env.DB.prepare('DELETE FROM erinnerungen WHERE geraet = ?1').bind(geraet)];
        for (const e of liste) {
          const at = Number(e.at);
          if (!e.id || !Number.isFinite(at)) continue;
          // Schon verschickte (oder gerade vorgemerkte) Erinnerung nicht doppelt einplanen
          befehle.push(env.DB.prepare('INSERT OR REPLACE INTO erinnerungen (geraet, id, at, titel, text) SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM gesendet WHERE geraet = ?1 AND id = ?2 AND at = ?3)')
            .bind(geraet, String(e.id).slice(0, 64), at, String(e.titel || 'Erinnerung').slice(0, 200), String(e.text || '').slice(0, 300)));
        }
        await env.DB.batch(befehle);
        return antwort({ ok: true, anzahl: befehle.length - 1 });
      }

      if (url.pathname === '/test') {
        const g = await env.DB.prepare('SELECT abo FROM geraete WHERE id = ?1').bind(geraet).first();
        if (!g) return antwort({ fehler: 'Gerät nicht registriert' }, 404);
        const r = await senden(env, JSON.parse(g.abo), { titel: '✅ Mitteilungen funktionieren', text: 'So sehen deine Erinnerungen aus – auch bei geschlossener App.' });
        return antwort({ ok: r.ok, status: r.status, info: r.ok ? '' : await r.text() }, r.ok ? 200 : 502);
      }

      if (url.pathname === '/abmelden') {
        await env.DB.batch([
          env.DB.prepare('DELETE FROM erinnerungen WHERE geraet = ?1').bind(geraet),
          env.DB.prepare('DELETE FROM geraete WHERE id = ?1').bind(geraet),
        ]);
        return antwort({ ok: true });
      }
      return antwort({ fehler: 'nicht gefunden' }, 404);
    } catch (e) {
      return antwort({ fehler: String(e && e.message || e) }, 500);
    }
  },

  // Läuft jede Minute: fällige Erinnerungen verschicken
  async scheduled(event, env, ctx) {
    ctx.waitUntil(faelligeSenden(env));
  },
};

async function faelligeSenden(env) {
  await tabellen(env);
  // Der Minuten-Wecker läuft am Anfang jeder Minute. Alles, was in der nächsten Minute fällig wird,
  // wird jetzt vorgemerkt und dann auf die Sekunde genau verschickt.
  const bis = Date.now() + 60 * 1000;
  const { results } = await env.DB.prepare(
    'SELECT e.geraet, e.id, e.at, e.titel, e.text, g.abo FROM erinnerungen e JOIN geraete g ON g.id = e.geraet WHERE e.at <= ?1 ORDER BY e.at LIMIT 100'
  ).bind(bis).all();
  const liste = results || [];
  if (liste.length) {
    // Sofort vormerken, damit der nächste Lauf oder ein Abgleich sie nicht doppelt schickt
    await env.DB.batch(liste.flatMap(r => [
      env.DB.prepare('DELETE FROM erinnerungen WHERE geraet = ?1 AND id = ?2').bind(r.geraet, r.id),
      env.DB.prepare('INSERT OR IGNORE INTO gesendet (geraet, id, at, zeit) VALUES (?1, ?2, ?3, ?4)').bind(r.geraet, r.id, r.at, Date.now()),
    ]));
  }
  const abgelaufen = new Set();
  for (const r of liste) {
    const warten = r.at - Date.now();
    if (warten > 0) await new Promise(ok => setTimeout(ok, warten));
    if (abgelaufen.has(r.geraet)) continue;
    let res = null;
    try { res = await senden(env, JSON.parse(r.abo), { titel: r.titel, text: r.text, id: r.id }); } catch (e) { res = null; }
    // Abo abgelaufen (App gelöscht / Mitteilungen aus) → Gerät entfernen
    if (res && (res.status === 404 || res.status === 410)) {
      abgelaufen.add(r.geraet);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM erinnerungen WHERE geraet = ?1').bind(r.geraet),
        env.DB.prepare('DELETE FROM geraete WHERE id = ?1').bind(r.geraet),
      ]);
    }
  }
  // Aufräumen
  const jetzt = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM erinnerungen WHERE at < ?1').bind(jetzt - 7 * 864e5),
    env.DB.prepare('DELETE FROM gesendet WHERE zeit < ?1').bind(jetzt - 3 * 864e5),
  ]);
}

// ---------------- Datenbank ----------------
let tabellenFertig = false;
async function tabellen(env) {
  if (tabellenFertig) return;
  if (!env.DB) throw new Error('D1-Datenbank fehlt: in den Worker-Einstellungen unter „Bindings“ eine D1-Datenbank mit dem Namen DB verbinden');
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS einstellungen (k TEXT PRIMARY KEY, v TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS geraete (id TEXT PRIMARY KEY, abo TEXT NOT NULL, aktualisiert INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS erinnerungen (geraet TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, titel TEXT, text TEXT, PRIMARY KEY (geraet, id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS erinnerungen_at ON erinnerungen (at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS gesendet (geraet TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, zeit INTEGER, PRIMARY KEY (geraet, id, at))'),
  ]);
  tabellenFertig = true;
}

function antwort(daten, status = 200) {
  return new Response(daten === null ? null : JSON.stringify(daten), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

// ---------------- Hilfen ----------------
const enc = new TextEncoder();
function b64u(bytes) {
  let s = ''; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function vonB64u(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function verbinden(...teile) {
  const n = teile.reduce((a, t) => a + t.length, 0); const u = new Uint8Array(n); let o = 0;
  for (const t of teile) { u.set(t, o); o += t.length; }
  return u;
}
async function hkdf(salt, ikm, info, laenge) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, laenge * 8));
}

// ---------------- VAPID-Schlüssel (einmal erzeugt, in D1 gespeichert) ----------------
let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  let row = await env.DB.prepare("SELECT v FROM einstellungen WHERE k = 'vapid'").first();
  if (!row) {
    const paar = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', paar.privateKey);
    await env.DB.prepare("INSERT OR IGNORE INTO einstellungen (k, v) VALUES ('vapid', ?1)").bind(JSON.stringify(jwk)).run();
    row = await env.DB.prepare("SELECT v FROM einstellungen WHERE k = 'vapid'").first();
  }
  const jwk = JSON.parse(row.v);
  const privat = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const publicRaw = verbinden(new Uint8Array([4]), vonB64u(jwk.x), vonB64u(jwk.y));
  vapidCache = { privat, publicB64: b64u(publicRaw) };
  return vapidCache;
}

async function vapidKopf(env, endpoint) {
  const v = await vapid(env);
  const kopf = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const inhalt = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: KONTAKT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.privat, enc.encode(kopf + '.' + inhalt));
  return `vapid t=${kopf}.${inhalt}.${b64u(sig)}, k=${v.publicB64}`;
}

// ---------------- Verschlüsselung nach RFC 8291 (aes128gcm) ----------------
async function verschluesseln(abo, nachricht) {
  const uaPublic = vonB64u(abo.keys.p256dh);
  const authSecret = vonB64u(abo.keys.auth);
  const eigen = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', eigen.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eigen.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdh, verbinden(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const klartext = verbinden(enc.encode(nachricht), new Uint8Array([2]));
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const geheim = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, klartext));

  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return verbinden(salt, rs, new Uint8Array([asPublic.length]), asPublic, geheim);
}

async function senden(env, abo, daten) {
  const body = await verschluesseln(abo, JSON.stringify(daten));
  return fetch(abo.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': await vapidKopf(env, abo.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
      'Urgency': 'high',
    },
    body,
  });
}

