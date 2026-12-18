import type { Metadata, Viewport } from "next";
import { Geist, Outfit } from "next/font/google";
import { ThemeProvider } from "@/components/ThemeProvider";
import { ToastProvider } from "@/components/ui/Toast";
import { SitzungEinrichten } from "@/components/SitzungEinrichten";
import { env } from "@/lib/env";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const outfit = Outfit({
  variable: "--font-outfit",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(env.SITE_URL),
  title: "Rezepte — swipe dich satt",
  description:
    "Wisch dich durch Christians Lieblingsrezepte. Nach rechts für lecker, hoch für Superlike.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    // „default“ wie Outfits: mit „black-translucent“ meldete iOS 26 der Home-Bildschirm-App beim
    // Start eine um ~110 pt zu kurze Höhe (Leiste schwebte, Sheets endeten zu früh), bis man scrollte.
    statusBarStyle: "default",
    title: "Rezepte",
  },
  // Next schreibt nur „mobile-web-app-capable“; iOS liest den Apple-Namen
  other: { "apple-mobile-web-app-capable": "yes" },
  icons: {
    // Icon v3 (Entwurf 3-01, 08.11.2026), gebaut mit tools/icon/bauen_v3.mjs.
    // Neue Namen, damit iOS und Browser nicht das alte zwischenspeichern.
    icon: [
      { url: "/icon-v3.svg", type: "image/svg+xml" },
      { url: "/favicon-32-v3.png", type: "image/png", sizes: "32x32" },
    ],
    apple: "/apple-touch-icon-v3.png",
  },
};

const STANDALONE_SCRIPT = `(function(){try{
var n=navigator,d=document.documentElement;
if(!(n.standalone||matchMedia("(display-mode: standalone)").matches))return;
var set=function(){var w=screen.width,h=screen.height;if(Math.min(w,h)>=500)return;
var p=matchMedia("(orientation: portrait)").matches;d.style.setProperty("--screen-h",(p?Math.max(w,h):Math.min(w,h))+"px");d.classList.add("standalone");};
set();addEventListener("orientationchange",set);addEventListener("resize",set);
}catch(e){}})();`;

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
  // Nur helles Design → eine feste Theme-Farbe (kein Dark-Mode mehr)
  themeColor: "#f4eee3",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="de"
      className={`${geistSans.variable} ${outfit.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        {/* Home-Bildschirm-App auf dem iPhone: feste Bildschirmhöhe als --screen-h vorgeben, bevor
            gerendert wird (iOS 26 meldet beim Start eine zu kurze Viewport-Höhe). Siehe .app-h in globals.css. */}
        <script dangerouslySetInnerHTML={{ __html: STANDALONE_SCRIPT }} />
      </head>
      <body className="min-h-full overflow-x-hidden">
        <SitzungEinrichten />
        <ThemeProvider>
          <ToastProvider>{children}</ToastProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
