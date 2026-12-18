/**
 * SQLite-Speicher für Gäste-Verdicts (wer mag welches Gericht).
 *
 * Liegt im schreibbaren DATA_DIR-Volume neben dem Bild-Cache. Kein ORM —
 * better-sqlite3 direkt, synchron. Eine Zeile pro (guest_id, slug); ein erneutes
 * Wischen aktualisiert die Zeile (upsert), Undo löscht sie.
 */

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import { randomUUID, scryptSync, randomBytes, timingSafeEqual, createHash } from "crypto";
import { env } from "@/lib/env";
import { dayKey, shiftDay } from "@/lib/day";

export type Verdict = "like" | "nope" | "super";

export interface VerdictRow {
  guest_id: string;
  name: string;
  slug: string;
  recipe_name: string;
  category: string;
  verdict: Verdict;
  updated_at: string;
}

// LAZY-Singleton: die DB wird NICHT beim Import geöffnet, sondern erst beim
// ersten echten Aufruf zur Laufzeit. Wichtig: Beim `next build` importieren
// mehrere Worker die Route-Module parallel — würde die DB hier beim Import
// geöffnet, gäbe es „database is locked". Deshalb strikt lazy.
const globalForDb = globalThis as unknown as { rezepteDb?: Database.Database };

/** Verbindung schließen (Tests: Neustart nachstellen; der nächste Aufruf öffnet die Datei neu). */
export function closeDb(): void {
  globalForDb.rezepteDb?.close();
  globalForDb.rezepteDb = undefined;
}

function getDb(): Database.Database {
  if (globalForDb.rezepteDb) return globalForDb.rezepteDb;
  const dir = env.DATA_DIR;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const database = new Database(join(dir, "rezepte.db"));
  database.pragma("journal_mode = WAL");
  database.pragma("busy_timeout = 5000");
  database.exec(`
    CREATE TABLE IF NOT EXISTS verdicts (
      guest_id    TEXT NOT NULL,
      name        TEXT NOT NULL,
      slug        TEXT NOT NULL,
      recipe_name TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT '',
      verdict     TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (guest_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_verdicts_slug ON verdicts(slug);
    CREATE INDEX IF NOT EXISTS idx_verdicts_name ON verdicts(name);

    -- v3: Gäste mit teilbarem Freundescode (Name steckt im Code, z.B. MELI-4K2)
    CREATE TABLE IF NOT EXISTS guests (
      guest_id    TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      friend_code TEXT NOT NULL UNIQUE,
      created_at  TEXT NOT NULL
    );

    -- v3: Verbindungen zwischen zwei Gästen. Paar normalisiert (a < b), 1 Zeile pro Paar.
    CREATE TABLE IF NOT EXISTS connections (
      guest_a    TEXT NOT NULL,
      guest_b    TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (guest_a, guest_b)
    );

    -- v3.1: Gruppen (mehrere Personen) mit teilbarem Gruppencode.
    CREATE TABLE IF NOT EXISTS groups (
      group_id   TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      group_code TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id  TEXT NOT NULL,
      guest_id  TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (group_id, guest_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_members_guest ON group_members(guest_id);

    -- v5: "Essensplan für heute Abend" — pro Gruppe ein separater, zurücksetzbarer
    -- Swipe-Durchgang (getrennt von den Dauer-Favoriten/verdicts).
    CREATE TABLE IF NOT EXISTS evening_picks (
      group_id    TEXT NOT NULL,
      guest_id    TEXT NOT NULL,
      slug        TEXT NOT NULL,
      recipe_name TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT '',
      verdict     TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (group_id, guest_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_evening_group ON evening_picks(group_id);

    -- v4: echte Accounts (Benutzername + Passwort). Hängt an einem guest_id (= die Identität).
    CREATE TABLE IF NOT EXISTS accounts (
      username_norm TEXT PRIMARY KEY,   -- kleingeschrieben, für Eindeutigkeit/Login
      username      TEXT NOT NULL,       -- Anzeige (Original-Schreibweise)
      password_hash TEXT NOT NULL,       -- scrypt: "<saltHex>:<hashHex>"
      guest_id      TEXT NOT NULL UNIQUE,
      created_at    TEXT NOT NULL
    );

    -- v8: Sterne-Bewertung NACH dem Kochen (getrennt vom Swipe-Verdict).
    -- 1..5 Sterne, eine Zeile pro (guest_id, slug).
    CREATE TABLE IF NOT EXISTS ratings (
      guest_id    TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '',
      slug        TEXT NOT NULL,
      recipe_name TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT '',
      stars       INTEGER NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (guest_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_ratings_slug ON ratings(slug);

    -- v8: schlanke Vorlieben pro Gast — "Was ich nicht mag" (kommagetrennte Tokens).
    CREATE TABLE IF NOT EXISTS preferences (
      guest_id   TEXT PRIMARY KEY,
      dislikes   TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    -- v9: Koch-Verlauf — "bereits gekocht" (optional MIT wem + Datum). Mehrere
    -- Einträge pro Gericht (Verlauf). Sichtbar für Autor UND Partner.
    CREATE TABLE IF NOT EXISTS cook_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      slug          TEXT NOT NULL,
      recipe_name   TEXT NOT NULL DEFAULT '',
      category      TEXT NOT NULL DEFAULT '',
      author_guest  TEXT NOT NULL,
      partner_guest TEXT,            -- NULL = alleine gekocht
      cooked_on     TEXT NOT NULL,   -- YYYY-MM-DD
      created_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cook_author  ON cook_events(author_guest);
    CREATE INDEX IF NOT EXISTS idx_cook_partner ON cook_events(partner_guest);

    -- v10 „Heute gemerkt“: ein Eintrag je Gast, Gericht und Tag (Tag beginnt 4:00 Berlin,
    -- siehe lib/day.ts). verdicts bleibt der Dauerstand für Matches/Gruppen/Trending.
    CREATE TABLE IF NOT EXISTS swipe_days (
      guest_id    TEXT NOT NULL,
      slug        TEXT NOT NULL,
      day         TEXT NOT NULL,   -- YYYY-MM-DD
      verdict     TEXT NOT NULL,   -- like | nope | super
      recipe_name TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT '',
      swiped_at   TEXT NOT NULL,
      PRIMARY KEY (guest_id, slug, day)
    );
    CREATE INDEX IF NOT EXISTS idx_swipe_days_guest_day ON swipe_days(guest_id, day);

    -- v11: Sitzungen. Das Token (32 zufällige Bytes) steht nur beim Gerät; hier liegt nur sein SHA-256.
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash  TEXT PRIMARY KEY,
      guest_id    TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      last_used   TEXT NOT NULL,
      expires_at  TEXT NOT NULL,
      via         TEXT NOT NULL DEFAULT 'login'
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_guest ON sessions(guest_id);
  `);
  migrate(database);
  globalForDb.rezepteDb = database;
  return database;
}

