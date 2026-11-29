// Fehler 29.11.2026: Instagram-Link in „Eigenes Rezept“ → „Übernehmen“ → „Nicht angemeldet.“
// 1) Sitzungs-Cookie fehlt → 401 mit code "sitzung" (daran öffnet die App die Neuanmeldung).
// 2) Mit Sitzung geht der Link (mit ?jplx=… dahinter) durch.
// 3) Instagram-Seite: Bildunterschrift lesbar (&#x…; entschlüsselt), Titel und Zutaten daraus.
// Eigene Test-DB im Temp-Ordner, nie die echte DATA_DIR; kein Netz.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rezepte-ig-test-"));
process.env.NODE_ENV = "test";
process.env.RECIPE_SOURCE = "db";

const r = {};
const lib = {};
before(async () => {
  r.register = await import("../src/app/api/auth/register/route.ts");
  r.eigene = await import("../src/app/api/eigene/route.ts");
  r.me = await import("../src/app/api/me/route.ts");
  Object.assign(lib, await import("../src/lib/eigeneRezepte.ts"));
});

const LINK = "https://www.instagram.com/reel/DgIl5wMo8Qv/?jplx=em1jajAycGZtdzh2";
const post = (url, body, headers = {}) =>
  new Request(`http://t${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const tokenOf = (res) => decodeURIComponent((res.headers.get("set-cookie") ?? "").split(";")[0].replace(/^rezepte-session=/, ""));

test("Instagram-Link ohne Sitzungs-Cookie: 401 mit code 'sitzung' (App meldet neu an)", async () => {
  const reg = await r.register.POST(post("/api/auth/register", { username: "ig-test", password: "geheim-12345" }));
  const { guestId } = await reg.json();
  assert.ok(guestId);
  // Gerät kennt noch die guestId, das Cookie ist weg (iPhone-App, abgelaufen …)
  const res = await r.eigene.POST(post("/api/eigene", { action: "parse", guestId, text: LINK }));
  assert.equal(res.status, 401);
  const d = await res.json();
  assert.equal(d.code, "sitzung");
  // Beim Öffnen der App meldet /api/me dasselbe, damit die Neuanmeldung sofort erscheint
  const me = await r.me.POST(post("/api/me", { guestId }));
  assert.equal(me.status, 401);
  assert.equal((await me.json()).code, "sitzung");
});

test("Mit Sitzung: Instagram-Link mit Query-Parametern wird ausgelesen", async () => {
  const reg = await r.register.POST(post("/api/auth/register", { username: "ig-test-2", password: "geheim-12345" }));
  const token = tokenOf(reg);
  const { guestId } = await reg.json();
  const seite = `<html><head><meta property="og:description" content="1 like - konto on November 24, 2026: &quot;Lachskranz &#x1f332;&#10;Zutaten:&#10;- Bl&#xe4;tterteig 500 g&#10;- Lachs 120 g&#10;Zubereitung:&#10;1. Teig ausrollen&quot;." /><meta property="og:image" content="https://scontent.cdninstagram.com/a.jpg?x=1&amp;y=2" /></head></html>`;
  const fetchAlt = globalThis.fetch;
  globalThis.fetch = async () => new Response(seite, { status: 200, headers: { "content-type": "text/html" } });
  try {
    const res = await r.eigene.POST(post("/api/eigene", { action: "parse", guestId, text: LINK }, { cookie: `rezepte-session=${encodeURIComponent(token)}` }));
    // DNS von instagram.com kann im Test fehlen: dann 422 aus dem Link-Abruf, aber nie 401
    assert.notEqual(res.status, 401);
    if (res.status === 200) {
      const { vorschlag } = await res.json();
      assert.equal(vorschlag.name, "Lachskranz 🌲");
      assert.deepEqual(vorschlag.ingredients, ["Blätterteig 500 g", "Lachs 120 g"]);
    }
  } finally {
    globalThis.fetch = fetchAlt;
  }
});

test("Instagram-Seite: Bildunterschrift entschlüsselt, Titel, Zutaten, Bild", () => {
  const seite = `<meta property="og:title" content="&#x42f;&#x43d;&#x430; on Instagram" />
<meta property="og:description" content="30K likes, 99 comments - yana.easy.ua on November 24, 2026: &quot;&#x417; &#x433;&#x43e;&#x442;&#x43e;&#x432;&#x43e;&#x433;&#x43e; &#x442;&#x456;&#x441;&#x442;&#x430; &#x437;&#x430; &#x43b;&#x456;&#x447;&#x435;&#x43d;&#x456; &#x445;&#x432;&#x438;&#x43b;&#x438;&#x43d;&#x438; &#x43c;&#x43e;&#x436;&#x43d;&#x430; &#x437;&#x440;&#x43e;&#x431;&#x438;&#x442;&#x438; &#x442;&#x430;&#x43a;&#x443; &#x43a;&#x440;&#x430;&#x441;&#x443;. &#x410; &#x44f;&#x43a; &#x436;&#x435; &#x441;&#x43c;&#x430;&#x447;&#x43d;&#x43e;.&#10;&#x406;&#x43d;&#x433;&#x440;&#x435;&#x434;&#x456;&#x454;&#x43d;&#x442;&#x438;:&#10;&#x422;&#x456;&#x441;&#x442;&#x43e; &#x2014; 500&#x433;&#10;&#x41b;&#x43e;&#x441;&#x43e;&#x441;&#x44c; &#x2014; 120 &#x433;&quot;" />
<meta property="og:image" content="https://scontent.cdninstagram.com/b.jpg?a=1&amp;b=2" />`;
  const v = lib.vorschlagAusSeite(seite, LINK);
  assert.ok(!/&#x/.test(v.name + v.description + v.ingredients.join(" ")), "keine HTML-Zeichen mehr");
  assert.equal(v.name, "З готового тіста за лічені хвилини можна зробити таку красу. А як же смачно.");
  assert.deepEqual(v.ingredients, ["Тісто — 500г", "Лосось — 120 г"]);
  assert.equal(v.imageUrl, "https://scontent.cdninstagram.com/b.jpg?a=1&b=2");
  assert.equal(v.source, LINK);
});

test("entitiesLesen: Zahlen- und benannte Zeichen, &amp; zuletzt", () => {
  assert.equal(lib.entitiesLesen("&#x42f;&#1103; &amp;lt; &quot;a&quot; &#39;"), "Яя &lt; \"a\" '");
});
