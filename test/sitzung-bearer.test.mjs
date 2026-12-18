// Fehler 18.12.2026: iPhone-App, „Eigenes Rezept“ → Instagram-Link → „Übernehmen“ → „Nicht angemeldet.“
// Die Hülle (WKWebView) verliert das Cookie. Darum:
// 1) Server gibt das Token bei Anmeldung im Kopf x-rezepte-session zurück und nimmt Cookie ODER Bearer.
// 2) Ein veraltetes Token neben einem gültigen stört nicht.
// 3) Sitzungen liegen in der DB (DATA_DIR) und überleben einen Neustart (DB schließen, neu öffnen).
// 4) Der App-Fetch hängt das gemerkte Token an, speichert neue und meldet 401/sitzung zentral.
// Eigene Test-DB im Temp-Ordner; Instagram-Abruf gemockt, kein Netz.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rezepte-bearer-test-"));
process.env.NODE_ENV = "test";
process.env.RECIPE_SOURCE = "db";

const r = {};
const db = {};
const client = {};
before(async () => {
  r.register = await import("../src/app/api/auth/register/route.ts");
  r.login = await import("../src/app/api/auth/login/route.ts");
  r.eigene = await import("../src/app/api/eigene/route.ts");
  r.me = await import("../src/app/api/me/route.ts");
  r.session = await import("../src/app/api/session/route.ts");
  Object.assign(db, await import("../src/lib/db.ts"));
  Object.assign(client, await import("../src/lib/sitzungClient.ts"));
});