/**
 * Einmalige Migrationen, gezählt über PRAGMA user_version.
 * 1: Altbestand → swipe_days (je verdict-Zeile ein Eintrag am Tag von updated_at),
 *    damit alte Likes als „1×“ zählen. verdicts bleibt unverändert.
 */
function migrate(db: Database.Database) {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version < 1) {
    const rows = db.prepare(`SELECT guest_id, slug, verdict, recipe_name, category, updated_at FROM verdicts`).all() as
      { guest_id: string; slug: string; verdict: string; recipe_name: string; category: string; updated_at: string }[];
    const ins = db.prepare(`INSERT OR IGNORE INTO swipe_days (guest_id, slug, day, verdict, recipe_name, category, swiped_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (const r of rows) ins.run(r.guest_id, r.slug, dayKey(r.updated_at), r.verdict, r.recipe_name, r.category, r.updated_at);
      db.pragma("user_version = 1");
    })();
  }
  if (version < 2) {
    // Herkunft einer Sitzung: 'login' (Login/Register) oder 'migration' (stille Umstellung alter Geräte)
    const cols = db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "via")) db.exec(`ALTER TABLE sessions ADD COLUMN via TEXT NOT NULL DEFAULT 'login'`);
    db.pragma("user_version = 2");
  }
}

/** Setzt/aktualisiert ein Verdict (upsert). now = ISO-Timestamp (Route liefert ihn). */
export function upsertVerdict(v: {
  guestId: string; name: string; slug: string; recipeName: string; category: string; verdict: Verdict; now: string;
}) {
  getDb().prepare(`
    INSERT INTO verdicts (guest_id, name, slug, recipe_name, category, verdict, updated_at)
    VALUES (@guestId, @name, @slug, @recipeName, @category, @verdict, @now)
    ON CONFLICT(guest_id, slug) DO UPDATE SET
      name = @name, recipe_name = @recipeName, category = @category,
      verdict = @verdict, updated_at = @now
  `).run(v);
}

/**
 * Normaler Swipe: like/super setzen den Dauerstand, ein „Nö“ gilt nur für heute —
 * es überschreibt kein früheres like/super (sonst verschwände der Favorit aus
 * Matches und Gruppen), legt aber ein Nö an, wo noch nichts stand.
 */
export function applySwipeVerdict(v: {
  guestId: string; name: string; slug: string; recipeName: string; category: string; verdict: Verdict; now: string;
}) {
  if (v.verdict !== "nope") { upsertVerdict(v); return; }
  getDb().prepare(`
    INSERT INTO verdicts (guest_id, name, slug, recipe_name, category, verdict, updated_at)
    VALUES (@guestId, @name, @slug, @recipeName, @category, 'nope', @now)
    ON CONFLICT(guest_id, slug) DO UPDATE SET name = @name, updated_at = @now
      WHERE verdicts.verdict = 'nope'
  `).run(v);
}

// ── v10: „Heute gemerkt“ (swipe_days) ─────────────────────────────────────────

/** Setzt den Tageseintrag (verdict null = entfernen, z. B. Undo). */
export function setSwipeDay(v: {
  guestId: string; slug: string; day: string; verdict: Verdict | null; recipeName: string; category: string; swipedAt: string;
}) {
  const db = getDb();
  if (v.verdict === null) {
    db.prepare(`DELETE FROM swipe_days WHERE guest_id = ? AND slug = ? AND day = ?`).run(v.guestId, v.slug, v.day);
    return;
  }
  db.prepare(`
    INSERT INTO swipe_days (guest_id, slug, day, verdict, recipe_name, category, swiped_at)
    VALUES (@guestId, @slug, @day, @verdict, @recipeName, @category, @swipedAt)
    ON CONFLICT(guest_id, slug, day) DO UPDATE SET
      verdict = @verdict, swiped_at = @swipedAt,
      recipe_name = CASE WHEN @recipeName <> '' THEN @recipeName ELSE recipe_name END,
      category = CASE WHEN @category <> '' THEN @category ELSE category END
  `).run(v);
}

export interface SwipeDayEntry { v: Verdict; at: string }

/**
 * Stand für die App: die Tage im Fenster [from, to] einzeln ({ day: { slug: {v, at} } })
 * und, für alles davor, je Gericht die Zahl der Tage mit like/super („oft gemocht“).
 * Die App zählt die Tage im Fenster selbst dazu (dort kann sie lokal schon weiter sein).
 */
export function getSwipeDaysForGuest(guestId: string, from: string, to: string): {
  days: Record<string, Record<string, SwipeDayEntry>>;
  likeCountsBefore: Record<string, number>;
} {
  const db = getDb();
  const rows = db.prepare(`SELECT slug, day, verdict, swiped_at FROM swipe_days WHERE guest_id = ? AND day >= ? AND day <= ?`)
    .all(guestId, from, to) as { slug: string; day: string; verdict: Verdict; swiped_at: string }[];
  const days: Record<string, Record<string, SwipeDayEntry>> = {};
  for (const r of rows) (days[r.day] ??= {})[r.slug] = { v: r.verdict, at: r.swiped_at };
  const counts = db.prepare(`SELECT slug, COUNT(*) AS n FROM swipe_days
    WHERE guest_id = ? AND day < ? AND verdict IN ('like','super') GROUP BY slug`).all(guestId, from) as { slug: string; n: number }[];
  const likeCountsBefore: Record<string, number> = {};
  for (const c of counts) likeCountsBefore[c.slug] = c.n;
  return { days, likeCountsBefore };
}

/** Fenster, das /api/me einzeln ausliefert: vorgestern bis morgen (Uhren-Toleranz). */
export function swipeWindow(now = new Date()): { from: string; to: string; today: string } {
  const today = dayKey(now);
  return { from: shiftDay(today, -2), to: shiftDay(today, 1), today };
}

/** Entfernt ein Verdict (Undo). */
export function deleteVerdict(guestId: string, slug: string) {
  getDb().prepare(`DELETE FROM verdicts WHERE guest_id = ? AND slug = ?`).run(guestId, slug);
}

/** Alle Verdicts (für die Admin-Auswertung — Datenmenge ist klein). */
export function getAllVerdicts(): VerdictRow[] {
  return getDb().prepare(`SELECT * FROM verdicts ORDER BY updated_at DESC`).all() as VerdictRow[];
}

// ── v3: Gäste, Freundescodes, Verbindungen, Matches, Trending ──────────────

export interface GuestRow {
  guest_id: string;
  name: string;
  friend_code: string;
  created_at: string;
}

/** Match-Eintrag: ein Gericht, das ich UND ein:e Freund:in mögen. */
export interface MatchRecipe {
  slug: string;
  recipeName: string;
  category: string;
  mine: Verdict;
  theirs: Verdict;
  bothSuper: boolean;
}

export interface MatchGroup {
  partner: { guestId: string; name: string; friendCode: string };
  recipes: MatchRecipe[];
}

// Codes ohne verwechselbare Zeichen (kein 0/O, 1/I) — leichter vorzulesen/tippen.
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function codePrefix(name: string): string {
  const letters = name.toUpperCase().replace(/[^A-ZÄÖÜ]/g, "").replace(/Ä/g, "AE").replace(/Ö/g, "OE").replace(/Ü/g, "UE");
  const p = letters.slice(0, 4);
  return p.length >= 2 ? p : "GAST";
}

function randomSuffix(len = 3): string {
  let s = "";
  for (let i = 0; i < len; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

/** Erzeugt einen eindeutigen Freundescode mit Namens-Präfix, z.B. MELI-4K2. */
function generateFriendCode(db: Database.Database, name: string): string {
  const prefix = codePrefix(name);
  const exists = db.prepare(`SELECT 1 FROM guests WHERE friend_code = ?`);
  for (let attempt = 0; attempt < 40; attempt++) {
    const code = `${prefix}-${randomSuffix(attempt < 20 ? 3 : 4)}`;
    if (!exists.get(code)) return code;
  }
  // Extrem unwahrscheinlich — Fallback mit langem Suffix
  return `${prefix}-${randomSuffix(6)}`;
}

/**
 * Stellt sicher, dass ein Gast existiert (mit Code) und hält den Namen aktuell.
 * Idempotent: legt Code nur einmal an, überschreibt ihn nie. Gibt den Gast zurück.
 */
export function ensureGuest(guestId: string, name: string, now: string): GuestRow {
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM guests WHERE guest_id = ?`).get(guestId) as GuestRow | undefined;
  if (existing) {
    if (name && name !== existing.name) {
      db.prepare(`UPDATE guests SET name = ? WHERE guest_id = ?`).run(name, guestId);
      existing.name = name;
    }
    return existing;
  }
  const friend_code = generateFriendCode(db, name || "Gast");
  db.prepare(
    `INSERT INTO guests (guest_id, name, friend_code, created_at) VALUES (?, ?, ?, ?)`,
  ).run(guestId, name || "Gast", friend_code, now);
  return { guest_id: guestId, name: name || "Gast", friend_code, created_at: now };
}

