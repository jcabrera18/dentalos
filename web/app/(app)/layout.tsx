'use client'

import { usePathname, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase'
import type { AuthChangeEvent, AuthResponse, Session } from '@supabase/supabase-js'
import { apiFetch } from '@/lib/api'
import { useAppTheme, PlansModalProvider } from '../providers'
import { useState, useEffect } from 'react'
import { Plus_Jakarta_Sans } from 'next/font/google'
import {
  LayoutDashboard,
  CalendarDays,
  Users,
  CreditCard,
  UserPlus,
  Sun,
  Moon,
  LogOut,
  AlertTriangle,
  Clock,
  Settings,
  Loader2,
  BarChart2,
  ChevronDown,
  ChevronRight,
  TrendingUp,
  Activity,
  Lock,
} from 'lucide-react'
import { useSubscription, invalidateSubscriptionCache } from '@/lib/useSubscription'
import { syncPatients } from '@/lib/patientsLocalDb'
import { NavigationProgress } from '@/components/NavigationProgress'
import { NotificationBell } from '@/components/NotificationBell'
import { usePermissions } from '@/lib/queries'
import { InviteRolePicker } from '@/components/InviteRolePicker'
import type { Permission } from '@/lib/permissions'
import { StableLabel } from '@/components/StableLabel'

const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  display: 'swap',
})

// VitalOS multi-especialidad: estos destinos son TRANSVERSALES a todas las
// disciplinas (matriz en lib/capabilities.ts), así que no se gatean. El único
// módulo específico de odontología (odontograma) no es un ítem de menú: vive en
// la ficha del paciente y se gatea ahí. Si en el futuro se agrega un ítem propio
// de una disciplina, filtrarlo acá con hasCapability([me.discipline], feature)
// en vez de hardcodearlo.
// `perm`: permiso requerido (rol Administrativo). owner/admin/professional
// tienen todos en true, así que para ellos el menú no cambia.
const NAV_ITEMS: { href: string; icon: typeof LayoutDashboard; label: string; perm?: Permission }[] = [
  { href: '/dashboard', icon: LayoutDashboard, label: 'Inicio' },
  { href: '/agenda', icon: CalendarDays, label: 'Agenda', perm: 'agenda.manage' },
  { href: '/patients', icon: Users, label: 'Pacientes', perm: 'patients.manage' },
]

// Guard de rutas por rol/permiso (UX: la API ya devuelve 403 igual). El orden
// importa: la primera regla cuyo patrón matchea decide.
type RouteGuard = { pattern: RegExp; perm?: Permission; clinical?: boolean }
const ROUTE_GUARDS: RouteGuard[] = [
  { pattern: /^\/patients\/[^/]+\/(clinical-history|consents)(\/|$)/, clinical: true },
  { pattern: /^\/patients\/[^/]+\/quotes(\/|$)/, perm: 'quotes.manage' },
  { pattern: /^\/patients(\/|$)/, perm: 'patients.manage' },
  { pattern: /^\/agenda(\/|$)/, perm: 'agenda.manage' },
  { pattern: /^\/stats(\/|$)/, perm: 'finance.view' },
]