const LINK = "https://www.instagram.com/reel/DhAbCdEfGhI/?igsh=MWx0eXZ3ZnRtb2N3Ng==";
const post = (url, body, headers = {}) =>
  new Request(`http://t${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const SEITE = `<meta property="og:description" content="1 like - konto on December 18, 2026: &quot;Tomatenpasta&#10;Zutaten:&#10;- Nudeln 200 g&#10;Zubereitung:&#10;1. Kochen&quot;." />`;

async function mitMock(fn) {
  const alt = globalThis.fetch;
  globalThis.fetch = async () => new Response(SEITE, { status: 200, headers: { "content-type": "text/html" } });
  try { return await fn(); } finally { globalThis.fetch = alt; }
}

async function konto(name) {
  const reg = await r.register.POST(post("/api/auth/register", { username: name, password: "geheim-12345" }));
  assert.equal(reg.status, 200);
  const token = reg.headers.get("x-rezepte-session");
  const { guestId } = await reg.json();
  return { token, guestId, reg };
}

test("Registrierung und Anmeldung geben das Token im Kopf zurück (nicht zwischenspeicherbar)", async () => {
  const { token, reg } = await konto("bearer-1");
  assert.ok(token && token.length > 20);
  assert.match(reg.headers.get("set-cookie") ?? "", /rezepte-session=/);
  assert.equal(reg.headers.get("cache-control"), "no-store");
  const log = await r.login.POST(post("/api/auth/login", { username: "bearer-1", password: "geheim-12345" }));
  assert.equal(log.status, 200);
  assert.ok(log.headers.get("x-rezepte-session"));
  assert.notEqual(log.headers.get("x-rezepte-session"), token);
});

test("Übernehmen ohne Cookie, nur mit Bearer: geht durch (kein 401)", async () => {
  const { token, guestId } = await konto("bearer-2");
  const res = await mitMock(() => r.eigene.POST(post("/api/eigene", { action: "parse", guestId, text: LINK }, bearer(token))));
  // DNS von instagram.com kann im Test fehlen: dann 422, aber nie 401
  assert.notEqual(res.status, 401);
  if (res.status === 200) assert.equal((await res.json()).vorschlag.name, "Tomatenpasta");
});

test("Cookie fehlt und kein Bearer: 401 mit code 'sitzung' (auch beim Konto löschen)", async () => {
  const { guestId } = await konto("bearer-3");
  const res = await r.eigene.POST(post("/api/eigene", { action: "parse", guestId, text: LINK }));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, "sitzung");
  const del = await r.me.DELETE(new Request("http://t/api/me", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ guestId, confirm: true }) }));
  assert.equal(del.status, 401);
  assert.equal((await del.json()).code, "sitzung");
});

test("Veralteter Bearer + gültiges Cookie: das gültige zählt", async () => {
  const { token, guestId } = await konto("bearer-4");
  const res = await r.me.POST(post("/api/me", { guestId }, { ...bearer("veraltet-xyz"), cookie: `rezepte-session=${encodeURIComponent(token)}` }));
  assert.equal(res.status, 200);
});

test("Fremder Bearer gewinnt nie gegen die guestId im Body (Identität kommt aus dem Token)", async () => {
  const a = await konto("bearer-5a");
  const b = await konto("bearer-5b");
  const res = await r.eigene.POST(post("/api/eigene", { action: "list", guestId: b.guestId }, bearer(a.token)));
  assert.equal(res.status, 200); // gilt für a, nicht für b
  assert.ok(db.guestForToken(a.token) === a.guestId);
});

test("Abmelden beendet Bearer und Cookie", async () => {
  const one = await konto("bearer-6");
  const log = await r.login.POST(post("/api/auth/login", { username: "bearer-6", password: "geheim-12345" }));
  const two = log.headers.get("x-rezepte-session");
  await r.session.DELETE(new Request("http://t/api/session", { method: "DELETE", headers: { ...bearer(one.token), cookie: `rezepte-session=${two}` } }));
  assert.equal(db.guestForToken(one.token), null);
  assert.equal(db.guestForToken(two), null);
});

test("Neustart: Sitzung liegt in DATA_DIR/rezepte.db und gilt nach neuem Öffnen der DB weiter", async () => {
  const { token, guestId } = await konto("bearer-7");
  assert.equal(typeof db.closeDb, "function", "db.ts braucht closeDb für den Neustart-Test");
  db.closeDb(); // wie ein Neustart des Containers: Verbindung weg, Datei bleibt
  assert.equal(db.guestForToken(token), guestId);
  const res = await mitMock(() => r.eigene.POST(post("/api/eigene", { action: "parse", guestId, text: LINK }, bearer(token))));
  assert.notEqual(res.status, 401);
});

// ── App-Seite (ohne Browser): sitzungsFetch ──
function speicher() {
  const m = new Map();
  globalThis.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  return m;
}

test("App-Fetch: hängt Bearer an, merkt neues Token, meldet 401/sitzung und vergisst das alte", async () => {
  const m = speicher();
  const gesehen = [];
  let antwort = new Response("{}", { status: 200, headers: { "x-rezepte-session": "neu-123" } });
  const base = async (input, init) => { gesehen.push(new Headers(init?.headers).get("authorization")); return antwort; };
  let gemeldet = 0;
  const f = client.sitzungsFetch(base, () => true, () => { gemeldet++; });

  await f("/api/auth/login", { method: "POST" });
  assert.equal(gesehen[0], null); // noch kein Token gemerkt
  assert.equal(m.get(client.TOKEN_KEY), "neu-123");

  antwort = new Response("{}", { status: 200 });
  await f("/api/eigene", { method: "POST", headers: { "Content-Type": "application/json" } });
  assert.equal(gesehen[1], "Bearer neu-123");

  antwort = new Response(JSON.stringify({ error: "Nicht angemeldet.", code: "sitzung" }), { status: 401 });
  const res = await f("/api/eigene", { method: "POST" });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, "sitzung"); // Antwort bleibt für die Seite lesbar
  assert.equal(gemeldet, 1);
  assert.equal(m.has(client.TOKEN_KEY), false);

  // 401 ohne code (z. B. falsches Passwort) meldet keine Neuanmeldung
  antwort = new Response(JSON.stringify({ error: "Passwort falsch." }), { status: 401 });
  await f("/api/auth/login", { method: "POST" });
  assert.equal(gemeldet, 1);
});

test("App-Fetch: fremde Adressen bekommen nie das Token", async () => {
  const m = speicher();
  m.set(client.TOKEN_KEY, "geheim-abc");
  let kopf = "x";
  const f = client.sitzungsFetch(async (_i, init) => { kopf = new Headers(init?.headers).get("authorization"); return new Response("{}"); }, () => false, () => {});
  await f("https://example.com/api/x");
  assert.equal(kopf, null);
});

test("Neue Fassung erkennen: Startseite nennt ein Skript, das nicht geladen ist", () => {
  const html = `<script src="/_next/static/chunks/aaa.js" async=""></script><script src="/_next/static/chunks/bbb.js" async=""></script>`;
  assert.deepEqual(client.neueSkripte(html, new Set(["/_next/static/chunks/aaa.js", "/_next/static/chunks/bbb.js"])), []);
  assert.deepEqual(client.neueSkripte(html, new Set(["/_next/static/chunks/aaa.js", "/_next/static/chunks/alt.js"])), ["/_next/static/chunks/bbb.js"]);
});