/** Sucht einen Gast per Freundescode (case-insensitiv, Bindestrich egal). */
export function getGuestByCode(code: string): GuestRow | undefined {
  const norm = code.trim().toUpperCase().replace(/\s/g, "");
  const db = getDb();
  // exakt (mit Bindestrich) zuerst, sonst tolerant ohne Sonderzeichen
  const exact = db.prepare(`SELECT * FROM guests WHERE UPPER(friend_code) = ?`).get(norm) as GuestRow | undefined;
  if (exact) return exact;
  const stripped = norm.replace(/[^A-Z0-9]/g, "");
  return db
    .prepare(`SELECT * FROM guests WHERE REPLACE(UPPER(friend_code), '-', '') = ?`)
    .get(stripped) as GuestRow | undefined;
}

/** Normalisiert ein Paar, damit jede Verbindung nur einmal gespeichert wird. */
function pair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export type ConnectResult =
  | { ok: true; partner: GuestRow; already: boolean }
  | { ok: false; reason: "self" | "not_found" };

/**
 * Verbindet den Gast `guestId` mit dem Inhaber von `code`.
 * `ensureGuest` muss für den Aufrufer vorher aufgerufen werden (macht die Route).
 */
export function connectByCode(guestId: string, code: string, now: string): ConnectResult {
  const target = getGuestByCode(code);
  if (!target) return { ok: false, reason: "not_found" };
  if (target.guest_id === guestId) return { ok: false, reason: "self" };
  const [a, b] = pair(guestId, target.guest_id);
  const db = getDb();
  const existed = db.prepare(`SELECT 1 FROM connections WHERE guest_a = ? AND guest_b = ?`).get(a, b);
  if (!existed) {
    db.prepare(`INSERT INTO connections (guest_a, guest_b, created_at) VALUES (?, ?, ?)`).run(a, b, now);
  }
  return { ok: true, partner: target, already: !!existed };
}

/** Alle verbundenen Gäste eines Gasts. */
export function getConnections(guestId: string): GuestRow[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT guest_a, guest_b FROM connections WHERE guest_a = ? OR guest_b = ?`)
    .all(guestId, guestId) as { guest_a: string; guest_b: string }[];
  const partnerIds = rows.map((r) => (r.guest_a === guestId ? r.guest_b : r.guest_a));
  if (partnerIds.length === 0) return [];
  const placeholders = partnerIds.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM guests WHERE guest_id IN (${placeholders})`)
    .all(...partnerIds) as GuestRow[];
}

/**
 * Matches für einen Gast: pro Verbindung die Gerichte, die BEIDE mögen
 * (Verdict like oder super). Doppel-Superlike wird markiert.
 */
export function getMatches(guestId: string): MatchGroup[] {
  const db = getDb();
  const partners = getConnections(guestId);
  const stmt = db.prepare(`
    SELECT a.slug AS slug, a.recipe_name AS recipeName, a.category AS category,
           a.verdict AS mine, b.verdict AS theirs
    FROM verdicts a
    JOIN verdicts b ON a.slug = b.slug
    WHERE a.guest_id = @me AND b.guest_id = @partner
      AND a.verdict IN ('like','super') AND b.verdict IN ('like','super')
    ORDER BY (a.verdict = 'super' AND b.verdict = 'super') DESC, a.recipe_name ASC
  `);
  const groups: MatchGroup[] = [];
  for (const p of partners) {
    const rows = stmt.all({ me: guestId, partner: p.guest_id }) as Omit<MatchRecipe, "bothSuper">[];
    groups.push({
      partner: { guestId: p.guest_id, name: p.name, friendCode: p.friend_code },
      recipes: rows.map((r) => ({ ...r, bothSuper: r.mine === "super" && r.theirs === "super" })),
    });
  }
  return groups;
}

/** Ein Eintrag im Freunde-Feed: ein Gericht, das ein:e verbundene:r Freund:in mag. */
export interface FriendFeedItem {
  slug: string;
  recipeName: string;
  category: string;
  verdict: "like" | "super";
  at: string;
  /** Kein guestId: der ist das Geheimnis des Freundes. Der Code reicht zum Filtern. */
  friend: { name: string; friendCode: string };
}

/**
 * Freunde-Feed: die zuletzt gemochten Gerichte (like/super) aller VERBUNDENEN Gäste,
 * neueste zuerst. Quelle ist der Dauerstand `verdicts` (updated_at = letzter Like).
 * Nur Gäste aus `getConnections`, nie andere.
 */
