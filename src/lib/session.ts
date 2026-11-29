/**
 * Sitzungen: ein zufälliges Token statt der nackten guestId als Passwort-Ersatz.
 *
 * - Token kommt als httpOnly-Cookie `rezepte-session` (Web und App-Hülle, die die
 *   Live-Seite lädt) ODER als Header `Authorization: Bearer <token>` (falls die App
 *   später gebündelt wird). Serverseitig liegt nur der SHA-256 (Tabelle `sessions`).
 * - Sanfte Migration: Alte Geräte kennen nur die guestId. Solange `SESSION_ENFORCE`
 *   nicht auf "1" steht, gilt die guestId aus dem Body weiter, und `/api/me`
 *   (das die App beim Öffnen ruft) stellt dem Gerät beim nächsten Besuch ein Token aus.
 * - Mit Token gewinnt immer die Identität des Tokens, nie die guestId aus dem Body.
 */

import { NextResponse } from "next/server";
import { createSession, guestForToken, guestHasSession, hasAccount } from "@/lib/db";

export const SESSION_COOKIE = "rezepte-session";
const MAX_AGE = 365 * 86400;

export function sessionEnforced(): boolean {
  return process.env.SESSION_ENFORCE === "1";
}

export function tokenFromRequest(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (m) return m[1];
  const cookie = req.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) {
      try { return decodeURIComponent(v.join("=")); } catch { return ""; }
    }
  }
  return "";
}

/** Identität der Anfrage laut Token, sonst null. */
export function sessionGuest(req: Request): string | null {
  const t = tokenFromRequest(req);
  return t ? guestForToken(t) : null;
}

/**
 * Die Identität, für die eine Anfrage gilt. Token vor Body-guestId.
 * Leerer String = nicht angemeldet (Aufrufer antworten wie bei fehlender guestId).
 */
export function resolveGuestId(req: Request, bodyGuestId: string | null | undefined): string {
  const fromToken = sessionGuest(req);
  if (fromToken) return fromToken;
  if (sessionEnforced()) return "";
  const g = (bodyGuestId ?? "").trim().slice(0, 64);
  // Wer schon eine Sitzung oder ein Konto hat, darf sich nur noch mit Token ausweisen:
  // sonst genügt das Wissen der guestId, um fremde Daten zu schreiben.
  if (g && (guestHasSession(g) || hasAccount(g))) return "";
  return g;
}

/** Stille Migration: nur Gäste ohne Konto und ohne Sitzung bekommen ein Token (Herkunft 'migration'). */
export function migrationAllowed(guestId: string): boolean {
  return !hasAccount(guestId) && !guestHasSession(guestId);
}

/** Neue Sitzung aus der Migration alter Geräte. */
export function createMigrationSession(guestId: string): string {
  return createSession(guestId, new Date(), "migration").token;
}

/** Setzt das Sitzungs-Cookie an einer Antwort. */
export function attachSession(res: NextResponse, token: string): NextResponse {
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.SESSION_INSECURE !== "1",
    path: "/",
    maxAge: MAX_AGE,
  });
  return res;
}

export function clearSession(res: NextResponse): NextResponse {
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
  return res;
}

/** Neue Sitzung ausstellen und ans Ergebnis hängen. das Token geht nur per httpOnly-Cookie raus. */
export function issueSession(res: NextResponse, guestId: string): { res: NextResponse; token: string } {
  const { token } = createSession(guestId);
  return { res: attachSession(res, token), token };
}

/**
 * Für Schreibrouten: 401, wenn eine Body-guestId abgelehnt wurde (Gast hat Sitzung/Konto, Anfrage ohne passendes Token).
 * Gibt null zurück, wenn alles in Ordnung ist oder gar keine guestId mitkam.
 */
export function denyForeignGuest(req: Request, bodyGuestId: string | null | undefined): NextResponse | null {
  if (!(bodyGuestId ?? "").trim()) return null;
  if (resolveGuestId(req, bodyGuestId)) return null;
  return nichtAngemeldet();
}

/**
 * 401 mit `code: "sitzung"`: Die App erkennt daran, dass ihre Sitzung fehlt (Cookie verloren,
 * abgelaufen) und zeigt die Neuanmeldung, statt nur „Nicht angemeldet“ anzuzeigen.
 */
export function nichtAngemeldet(): NextResponse {
  return NextResponse.json({ error: "Nicht angemeldet.", code: "sitzung" }, { status: 401 });
}
