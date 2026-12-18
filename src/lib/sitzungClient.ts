/**
 * Sitzung in der App (18.12.2026, Fehler „Übernehmen“ → „Nicht angemeldet.“ am iPhone).
 *
 * 1) Bearer neben dem Cookie: Die iPhone-Hülle (Capacitor, WKWebView mit server.url) verliert
 *    das httpOnly-Cookie `rezepte-session`, localStorage (guestId, Bewertungen) bleibt aber.
 *    Darum merkt sich die Seite das Token, das der Server bei Anmeldung, Registrierung und
 *    Migration im Kopf `x-rezepte-session` mitschickt, und hängt es an jeden Aufruf der
 *    eigenen `/api/…` als `Authorization: Bearer`. Nie in einer URL, nie im Log.
 * 2) Zentrale Neuanmeldung: Jede Antwort 401 mit `code: "sitzung"` löst das Ereignis
 *    `rezepte:sitzung-weg` aus; page.tsx zeigt dann die Anmeldung statt eines Toasts.
 *    So deckt es alle Wege ab, auch die, die selbst nicht auf den Code achten.
 * 3) Neue Fassung laden: Die Hülle hält die Seite im Speicher, auch über ein Ausrollen
 *    hinweg. Kommt die App in den Vordergrund, prüft sie (höchstens einmal je Minute), ob die
 *    Startseite andere Skripte nennt als die geladene Seite, und lädt dann neu, außer man
 *    tippt gerade etwas ein.
 */

export const TOKEN_KEY = "rezepte-session-token";
export const SESSION_HEADER = "x-rezepte-session";
export const SITZUNG_WEG = "rezepte:sitzung-weg";

export function storedToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) ?? ""; } catch { return ""; }
}

export function storeToken(t: string): void {
  try { if (t && t.length <= 200) localStorage.setItem(TOKEN_KEY, t); } catch { /* privat/voll */ }
}

export function clearToken(): void {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

function eigeneApi(input: RequestInfo | URL): boolean {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, window.location.href);
    return u.origin === window.location.origin && u.pathname.startsWith("/api/");
  } catch {
    return false;
  }
}

type Fetch = typeof fetch;

/** Baut den Fetch mit Bearer/Token-Speicher/Neuanmeldung um `base` herum (testbar ohne Browser). */
export function sitzungsFetch(base: Fetch, istEigeneApi: (i: RequestInfo | URL) => boolean, melden: () => void): Fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!istEigeneApi(input)) return base(input, init);
    const token = storedToken();
    let opts = init;
    if (token) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
      opts = { ...init, headers };
    }
    const res = await base(input, opts);
    const neu = res.headers.get(SESSION_HEADER);
    if (neu) storeToken(neu);
    if (res.status === 401) {
      try {
        const d = (await res.clone().json()) as { code?: unknown } | null;
        if (d?.code === "sitzung") {
          // Server kennt weder Bearer noch Cookie: altes Token weg, Anmeldung zeigen
          if (token) clearToken();
          melden();
        }
      } catch { /* kein JSON */ }
    }
    return res;
  };
}

function tipptGerade(): boolean {
  const a = document.activeElement;
  if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && (a as HTMLInputElement).type !== "search"))) return true;
  for (const t of Array.from(document.querySelectorAll("textarea"))) if (t.value.trim()) return true;
  return false;
}

const SKRIPT_RE = /<script[^>]+src="([^"]*\/_next\/static\/[^"]+\.js)"/g;

/** Skripte, die eine Startseite nennt, aber in `geladen` fehlen (= neue Fassung live). */
export function neueSkripte(html: string, geladen: Set<string>): string[] {
  const neu: string[] = [];
  for (const m of html.matchAll(SKRIPT_RE)) {
    const pfad = m[1].replace(/&amp;/g, "&").replace(/^https?:\/\/[^/]+/, "");
    if (!geladen.has(pfad)) neu.push(pfad);
  }
  return neu;
}

let zuletztGeprueft = 0;
async function neueFassungPruefen(): Promise<void> {
  if (document.visibilityState !== "visible") return;
  if (Date.now() - zuletztGeprueft < 60_000) return;
  zuletztGeprueft = Date.now();
  try {
    // dieselbe Seite neu anfragen (andere Seiten nennen andere Skripte)
    const res = await fetch(window.location.pathname, { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return;
    const html = await res.text();
    const geladen = new Set(
      Array.from(document.scripts).map((s) => s.src).filter(Boolean).map((s) => new URL(s, window.location.href).pathname + new URL(s, window.location.href).search),
    );
    if (!neueSkripte(html, geladen).length) return;
    if (tipptGerade()) { zuletztGeprueft = 0; return; } // beim nächsten Vordergrund erneut
    window.location.reload();
  } catch { /* offline egal */ }
}

/** Einmal im Browser aufrufen (Layout). */
export function sitzungEinrichten(): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as { __rezepteSitzung?: boolean };
  if (w.__rezepteSitzung) return;
  w.__rezepteSitzung = true;
  const melden = () => { try { window.dispatchEvent(new Event(SITZUNG_WEG)); } catch { /* ignore */ } };
  window.fetch = sitzungsFetch(window.fetch.bind(window), eigeneApi, melden);
  zuletztGeprueft = Date.now(); // gerade frisch geladen
  document.addEventListener("visibilitychange", () => { void neueFassungPruefen(); });
  window.addEventListener("pageshow", (e) => { if ((e as PageTransitionEvent).persisted) void neueFassungPruefen(); });
}