export function getFriendsFeed(guestId: string, limit = 50): FriendFeedItem[] {
  const partners = getConnections(guestId);
  if (partners.length === 0) return [];
  const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const ids = partners.map((p) => p.guest_id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT guest_id, slug, recipe_name AS recipeName, category, verdict, updated_at AS at
       FROM verdicts
       WHERE verdict IN ('like','super') AND guest_id IN (${placeholders})
       ORDER BY updated_at DESC, slug ASC
       LIMIT ?`,
    )
    .all(...ids, n) as { guest_id: string; slug: string; recipeName: string; category: string; verdict: "like" | "super"; at: string }[];
  const byId = new Map(partners.map((p) => [p.guest_id, p]));
  return rows.map((r) => {
    const p = byId.get(r.guest_id)!;
    return {
      slug: r.slug, recipeName: r.recipeName, category: r.category, verdict: r.verdict, at: r.at,
      friend: { name: p.name, friendCode: p.friend_code },
    };
  });
}

/** Ein frisch entstandenes Match beim Swipen (für die „Es ist ein Match!"-Animation). */
export interface MatchPing {
  name: string;
  theirs: Verdict;
  bothSuper: boolean;
}

/**
 * Prüft, ob mein gerade gesetztes Verdict (`myVerdict`) auf `slug` ein Match mit
 * verbundenen Freund:innen ergibt — also ob jemand, mit dem ich verbunden bin,
 * dasselbe Gericht auch mag (like/super). Gibt diese Partner zurück.
 * Nur relevant für like/super (Rechts-/Hoch-Swipe).
 */
export function getMatchPartnersForSlug(guestId: string, slug: string, myVerdict: Verdict): MatchPing[] {
  if (myVerdict !== "like" && myVerdict !== "super") return [];
  const partners = getConnections(guestId);
  if (partners.length === 0) return [];
  const ids = partners.map((p) => p.guest_id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT guest_id, verdict FROM verdicts
       WHERE slug = ? AND verdict IN ('like','super') AND guest_id IN (${placeholders})`,
    )
    .all(slug, ...ids) as { guest_id: string; verdict: Verdict }[];
  const nameById = new Map(partners.map((p) => [p.guest_id, p.name]));
  return rows.map((r) => ({
    name: nameById.get(r.guest_id) ?? "Freund:in",
    theirs: r.verdict,
    bothSuper: myVerdict === "super" && r.verdict === "super",
  }));
}

/** Öffentliche Aggregat-Zähler pro Gericht (KEINE Namen): likes = like+super, supers = super. */
export interface TrendingCount {
  likes: number;
  supers: number;
  /** Koch-Einträge („bereits gekocht“), alle Gäste zusammen */
  cooked: number;
  /** Summe aus (Sterne − 3) je Bewertung: 5 Sterne = +2, 3 = 0, 1 = −2 */
  starPoints: number;
}

