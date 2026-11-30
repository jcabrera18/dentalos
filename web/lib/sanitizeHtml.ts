// Sanitizador del HTML de consentimientos al RENDERIZAR (pentest VOS-10).
// La API ya sanitiza al guardar (dentalos-api/src/lib/sanitizeHtml.ts, mismo criterio),
// pero esto cubre los consentimientos guardados antes del fix y es defensa en profundidad.
import DOMPurify from 'dompurify'

const ALLOWED_TAGS = [
  'p', 'div', 'span', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'small', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'a',
]

export function sanitizeConsentHtml(html: string | null | undefined): string {
  if (!html) return ''
  // DOMPurify necesita DOM: en SSR (sin window) no se renderiza HTML no confiable.
  if (typeof window === 'undefined') return ''
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR: ['class', 'style', 'align', 'href', 'title', 'colspan', 'rowspan'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  })
}
