'use client'

import { usePathname } from 'next/navigation'
import { useEffect } from 'react'
import { usePostHog } from 'posthog-js/react'
import { sanitizeUrl } from './posthog'

// Pageview sin query string ni UUIDs (ver posthog.tsx). Antes se enviaba la URL
// completa, con IDs de pacientes y parámetros de búsqueda.
export function PostHogPageview() {
  const pathname = usePathname()
  const posthog  = usePostHog()

  useEffect(() => {
    if (pathname && posthog) {
      posthog.capture('$pageview', { '$current_url': sanitizeUrl(window.origin + pathname) })
    }
  }, [pathname, posthog])

  return null
}