export function getTrendingCounts(): Record<string, TrendingCount> {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT slug,
             SUM(CASE WHEN verdict IN ('like','super') THEN 1 ELSE 0 END) AS likes,
             SUM(CASE WHEN verdict = 'super' THEN 1 ELSE 0 END) AS supers
      FROM verdicts
      GROUP BY slug
    `)
    .all() as { slug: string; likes: number; supers: number }[];
  const out: Record<string, TrendingCount> = {};
  const at = (slug: string) => (out[slug] ??= { likes: 0, supers: 0, cooked: 0, starPoints: 0 });
  for (const r of rows) { const c = at(r.slug); c.likes = r.likes; c.supers = r.supers; }
  // Sortierung „Beliebt“ (13.11.2026): Sterne und Koch-Verlauf zählen mit. Nur Lesen, keine Namen.
  const cooked = db.prepare(`SELECT slug, COUNT(*) AS n FROM cook_events GROUP BY slug`).all() as { slug: string; n: number }[];
  for (const r of cooked) at(r.slug).cooked = r.n;
  const stars = db.prepare(`SELECT slug, SUM(stars - 3) AS pts FROM ratings GROUP BY slug`).all() as { slug: string; pts: number }[];
  for (const r of stars) at(r.slug).starPoints = r.pts;
  return out;
}

// ── Admin-Verwaltung (Personen löschen etc.) ──────────────────────────────────

export interface AdminPerson {
  guestId: string;
  name: string;
  friendCode: string | null;
  likes: number;
  supers: number;
  nopes: number;
  total: number;
  connections: number;
  connectedTo: { guestId: string; name: string }[];
  liked: string[];
  lastActive: string | null;
  createdAt: string | null;
  registeredAt: string | null; // Datum der Account-Registrierung (accounts.created_at)
}

/**
 * Alle Personen für das Admin-Panel — vereint die `guests`-Tabelle (mit Code)
 * und die `verdicts` (auch Alt-Gäste ohne guests-Zeile), plus Verbindungs-Anzahl.
 */
export function getAdminPersons(): AdminPerson[] {
  const db = getDb();
  const guests = db.prepare(`SELECT guest_id, name, friend_code, created_at FROM guests`).all() as GuestRow[];
  const verdicts = db
    .prepare(`SELECT guest_id, name, recipe_name, slug, verdict, updated_at FROM verdicts`)
    .all() as { guest_id: string; name: string; recipe_name: string; slug: string; verdict: Verdict; updated_at: string }[];
  const conns = db.prepare(`SELECT guest_a, guest_b FROM connections`).all() as { guest_a: string; guest_b: string }[];
  const accounts = db.prepare(`SELECT guest_id, created_at FROM accounts`).all() as { guest_id: string; created_at: string }[];
  const regByGuest = new Map(accounts.map((a) => [a.guest_id, a.created_at]));

  const map = new Map<string, AdminPerson>();
  const ensure = (id: string, name: string): AdminPerson => {
    let p = map.get(id);
    if (!p) {
      p = { guestId: id, name: name || "Gast", friendCode: null, likes: 0, supers: 0, nopes: 0, total: 0, connections: 0, connectedTo: [], liked: [], lastActive: null, createdAt: null, registeredAt: null };
      map.set(id, p);
    }
    return p;
  };

  for (const g of guests) {
    const p = ensure(g.guest_id, g.name);
    p.name = g.name;
    p.friendCode = g.friend_code;
    p.createdAt = g.created_at;
  }
  for (const v of verdicts) {
    const p = ensure(v.guest_id, v.name);
    if (v.name) p.name = v.name;
    if (v.verdict === "like") p.likes += 1;
    else if (v.verdict === "super") p.supers += 1;
    else p.nopes += 1;
    p.total += 1;
    if (v.verdict === "like" || v.verdict === "super") p.liked.push(v.recipe_name || v.slug);
    if (!p.lastActive || v.updated_at > p.lastActive) p.lastActive = v.updated_at;
  }
  for (const c of conns) {
    const pa = map.get(c.guest_a);
    const pb = map.get(c.guest_b);
    if (pa && pb) {
      pa.connectedTo.push({ guestId: pb.guestId, name: pb.name });
      pb.connectedTo.push({ guestId: pa.guestId, name: pa.name });
    } else {
      // Verbindung zu jemandem ohne Personen-Eintrag (selten) — nur der bekannten Seite zählen
      if (pa) pa.connectedTo.push({ guestId: c.guest_b, name: "?" });
      if (pb) pb.connectedTo.push({ guestId: c.guest_a, name: "?" });
    }
  }
  for (const p of map.values()) {
    p.connections = p.connectedTo.length;
    p.registeredAt = regByGuest.get(p.guestId) ?? null;
  }

  return [...map.values()].sort(
    (a, b) => (b.lastActive ?? "").localeCompare(a.lastActive ?? "") || (b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
  );
}

/** Admin: verbindet zwei Personen direkt (per guestId, ohne Code). Paar normalisiert. */
export function adminConnect(a: string, b: string, now: string): { ok: boolean; already: boolean; reason?: "self" } {
  if (a === b) return { ok: false, already: false, reason: "self" };
  const db = getDb();
  const [x, y] = pair(a, b);
  const had = db.prepare(`SELECT 1 FROM connections WHERE guest_a = ? AND guest_b = ?`).get(x, y);
  if (!had) db.prepare(`INSERT INTO connections (guest_a, guest_b, created_at) VALUES (?, ?, ?)`).run(x, y, now);
  return { ok: true, already: !!had };
}

/** Admin: trennt eine Verbindung zwischen zwei Personen. */
export function adminDisconnect(a: string, b: string): { removed: number } {
  const [x, y] = pair(a, b);
  const removed = getDb().prepare(`DELETE FROM connections WHERE guest_a = ? AND guest_b = ?`).run(x, y).changes;
  return { removed };
}

/** Löscht eine Person vollständig: Verdicts, Verbindungen, Gruppen-Mitgliedschaften, Gast. */
export function deleteGuestCascade(guestId: string): { verdicts: number; connections: number; guest: number } {
  const db = getDb();
  const tx = db.transaction((id: string) => {
    const verdicts = db.prepare(`DELETE FROM verdicts WHERE guest_id = ?`).run(id).changes;
    const connections = db.prepare(`DELETE FROM connections WHERE guest_a = ? OR guest_b = ?`).run(id, id).changes;
    db.prepare(`DELETE FROM group_members WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM evening_picks WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM swipe_days WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM ratings WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM preferences WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM cook_events WHERE author_guest = ? OR partner_guest = ?`).run(id, id);
    db.prepare(`DELETE FROM accounts WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM sessions WHERE guest_id = ?`).run(id);
    const guest = db.prepare(`DELETE FROM guests WHERE guest_id = ?`).run(id).changes;
    return { verdicts, connections, guest };
  });
  return tx(guestId);
}

// ── v4: Accounts (Benutzername + Passwort) ────────────────────────────────────

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const hash = Buffer.from(hashHex, "hex");
  const test = scryptSync(password, Buffer.from(saltHex, "hex"), hash.length);
  return hash.length === test.length && timingSafeEqual(hash, test);
}

export type RegisterResult =
  | { ok: true; guestId: string; name: string }
  | { ok: false; reason: "taken" | "invalid" };

/**
 * Legt einen Account an. Ist `existingGuestId` gesetzt und hat noch keinen Account,
 * wird er übernommen (bestehende Likes/Gruppen bleiben) — sonst neue Identität.
 */
export function registerAccount(username: string, password: string, existingGuestId: string | null, now: string): RegisterResult {
  const name = username.trim();
  const norm = name.toLowerCase();
  if (name.length < 2 || password.length < 4) return { ok: false, reason: "invalid" };
  const db = getDb();
  if (db.prepare(`SELECT 1 FROM accounts WHERE username_norm = ?`).get(norm)) return { ok: false, reason: "taken" };

  let guestId = (existingGuestId ?? "").trim();
  if (guestId && db.prepare(`SELECT 1 FROM accounts WHERE guest_id = ?`).get(guestId)) {
    guestId = ""; // an dieser ID hängt schon ein Account → neue Identität
  }
  if (!guestId) guestId = randomUUID();

  ensureGuest(guestId, name, now);
  db.prepare(`UPDATE guests SET name = ? WHERE guest_id = ?`).run(name, guestId);
  db.prepare(`INSERT INTO accounts (username_norm, username, password_hash, guest_id, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(norm, name, hashPassword(password), guestId, now);
  return { ok: true, guestId, name };
}

export type LoginResult = { ok: true; guestId: string; name: string } | { ok: false };

export function loginAccount(username: string, password: string): LoginResult {
  const norm = username.trim().toLowerCase();
  const row = getDb()
    .prepare(`SELECT username, password_hash, guest_id FROM accounts WHERE username_norm = ?`)
    .get(norm) as { username: string; password_hash: string; guest_id: string } | undefined;
  if (!row || !verifyPassword(password, row.password_hash)) return { ok: false };
  return { ok: true, guestId: row.guest_id, name: row.username };
}

/** Ob an einer Identität ein Account hängt (für die UI). */
export function hasAccount(guestId: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM accounts WHERE guest_id = ?`).get(guestId);
}

/** Bewertungen eines Gasts als { slug: verdict } — für Server-Hydration nach Login. */
export function getVerdictsForGuest(guestId: string): Record<string, Verdict> {
  const rows = getDb().prepare(`SELECT slug, verdict FROM verdicts WHERE guest_id = ?`).all(guestId) as { slug: string; verdict: Verdict }[];
  const out: Record<string, Verdict> = {};
  for (const r of rows) out[r.slug] = r.verdict;
  return out;
}

// ── v8: Sterne-Bewertung nach dem Kochen ──────────────────────────────────────

/** Setzt/aktualisiert eine Sterne-Bewertung (1..5). */
export function upsertRating(v: {
  guestId: string; name: string; slug: string; recipeName: string; category: string; stars: number; now: string;
}) {
  const stars = Math.max(1, Math.min(5, Math.round(v.stars)));
  getDb().prepare(`
    INSERT INTO ratings (guest_id, name, slug, recipe_name, category, stars, updated_at)
    VALUES (@guestId, @name, @slug, @recipeName, @category, @stars, @now)
    ON CONFLICT(guest_id, slug) DO UPDATE SET
      name = @name, recipe_name = @recipeName, category = @category,
      stars = @stars, updated_at = @now
  `).run({ ...v, stars });
}

/** Entfernt eine Sterne-Bewertung. */
export function deleteRating(guestId: string, slug: string) {
  getDb().prepare(`DELETE FROM ratings WHERE guest_id = ? AND slug = ?`).run(guestId, slug);
}

/** Sterne eines Gasts als { slug: stars } — für Hydration. */
export function getRatingsForGuest(guestId: string): Record<string, number> {
  const rows = getDb().prepare(`SELECT slug, stars FROM ratings WHERE guest_id = ?`).all(guestId) as { slug: string; stars: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.slug] = r.stars;
  return out;
}

/** Öffentliche Sterne-Aggregate pro Gericht (Schnitt + Anzahl) — für Anzeige/Admin. */
export function getRatingAverages(): Record<string, { avg: number; count: number }> {
  const rows = getDb().prepare(`
    SELECT slug, AVG(stars) AS avg, COUNT(*) AS count FROM ratings GROUP BY slug
  `).all() as { slug: string; avg: number; count: number }[];
  const out: Record<string, { avg: number; count: number }> = {};
  for (const r of rows) out[r.slug] = { avg: Math.round(r.avg * 10) / 10, count: r.count };
  return out;
}

// ── v8: Vorlieben ("Was ich nicht mag") ───────────────────────────────────────

/** Speichert die Abneigungen eines Gasts (normalisierte, kleingeschriebene Tokens). */
export function setDislikes(guestId: string, dislikes: string[], now: string) {
  const clean = Array.from(
    new Set(
      dislikes
        .map((d) => d.trim().toLowerCase())
        .filter((d) => d.length >= 2 && d.length <= 40),
    ),
  ).slice(0, 30);
  getDb().prepare(`
    INSERT INTO preferences (guest_id, dislikes, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(guest_id) DO UPDATE SET dislikes = excluded.dislikes, updated_at = excluded.updated_at
  `).run(guestId, clean.join(","), now);
}

/** Liest die Abneigungen eines Gasts als Token-Liste. */
export function getDislikes(guestId: string): string[] {
  const row = getDb().prepare(`SELECT dislikes FROM preferences WHERE guest_id = ?`).get(guestId) as { dislikes: string } | undefined;
  if (!row?.dislikes) return [];
  return row.dislikes.split(",").map((d) => d.trim()).filter(Boolean);
}

// ── v9: Koch-Verlauf ("bereits gekocht", optional mit wem) ─────────────────────

export interface CookEvent {
  id: number;
  slug: string;
  recipeName: string;
  category: string;
  cookedOn: string;              // YYYY-MM-DD
  withGuest: string | null;      // die andere Person (aus Sicht des Abfragenden)
  withName: string | null;
  isAuthor: boolean;             // hat der Abfragende den Eintrag angelegt?
}

/** Legt einen Koch-Eintrag an. partnerGuest null = alleine. Gibt die neue id zurück. */
export function addCookEvent(v: {
  authorGuest: string; slug: string; recipeName: string; category: string;
  partnerGuest: string | null; cookedOn: string; now: string;
}): number {
  const info = getDb().prepare(`
    INSERT INTO cook_events (slug, recipe_name, category, author_guest, partner_guest, cooked_on, created_at)
    VALUES (@slug, @recipeName, @category, @authorGuest, @partnerGuest, @cookedOn, @now)
  `).run(v);
  return Number(info.lastInsertRowid);
}

/** Löscht einen Koch-Eintrag — nur der Autor darf. */
export function deleteCookEvent(id: number, guestId: string): { removed: number } {
  return { removed: getDb().prepare(`DELETE FROM cook_events WHERE id = ? AND author_guest = ?`).run(id, guestId).changes };
}

/** Alle Koch-Einträge, in denen der Gast Autor ODER Partner ist (neueste zuerst). */
export function getCookEventsForGuest(guestId: string): CookEvent[] {
  const rows = getDb().prepare(`
    SELECT ce.id, ce.slug, ce.recipe_name AS recipeName, ce.category, ce.cooked_on AS cookedOn,
           ce.author_guest AS authorGuest, ce.partner_guest AS partnerGuest,
           ga.name AS authorName, gp.name AS partnerName
    FROM cook_events ce
    LEFT JOIN guests ga ON ga.guest_id = ce.author_guest
    LEFT JOIN guests gp ON gp.guest_id = ce.partner_guest
    WHERE ce.author_guest = ? OR ce.partner_guest = ?
    ORDER BY ce.cooked_on DESC, ce.id DESC
  `).all(guestId, guestId) as {
    id: number; slug: string; recipeName: string; category: string; cookedOn: string;
    authorGuest: string; partnerGuest: string | null; authorName: string | null; partnerName: string | null;
  }[];
  return rows.map((r) => {
    const isAuthor = r.authorGuest === guestId;
    return {
      id: r.id, slug: r.slug, recipeName: r.recipeName, category: r.category, cookedOn: r.cookedOn,
      withGuest: isAuthor ? r.partnerGuest : r.authorGuest,
      withName: isAuthor ? r.partnerName : r.authorName,
      isAuthor,
    };
  });
}

// ── v3.1: Gruppen ─────────────────────────────────────────────────────────────

export interface GroupRow { group_id: string; name: string; group_code: string; created_at: string }

/** Ein Gericht im Gruppen-Ranking: wie viele Mitglieder mögen es (like/super). */
export interface GroupMatch {
  slug: string;
  recipeName: string;
  category: string;
  count: number;        // Mitglieder, die es mögen (like ODER super)
  supers: number;       // davon per Superlike
  memberCount: number;  // Gruppengröße
  unanimous: boolean;   // alle Mitglieder mögen es
}

export interface GroupView {
  id: string;
  name: string;
  code: string;
  members: { guestId: string; name: string }[];
  memberCount: number;
  matches: GroupMatch[];
  // "Essensplan für heute Abend": aktuelle Runde (getrennt von den Favoriten)
  evening: { plan: GroupMatch[]; myPicks: number };
}

function generateGroupCode(db: Database.Database, name: string): string {
  const prefix = codePrefix(name);
  const exists = db.prepare(`SELECT 1 FROM groups WHERE group_code = ?`);
  for (let i = 0; i < 40; i++) {
    const code = `${prefix}-${randomSuffix(i < 20 ? 3 : 4)}`;
    if (!exists.get(code)) return code;
  }
  return `${prefix}-${randomSuffix(6)}`;
}

/** Mitglieder einer Gruppe mit Namen (aus guests, Fallback verdicts). */
function groupMembers(db: Database.Database, groupId: string): { guestId: string; name: string }[] {
  return db.prepare(`
    SELECT gm.guest_id AS guestId,
           COALESCE(g.name, (SELECT v.name FROM verdicts v WHERE v.guest_id = gm.guest_id LIMIT 1), 'Gast') AS name
    FROM group_members gm
    LEFT JOIN guests g ON g.guest_id = gm.guest_id
    WHERE gm.group_id = ?
    ORDER BY name COLLATE NOCASE
  `).all(groupId) as { guestId: string; name: string }[];
}

/** Gruppen-Ranking: Gerichte sortiert nach Anzahl Mitglieder, die sie mögen. */
export function getGroupMatches(groupId: string): GroupMatch[] {
  const db = getDb();
  const memberCount = (db.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`).get(groupId) as { n: number }).n;
  if (memberCount === 0) return [];
  const rows = db.prepare(`
    SELECT v.slug AS slug,
           MAX(v.recipe_name) AS recipeName,
           MAX(v.category) AS category,
           COUNT(DISTINCT v.guest_id) AS cnt,
           COUNT(DISTINCT CASE WHEN v.verdict = 'super' THEN v.guest_id END) AS supers
    FROM verdicts v
    JOIN group_members gm ON gm.guest_id = v.guest_id AND gm.group_id = @gid
    WHERE v.verdict IN ('like','super')
    GROUP BY v.slug
    ORDER BY cnt DESC, supers DESC, recipeName ASC
  `).all({ gid: groupId }) as { slug: string; recipeName: string; category: string; cnt: number; supers: number }[];
  return rows.map((r) => ({
    slug: r.slug,
    recipeName: r.recipeName || r.slug,
    category: r.category || "",
    count: r.cnt,
    supers: r.supers,
    memberCount,
    unanimous: r.cnt === memberCount,
  }));
}

