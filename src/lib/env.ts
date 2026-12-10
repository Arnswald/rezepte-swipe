/**
 * Minimale Env-Konfiguration der Rezepte-App.
 *
 * Rezept-Quelle: bevorzugt absolute Pfade (OBSIDIAN_RECIPES_PATH /
 * OBSIDIAN_IMAGES_PATH) — im Container der read-only Mount. recipes.ts liest
 * diese direkt aus process.env; hier steht nur der Vault-Fallback.
 */
export const env = {
  /** Fallback, wenn statt der abs. Pfade der ganze Vault gemountet ist */
  OBSIDIAN_VAULT_PATH: process.env.OBSIDIAN_VAULT_PATH,
  /** Schreibbarer Datenordner: Bild-Cache (WebP) + eingegangene Vorschläge */
  DATA_DIR: process.env.DATA_DIR ?? "./data",
  /** Optional (Phase 2): Vorschläge zusätzlich an einen n8n-Webhook posten */
  N8N_SUGGEST_WEBHOOK: process.env.N8N_SUGGEST_WEBHOOK,
  /** Optional: Link im „Quelle"-Feld → an die Scraping-Automation (WF10b) posten */
  N8N_LINK_WEBHOOK: process.env.N8N_LINK_WEBHOOK,
  /** Optional: geheimer Kopf X-Rezepte-Token für die n8n-Webhooks (nur gesendet, wenn gesetzt) */
  N8N_WEBHOOK_SECRET: process.env.N8N_WEBHOOK_SECRET,
  /** PIN für die Admin-Statistik (/admin). Ohne PIN ist die Admin-Seite gesperrt. */
  ADMIN_PIN: process.env.ADMIN_PIN,
  /** Schlüssel für Maschinen (n8n, Mac-Runner): Header x-server-key. Ohne Schlüssel sind diese Wege zu. */
  RECIPE_SERVER_KEY: process.env.RECIPE_SERVER_KEY,
  /** Öffentliche Basis-URL — für absolute OG-/Teilen-Links (WhatsApp-Vorschau). */
  SITE_URL: (process.env.SITE_URL ?? "https://rezepte.christianarns.de").replace(/\/$/, ""),
};