const STATS_ITEMS = [
  { href: '/stats/financial', icon: TrendingUp, label: 'Financieras' },
  { href: '/stats/clinical', icon: Activity, label: 'Clínicas' },
]

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const supabase = createClient()
  const { theme, setTheme } = useAppTheme()
  const [mounted, setMounted] = useState(false)
  const [navLoading, setNavLoading] = useState<string | null>(null)
  const [showLogoutModal, setShowLogoutModal] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'loading' | 'copied' | 'error'>('idle')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [showInviteSuccess, setShowInviteSuccess] = useState(false)
  const [inviteLink, setInviteLink] = useState<string | null>(null)
  const [linkCopied, setLinkCopied] = useState(false)
  const [statsOpen, setStatsOpen] = useState(() => pathname.startsWith('/stats/'))
  const [statsSheetOpen, setStatsSheetOpen] = useState(false)
  const { data: subscription, loading: subLoading, refetch: refetchSubscription } = useSubscription()
  const [showPlansModal, setShowPlansModal] = useState(false)
  const [selectedPlan, setSelectedPlan] = useState<'starter' | 'growth' | 'scale' | null>(null)
  const [billing, setBilling] = useState<'monthly' | 'annual'>('monthly')
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [qrInitPoint, setQrInitPoint] = useState<string | null>(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrError, setQrError] = useState<string | null>(null)
  const [qrRetry, setQrRetry] = useState(0)
  const [qrTimeLeft, setQrTimeLeft] = useState<number | null>(null)
  const [navePaymentRequestId, setNavePaymentRequestId] = useState<string | null>(null)
  const [naveExternalId, setNaveExternalId] = useState<string | null>(null)
  const [manualCheckLoading, setManualCheckLoading] = useState(false)
  const [manualCheckMsg, setManualCheckMsg] = useState<{ type: 'info' | 'error'; text: string } | null>(null)
  const [paymentConfirmed, setPaymentConfirmed] = useState(false)
  const [subEndsAtOnOpen, setSubEndsAtOnOpen] = useState<string | null>(null)
  // NAVE activo. MercadoPago queda como fallback en código (selector comentado abajo).
  const [paymentMethod, setPaymentMethod] = useState<'nave' | 'mercadopago'>('nave')
  const [showInviteRolePicker, setShowInviteRolePicker] = useState(false)
  const [inviteRole, setInviteRole] = useState<'professional' | 'receptionist'>('professional')
  const access = usePermissions()
  const navItems = NAV_ITEMS.filter(i => !i.perm || access.can(i.perm))
  const showStats = access.can('finance.view')
  const routeGuard = ROUTE_GUARDS.find(g => g.pattern.test(pathname))
  const routeBlocked = access.ready && !!routeGuard && (
    (routeGuard.clinical && !access.clinicalAccess) ||
    (!!routeGuard.perm && !access.can(routeGuard.perm))
  )

  const QR_DURATION_SECS = 25 * 60

  const PLAN_KEY_MAP: Record<string, 'starter' | 'growth' | 'scale'> = {
    basic: 'starter',
    pro: 'growth',
    clinic: 'scale',
    enterprise: 'scale',
  }

  // Ranking de planes para distinguir upgrade de downgrade. El upgrade aplica al
  // instante; el downgrade lo frenamos mientras quede tiempo pagado del plan
  // superior, para que el cliente no pierda días ya abonados.
  const PLAN_RANK: Record<string, number> = {
    free: 0, basic: 1, pro: 2, clinic: 3, enterprise: 4,
    starter: 1, growth: 2, scale: 3,
  }

  // Hay un plan superior vigente: suscripción activa, no en prueba y sin vencer.
  const hasActivePaidPlan =
    !!subscription &&
    subscription.status === 'active' &&
    !subscription.trial.active &&
    !subscription.subscription.expired &&
    !!subscription.subscription.endsAt

  const currentPlanRank = subscription ? (PLAN_RANK[subscription.plan] ?? 0) : 0

  // Un plan del modal es un downgrade bloqueado si su rango es menor al actual
  // y todavía hay tiempo pagado del plan superior.
  function isBlockedDowngrade(planKey: 'starter' | 'growth' | 'scale') {
    return hasActivePaidPlan && (PLAN_RANK[planKey] ?? 0) < currentPlanRank
  }

  const subEndsAtFormatted = subscription?.subscription.endsAt
    ? new Date(subscription.subscription.endsAt).toLocaleDateString('es-AR', { day: 'numeric', month: 'long', year: 'numeric' })
    : null

  function openRenewalModal() {
    const key = subscription?.plan ? (PLAN_KEY_MAP[subscription.plan] ?? 'growth') : 'growth'
    setSelectedPlan(key)
    setShowPlansModal(true)
  }

  const PLANS = [
    {
      key: 'starter' as const,
      name: 'Starter',
      monthlyPrice: '$38.000',
      annualPrice:  '$380.000',
      description: 'Ordená tu consultorio desde el día 1',
      features: ['Agenda y turnos online', 'Historia clínica con odontograma', 'Hasta 100 pacientes', '1 profesional', 'Soporte en español'],
      highlight: false,
    },
    {
      key: 'growth' as const,
      name: 'Growth',
      monthlyPrice: '$58.000',
      annualPrice:  '$580.000',
      description: 'Dejá de perder pacientes y llená tu agenda',
      features: ['Todo lo de Starter', 'Pacientes ilimitados', 'Hasta 3 profesionales', '500 recordatorios WhatsApp/mes', 'Confirmación automática de turnos', 'Soporte prioritario'],
      highlight: true,
    },
    {
      key: 'scale' as const,
      name: 'Scale',
      monthlyPrice: '$95.000',
      annualPrice:  '$950.000',
      description: 'Gestioná tu clínica como una empresa',
      features: ['Todo lo de Growth', 'Hasta 10 profesionales', '1.000 recordatorios WhatsApp/mes', 'Reportes avanzados', 'Onboarding personalizado', 'Soporte dedicado'],
      highlight: false,
    },
  ]

  // Warm-up: apenas abre la app, espejamos la cartera de pacientes a IndexedDB en
  // background (full la 1ª vez, delta después). El listado es lo más probable que usen,
  // así que cuando entren a /patients la búsqueda ya está lista y offline.
  useEffect(() => {
    supabase.auth.getSession().then((result: Awaited<ReturnType<typeof supabase.auth.getSession>>) => {
      if (result.data.session) void syncPatients().catch(() => {})
    })
  }, [])

  useEffect(() => {
    setMounted(true)

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event: AuthChangeEvent, session: Session | null) => {
      // Solo redirigir si la sesión realmente terminó (no durante hidratación)
      if (event === 'SIGNED_OUT' && !session) {
        setTimeout(() => router.push('/'), 100)
      }
    })

    // Refrescar token cuando el usuario vuelve de suspensión/background
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        supabase.auth.getSession().then((result: Awaited<ReturnType<typeof supabase.auth.getSession>>) => {
          const session = result.data.session
          if (!session) return
          const nowSecs = Math.floor(Date.now() / 1000)
          const expiresAt = session.expires_at ?? 0
          if (expiresAt - nowSecs < 300) {
            supabase.auth.refreshSession()
          }
        })
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      subscription.unsubscribe()
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  // Detecta redirect de MercadoPago: limpia el cache y refresca la suscripción.
  // MP agrega ?collection_status=approved&payment_id=xxx a la back_url tras el pago.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const collectionStatus = params.get('collection_status')
    const status = params.get('status')
    const paymentId = params.get('payment_id') ?? params.get('collection_id')
    if ((collectionStatus === 'approved' || status === 'approved') && paymentId) {
      invalidateSubscriptionCache()
      refetchSubscription()
      const clean = new URL(window.location.href)
      ;['collection_id', 'collection_status', 'payment_id', 'status',
        'external_reference', 'payment_type', 'merchant_order_id'].forEach(k => clean.searchParams.delete(k))
      window.history.replaceState({}, '', clean.toString())
    }
  }, [])

  useEffect(() => {
    if (!selectedPlan) {
      setQrDataUrl(null)
      setQrInitPoint(null)
      setQrError(null)
      setNavePaymentRequestId(null)
      setNaveExternalId(null)
      setManualCheckMsg(null)
      setPaymentConfirmed(false)
      return
    }

    let cancelled = false
    setQrLoading(true)
    setQrDataUrl(null)
    setQrInitPoint(null)
    setQrError(null)
    setNavePaymentRequestId(null)
    setNaveExternalId(null)
    setManualCheckMsg(null)
    setSubEndsAtOnOpen(subscription?.subscription.endsAt ?? null)

    async function generateQr() {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        if (!session) throw new Error('Sin sesión')

        if (paymentMethod === 'nave') {
          const res = await apiFetch('/nave/preference', {
            method: 'POST',
            token: session.access_token,
            body: JSON.stringify({ plan: selectedPlan, billing }),
          })
          if (!cancelled) {
            setQrInitPoint(res.checkout_url)
            setNavePaymentRequestId(res.id)
            setNaveExternalId(res.external_payment_id)
          }
          if (res.qr_data) {
            const QRCode = (await import('qrcode')).default
            const dataUrl = await QRCode.toDataURL(res.qr_data, { width: 208, margin: 1 })
            if (!cancelled) setQrDataUrl(dataUrl)
          }
        } else {
          const res = await apiFetch('/mercadopago/preference', {
            method: 'POST',
            token: session.access_token,
            body: JSON.stringify({ plan: selectedPlan, billing }),
          })
          if (!cancelled) setQrInitPoint(res.init_point)
          if (res.qr_data) {
            const QRCode = (await import('qrcode')).default
            const dataUrl = await QRCode.toDataURL(res.qr_data, { width: 208, margin: 1 })
            if (!cancelled) setQrDataUrl(dataUrl)
          }
        }
      } catch (err) {
        if (!cancelled) setQrError('No se pudo generar el QR. Intentá de nuevo.')
      } finally {
        if (!cancelled) setQrLoading(false)
      }
    }

    generateQr()
    return () => { cancelled = true }
  }, [selectedPlan, qrRetry, paymentMethod])

  // Polling: verifica cada 4s si el pago fue confirmado mientras el modal está abierto.
  // Compara sub_ends_at contra el valor al abrir el modal para no disparar en upgrades
  // donde la suscripción ya está activa desde antes.
  useEffect(() => {
    if (!qrInitPoint || paymentConfirmed) return

    const check = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        if (!session) return
        const res = await apiFetch('/subscription/status', { token: session.access_token })
        const newEndsAt = res.subscription?.endsAt ?? null
        const changed = newEndsAt !== subEndsAtOnOpen
        if (changed && !res.alerts?.accessBlocked) {
          invalidateSubscriptionCache()
          await refetchSubscription()
          setPaymentConfirmed(true)
        }
      } catch { /* silencioso */ }
    }

    const interval = setInterval(check, 4000)
    return () => clearInterval(interval)
  }, [qrInitPoint, paymentConfirmed, subEndsAtOnOpen])

  // Countdown timer — only for Nave (MP links don't have a 25-min expiry)
  useEffect(() => {
    if (paymentMethod !== 'nave' || !qrInitPoint || qrError || paymentConfirmed) {
      setQrTimeLeft(null)
      return
    }
    setQrTimeLeft(QR_DURATION_SECS)
    const interval = setInterval(() => {
      setQrTimeLeft(prev => {
        if (prev === null || prev <= 1) { clearInterval(interval); return 0 }
        return prev - 1
      })
    }, 1000)
    return () => clearInterval(interval)
  }, [qrInitPoint, qrError, paymentConfirmed, paymentMethod])

  function formatQrTime(secs: number): string {
    const m = Math.floor(secs / 60).toString().padStart(2, '0')
    const s = (secs % 60).toString().padStart(2, '0')
    return `${m}:${s}`
  }

  async function handleManualCheck() {
    if (!navePaymentRequestId || !naveExternalId || manualCheckLoading) return
    setManualCheckLoading(true)
    setManualCheckMsg(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) throw new Error('Sin sesión')
      const res = await apiFetch('/nave/payment-status', {
        method: 'POST',
        token: session.access_token,
        body: JSON.stringify({ payment_request_id: navePaymentRequestId, external_payment_id: naveExternalId }),
      })
      if (res.activated || res.naveStatus === 'APPROVED') {
        invalidateSubscriptionCache()
        await refetchSubscription()
        setPaymentConfirmed(true)
        return
      }
      if (res.naveStatus === 'EXPIRED' || res.naveStatus === 'DISABLED' || res.naveStatus === 'BLOCKED') {
        setManualCheckMsg({ type: 'info', text: 'El QR venció. Generando uno nuevo...' })
        setTimeout(() => setQrRetry(r => r + 1), 1500)
        return
      }
      const STATUS_MSG: Record<string, { type: 'info' | 'error'; text: string }> = {
        PENDING:          { type: 'info',  text: 'Tu pago aún no fue acreditado. Esperá unos minutos e intentá de nuevo.' },
        PROCESSED:        { type: 'info',  text: 'El pago está siendo procesado. En breve se acredita.' },
        FAILURE_PROCESSED:{ type: 'error', text: 'El pago fue rechazado. Podés generar un nuevo QR e intentar con otro medio.' },
        BLOCKED:          { type: 'error', text: 'La intención está bloqueada. Contactá a soporte.' },
      }
      setManualCheckMsg(STATUS_MSG[res.naveStatus] ?? { type: 'info', text: `Estado: ${res.naveStatus}` })
    } catch {
      setManualCheckMsg({ type: 'error', text: 'No se pudo verificar el pago. Intentá de nuevo.' })
    } finally {
      setManualCheckLoading(false)
    }
  }

  async function handleCopyInviteLink(role: 'professional' | 'receptionist') {
    setShowInviteRolePicker(false)
    setInviteRole(role)
    setCopyState('loading')
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) throw new Error('No session')
      const res = await apiFetch('/professionals/invite', {
        method: 'POST',
        token: session.access_token,
        body: JSON.stringify({ role }),
      })
      const link: string = res.data.link
      setInviteLink(link)
      try {
        await navigator.clipboard.writeText(link)
        setLinkCopied(true)
      } catch {
        setLinkCopied(false)
      }
      setShowInviteSuccess(true)
      setCopyState('idle')
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error al generar el link'
      setErrorMessage(msg)
      setCopyState('idle')
    }
  }

  async function handleCopyLinkManual() {
    if (!inviteLink) return
    try {
      await navigator.clipboard.writeText(inviteLink)
      setLinkCopied(true)
    } catch {
      // si aún falla, el usuario puede seleccionar el texto manualmente
    }
  }

  async function handleLogout() {
    await supabase.auth.signOut()
    router.push('/')
  }

  useEffect(() => { setNavLoading(null) }, [pathname])

  function navigateTo(href: string) {
    // Ya estás en esa ruta: router.push no cambia el pathname, así que los efectos
    // que limpian el spinner (dependientes de [pathname]) nunca dispararían y el
    // loader quedaría girando para siempre. Cortamos antes de arrancar.
    if (href === pathname) return
    setNavLoading(href)
    window.dispatchEvent(new Event('navigation-start'))
    router.push(href)
  }

  function isActive(href: string) {
    if (href === '/dashboard') return pathname === '/dashboard'
    return pathname.startsWith(href)
  }

  return (
    <PlansModalProvider openPlansModal={() => { setSelectedPlan(null); setShowPlansModal(true) }}>
    <div className={`${jakarta.className} min-h-screen bg-app flex`}>
      <NavigationProgress />

      {/* ── SIDEBAR — desktop ───────────────────────────────────── */}
      <aside className="hidden md:flex flex-col w-56 flex-shrink-0 bg-surface border-r border-app sticky top-0 h-screen">
        {/* Logo */}
        <div className="px-5 py-5 border-b border-app">
          <span className="text-xl font-extrabold tracking-tight text-app">
            Vital<span className="text-[#00C4BC]">OS</span>
          </span>
        </div>

        {/* Nav items */}
        <nav className="flex-1 px-3 py-4 space-y-1">
          {navItems.map(item => {
            const Icon = item.icon
            const active = isActive(item.href)
            const loading = navLoading === item.href
            return (
              <button
                key={item.href}
                onClick={() => navigateTo(item.href)}
                onMouseEnter={() => router.prefetch(item.href)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all cursor-pointer ${
                  active
                    ? 'bg-[#E6F8F1] text-[#00C4BC] dark:bg-[#00C4BC]/15'
                    : 'text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10'
                }`}
              >
                {loading
                  ? <Loader2 size={18} className="animate-spin text-[#00C4BC] shrink-0" />
                  : <Icon size={18} strokeWidth={active ? 2.2 : 1.8} className="shrink-0" />
                }
                {item.label}
              </button>
            )
          })}

          {/* Estadísticas — expandible */}
          {showStats && <div>
            <button
              onClick={() => setStatsOpen(o => !o)}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all cursor-pointer ${
                STATS_ITEMS.some(s => isActive(s.href))
                  ? 'bg-[#E6F8F1] text-[#00C4BC] dark:bg-[#00C4BC]/15'
                  : 'text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10'
              }`}
            >
              <BarChart2 size={18} strokeWidth={1.8} className="shrink-0" />
              <span className="flex-1 text-left">Estadísticas</span>
              {statsOpen
                ? <ChevronDown size={14} className="shrink-0 opacity-60" />
                : <ChevronRight size={14} className="shrink-0 opacity-60" />
              }
            </button>

            {statsOpen && (
              <div className="ml-3 mt-1 space-y-0.5 border-l-2 border-[#00C4BC]/20 pl-3">
                {STATS_ITEMS.map(item => {
                  const Icon = item.icon
                  const active = isActive(item.href)
                  const loading = navLoading === item.href
                  return (
                    <button
                      key={item.href}
                      onClick={() => navigateTo(item.href)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-sm font-medium transition-all cursor-pointer ${
                        active
                          ? 'bg-[#E6F8F1] text-[#00C4BC] dark:bg-[#00C4BC]/15'
                          : 'text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10'
                      }`}
                    >
                      {loading
                        ? <Loader2 size={16} className="animate-spin text-[#00C4BC] shrink-0" />
                        : <Icon size={16} strokeWidth={active ? 2.2 : 1.8} className="shrink-0" />
                      }
                      {item.label}
                    </button>
                  )
                })}
              </div>
            )}
          </div>}
        </nav>

        {/* Bottom actions */}
        <div className="px-3 py-4 border-t border-app space-y-1">
          <button
            onClick={() => navigateTo('/settings')}
            className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all cursor-pointer ${
              isActive('/settings') ? 'bg-[#E6F8F1] text-[#00C4BC] dark:bg-[#00C4BC]/15' : 'text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10'
            }`}
          >
            {navLoading === '/settings'
              ? <Loader2 size={18} className="animate-spin text-[#00C4BC] shrink-0" />
              : <Settings size={18} strokeWidth={isActive('/settings') ? 2.2 : 1.8} className="shrink-0" />
            }
            Configuración
          </button>

          {access.isOwnerOrAdmin && (
            <button
              onClick={() => setShowInviteRolePicker(true)}
              disabled={copyState === 'loading'}
              className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10 disabled:opacity-50 transition-all cursor-pointer"
            >
              <UserPlus size={18} strokeWidth={1.8} />
              {copyState === 'loading' ? 'Generando...' : 'Invitar al equipo'}
            </button>
          )}

          <button
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10 transition-all cursor-pointer"
          >
            {mounted
              ? theme === 'dark'
                ? <Sun size={18} strokeWidth={1.8} />
                : <Moon size={18} strokeWidth={1.8} />
              : <Sun size={18} strokeWidth={1.8} />
            }
            {mounted ? (theme === 'dark' ? 'Modo claro' : 'Modo oscuro') : 'Modo claro'}
          </button>

          <button
            onClick={() => setShowLogoutModal(true)}
            className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium text-app2 hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10 transition-all cursor-pointer"
          >
            <LogOut size={18} strokeWidth={1.8} />
            Cerrar sesión
          </button>
        </div>
      </aside>

      {/* ── MOBILE TOP BAR ──────────────────────────────────────── */}
      <div className="md:hidden fixed top-0 left-0 right-0 z-40 flex border-b border-app bg-surface px-4 py-3 items-center justify-between">
        <span className="text-lg font-extrabold tracking-tight text-app">
          Vital<span className="text-[#00C4BC]">OS</span>
        </span>
        <NotificationBell />
      </div>

      {/* ── CONTENIDO ───────────────────────────────────────────── */}
      <main className="flex-1 min-w-0 pb-20 md:pb-0 pt-14 md:pt-0">

        {/* Banner: trial por vencer (≤7 días) */}
        {subscription?.alerts.showTrialBanner && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-amber-800 text-sm">
              <Clock size={15} className="flex-shrink-0" />
              <span>
                Tu período de prueba vence en{' '}
                <strong>{subscription.trial.daysLeft} {subscription.trial.daysLeft === 1 ? 'día' : 'días'}</strong>.
                Elegí un plan para seguir usando VitalOS.
              </span>
            </div>
            <button
              onClick={() => { setSelectedPlan(null); setShowPlansModal(true) }}
              className="text-xs font-bold text-amber-800 bg-amber-200 hover:bg-amber-300 px-3 py-1 rounded-lg transition-colors flex-shrink-0"
            >
              Ver planes
            </button>
          </div>
        )}

        {/* Banner: suscripción por vencer (≤7 días) */}
        {subscription?.alerts.showRenewalBanner && (
          <div className="bg-orange-50 border-b border-orange-200 px-4 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-orange-800 text-sm">
              <AlertTriangle size={15} className="flex-shrink-0" />
              <span>
                Tu suscripción vence en{' '}
                <strong>{subscription.subscription.daysLeft} {subscription.subscription.daysLeft === 1 ? 'día' : 'días'}</strong>.
                Renovála para no perder el acceso.
              </span>
            </div>
            <button
              onClick={openRenewalModal}
              className="text-xs font-bold text-orange-800 bg-orange-200 hover:bg-orange-300 px-3 py-1 rounded-lg transition-colors flex-shrink-0"
            >
              Renovar
            </button>
          </div>
        )}

        {/* Wall: acceso bloqueado (trial o sub vencidos) */}
        {subLoading && !subscription ? (
          <div className="flex items-center justify-center min-h-[calc(100svh-56px)]">
            <div className="w-8 h-8 border-2 border-[#00C4BC] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : (subscription?.alerts.accessBlocked || subscription?.subscription.expired || subscription?.trial.expired) ? (
          <div className="flex items-center justify-center min-h-[calc(100svh-56px)] p-6">
            <div className="bg-white border border-[#E5E7EB] rounded-3xl max-w-md w-full p-10 text-center shadow-xl">
              <div className="w-16 h-16 rounded-full bg-red-50 flex items-center justify-center mx-auto mb-5">
                <AlertTriangle size={28} className="text-red-500" />
              </div>
              <h2 className="text-2xl font-extrabold text-[#0F1720] mb-2">
                {subscription.trial.expired
                  ? 'Tu período de prueba venció'
                  : 'Tu suscripción venció'}
              </h2>
              <p className="text-[#6B7280] text-sm mb-7">
                {subscription.trial.expired
                  ? 'Los 14 días de prueba terminaron. Elegí un plan para volver a acceder a tu consultorio.'
                  : 'Tu suscripción expiró. Renovála para seguir gestionando tu consultorio sin interrupciones.'}
              </p>
              <button
                onClick={() => subscription?.trial.expired
                  ? (() => { setSelectedPlan(null); setShowPlansModal(true) })()
                  : openRenewalModal()
                }
                className="block w-full bg-[#00C4BC] hover:bg-[#00aaa3] text-white font-bold py-4 rounded-xl transition-all text-center shadow-lg shadow-[#00C4BC]/20 mb-3"
              >
                {subscription?.trial.expired ? 'Ver planes y precios' : 'Renovar suscripción'}
              </button>
              <button
                onClick={handleLogout}
                className="block w-full text-[#6B7280] hover:text-[#0F1720] text-sm transition-colors py-2"
              >
                Cerrar sesión
              </button>
            </div>
          </div>
        ) : routeBlocked ? (
          <div className="flex items-center justify-center min-h-[calc(100svh-56px)] p-6">
            <div className="bg-surface border border-app rounded-2xl max-w-sm w-full p-8 text-center">
              <div className="w-12 h-12 rounded-full bg-surface2 flex items-center justify-center mx-auto mb-4">
                <Lock size={22} className="text-app3" />
              </div>
              <h2 className="font-bold text-lg text-app mb-2">Sin acceso a esta sección</h2>
              <p className="text-app3 text-sm mb-6">
                {routeGuard?.clinical
                  ? 'La información clínica de los pacientes solo está disponible para los profesionales.'
                  : 'Tu usuario no tiene permiso para esta sección. Pedíselo al dueño o admin de la clínica.'}
              </p>
              <button
                onClick={() => navigateTo('/dashboard')}
                className="w-full bg-[#00C4BC] hover:bg-[#00aaa3] text-white font-semibold py-3 rounded-xl transition-all"
              >
                Ir al inicio
              </button>
            </div>
          </div>
        ) : (
          children
        )}

      </main>

      {/* ── BOTTOM NAV — mobile ─────────────────────────────────── */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-surface border-t border-app z-40">
        <div
          className="grid"
          style={{ gridTemplateColumns: `repeat(${navItems.length + (showStats ? 1 : 0) + 1}, minmax(0, 1fr))` }}
        >
          {navItems.map(item => {
            const Icon = item.icon
            const active = isActive(item.href)
            const loading = navLoading === item.href
            return (
              <button
                key={item.href}
                onClick={() => navigateTo(item.href)}
                onMouseEnter={() => router.prefetch(item.href)}
                className={`flex flex-col items-center gap-1 py-3 text-xs font-medium transition-colors cursor-pointer ${
                  active ? 'text-[#00C4BC]' : 'text-app3'
                }`}
              >
                {loading
                  ? <Loader2 size={22} className="animate-spin text-[#00C4BC]" />
                  : <Icon size={22} strokeWidth={active ? 2.2 : 1.8} />
                }
                <span>{item.label}</span>
              </button>
            )
          })}
          {showStats && (
            <button
              onClick={() => setStatsSheetOpen(true)}
              className={`flex flex-col items-center gap-1 py-3 text-xs font-medium transition-colors cursor-pointer ${
                STATS_ITEMS.some(s => isActive(s.href)) ? 'text-[#00C4BC]' : 'text-app3'
              }`}
            >
              {STATS_ITEMS.some(s => navLoading === s.href)
                ? <Loader2 size={22} className="animate-spin text-[#00C4BC]" />
                : <BarChart2 size={22} strokeWidth={STATS_ITEMS.some(s => isActive(s.href)) ? 2.2 : 1.8} />
              }
              <span>Estadísticas</span>
            </button>
          )}
          <button
            onClick={() => navigateTo('/settings')}
            className={`flex flex-col items-center gap-1 py-3 text-xs font-medium transition-colors cursor-pointer ${
              isActive('/settings') ? 'text-[#00C4BC]' : 'text-app3'
            }`}
          >
            {navLoading === '/settings'
              ? <Loader2 size={22} className="animate-spin text-[#00C4BC]" />
              : <Settings size={22} strokeWidth={isActive('/settings') ? 2.2 : 1.8} />
            }
            <span>Config.</span>
          </button>
        </div>
      </nav>

      {showInviteRolePicker && (
        <InviteRolePicker
          onPick={handleCopyInviteLink}
          onClose={() => setShowInviteRolePicker(false)}
        />
      )}

      {showInviteSuccess && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-surface border border-app rounded-2xl w-full max-w-sm p-6 text-center">
            <div className="w-12 h-12 rounded-full bg-[#E6F8F1] flex items-center justify-center mx-auto mb-4">
              <span className="text-2xl">🔗</span>
            </div>
            <h3 className="font-bold text-lg text-app mb-2">
              {linkCopied ? '¡Link copiado!' : 'Link generado'}
            </h3>
            {inviteRole === 'receptionist' ? (
              <>
                <p className="text-app3 text-sm mb-4">
                  Compartí este link con la persona administrativa. Una vez que se una a tu clínica, podrá:
                </p>
                <ul className="text-left text-sm text-app3 space-y-2 mb-4">
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">📅</span> Gestionar la agenda de todos los profesionales</li>
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">💰</span> Registrar cobros y emitir facturas</li>
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">🔒</span> Sin acceso a historias clínicas ni archivos médicos</li>
                </ul>
                <p className="text-app3 text-xs mb-4">Podés ajustar sus permisos en Configuración → Equipo.</p>
              </>
            ) : (
              <>
                <p className="text-app3 text-sm mb-4">
                  Compartí este link con el profesional que querés invitar. Una vez que se una a tu clínica, podrá:
                </p>
                <ul className="text-left text-sm text-app3 space-y-2 mb-4">
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">📅</span> Ver y gestionar la agenda</li>
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">👥</span> Compartir y acceder a los pacientes</li>
                  <li className="flex items-center gap-2"><span className="text-[#00C4BC]">💰</span> Ver las finanzas de la clínica</li>
                </ul>
              </>
            )}
            {inviteLink && (
              <div className="mb-4">
                <div className="flex items-center gap-2 bg-surface2 rounded-xl px-3 py-2 text-left">
                  <span className="text-xs text-app3 truncate flex-1 font-mono select-all">{inviteLink}</span>
                  <button
                    onClick={handleCopyLinkManual}
                    className="shrink-0 text-xs font-semibold text-emerald-400 hover:text-emerald-300 transition-colors"
                  >
                    <StableLabel current={linkCopied ? '✓' : 'Copiar'} all={['✓', 'Copiar']} />
                  </button>
                </div>
              </div>
            )}
            <button
              onClick={() => { setShowInviteSuccess(false); setInviteLink(null); setLinkCopied(false) }}
              className="w-full bg-[#00C4BC] hover:bg-[#00aaa3] active:scale-95 text-white font-semibold py-3 rounded-xl transition-all"
            >
              Entendido
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-surface border border-app rounded-2xl w-full max-w-sm p-6 text-center">
            <div className="w-12 h-12 rounded-full bg-red-500/10 flex items-center justify-center mx-auto mb-4">
              <span className="text-2xl">⚠️</span>
            </div>
            <h3 className="font-bold text-lg text-app mb-2">Sin permiso</h3>
            <p className="text-app3 text-sm mb-6">
              {errorMessage === 'Only owner or admin can generate invite links'
                ? 'Solo el dueño o un administrador pueden generar links de invitación.'
                : errorMessage}
            </p>
            <button
              onClick={() => setErrorMessage(null)}
              className="w-full bg-surface2 hover:bg-surface3 active:scale-95 text-app font-semibold py-3 rounded-xl transition-all"
            >
              Entendido
            </button>
          </div>
        </div>
      )}

      {/* ── MODAL: Elegir plan ──────────────────────────────────── */}
      {showPlansModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-3xl max-h-[90vh] overflow-y-auto shadow-2xl">

            {/* Header */}
            <div className="flex items-center justify-between px-8 pt-8 pb-4">
              <div>
                <h2 className="text-2xl font-extrabold text-[#0F1720]">
                  {!selectedPlan ? 'Elegí tu plan' : paymentConfirmed ? '¡Listo!' : 'Completar suscripción'}
                </h2>
                {!paymentConfirmed && (
                  <p className="text-sm text-[#6B7280] mt-0.5">
                    {!selectedPlan
                      ? 'Con solo 1 paciente recuperado por mes, VitalOS se paga solo.'
                      : paymentMethod === 'nave'
                      ? 'Escaneá el QR con tu app bancaria o de pago'
                      : 'Serás redirigido a MercadoPago para completar el pago'}
                  </p>
                )}
              </div>
              <button
                onClick={() => { setShowPlansModal(false); setSelectedPlan(null) }}
                className="w-9 h-9 rounded-full bg-[#F3F4F6] hover:bg-[#E5E7EB] flex items-center justify-center text-[#6B7280] transition-colors flex-shrink-0"
              >
                ✕
              </button>
            </div>

            {/* Step 1: selección de plan */}
            {!selectedPlan && (
              <div className="px-8 pb-8">
                {/* Toggle mensual / anual */}
                <div className="flex items-center justify-center gap-3 mb-6">
                  <span className={`text-sm font-medium ${billing === 'monthly' ? 'text-[#0F1720]' : 'text-[#6B7280]'}`}>Mensual</span>
                  <button
                    onClick={() => setBilling(b => b === 'monthly' ? 'annual' : 'monthly')}
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none ${billing === 'annual' ? 'bg-[#00C4BC]' : 'bg-[#D1D5DB]'}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition-transform ${billing === 'annual' ? 'translate-x-5' : 'translate-x-0'}`} />
                  </button>
                  <span className={`text-sm font-medium ${billing === 'annual' ? 'text-[#0F1720]' : 'text-[#6B7280]'}`}>
                    Anual
                    <span className="ml-1.5 text-xs font-bold text-[#00C4BC] bg-[#E6F8F1] px-1.5 py-0.5 rounded-full">2 meses gratis</span>
                  </span>
                </div>
                <div className="grid md:grid-cols-3 gap-4">
                  {PLANS.map(plan => {
                    const blocked = isBlockedDowngrade(plan.key)
                    return (
                    <button
                      key={plan.key}
                      onClick={() => { if (!blocked) setSelectedPlan(plan.key) }}
                      disabled={blocked}
                      className={`text-left rounded-2xl p-6 border-2 transition-all ${
                        blocked
                          ? 'border-[#E5E7EB] opacity-60 cursor-not-allowed'
                          : plan.highlight
                          ? 'border-[#00C4BC] shadow-lg shadow-[#00C4BC]/10 hover:shadow-md'
                          : 'border-[#E5E7EB] hover:border-[#00C4BC]/40 hover:shadow-md'
                      }`}
                    >
                      {plan.highlight && (
                        <span className="inline-block bg-[#00C4BC] text-white text-xs font-bold px-3 py-0.5 rounded-full mb-3">
                          Más elegido
                        </span>
                      )}
                      <p className="text-xs font-bold text-[#6B7280] uppercase tracking-widest mb-0.5">{plan.name}</p>
                      <p className="text-3xl font-extrabold text-[#0F1720] mb-0.5">
                        {billing === 'annual' ? plan.annualPrice : plan.monthlyPrice}
                      </p>
                      <p className="text-xs text-[#6B7280] mb-4">{billing === 'annual' ? 'ARS / año' : 'ARS / mes'}</p>
                      <p className="text-xs text-[#6B7280] italic mb-4">{plan.description}</p>
                      <ul className="space-y-2">
                        {plan.features.map((f, i) => (
                          <li key={i} className="flex items-start gap-2 text-xs text-[#0F1720]">
                            <span className="text-[#00C4BC] font-bold mt-px flex-shrink-0">✓</span>
                            {f}
                          </li>
                        ))}
                      </ul>
                      {blocked ? (
                        <div className="mt-5 rounded-xl bg-[#FFF7ED] border border-[#FED7AA] p-3 text-[11px] leading-relaxed text-[#9A3412]">
                          Ya tenés un plan superior activo. Para no perder los días que ya pagaste, vas a poder cambiar a este plan
                          {subEndsAtFormatted ? <> a partir del <span className="font-bold">{subEndsAtFormatted}</span>.</> : ' cuando venza tu suscripción.'}
                        </div>
                      ) : (
                        <div className={`mt-5 w-full py-2.5 rounded-xl text-sm font-bold text-center transition-colors ${
                          plan.highlight
                            ? 'bg-[#00C4BC] text-white'
                            : 'bg-[#F3F4F6] text-[#0F1720]'
                        }`}>
                          Elegir {plan.name}
                        </div>
                      )}
                    </button>
                    )
                  })}
                </div>
                <p className="text-center text-xs text-[#6B7280] mt-5">
                  Mensajes WhatsApp adicionales disponibles en packs.
                </p>
              </div>
            )}

            {/* Step 2: QR de pago */}
            {selectedPlan && (() => {
              const plan = PLANS.find(p => p.key === selectedPlan)!
              return (
                <div className="px-8 pb-8">

                  {/* Pago confirmado */}
                  {paymentConfirmed && (
                    <div className="flex flex-col items-center text-center py-8 gap-4">
                      <div className="w-16 h-16 rounded-full bg-[#00C4BC]/10 flex items-center justify-center">
                        <svg className="w-8 h-8 text-[#00C4BC]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      </div>
                      <div>
                        <p className="text-xl font-extrabold text-[#0F1720]">¡Pago recibido!</p>
                        <p className="text-sm text-[#6B7280] mt-1">Tu plan <span className="font-semibold text-[#0F1720]">{plan.name}</span> ya está activo.</p>
                      </div>
                      <button
                        onClick={() => window.location.reload()}
                        className="mt-2 bg-[#00C4BC] hover:bg-[#00aaa3] text-white font-bold px-8 py-3 rounded-xl transition-colors"
                      >
                        Continuar
                      </button>
                    </div>
                  )}

                  {!paymentConfirmed && (
                  <>
                  {/* NAVE: descomentar este bloque para reactivar el selector de método de pago */}
                  {/* <div className="flex gap-3 mb-6">
                    <button
                      onClick={() => setPaymentMethod('nave')}
                      className={`flex-1 py-3 px-4 rounded-xl border-2 text-sm font-semibold transition-all text-left ${
                        paymentMethod === 'nave'
                          ? 'border-[#FF6600] bg-orange-50 text-[#FF6600]'
                          : 'border-[#E5E7EB] text-[#6B7280] hover:border-orange-200'
                      }`}
                    >
                      Nave
                      <span className="block text-xs font-normal mt-0.5 text-current">QR interoperable</span>
                    </button>
                    <button
                      onClick={() => setPaymentMethod('mercadopago')}
                      className={`flex-1 py-3 px-4 rounded-xl border-2 text-sm font-semibold transition-all text-left ${
                        paymentMethod === 'mercadopago'
                          ? 'border-[#009EE3] bg-blue-50 text-[#009EE3]'
                          : 'border-[#E5E7EB] text-[#6B7280] hover:border-blue-200'
                      }`}
                    >
                      MercadoPago
                      <span className="block text-xs font-normal mt-0.5 text-current">Tarjeta, QR, transferencia</span>
                    </button>
                  </div> */}
                  <div className="flex flex-col md:flex-row gap-8 items-start">

                    {/* Resumen del plan elegido */}
                    <div className="flex-1 bg-[#F3F4F6] rounded-2xl p-6">
                      <p className="text-xs font-bold text-[#6B7280] uppercase tracking-widest mb-1">{plan.name}</p>
                      <p className="text-3xl font-extrabold text-[#0F1720] mb-0.5">
                        {billing === 'annual' ? plan.annualPrice : plan.monthlyPrice}
                      </p>
                      <p className="text-xs text-[#6B7280] mb-4">{billing === 'annual' ? 'ARS / año' : 'ARS / mes'}</p>
                      <ul className="space-y-2">
                        {plan.features.map((f, i) => (
                          <li key={i} className="flex items-start gap-2 text-xs text-[#0F1720]">
                            <span className="text-[#00C4BC] font-bold mt-px flex-shrink-0">✓</span>
                            {f}
                          </li>
                        ))}
                      </ul>
                    </div>

                    {/* QR / pago */}
                    <div className="flex-1 flex flex-col items-center text-center">

                      {/* ── QR expirado (Nave only) ── */}
                      {paymentMethod === 'nave' && qrTimeLeft === 0 && !qrLoading && !qrError && (
                        <div className="flex flex-col items-center gap-4 py-2">
                          <div className="w-14 h-14 rounded-full bg-amber-50 flex items-center justify-center">
                            <svg className="w-7 h-7 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                            </svg>
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-[#0F1720] mb-1">El QR expiró</p>
                            <p className="text-xs text-[#6B7280]">Generá uno nuevo para continuar con el pago.</p>
                          </div>
                          <button
                            onClick={() => setQrRetry(r => r + 1)}
                            className="inline-flex items-center gap-2 bg-[#FF6600] hover:bg-[#e55a00] active:scale-95 text-white text-sm font-bold px-5 py-2.5 rounded-xl transition-all"
                          >
                            Generar nuevo QR
                          </button>
                        </div>
                      )}

                      {/* ── Estado de error ── */}
                      {qrError && !qrLoading && (
                        <div className="flex flex-col items-center gap-4 py-2">
                          <div className="w-14 h-14 rounded-full bg-red-50 flex items-center justify-center">
                            <svg className="w-7 h-7 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                            </svg>
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-[#0F1720] mb-1">No se pudo generar el link de pago</p>
                            <p className="text-xs text-[#6B7280]">Puede ser un problema temporal con el servicio de pago.</p>
                          </div>
                          <button
                            onClick={() => setQrRetry(r => r + 1)}
                            className={`inline-flex items-center gap-2 active:scale-95 text-white text-sm font-bold px-5 py-2.5 rounded-xl transition-all ${
                              paymentMethod === 'nave' ? 'bg-[#FF6600] hover:bg-[#e55a00]' : 'bg-[#009EE3] hover:bg-[#0088cc]'
                            }`}
                          >
                            Reintentar
                          </button>
                          <a
                            href="https://wa.me/5493438558913"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-[#6B7280] hover:text-[#0F1720] underline underline-offset-2 transition-colors"
                          >
                            ¿Sigue fallando? Escribinos al WhatsApp
                          </a>
                        </div>
                      )}

                      {/* ── QR desktop (Nave only) ── */}
                      {paymentMethod === 'nave' && !qrError && qrTimeLeft !== 0 && (qrLoading || qrDataUrl) && (
                        <div className="hidden md:flex flex-col items-center">
                          <p className="text-sm font-semibold text-[#0F1720] mb-4">
                            Escaneá con cualquier aplicación de pago
                          </p>
                          <div className="w-52 h-52 bg-[#F3F4F6] border-2 border-[#D1D5DB] rounded-2xl flex flex-col items-center justify-center gap-2 mb-4 overflow-hidden">
                            {qrLoading && (
                              <div className="flex flex-col items-center gap-2">
                                <div className="w-8 h-8 border-2 border-[#00C4BC] border-t-transparent rounded-full animate-spin" />
                                <p className="text-xs text-[#6B7280]">Generando QR...</p>
                              </div>
                            )}
                            {qrDataUrl && !qrLoading && (
                              <img src={qrDataUrl} alt="QR de pago Nave" className="w-full h-full object-contain" />
                            )}
                          </div>
                          {/* Timer */}
                          {qrTimeLeft !== null && qrTimeLeft > 0 && (
                            <p className={`text-xs font-semibold mb-3 tabular-nums ${
                              qrTimeLeft <= 60  ? 'text-red-500' :
                              qrTimeLeft <= 300 ? 'text-amber-500' :
                              'text-[#6B7280]'
                            }`}>
                              Válido por {formatQrTime(qrTimeLeft)}
                            </p>
                          )}
                        </div>
                      )}

                      {/* ── Mobile: título ── */}
                      {!qrError && (paymentMethod !== 'nave' || qrTimeLeft !== 0) && (
                        <div className="flex md:hidden flex-col items-center mb-4">
                          <p className="text-sm font-semibold text-[#0F1720] mb-1">
                            {paymentMethod === 'nave' ? 'Completá tu pago con Nave' : 'Completá tu pago con MercadoPago'}
                          </p>
                          <p className="text-xs text-[#6B7280]">
                            Serás redirigido de forma segura
                          </p>
                        </div>
                      )}

                      {/* ── Botón de redirección ── */}
                      {!qrError && (paymentMethod !== 'nave' || qrTimeLeft !== 0) && qrInitPoint && !qrLoading && (
                        <div className="flex flex-col items-center gap-2 w-full">
                          <a
                            href={qrInitPoint}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={`inline-flex items-center gap-2 text-white text-sm font-bold px-5 py-2.5 rounded-xl transition-colors ${
                              paymentMethod === 'nave'
                                ? 'bg-[#FF6600] hover:bg-[#e55a00]'
                                : 'bg-[#009EE3] hover:bg-[#0088cc]'
                            }`}
                          >
                            {paymentMethod === 'nave' ? 'Pagar con app bancaria' : 'Pagar en MercadoPago'}
                          </a>
                          {paymentMethod === 'nave' && (
                            <>
                              <button
                                onClick={handleManualCheck}
                                disabled={manualCheckLoading}
                                className="text-xs text-[#6B7280] hover:text-[#0F1720] disabled:opacity-50 transition-colors py-1"
                              >
                                {manualCheckLoading ? 'Verificando...' : 'Ya pagué'}
                              </button>
                              {manualCheckMsg && (
                                <p className={`text-xs text-center max-w-[200px] ${manualCheckMsg.type === 'error' ? 'text-red-500' : 'text-[#6B7280]'}`}>
                                  {manualCheckMsg.text}
                                </p>
                              )}
                            </>
                          )}
                        </div>
                      )}
                      {!qrError && (paymentMethod !== 'nave' || qrTimeLeft !== 0) && qrLoading && (
                        <div className="h-10 w-48 bg-[#F3F4F6] rounded-xl animate-pulse" />
                      )}
                    </div>

                  </div>

                  <div className="mt-6 flex items-center justify-between">
                    <button
                      onClick={() => setSelectedPlan(null)}
                      className="text-sm text-[#6B7280] hover:text-[#0F1720] transition-colors"
                    >
                      ← Cambiar plan
                    </button>
                    {selectedPlan === 'starter' && (
                      <button
                        onClick={() => setSelectedPlan('growth')}
                        className="text-sm font-semibold text-[#00C4BC] hover:text-[#00aaa3] transition-colors"
                      >
                        Pasarme a Growth →
                      </button>
                    )}
                  </div>
                  </>
                  )}
                </div>
              )
            })()}

          </div>
        </div>
      )}

      {/* ── BOTTOM SHEET: Estadísticas mobile ───────────────── */}
      {statsSheetOpen && (
        <div className="md:hidden fixed inset-0 z-50 flex flex-col justify-end">
          <div
            className="absolute inset-0 bg-black/50"
            onClick={() => setStatsSheetOpen(false)}
          />
          <div className="relative bg-surface rounded-t-2xl border-t border-app px-4 pt-3 pb-8 animate-in slide-in-from-bottom duration-200">
            <div className="w-10 h-1 bg-app3/40 rounded-full mx-auto mb-5" />
            <p className="text-xs font-semibold text-app3 uppercase tracking-widest mb-3 px-1">Estadísticas</p>
            {STATS_ITEMS.map(item => {
              const Icon = item.icon
              const active = isActive(item.href)
              return (
                <button
                  key={item.href}
                  onClick={() => { setStatsSheetOpen(false); navigateTo(item.href) }}
                  className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl text-sm font-medium transition-all cursor-pointer mb-1 ${
                    active
                      ? 'bg-[#E6F8F1] text-[#00C4BC] dark:bg-[#00C4BC]/15'
                      : 'text-app hover:bg-[#E6F8F1]/60 hover:text-[#00C4BC] dark:hover:bg-[#00C4BC]/10'
                  }`}
                >
                  <Icon size={20} strokeWidth={active ? 2.2 : 1.8} className="shrink-0" />
                  {item.label}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {showLogoutModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-surface border border-app rounded-2xl w-full max-w-sm p-6 text-center">
            <div className="w-12 h-12 rounded-full bg-surface2 flex items-center justify-center mx-auto mb-4">
              <span className="text-2xl">👋</span>
            </div>
            <h3 className="font-bold text-lg text-app mb-2">¿Cerrar sesión?</h3>
            <p className="text-app3 text-sm mb-6">
              Vas a salir de VitalOS. Podés volver a entrar cuando quieras.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowLogoutModal(false)}
                className="flex-1 bg-surface2 hover:bg-surface3 active:scale-95 text-app font-semibold py-3 rounded-xl transition-all">
                Cancelar
              </button>
              <button
                onClick={handleLogout}
                className="flex-1 bg-red-600 hover:bg-red-500 active:scale-95 text-white font-bold py-3 rounded-xl transition-all">
                Salir
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
    </PlansModalProvider>
  )
}