export function getGroupByCode(code: string): GroupRow | undefined {
  const norm = code.trim().toUpperCase().replace(/\s/g, "");
  const db = getDb();
  const exact = db.prepare(`SELECT * FROM groups WHERE UPPER(group_code) = ?`).get(norm) as GroupRow | undefined;
  if (exact) return exact;
  const stripped = norm.replace(/[^A-Z0-9]/g, "");
  return db.prepare(`SELECT * FROM groups WHERE REPLACE(UPPER(group_code), '-', '') = ?`).get(stripped) as GroupRow | undefined;
}

/** Legt eine Gruppe an; wenn creatorGuestId gesetzt ist, wird er direkt Mitglied. */
export function createGroup(creatorGuestId: string | null, name: string, now: string): GroupRow {
  const db = getDb();
  const group_id = randomUUID();
  const code = generateGroupCode(db, name || "Gruppe");
  db.prepare(`INSERT INTO groups (group_id, name, group_code, created_at) VALUES (?, ?, ?, ?)`).run(group_id, name || "Gruppe", code, now);
  if (creatorGuestId) {
    db.prepare(`INSERT OR IGNORE INTO group_members (group_id, guest_id, joined_at) VALUES (?, ?, ?)`).run(group_id, creatorGuestId, now);
  }
  return { group_id, name: name || "Gruppe", group_code: code, created_at: now };
}

