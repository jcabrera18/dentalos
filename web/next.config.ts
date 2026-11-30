import type { NextConfig } from "next";

// ── Headers de seguridad (pentest VOS-10) ────────────────────────────────────
// Enforced: los que no pueden romper la app (anti-clickjacking, HSTS, nosniff, referrer).
// CSP completa en modo REPORT-ONLY: el navegador loguea violaciones en la consola sin
// bloquear. Cuando en prod no aparezcan violaciones legítimas, pasar CSP_REPORT_ONLY a
// "Content-Security-Policy" (enforce). Limita, entre otras cosas, a qué dominios puede
// mandar datos un script inyectado (connect-src).
const origin = (u?: string) => {
  try { return u ? new URL(u).origin : '' } catch { return '' }
}
const API_ORIGIN = origin(process.env.NEXT_PUBLIC_API_URL)
const SUPABASE_ORIGIN = origin(process.env.NEXT_PUBLIC_SUPABASE_URL)
const SUPABASE_WS = SUPABASE_ORIGIN.replace(/^https:/, 'wss:')
const POSTHOG_ORIGIN = origin(process.env.NEXT_PUBLIC_POSTHOG_HOST) || 'https://app.posthog.com'

const CSP_REPORT_ONLY = [
  "default-src 'self'",
  // Next inyecta scripts inline (hidratación) y el layout tiene el script de tema.
  `script-src 'self' 'unsafe-inline' https://www.googletagmanager.com ${POSTHOG_ORIGIN} https://*.posthog.com`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${SUPABASE_ORIGIN} https://www.googletagmanager.com https://*.google.com https://*.doubleclick.net`,
  "font-src 'self' data:",
  "media-src 'self' blob:",
  `connect-src 'self' ${API_ORIGIN} ${SUPABASE_ORIGIN} ${SUPABASE_WS} ${POSTHOG_ORIGIN} https://*.posthog.com https://www.google.com https://www.googletagmanager.com https://*.doubleclick.net`,
  "frame-src https://www.googletagmanager.com https://*.doubleclick.net",
  "worker-src 'self' blob:",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ')

const securityHeaders = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
  { key: 'Content-Security-Policy-Report-Only', value: CSP_REPORT_ONLY },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
]

const nextConfig: NextConfig = {
  // Tree-shaking más agresivo para librerías con muchos named exports:
  // importa solo los símbolos usados (iconos, piezas de gráficos) en vez del barrel entero.
  experimental: {
    optimizePackageImports: ["lucide-react", "recharts"],
  },
  // En producción saca los console.* (dejamos error/warn) para no enviar logs al cliente.
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error", "warn"] } : false,
  },
  // Sin source maps del browser en producción (no exponer el código fuente).
  productionBrowserSourceMaps: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }]
  },
};

export default nextConfig;
