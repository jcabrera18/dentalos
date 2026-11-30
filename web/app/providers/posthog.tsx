'use client'

import posthog from 'posthog-js'
import { PostHogProvider } from 'posthog-js/react'
import { useEffect } from 'react'

// Analytics SIN datos de pacientes (pentest VOS-07, Ley 25.326):
//   - sin autocapture (registraba el texto de lo clickeado: nombres de pacientes en
//     listados y agenda) ni grabación de sesión;
//   - las URLs se envían sin query string y con los UUIDs reemplazados por ":id"
//     (ej. /patients/:id/consents), así no viaja ningún identificador de paciente.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function sanitizeUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const u = new URL(value, 'https://placeholder.invalid')
    const path = u.pathname.replace(UUID_RE, ':id')
    return value.startsWith('http') ? `${u.origin}${path}` : path
  } catch {
    return value.split('?')[0].replace(UUID_RE, ':id')
  }
}

const URL_PROPS = ['$current_url', '$pathname', '$referrer', '$initial_referrer', '$initial_current_url'] as const

export function PHProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    posthog.init(process.env.NEXT_PUBLIC_POSTHOG_KEY!, {
      api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://app.posthog.com',
      capture_pageview: false,
      capture_pageleave: false,
      autocapture: false,
      disable_session_recording: true,
      mask_all_text: true,
      mask_all_element_attributes: true,
      before_send: (event) => {
        if (!event) return event
        const props = event.properties ?? {}
        for (const k of URL_PROPS) if (k in props) props[k] = sanitizeUrl(props[k])
        if (event.$set) for (const k of URL_PROPS) if (k in event.$set) event.$set[k] = sanitizeUrl(event.$set[k])
        if (event.$set_once) for (const k of URL_PROPS) if (k in event.$set_once) event.$set_once[k] = sanitizeUrl(event.$set_once[k])
        return event
      },
    })
  }, [])

  return <PostHogProvider client={posthog}>{children}</PostHogProvider>
}