export type JoinGroupResult = { ok: true; group: GroupRow; already: boolean } | { ok: false; reason: "not_found" };

export function joinGroupByCode(guestId: string, code: string, now: string): JoinGroupResult {
  const g = getGroupByCode(code);
  if (!g) return { ok: false, reason: "not_found" };
  const db = getDb();
  const had = db.prepare(`SELECT 1 FROM group_members WHERE group_id = ? AND guest_id = ?`).get(g.group_id, guestId);
  if (!had) db.prepare(`INSERT INTO group_members (group_id, guest_id, joined_at) VALUES (?, ?, ?)`).run(g.group_id, guestId, now);
  return { ok: true, group: g, already: !!had };
}

/** Verlässt eine Gruppe; leere Gruppen werden aufgeräumt. */
export function leaveGroup(guestId: string, groupId: string): { removed: number; deletedGroup: boolean } {
  const db = getDb();
  const removed = db.prepare(`DELETE FROM group_members WHERE group_id = ? AND guest_id = ?`).run(groupId, guestId).changes;
  db.prepare(`DELETE FROM evening_picks WHERE group_id = ? AND guest_id = ?`).run(groupId, guestId);
  const remaining = (db.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`).get(groupId) as { n: number }).n;
  let deletedGroup = false;
  if (remaining === 0) {
    db.prepare(`DELETE FROM evening_picks WHERE group_id = ?`).run(groupId);
    db.prepare(`DELETE FROM groups WHERE group_id = ?`).run(groupId);
    deletedGroup = true;
  }
  return { removed, deletedGroup };
}

/** Alle Gruppen eines Gasts inkl. Mitglieder + Ranking. */
export function getGroupsForGuest(guestId: string): GroupView[] {
  const db = getDb();
  const groups = db.prepare(`
    SELECT g.* FROM groups g
    JOIN group_members gm ON gm.group_id = g.group_id
    WHERE gm.guest_id = ?
    ORDER BY g.created_at DESC
  `).all(guestId) as GroupRow[];
  return groups.map((g) => {
    const members = groupMembers(db, g.group_id);
    return {
      id: g.group_id, name: g.name, code: g.group_code, members, memberCount: members.length,
      matches: getGroupMatches(g.group_id),
      evening: { plan: getEveningPlan(g.group_id), myPicks: getEveningPickCount(g.group_id, guestId) },
    };
  });
}

// ── v5: "Essensplan für heute Abend" (getrennte, zurücksetzbare Runde pro Gruppe) ──

/** Setzt/entfernt eine Abend-Bewertung (verdict null = entfernen). */
export function setEveningPick(v: {
  groupId: string; guestId: string; slug: string; recipeName: string; category: string; verdict: Verdict | null; now: string;
}) {
  const db = getDb();
  if (v.verdict === null) {
    db.prepare(`DELETE FROM evening_picks WHERE group_id = ? AND guest_id = ? AND slug = ?`).run(v.groupId, v.guestId, v.slug);
    return;
  }
  db.prepare(`
    INSERT INTO evening_picks (group_id, guest_id, slug, recipe_name, category, verdict, updated_at)
    VALUES (@groupId, @guestId, @slug, @recipeName, @category, @verdict, @now)
    ON CONFLICT(group_id, guest_id, slug) DO UPDATE SET
      recipe_name = @recipeName, category = @category, verdict = @verdict, updated_at = @now
  `).run(v);
}

/** Leert die Abend-Runde einer Person in einer Gruppe ("Neuer Abend"). */
export function resetEvening(groupId: string, guestId: string): { removed: number } {
  return { removed: getDb().prepare(`DELETE FROM evening_picks WHERE group_id = ? AND guest_id = ?`).run(groupId, guestId).changes };
}

export function getEveningPickCount(groupId: string, guestId: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM evening_picks WHERE group_id = ? AND guest_id = ?`).get(groupId, guestId) as { n: number }).n;
}

