'use client'

import { useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase'
import { apiFetch } from '@/lib/api'
import { useQueryClient } from '@tanstack/react-query'
import { useMe, useDashboard, useUpdateAppointmentStatus, usePermissions, useInvoiceIssuer, useProfessionals, queryKeys } from '@/lib/queries'
import { useRouter } from 'next/navigation'
import { Play, CheckCircle, XCircle, UserCheck, CreditCard, Clock, CalendarDays, MoreHorizontal, FileText, ChevronDown, ClipboardList, RotateCcw } from 'lucide-react'
import { InvoiceModal } from '@/components/InvoiceModal'
import { IndicationsModal } from '@/components/IndicationsModal'
import { NotificationBell } from '@/components/NotificationBell'
import { UndoToast, type UndoToastData } from '@/components/UndoToast'
import { RevertStatusDialog } from '@/components/RevertStatusDialog'
import { canTransition, revertAction, STATUS_LABELS, type AppointmentStatus } from '@/lib/appointmentStatus'
import { WaitingRoom, ProfessionalSummary, TomorrowToConfirm, ProfChip } from '@/components/ReceptionDashboard'
import { professionalColor } from '@/lib/professionalColor'

// El payload crudo de Realtime trae las notas del turno CIFRADAS (*_enc) y las columnas en
// claro en null (VOS-12): mezclarlo tal cual borraría el motivo de consulta de la pantalla
// y metería ciphertext en el cache. Solo se aplican los campos de estado/horario.
const REALTIME_EXCLUDED = new Set(['chief_complaint', 'clinical_notes', 'internal_notes'])
function realtimeSafeFields(record: Record<string, any>) {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !REALTIME_EXCLUDED.has(k) && !k.endsWith('_enc')))
}

