"use client";

import { sitzungEinrichten } from "@/lib/sitzungClient";

// Schon beim Laden des Moduls (vor den ersten Aufrufen der Seite) einrichten.
if (typeof window !== "undefined") sitzungEinrichten();

/** Bearer-Token, zentrale Neuanmeldung und Neuladen nach neuem Ausrollen (src/lib/sitzungClient.ts). */
export function SitzungEinrichten() {
  return null;
}