/** Abend-Ranking: Gerichte sortiert danach, wie viele Mitglieder sie HEUTE wollen. */
export function getEveningPlan(groupId: string): GroupMatch[] {
  const db = getDb();
  const memberCount = (db.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`).get(groupId) as { n: number }).n;
  if (memberCount === 0) return [];
  const rows = db.prepare(`
    SELECT e.slug AS slug,
           MAX(e.recipe_name) AS recipeName,
           MAX(e.category) AS category,
           COUNT(DISTINCT e.guest_id) AS cnt,
           COUNT(DISTINCT CASE WHEN e.verdict = 'super' THEN e.guest_id END) AS supers
    FROM evening_picks e
    JOIN group_members gm ON gm.guest_id = e.guest_id AND gm.group_id = @gid
    WHERE e.group_id = @gid AND e.verdict IN ('like','super')
    GROUP BY e.slug
    ORDER BY cnt DESC, supers DESC, recipeName ASC
  `).all({ gid: groupId }) as { slug: string; recipeName: string; category: string; cnt: number; supers: number }[];
  return rows.map((r) => ({
    slug: r.slug, recipeName: r.recipeName || r.slug, category: r.category || "",
    count: r.cnt, supers: r.supers, memberCount, unanimous: r.cnt === memberCount,
  }));
}

// ── Admin: Gruppen verwalten ──────────────────────────────────────────────────

export interface AdminGroup {
  id: string; name: string; code: string; createdAt: string;
  members: { guestId: string; name: string }[];
  memberCount: number;
}

export function getAdminGroups(): AdminGroup[] {
  const db = getDb();
  const groups = db.prepare(`SELECT * FROM groups ORDER BY created_at DESC`).all() as GroupRow[];
  return groups.map((g) => {
    const members = groupMembers(db, g.group_id);
    return { id: g.group_id, name: g.name, code: g.group_code, createdAt: g.created_at, members, memberCount: members.length };
  });
}

export function addGroupMember(groupId: string, guestId: string, now: string): { added: boolean } {
  const db = getDb();
  const had = db.prepare(`SELECT 1 FROM group_members WHERE group_id = ? AND guest_id = ?`).get(groupId, guestId);
  if (!had) db.prepare(`INSERT INTO group_members (group_id, guest_id, joined_at) VALUES (?, ?, ?)`).run(groupId, guestId, now);
  return { added: !had };
}

export function removeGroupMember(groupId: string, guestId: string): { removed: number } {
  return { removed: getDb().prepare(`DELETE FROM group_members WHERE group_id = ? AND guest_id = ?`).run(groupId, guestId).changes };
}

export function deleteGroup(groupId: string): { members: number; group: number } {
  const db = getDb();
  const tx = db.transaction((id: string) => {
    db.prepare(`DELETE FROM evening_picks WHERE group_id = ?`).run(id);
    return {
      members: db.prepare(`DELETE FROM group_members WHERE group_id = ?`).run(id).changes,
      group: db.prepare(`DELETE FROM groups WHERE group_id = ?`).run(id).changes,
    };
  });
  return tx(groupId);
}


// ── v11: Sitzungen (Token statt nackter guestId) ──────────────────────────────

const SESSION_DAYS = 365;
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

/** Neue Sitzung für eine Identität; gibt das Klartext-Token zurück (nur hier, nie gespeichert). */
export function createSession(guestId: string, now = new Date(), via: "login" | "migration" = "login"): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86400_000).toISOString();
  const iso = now.toISOString();
  getDb().prepare(`INSERT INTO sessions (token_hash, guest_id, created_at, last_used, expires_at, via) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(hashToken(token), guestId, iso, iso, expiresAt, via);
  return { token, expiresAt };
}

/** Zu einem Token die Identität, oder null (unbekannt/abgelaufen). Läuft ein Token ab, wird es entfernt. */
export function guestForToken(token: string, now = new Date()): string | null {
  if (!token || token.length > 200) return null;
  const db = getDb();
  const h = hashToken(token);
  const row = db.prepare(`SELECT guest_id, expires_at FROM sessions WHERE token_hash = ?`).get(h) as { guest_id: string; expires_at: string } | undefined;
  if (!row) return null;
  if (row.expires_at < now.toISOString()) { db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(h); return null; }
  db.prepare(`UPDATE sessions SET last_used = ? WHERE token_hash = ?`).run(now.toISOString(), h);
  return row.guest_id;
}

export function deleteSession(token: string): number {
  return getDb().prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hashToken(token)).changes;
}

export function guestHasSession(guestId: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM sessions WHERE guest_id = ? LIMIT 1`).get(guestId);
}

export function getAccountForGuest(guestId: string): { username: string; password_hash: string } | undefined {
  return getDb().prepare(`SELECT username, password_hash FROM accounts WHERE guest_id = ?`).get(guestId) as { username: string; password_hash: string } | undefined;
}

export function checkPasswordForGuest(guestId: string, password: string): boolean {
  const a = getAccountForGuest(guestId);
  return !!a && verifyPassword(password, a.password_hash);
}

/**
 * Konto/Gast selbst löschen (App-Store 5.1.1(v)). Entfernt alles, was der Person gehört:
 * Bewertungen, Tageseinträge, Sterne, Vorlieben, eigene Koch-Einträge, Verbindungen,
 * Gruppen-Mitgliedschaften (leere Gruppen verschwinden), Account, Sitzungen, Gast.
 * Koch-Einträge anderer, in denen die Person nur Partner war, bleiben ohne Partner stehen.
 * Alles in einer Transaktion: Admin-Auswertung (aus verdicts/guests) bleibt konsistent.
 */
export function deleteOwnAccount(guestId: string): { verdicts: number; guest: number } {
  const db = getDb();
  const tx = db.transaction((id: string) => {
    const verdicts = db.prepare(`DELETE FROM verdicts WHERE guest_id = ?`).run(id).changes;
    db.prepare(`DELETE FROM connections WHERE guest_a = ? OR guest_b = ?`).run(id, id);
    db.prepare(`DELETE FROM group_members WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM evening_picks WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM swipe_days WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM ratings WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM preferences WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM cook_events WHERE author_guest = ?`).run(id);
    db.prepare(`UPDATE cook_events SET partner_guest = NULL WHERE partner_guest = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE guest_id = ?`).run(id);
    db.prepare(`DELETE FROM sessions WHERE guest_id = ?`).run(id);
    const guest = db.prepare(`DELETE FROM guests WHERE guest_id = ?`).run(id).changes;
    // Eingereichte Rezepte bleiben (Christian prüft/veröffentlicht sie), aber ohne Bezug zur Person.
    // Eigene (private) Rezepte werden ausgeblendet, nicht gelöscht (Datei und Zeile bleiben).
    try { db.prepare(`UPDATE recipes SET ausgeblendet_am = COALESCE(ausgeblendet_am, ?) WHERE eingereicht_von = ? AND privat = 1`).run(new Date().toISOString(), id); } catch { /* Tabelle nur bei RECIPE_SOURCE=db / vor Schema v2 */ }
    try { db.prepare(`UPDATE recipes SET eingereicht_von = NULL, eingereicht_name = NULL WHERE eingereicht_von = ?`).run(id); } catch { /* Tabelle nur bei RECIPE_SOURCE=db */ }
    // Gruppen ohne Mitglieder aufräumen
    db.prepare(`DELETE FROM evening_picks WHERE group_id IN (SELECT group_id FROM groups WHERE group_id NOT IN (SELECT group_id FROM group_members))`).run();
    db.prepare(`DELETE FROM groups WHERE group_id NOT IN (SELECT group_id FROM group_members)`).run();
    return { verdicts, guest };
  });
  return tx(guestId);
}