export default function DashboardPage() {
  const [token, setToken] = useState('')
  const [showNotesModal, setShowNotesModal] = useState(false)
  const [pendingAppt, setPendingAppt] = useState<any>(null)
  const [clinicalNotes, setClinicalNotes] = useState('')
  const [paymentTotal, setPaymentTotal] = useState('')
  const [paymentAmount, setPaymentAmount] = useState('')
  const [paymentMethod, setPaymentMethod] = useState('cash')
  const [confirmLoading, setConfirmLoading] = useState(false)
  const [attendedDone, setAttendedDone] = useState(false)
  const [openDropdown, setOpenDropdown] = useState<string | null>(null)
  const [createdPayment, setCreatedPayment] = useState<any>(null)
  const [showInvoiceModal, setShowInvoiceModal] = useState(false)
  // Indicaciones post-consulta del turno recién atendido (imagen para WhatsApp).
  const [indicationsAppt, setIndicationsAppt] = useState<any>(null)
  const [inactiveOpen, setInactiveOpen] = useState(false)
  // Recepción: filtro de la agenda de hoy por profesional ('' = todos).
  const [profFilter, setProfFilter] = useState('')
  const router = useRouter()
  const supabase = createClient()
  const qc = useQueryClient()

  // Data via React Query: pinta desde cache (IndexedDB) y revalida en background.
  const { data: user } = useMe()
  // Administrativo: dashboard de toda la clínica, sin notas clínicas.
  const access = usePermissions()
  const canCharge = access.can('payments.manage')
  // Administrativo: no tiene agenda propia → dashboard de recepción de toda la clínica.
  const isReception = access.ready && !access.clinicalAccess
  const { data: professionals = [] } = useProfessionals()
  const { data: dashboard } = useDashboard()
  const updateStatus = useUpdateAppointmentStatus()
  // Volver atrás estados de turno: toast "Deshacer" + diálogo de reversión.
  const [undoToast, setUndoToast] = useState<UndoToastData | null>(null)
  const toastSeq = useRef(0)
  const [revertDialog, setRevertDialog] = useState<{ appt: { id: string; status: string }; to: AppointmentStatus; description: string } | null>(null)
  const statusActor = { role: access.role, professionalId: user?.id }

  const agenda: any[] = dashboard?.agenda ?? []
  const stats: any = dashboard?.stats ?? {}
  const inactive: any[] = dashboard?.inactive ?? []
  const loading = dashboard === undefined

  // Mantiene el formato `${id}:${status}` que esperan los botones de la agenda.
  const actionLoading = updateStatus.isPending
    ? `${updateStatus.variables?.id}:${updateStatus.variables?.status}`
    : null

  // Emisor de la factura del cobro recién creado: el profesional logueado o,
  // para un Administrativo, el profesional del turno. (Antes se leía user.afip_cert,
  // que ya no existe en /auth/me tras el cifrado → el botón nunca aparecía.)
  const getIssuer = useInvoiceIssuer()
  const invoiceIssuer = getIssuer(createdPayment?.professional_id ?? pendingAppt?.professional_id)
  const myAfipIvaCondition = invoiceIssuer.ivaCondition
  const myAfipConfigured = invoiceIssuer.configured

  // Verificar sesión (redirect si no hay) y guardar token para el modal de factura.
  useEffect(() => {
    async function checkSession() {
      const { data: { session } } = await supabase.auth.getSession()
      let activeSession = session
      if (!activeSession) {
        const { data: { session: refreshed } } = await supabase.auth.refreshSession()
        activeSession = refreshed
      }
      if (!activeSession) {
        router.push('/')
        return
      }
      setToken(activeSession.access_token)
    }
    checkSession()
  }, [])

  // Identificar usuario en PostHog una vez cargado el perfil.
  useEffect(() => {
    if (!user) return
    let cancelled = false
    ;(async () => {
      const posthog = (await import('posthog-js')).default
      if (cancelled) return
      posthog.identify(user.id, {
        name: `${user.first_name} ${user.last_name}`,
        email: user.email,
        clinic: user.clinic_id,
        role: user.role,
      })
    })()
    return () => { cancelled = true }
  }, [user])

  // Realtime: refleja cambios de turnos hechos desde otro dispositivo.
  // (refetchOnWindowFocus/Reconnect cubren lo que se pierda offline.)
  useEffect(() => {
    if (!user) return

    const channel = supabase
      .channel('dashboard-appointments')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'appointments' }, (payload: any) => {
        const record = (payload.eventType === 'DELETE' ? payload.old : payload.new) as any
        if (!record?.id) return

        // Ignorar turnos de otros días
        const startsAt = record?.starts_at
        if (startsAt) {
          const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
          const apptDay = new Date(startsAt).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
          if (apptDay !== today) return
        }

        const current = qc.getQueryData<typeof dashboard>(queryKeys.dashboard)
        const inAgenda = current?.agenda?.some((a: any) => a.id === record.id) ?? false

        if (payload.eventType === 'DELETE') {
          qc.setQueryData<typeof dashboard>(queryKeys.dashboard, (prev) =>
            prev ? { ...prev, agenda: prev.agenda.filter((a: any) => a.id !== record.id) } : prev
          )
        } else if (inAgenda && record?.status) {
          // Turno ya visible → patch instantáneo desde el payload (cambio de estado).
          // Sin refetch, así esquivamos el Redis cache de 2 min de la API.
          qc.setQueryData<typeof dashboard>(queryKeys.dashboard, (prev) =>
            prev ? { ...prev, agenda: prev.agenda.map((a: any) => a.id === record.id ? { ...a, ...realtimeSafeFields(record) } : a) } : prev
          )
        } else {
          // Turno NUEVO de hoy (el payload crudo no trae patient_name/etc.) → refetch.
          // El backend ya bustó su cache de Redis al crear, así que viene fresco.
          void qc.invalidateQueries({ queryKey: queryKeys.dashboard })
        }
      })
      .subscribe()

    return () => {
      void supabase.removeChannel(channel)
    }
  }, [user, qc])

  async function handleLogout() {
    await supabase.auth.signOut()
    router.push('/')
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-app">
        <main className="p-6 max-w-4xl mx-auto animate-pulse">
          {/* Greeting skeleton */}
          <div className="mb-5">
            <div className="h-8 flex items-center"><div className="h-7 bg-surface2 rounded-lg w-64" /></div>
            <div className="h-6 mt-0.5 flex items-center"><div className="h-4 bg-surface2 rounded w-40" /></div>
          </div>
          {/* KPIs skeleton */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="bg-surface border border-app rounded-xl p-4">
                {/* Mismas alturas de línea que la tarjeta real: label xs (16px) + mb-1, valor 2xl (32px), sub xs + mt-1 */}
                <div className="h-4 mb-1 flex items-center"><div className="h-3 bg-surface2 rounded w-20" /></div>
                <div className="h-8 flex items-center"><div className="h-7 bg-surface2 rounded w-16" /></div>
                <div className="h-4 mt-1 flex items-center"><div className="h-3 bg-surface2 rounded w-24" /></div>
              </div>
            ))}
          </div>
          {/* Agenda skeleton */}
          {/* Misma estructura que la card "Agenda de hoy": header + filas px-5 py-4 */}
          <div className="bg-surface border border-app rounded-xl mb-5">
            <div className="px-5 py-4 border-b border-app flex items-center justify-between gap-3">
              <div className="h-6 flex items-center"><div className="h-4 bg-surface2 rounded w-28" /></div>
              <div className="h-4 bg-surface2 rounded w-16" />
            </div>
            <div className="divide-y divide-app">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="px-5 py-4 flex items-center gap-4">
                  <div className="h-4 bg-surface2 rounded w-10 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="h-6 flex items-center"><div className="h-4 bg-surface2 rounded w-40" /></div>
                    <div className="h-4 mt-0.5 flex items-center"><div className="h-3 bg-surface2 rounded w-24" /></div>
                  </div>
                  <div className="h-6 bg-surface2 rounded-full w-20 flex-shrink-0" />
                </div>
              ))}
            </div>
          </div>
        </main>
      </div>
    )
  }

  const today = new Date().toLocaleDateString('es-AR', {
    weekday: 'long', day: 'numeric', month: 'long'
  })

  // ── Alertas de acción computadas de la agenda ──
  const now = new Date()

  const nextAppt = agenda
    .filter(a => !['completed', 'absent', 'cancelled'].includes(a.status) && new Date(a.starts_at) > now)
    .sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime())[0] ?? null

  const minutesUntilNext = nextAppt
    ? Math.round((new Date(nextAppt.starts_at).getTime() - now.getTime()) / 60000)
    : null

  const unconfirmedCount = agenda.filter(a => a.status === 'pending').length
  const inProgressCount  = agenda.filter(a => a.status === 'in_progress').length

  type ActionAlert = { key: string; label: string; urgency: 'ok' | 'warn' | 'alert'; onClick?: () => void }
  const actionAlerts: ActionAlert[] = []

  if (inProgressCount > 0) {
    actionAlerts.push({
      key: 'in_progress',
      label: inProgressCount === 1 ? '1 paciente en atención ahora' : `${inProgressCount} pacientes en atención`,
      urgency: 'ok',
    })
  }

  if (nextAppt && minutesUntilNext !== null) {
    const label = minutesUntilNext <= 0
      ? `${nextAppt.patient_name} debería estar llegando`
      : minutesUntilNext === 1
        ? `${nextAppt.patient_name} en 1 min`
        : `${nextAppt.patient_name} en ${minutesUntilNext} min`
    actionAlerts.push({
      key: 'next',
      label,
      urgency: minutesUntilNext <= 5 ? 'alert' : minutesUntilNext <= 15 ? 'warn' : 'ok',
    })
  }

  if (unconfirmedCount > 0) {
    actionAlerts.push({
      key: 'unconfirmed',
      label: unconfirmedCount === 1
        ? '1 turno sin confirmar'
        : `${unconfirmedCount} turnos sin confirmar`,
      urgency: unconfirmedCount >= 3 ? 'alert' : 'warn',
    })
  }

  function markStatus(id: string, status: AppointmentStatus) {
    const prev = agenda.find(a => a.id === id)
    // La mutación hace el update optimista, revierte si falla y revalida (ver useUpdateAppointmentStatus).
    // mutateAsync y no mutate(…, { onSuccess }): con una sola instancia del hook, TanStack
    // solo corre los callbacks por llamada de la última; así cada cambio tiene su aviso/error.
    updateStatus.mutateAsync({ id, status }).then(
      () => {
        const prevStatus = prev?.status as AppointmentStatus | undefined
        if (!prev || !prevStatus || prevStatus === status) return
        if (!canTransition({ ...prev, status, completed_by: user?.id }, prevStatus, statusActor)) return
        toastSeq.current += 1
        setUndoToast({
          key: toastSeq.current,
          message: `${prev.patient_name ?? 'Turno'} · ${STATUS_LABELS[status]}`,
          undoneMessage: `${prev.patient_name ?? 'Turno'} volvió a ${STATUS_LABELS[prevStatus]}`,
          onUndo: async () => { await updateStatus.mutateAsync({ id, status: prevStatus }) },
        })
      },
      (e: unknown) => window.alert(e instanceof Error ? e.message : 'No se pudo cambiar el estado del turno'),
    )
  }

  function formatDuration(min: number) {
    if (!min) return ''
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}min` : ''}`
  }

  function closeNotesModal() {
    setShowNotesModal(false)
    setPendingAppt(null)
    setClinicalNotes('')
    setPaymentTotal('')
    setPaymentAmount('')
    setPaymentMethod('cash')
    setAttendedDone(false)
    setCreatedPayment(null)
    setShowInvoiceModal(false)
  }

  async function confirmAttended() {
    if (!pendingAppt) return
    setConfirmLoading(true)
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) { setConfirmLoading(false); return }

    if (access.clinicalAccess) {
      await apiFetch(`/appointments/${pendingAppt.id}/complete`, {
        method: 'POST',
        token: session.access_token,
        body: JSON.stringify({ clinical_notes: clinicalNotes || undefined })
      })
    } else {
      // Sin acceso clínico: solo cambia el estado (no hay notas de consulta).
      await apiFetch(`/appointments/${pendingAppt.id}`, {
        method: 'PATCH',
        token: session.access_token,
        body: JSON.stringify({ status: 'completed' })
      })
    }

    const amount = parseFloat(paymentAmount)
    const total = parseFloat(paymentTotal)
    if (!canCharge) {
      // sin permiso de cobros: no se registra pago
    } else if (!isNaN(amount) && amount > 0) {
      const payRes = await apiFetch('/payments', {
        method: 'POST',
        token: session.access_token,
        body: JSON.stringify({
          patient_id:      pendingAppt.patient_id,
          appointment_id:  pendingAppt.id,
          professional_id: pendingAppt.professional_id,
          amount,
          method:          paymentMethod,
          ...(!isNaN(total) && total > 0 ? { total_amount: total } : {}),
        })
      })
      setCreatedPayment(payRes?.data ?? null)
    } else if (!isNaN(total) && total > 0) {
      // Registra deuda sin pago inicial
      await apiFetch('/payments', {
        method: 'POST',
        token: session.access_token,
        body: JSON.stringify({
          patient_id:      pendingAppt.patient_id,
          appointment_id:  pendingAppt.id,
          professional_id: pendingAppt.professional_id,
          amount:          0,
          method:         paymentMethod,
          total_amount:   total,
        })
      })
    }

    await qc.invalidateQueries({ queryKey: queryKeys.dashboard })
    setConfirmLoading(false)
    setAttendedDone(true)
  }

  // ── Helpers de status ──────────────────────
  const STATUS_CONFIG: Record<string, { label: string; dot: string; text: string; bg: string }> = {
    pending:     { label: 'Sin confirmar', dot: 'bg-amber-400',      text: 'text-amber-400',      bg: 'bg-amber-400/10 border-amber-400/20' },
    confirmed:   { label: 'Confirmado',    dot: 'bg-[#00C4BC]',      text: 'text-[#00C4BC]',      bg: 'bg-[#E6F8F1] border-[#00C4BC]/20' },
    in_progress: { label: 'En atención',   dot: 'bg-violet-400 animate-pulse', text: 'text-violet-400', bg: 'bg-violet-400/10 border-violet-400/20' },
    completed:   { label: 'Atendido',      dot: 'bg-app3',           text: 'text-app3',           bg: 'bg-surface2 border-app' },
    absent:      { label: 'No vino',       dot: 'bg-red-400',        text: 'text-red-400',        bg: 'bg-red-400/10 border-red-400/20' },
    cancelled:   { label: 'Cancelado',     dot: 'bg-app3',           text: 'text-app3',           bg: 'bg-surface2 border-app' },
  }

  const currentlyInProgress = agenda.filter(a => a.status === 'in_progress')
  const filteredAgenda = profFilter ? agenda.filter(a => a.professional_id === profFilter) : agenda
  // Recepción: los que están en atención se ven en "Sala de espera", no se repiten.
  const restOfAgenda = filteredAgenda.filter(a => a.status !== 'in_progress')
  const showProf = isReception || professionals.length > 1
  const clinicName: string = (user?.clinics as any)?.name ?? (user as any)?.clinic_name ?? ''

  return (
    <div className="min-h-screen bg-app text-app" onClick={() => openDropdown && setOpenDropdown(null)}>
      <main className="p-6 max-w-4xl mx-auto">

        {/* Greeting */}
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold">Buenos días, {user?.first_name}</h2>
            <p className="text-app2 mt-0.5"><span className="capitalize">{today}</span>{isReception && <span className="text-app3"> · Recepción, toda la clínica</span>}</p>
          </div>
          {/* Campana solo en desktop; en mobile vive en la top bar del layout */}
          <div className="hidden md:block pt-1">
            <NotificationBell />
          </div>
        </div>

        {/* Alertas de acción */}
        {actionAlerts.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-5">
            {actionAlerts.map(alert => (
              <div
                key={alert.key}
                className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-sm font-semibold border
                  ${alert.urgency === 'alert' ? 'bg-red-500/10 border-red-400/30 text-red-400'
                    : alert.urgency === 'warn'  ? 'bg-amber-500/10 border-amber-400/30 text-amber-400'
                    : 'bg-[#E6F8F1] border-[#00C4BC]/30 text-[#00C4BC]'}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                  alert.urgency === 'alert' ? 'bg-red-400 animate-pulse'
                  : alert.urgency === 'warn' ? 'bg-amber-400'
                  : 'bg-[#00C4BC]'}`} />
                {alert.label}
              </div>
            ))}
          </div>
        )}

        {/* ── Recepción: sala de espera / en atención ── */}
        {isReception && (
          <WaitingRoom agenda={agenda} now={now.getTime()} onAttended={(appt) => { setPendingAppt(appt); setShowNotesModal(true) }} />
        )}

        {/* ── HERO: paciente en atención ─────────────── */}
        {!isReception && currentlyInProgress.map(appt => (
          <div key={appt.id} className="mb-5 bg-surface border-2 border-violet-400/30 rounded-2xl p-5 relative overflow-hidden">
            <div className="absolute inset-0 bg-violet-400/5 pointer-events-none" />
            <div className="relative">
              <div className="flex items-center gap-2 mb-3">
                <span className="w-2 h-2 rounded-full bg-violet-400 animate-pulse" />
                <span className="text-xs font-bold text-violet-400 uppercase tracking-wider">En atención ahora</span>
              </div>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-xl font-bold text-app">{appt.patient_name}</div>
                  <div className="flex items-center gap-3 mt-1 text-sm text-app2">
                    {appt.appointment_type && <span>{appt.appointment_type}</span>}
                    {appt.duration_minutes && (
                      <span className="flex items-center gap-1">
                        <Clock size={13} />
                        {formatDuration(appt.duration_minutes)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex gap-2 flex-shrink-0">
                  <button
                    onClick={() => router.push(`/patients/${appt.patient_id}`)}
                    className="flex items-center gap-1.5 bg-surface2 hover:bg-surface3 text-app2 text-sm font-semibold px-3 py-2 rounded-xl transition-all active:scale-95 cursor-pointer"
                  >
                    <FileText size={15} />
                    Ver ficha
                  </button>
                  <button
                    disabled={actionLoading === `${appt.id}:completed`}
                    onClick={() => { setPendingAppt(appt); setShowNotesModal(true) }}
                    className="flex items-center gap-1.5 bg-[#00C4BC] hover:bg-[#00aaa3] disabled:opacity-50 text-white text-sm font-semibold px-4 py-2 rounded-xl transition-all active:scale-95 cursor-pointer"
                  >
                    <CheckCircle size={15} />
                    Atendido
                  </button>
                </div>
              </div>
            </div>
          </div>
        ))}

        {/* KPIs operativos */}
        {(() => {
          const pendingCount   = agenda.filter(a => a.status === 'pending').length
          const confirmedCount = agenda.filter(a => a.status === 'confirmed').length
          const byConfirm      = pendingCount + confirmedCount

          const nextLabel = minutesUntilNext === null
            ? '—'
            : minutesUntilNext <= 0
              ? 'Ahora'
              : minutesUntilNext === 1
                ? '1 min'
                : `${minutesUntilNext} min`

          const nextColor = minutesUntilNext === null
            ? 'text-app3'
            : minutesUntilNext <= 5
              ? 'text-red-400'
              : minutesUntilNext <= 15
                ? 'text-amber-400'
                : 'text-[#00C4BC]'

          return (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
              <div className="bg-surface border border-app rounded-xl p-4">
                <div className="text-xs text-app3 uppercase tracking-wider mb-1">Turnos hoy</div>
                <div className="text-2xl font-bold tabular-nums text-[#00C4BC]">{stats.total ?? agenda.length}</div>
                <div className="text-xs text-app3 mt-1">agendados</div>
              </div>
              <div className="bg-surface border border-app rounded-xl p-4">
                <div className="text-xs text-app3 uppercase tracking-wider mb-1">Atendidos</div>
                <div className="text-2xl font-bold tabular-nums text-[#00C4BC]">{stats.completed ?? 0}</div>
                <div className="text-xs text-app3 mt-1">
                  {(stats.total ?? 0) > 0 ? `de ${stats.total}` : 'hoy'}
                </div>
              </div>
              <div className="bg-surface border border-app rounded-xl p-4">
                <div className="text-xs text-app3 uppercase tracking-wider mb-1">Por confirmar</div>
                <div className={`text-2xl font-bold tabular-nums ${byConfirm > 0 ? 'text-amber-400' : 'text-[#00C4BC]'}`}>
                  {byConfirm}
                </div>
                <div className="text-xs text-app3 mt-1">
                  {pendingCount > 0 ? `${pendingCount} sin confirmar` : confirmedCount > 0 ? `${confirmedCount} confirmados` : 'al día'}
                </div>
              </div>
              <div className="bg-surface border border-app rounded-xl p-4">
                <div className="text-xs text-app3 uppercase tracking-wider mb-1">Próximo turno</div>
                <div className={`text-2xl font-bold tabular-nums ${nextColor}`}>{nextLabel}</div>
                <div className="text-xs text-app3 mt-1 truncate">
                  {nextAppt ? nextAppt.patient_name : 'Sin turnos pendientes'}
                </div>
              </div>
            </div>
          )
        })()}

        {isReception && (
          <ProfessionalSummary
            agenda={agenda}
            professionals={professionals}
            now={now.getTime()}
            selected={profFilter}
            onSelect={setProfFilter}
          />
        )}

        {/* ── AGENDA ────────────────────────────────── */}
        <div className="bg-surface border border-app rounded-xl overflow-visible mb-5">
          <div className="px-5 py-4 border-b border-app flex items-center justify-between gap-3">
            <h3 className="font-semibold">Agenda de hoy</h3>
            <span className="text-sm text-app3">
              {profFilter ? `${filteredAgenda.length} de ${agenda.length}` : agenda.length} turnos
            </span>
          </div>

          {/* Filtro por profesional */}
          {showProf && professionals.length > 1 && agenda.length > 0 && (
            <div className="px-5 py-2.5 border-b border-app flex gap-1.5 overflow-x-auto">
              <button
                onClick={() => setProfFilter('')}
                className={`text-xs font-semibold px-2.5 py-1 rounded-full border transition-colors flex-shrink-0 cursor-pointer ${!profFilter ? 'bg-[#00C4BC] border-[#00C4BC] text-white' : 'border-app text-app2 hover:bg-surface2'}`}
              >
                Todos
              </button>
              {professionals.map((p: any) => {
                const count = agenda.filter(a => a.professional_id === p.id).length
                if (count === 0) return null
                const active = profFilter === p.id
                return (
                  <button
                    key={p.id}
                    onClick={() => setProfFilter(active ? '' : p.id)}
                    className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border transition-colors flex-shrink-0 cursor-pointer ${active ? 'border-[#00C4BC] bg-[#00C4BC]/10 text-app' : 'border-app text-app2 hover:bg-surface2'}`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: professionalColor(p) }} />
                    {p.first_name} {p.last_name}
                    <span className="text-app3">{count}</span>
                  </button>
                )
              })}
            </div>
          )}

          {agenda.length === 0 ? (
            <div className="px-5 py-12 text-center text-app3 text-sm">No hay turnos para hoy</div>
          ) : restOfAgenda.length === 0 ? (
            <div className="px-5 py-8 text-center text-app3 text-sm">
              {profFilter ? 'Sin más turnos para este profesional' : 'Todos los turnos de hoy están en atención'}
            </div>
          ) : (
            <div className="divide-y divide-app">
              {restOfAgenda.map((appt: any) => {
                const cfg = STATUS_CONFIG[appt.status] ?? STATUS_CONFIG.pending
                const isDone = ['completed', 'absent', 'cancelled'].includes(appt.status)
                const revert = isDone ? revertAction(appt, statusActor) : null
                return (
                  <div
                    key={appt.id}
                    className={`px-5 py-4 flex items-center gap-4 transition-colors ${isDone ? 'opacity-60' : 'hover:bg-surface2/50'}`}
                  >
                    {/* Hora */}
                    <div className="tabular-nums text-sm font-medium text-app2 w-10 flex-shrink-0 leading-tight">
                      {new Date(appt.starts_at).toLocaleTimeString('es-AR', {
                        hour: '2-digit', minute: '2-digit', hour12: false,
                        timeZone: 'America/Argentina/Buenos_Aires'
                      })}
                    </div>

                    {/* Info paciente */}
                    <div className="flex-1 min-w-0">
                      <div className={`font-semibold truncate ${isDone ? '' : 'text-app'}`}>
                        {appt.patient_name}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5 text-xs text-app3 min-w-0">
                        {showProf && !profFilter && <ProfChip appt={appt} className="text-app2 font-medium flex-shrink-0 max-w-[45%]" />}
                        {appt.appointment_type && <span className="truncate">{appt.appointment_type}</span>}
                        {appt.duration_minutes && (
                          <span className="flex items-center gap-0.5 flex-shrink-0">
                            <Clock size={11} />
                            {formatDuration(appt.duration_minutes)}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Badge + acciones */}
                    <div className="flex items-center gap-2 flex-shrink-0">
                      {/* Badge de estado */}
                      <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border ${cfg.bg} ${cfg.text}`}>
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
                        {cfg.label}
                      </span>

                      {revert && (
                        <button
                          onClick={() => setRevertDialog({ appt, to: revert.to, description: revert.confirm })}
                          title={revert.label}
                          aria-label={revert.label}
                          className="p-1.5 rounded-lg bg-surface2 text-app2 hover:bg-surface3 transition-colors cursor-pointer"
                        >
                          <RotateCcw size={14} />
                        </button>
                      )}

                      {/* Mobile: dropdown de acciones */}
                      {!isDone && (appt.status === 'pending' || appt.status === 'confirmed' || appt.status === 'in_progress') && (
                        <div className="relative sm:hidden">
                          <button
                            disabled={!!actionLoading}
                            onClick={() => setOpenDropdown(openDropdown === appt.id ? null : appt.id)}
                            className="p-1.5 rounded-lg bg-surface2 text-app2 hover:bg-surface3 disabled:opacity-40 transition-colors cursor-pointer"
                          >
                            <MoreHorizontal size={15} />
                          </button>
                          {openDropdown === appt.id && (
                            <div className="absolute right-0 top-full mt-1 z-50 bg-surface border border-app rounded-xl shadow-lg overflow-hidden min-w-[140px]">
                              {appt.status === 'pending' && (
                                <>
                                  <button
                                    disabled={!!actionLoading}
                                    onClick={() => { markStatus(appt.id, 'confirmed'); setOpenDropdown(null) }}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-[#00C4BC] hover:bg-surface2 disabled:opacity-40 transition-colors cursor-pointer"
                                  >
                                    <UserCheck size={14} /> Confirmar
                                  </button>
                                  <button
                                    disabled={!!actionLoading}
                                    onClick={() => { markStatus(appt.id, 'absent'); setOpenDropdown(null) }}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-red-400 hover:bg-surface2 disabled:opacity-40 transition-colors cursor-pointer"
                                  >
                                    <XCircle size={14} /> No vino
                                  </button>
                                </>
                              )}
                              {appt.status === 'confirmed' && (
                                <>
                                  <button
                                    disabled={!!actionLoading}
                                    onClick={() => { markStatus(appt.id, 'in_progress'); setOpenDropdown(null) }}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-violet-400 hover:bg-surface2 disabled:opacity-40 transition-colors cursor-pointer"
                                  >
                                    <Play size={14} /> Iniciar
                                  </button>
                                  <button
                                    disabled={!!actionLoading}
                                    onClick={() => { markStatus(appt.id, 'absent'); setOpenDropdown(null) }}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-red-400 hover:bg-surface2 disabled:opacity-40 transition-colors cursor-pointer"
                                  >
                                    <XCircle size={14} /> No vino
                                  </button>
                                </>
                              )}
                              {appt.status === 'in_progress' && (
                                <button
                                  disabled={!!actionLoading}
                                  onClick={() => { setPendingAppt(appt); setShowNotesModal(true); setOpenDropdown(null) }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-[#00C4BC] hover:bg-surface2 disabled:opacity-40 transition-colors cursor-pointer"
                                >
                                  <CheckCircle size={14} /> Atendido
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Desktop: botones directos */}
                      {appt.status === 'pending' && (
                        <div className="hidden sm:flex items-center gap-2">
                          <button
                            disabled={!!actionLoading}
                            onClick={() => markStatus(appt.id, 'confirmed')}
                            className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-[#E6F8F1] text-[#00C4BC] hover:bg-[#00C4BC] hover:text-white disabled:opacity-40 transition-all active:scale-95 cursor-pointer"
                          >
                            <UserCheck size={13} /> Confirmar
                          </button>
                          <button
                            disabled={!!actionLoading}
                            onClick={() => markStatus(appt.id, 'absent')}
                            className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-surface2 text-app2 hover:bg-red-400/10 hover:text-red-400 disabled:opacity-40 transition-all active:scale-95 cursor-pointer"
                          >
                            <XCircle size={13} /> No vino
                          </button>
                        </div>
                      )}

                      {appt.status === 'confirmed' && (
                        <div className="hidden sm:flex items-center gap-2">
                          <button
                            disabled={!!actionLoading}
                            onClick={() => markStatus(appt.id, 'in_progress')}
                            className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-violet-400/10 text-violet-400 hover:bg-violet-400 hover:text-white disabled:opacity-40 transition-all active:scale-95 cursor-pointer"
                          >
                            <Play size={13} /> Iniciar
                          </button>
                          <button
                            disabled={!!actionLoading}
                            onClick={() => markStatus(appt.id, 'absent')}
                            className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-surface2 text-app2 hover:bg-red-400/10 hover:text-red-400 disabled:opacity-40 transition-all active:scale-95 cursor-pointer"
                          >
                            <XCircle size={13} /> No vino
                          </button>
                        </div>
                      )}

                      {appt.status === 'in_progress' && (
                        <button
                          disabled={!!actionLoading}
                          onClick={() => { setPendingAppt(appt); setShowNotesModal(true) }}
                          className="hidden sm:flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-[#00C4BC] text-white hover:bg-[#00aaa3] disabled:opacity-40 transition-all active:scale-95 cursor-pointer"
                        >
                          <CheckCircle size={13} /> Atendido
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {isReception && access.can('agenda.manage') && <TomorrowToConfirm clinicName={clinicName} />}

        {/* Pacientes inactivos */}
        {inactive.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 dark:bg-amber-950/20 dark:border-amber-800/40 rounded-xl overflow-hidden">
            <button
              onClick={() => setInactiveOpen(o => !o)}
              className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-amber-100/40 dark:hover:bg-amber-900/10 transition-colors cursor-pointer"
            >
              <h3 className="font-semibold text-amber-600 dark:text-amber-400 text-sm">Sin turno hace +90 días</h3>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold bg-amber-500/20 text-amber-600 dark:text-amber-400 px-2 py-1 rounded-full">{inactive.length}</span>
                <ChevronDown size={16} className={`text-amber-600 dark:text-amber-400 transition-transform ${inactiveOpen ? 'rotate-180' : ''}`} />
              </div>
            </button>
            {inactiveOpen && (
            <div className="divide-y divide-amber-200 dark:divide-amber-800/20 border-t border-amber-200 dark:border-amber-800/30">
              {inactive.slice(0, 5).map((p: any) => (
                <div key={p.id} className="px-5 py-3 flex items-center gap-3 hover:bg-amber-100/60 dark:hover:bg-amber-900/10 transition-colors">
                  <div className="w-8 h-8 rounded-full bg-amber-200 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400 flex items-center justify-center text-xs font-bold flex-shrink-0">
                    {p.first_name[0]}{p.last_name[0]}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm truncate">{p.first_name} {p.last_name}</div>
                    <div className="text-xs text-app3">
                      {p.last_appointment_at
                        ? new Date(p.last_appointment_at).toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' })
                        : 'Sin turnos previos'}
                    </div>
                  </div>
                  <a
                    href={`https://wa.me/${p.phone.replace(/\D/g, '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs bg-[#E6F8F1] hover:bg-[#00C4BC] hover:text-white active:scale-95 text-[#00C4BC] px-3 py-1.5 rounded-lg transition-all font-semibold flex-shrink-0"
                  >
                    WhatsApp
                  </a>
                </div>
              ))}
              {inactive.length > 5 && (
                <div className="px-5 py-3 text-center text-sm text-app3">+{inactive.length - 5} pacientes más</div>
              )}
            </div>
            )}
          </div>
        )}

      </main>

      {indicationsAppt && (
        <IndicationsModal
          patientId={indicationsAppt.patient_id}
          patientName={indicationsAppt.patient_name ?? ''}
          appointmentId={indicationsAppt.id}
          professionalId={indicationsAppt.professional_id}
          appointmentType={indicationsAppt.appointment_type}
          onClose={() => setIndicationsAppt(null)}
        />
      )}

      {/* Modal — Confirmar atención */}
      {showNotesModal && pendingAppt && (
        <div
          className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center p-4"
          onClick={() => !confirmLoading && closeNotesModal()}
        >
          <div className="bg-surface border border-app rounded-2xl w-full max-w-md" onClick={e => e.stopPropagation()}>

            {attendedDone ? (
              /* ── Paso 2: atendido confirmado ── */
              <div className="px-6 py-8 text-center">
                <div className="w-12 h-12 rounded-full bg-[#E6F8F1] flex items-center justify-center mx-auto mb-4">
                  <CheckCircle size={24} className="text-[#00C4BC]" />
                </div>
                <div className="font-bold text-lg text-app mb-1">{pendingAppt.patient_name}</div>
                <div className="text-app3 text-sm mb-6">Turno registrado correctamente</div>
                <div className="space-y-2">
                  <button
                    onClick={() => router.push('/agenda')}
                    className="w-full bg-[#00C4BC] hover:bg-[#00aaa3] active:scale-95 text-white font-semibold py-3 rounded-xl transition-all text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <CalendarDays size={16} />
                    Coordinar próximo turno
                  </button>
                  {access.can('indications.send') && (
                    <button
                      onClick={() => setIndicationsAppt(pendingAppt)}
                      className="w-full bg-surface2 hover:bg-surface3 border border-app text-app font-semibold py-3 rounded-xl transition-colors text-sm flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <ClipboardList size={15} />
                      Enviar indicaciones
                    </button>
                  )}
                  {myAfipConfigured && createdPayment?.id && (
                    <button
                      onClick={() => setShowInvoiceModal(true)}
                      className="w-full bg-surface2 hover:bg-surface3 border border-app text-app font-semibold py-3 rounded-xl transition-colors text-sm flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <FileText size={15} />
                      Emitir factura AFIP
                    </button>
                  )}
                  <button
                    onClick={closeNotesModal}
                    className="w-full bg-surface2 hover:bg-surface3 text-app2 font-semibold py-3 rounded-xl transition-colors text-sm cursor-pointer"
                  >
                    Cerrar
                  </button>
                </div>
              </div>
            ) : (
              /* ── Paso 1: notas + cobro ── */
              <>
                <div className="px-6 pt-6 pb-4">
                  <div className="w-9 h-1 bg-surface3 rounded-full mx-auto mb-5 sm:hidden" />
                  <div className="font-bold text-lg">{pendingAppt.patient_name}</div>
                  <div className="text-app2 text-sm flex items-center gap-2 min-w-0">
                    {pendingAppt.appointment_type && <span className="truncate">{pendingAppt.appointment_type}</span>}
                    {showProf && <ProfChip appt={pendingAppt} className="text-app3" />}
                  </div>
                </div>

                <div className="px-6 pb-4 space-y-4">
                  {access.clinicalAccess && (
                  <div>
                    <label className="block text-xs font-semibold text-app2 uppercase tracking-wider mb-2">
                      Notas de la consulta (opcional)
                    </label>
                    <textarea
                      value={clinicalNotes}
                      onChange={e => setClinicalNotes(e.target.value)}
                      rows={3}
                      placeholder="Procedimiento realizado, observaciones, indicaciones..."
                      className="w-full bg-surface2 border border-app rounded-xl px-4 py-3 text-app text-sm focus:outline-none focus:border-[#00C4BC] resize-none"
                      autoFocus
                    />
                  </div>
                  )}

                  {canCharge && (
                  <div className="bg-surface2 border border-app rounded-xl p-4">
                    <div className="flex items-center gap-2 mb-3">
                      <CreditCard size={14} className="text-[#00C4BC]" />
                      <span className="text-xs font-semibold text-app2 uppercase tracking-wider">Registrar cobro (opcional)</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 mb-2">
                      <div>
                        <label className="block text-xs text-app3 mb-1">Total tratamiento</label>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-app3 text-sm font-medium">$</span>
                          <input
                            type="number"
                            min="0"
                            value={paymentTotal}
                            onChange={e => setPaymentTotal(e.target.value)}
                            placeholder="0"
                            className="w-full bg-surface border border-app rounded-lg pl-7 pr-3 py-2 text-app text-sm focus:outline-none focus:border-[#00C4BC] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs text-app3 mb-1">Entregado</label>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-app3 text-sm font-medium">$</span>
                          <input
                            type="number"
                            min="0"
                            value={paymentAmount}
                            onChange={e => setPaymentAmount(e.target.value)}
                            placeholder="0"
                            className="w-full bg-surface border border-app rounded-lg pl-7 pr-3 py-2 text-app text-sm focus:outline-none focus:border-[#00C4BC] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                      </div>
                    </div>
                    <div className="relative">
                    <select
                      value={paymentMethod}
                      onChange={e => setPaymentMethod(e.target.value)}
                      className="w-full bg-surface border border-app rounded-lg px-3 py-2 pr-8 text-app text-sm focus:outline-none focus:border-[#00C4BC] appearance-none"
                    >
                      <option value="cash">Efectivo</option>
                      <option value="debit_card">Débito</option>
                      <option value="credit_card">Crédito</option>
                      <option value="bank_transfer">Transferencia</option>
                      <option value="qr">QR</option>
                      <option value="insurance">Obra social</option>
                      <option value="other">Otro</option>
                    </select>
                    </div>
                    {(() => {
                      const total = parseFloat(paymentTotal)
                      const paid = parseFloat(paymentAmount)
                      const remaining = !isNaN(total) && total > 0 && !isNaN(paid) ? total - paid : 0
                      if (remaining > 0) return (
                        <div className="flex items-center gap-2 mt-2 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                          <span className="text-xs text-amber-600 dark:text-amber-400 font-semibold">Queda debiendo</span>
                          <span className="text-sm font-bold text-amber-500">${remaining.toLocaleString('es-AR')}</span>
                        </div>
                      )
                      if (!isNaN(total) && total > 0 && !isNaN(paid) && paid >= total) return (
                        <div className="mt-2 bg-[#E6F8F1] border border-[#00C4BC]/30 rounded-lg px-3 py-2">
                          <span className="text-xs text-[#00C4BC] font-semibold">✓ Pago completo</span>
                        </div>
                      )
                      return null
                    })()}
                  </div>
                  )}
                </div>

                <div className="px-6 pb-6 flex gap-2">
                  <button
                    onClick={closeNotesModal}
                    disabled={confirmLoading}
                    className="flex-1 bg-surface2 hover:bg-surface3 disabled:opacity-50 text-app font-semibold py-3 rounded-xl transition-colors text-sm cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={confirmAttended}
                    disabled={confirmLoading}
                    className="flex-1 bg-[#00C4BC] hover:bg-[#00aaa3] active:scale-95 disabled:opacity-50 text-white font-semibold py-3 rounded-xl transition-all text-sm cursor-pointer"
                  >
                    {confirmLoading ? 'Guardando...' : 'Confirmar'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {showInvoiceModal && createdPayment && pendingAppt && (
        <InvoiceModal
          payment={{
            id:           createdPayment.id,
            amount:       parseFloat(paymentAmount) || 0,
            patient_name: pendingAppt.patient_name,
            patient_id:   pendingAppt.patient_id ?? undefined,
            concept:      pendingAppt.appointment_type || undefined,
          }}
          profesionalIvaCondition={myAfipIvaCondition}
          token={token}
          onClose={() => setShowInvoiceModal(false)}
          onSuccess={() => {}}
        />
      )}

      {revertDialog && (
        <RevertStatusDialog
          appt={revertDialog.appt}
          to={revertDialog.to}
          description={revertDialog.description}
          onClose={() => setRevertDialog(null)}
          onDone={() => {
            setRevertDialog(null)
            void qc.invalidateQueries({ queryKey: queryKeys.dashboard })
            void qc.invalidateQueries({ queryKey: ['appointments', 'calendar'] })
          }}
        />
      )}

      <UndoToast toast={undoToast} onClose={() => setUndoToast(null)} />
    </div>
  )
}
