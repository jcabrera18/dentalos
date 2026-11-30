import { createClient } from './supabase'

const API_URL = process.env.NEXT_PUBLIC_API_URL!

function getFriendlyApiError(message?: string, status?: number) {
  if (
    status === 409 &&
    message === 'Professional has an overlapping appointment at that time'
  ) {
    return 'Ese profesional ya tiene un turno en ese horario. Elegí otro horario o seleccioná otro profesional.'
  }

  if (status === 409 && message === 'downgrade_not_allowed') {
    return 'Tenés un plan superior activo. Para no perder los días ya pagados, vas a poder cambiar a un plan inferior recién cuando venza tu suscripción.'
  }

  if (status === 409 && message === 'Patient with this phone/document already exists') {
    return 'Ya existe un paciente con ese teléfono o DNI.'
  }

  return message ?? 'API error'
}

async function doFetch(path: string, token: string | undefined, fetchOptions: RequestInit) {
  return fetch(`${API_URL}${path}`, {
    ...fetchOptions,
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...fetchOptions.headers,
    },
  })
}

export async function apiFetch(
  path: string,
  options: RequestInit & { token?: string } = {}
) {
  const { token, ...fetchOptions } = options

  let res = await doFetch(path, token, fetchOptions)

  // Token expired mid-session: refresh and retry once
  if (res.status === 401 && token) {
    const supabase = createClient()
    const { data } = await supabase.auth.refreshSession()
    const newToken = data.session?.access_token
    if (newToken) {
      res = await doFetch(path, newToken, fetchOptions)
    }
  }

  const text = await res.text()
  const data = text ? JSON.parse(text) : {}

  // Usuario dado de baja por la clínica: cerrar la sesión local (SIGNED_OUT limpia el
  // cache de React Query/IndexedDB, ver lib/queryClient.tsx) y volver al login.
  if (res.status === 401 && data?.code === 'USER_INACTIVE' && typeof window !== 'undefined') {
    await createClient().auth.signOut().catch(() => {})
    window.location.href = '/login'
  }

  if (!res.ok) {
    throw new Error(getFriendlyApiError(data.error, res.status))
  }

  return data
}
