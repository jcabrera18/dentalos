'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase'
import { apiFetch } from '@/lib/api'
import { PatientContactFields } from '@/components/PatientContactFields'
import { EMPTY_CONTACT, ageFromDob, buildContactPayload, isMinorAge, type ContactForm } from '@/lib/patientContact'
import { useLocalPatients } from '@/lib/useLocalPatients'
import { filterLocalPatients, type LocalPatient } from '@/lib/patientsLocalDb'
import { useRouter } from 'next/navigation'
import { UserPlus, Search, ChevronRight, Loader2, ArrowRight, MessageCircle, Infinity, Users } from 'lucide-react'
import { useSubscription } from '@/lib/useSubscription'
import { usePlansModal } from '@/app/providers'
import { FormError } from '@/components/FormError'

function daysAgoLabel(dateStr: string): string {
  // Diferencia en días de calendario (hora local), no en bloques de 24 h:
  // un turno de ayer a la tarde visto hoy a la mañana es "ayer", no "hoy".
  const d = new Date(dateStr)
  const now = new Date()
  const startOf = (x: Date) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate())
  const days = Math.round((startOf(now) - startOf(d)) / 86_400_000)
  if (days <= 0) return 'hoy'
  if (days === 1) return 'ayer'
  if (days < 365) return `hace ${days} días`
  const years = Math.floor(days / 365)
  return `hace ${years} ${years === 1 ? 'año' : 'años'}`
}

const SEARCH_MIN_LENGTH = 3

function computePatientStats(patients: LocalPatient[]) {
  const cutoff = Date.now() - 30 * 86_400_000
  let seen30 = 0
  let withInsurance = 0
  for (const p of patients) {
    if (p.last_appointment_at && new Date(p.last_appointment_at).getTime() >= cutoff) seen30++
    if (p.insurance_name) withInsurance++
  }
  return { total: patients.length, seen30, withInsurance }
}

// Mismo box que PatientRow (padding, borde izquierdo y alturas de línea) para
// que las filas no cambien de alto al reemplazar el skeleton.
function PatientRowSkeleton() {
  return (
    <div className="px-5 py-3.5 flex items-center gap-4 border-l-2 border-l-transparent">
      <div className="w-10 h-10 rounded-full bg-surface2 flex-shrink-0" />
      <div className="flex-1">
        <div className="h-6 flex items-center"><div className="h-4 bg-surface2 rounded w-40" /></div>
        <div className="h-5 flex items-center"><div className="h-3 bg-surface2 rounded w-24" /></div>
      </div>
      <div className="hidden sm:block h-3 bg-surface2 rounded w-20" />
      <div className="hidden md:block h-3 bg-surface2 rounded w-24" />
      <div className="w-4 h-4 bg-surface2 rounded" />
    </div>
  )
}

function PatientRow({ p, navigating, onOpen }: {
  p: LocalPatient
  navigating: boolean
  onOpen: (id: string) => void
}) {
  return (
    <div
      onClick={() => onOpen(p.id)}
      className={`px-5 py-3.5 grid grid-cols-[auto_1fr_auto_auto_auto] items-center gap-4 transition-all cursor-pointer group border-l-2 ${
        navigating
          ? 'bg-[#00C4BC]/8 border-l-[#00C4BC]'
          : 'hover:bg-[#00C4BC]/5 hover:border-l-[#00C4BC] border-l-transparent'
      }`}
    >
      <div className={`w-10 h-10 rounded-full flex items-center justify-center font-bold text-sm flex-shrink-0 ${
        p.gender === 'F'
          ? 'bg-pink-500/20 text-pink-400'
          : p.gender === 'M'
          ? 'bg-blue-500/20 text-blue-400'
          : 'bg-surface3 text-app2'
      }`}>
        {p.first_name[0]}{p.last_name[0]}
      </div>
      <div className="min-w-0">
        <div className="font-semibold text-app truncate">{p.first_name} {p.last_name}</div>
        <div className="text-sm text-app3 truncate">{p.phone}</div>
      </div>
      <div className="hidden sm:block w-32 text-right flex-shrink-0">
        <span className="text-xs text-app3">{p.insurance_name ?? '—'}</span>
      </div>
      <div className="hidden md:block w-36 text-right flex-shrink-0">
        {p.last_appointment_at ? (
          <>
            <div className="text-xs text-app3">
              {new Date(p.last_appointment_at).toLocaleDateString('es-AR')}
            </div>
            <div className="text-xs font-medium text-app2">
              {daysAgoLabel(p.last_appointment_at)}
            </div>
          </>
        ) : (
          <span className="text-xs text-app3">—</span>
        )}
      </div>
      {navigating
        ? <Loader2 size={16} className="text-[#00C4BC] animate-spin flex-shrink-0" />
        : <ChevronRight size={16} className="text-app3 group-hover:text-[#00C4BC] transition-colors flex-shrink-0" />
      }
    </div>
  )
}

function ListHeader() {
  return (
    <div className="px-5 py-2.5 border-b border-app bg-surface2/50 grid grid-cols-[auto_1fr_auto_auto_auto] items-center gap-4">
      <div className="w-10" />
      <div className="text-xs font-semibold text-app3 uppercase tracking-wider">Paciente</div>
      <div className="text-xs font-semibold text-app3 uppercase tracking-wider hidden sm:block w-32 text-right">Obra social</div>
      <div className="text-xs font-semibold text-app3 uppercase tracking-wider hidden md:block w-36 text-right">Último turno</div>
      <div className="w-5" />
    </div>
  )
}

export default function PatientsPage() {
  const [search, setSearch]         = useState('')
  const [token, setToken]           = useState('')
  const [showModal, setShowModal]   = useState(false)
  const [navigatingTo, setNavigatingTo] = useState<string | null>(null)
  const router   = useRouter()
  const supabase = createClient()
  const { data: sub } = useSubscription()
  const { openPlansModal } = usePlansModal()
  const limitReached = sub?.alerts.patientsLimitReached ?? false

  // Cartera espejada en IndexedDB → búsqueda local instantánea (y offline).
  const { patients: localPatients, ready, syncing, resync } = useLocalPatients()

  useEffect(() => {
    async function load() {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) { router.push('/'); return }
      setToken(session.access_token)
    }
    void load()
  }, [router, supabase])

  const normalizedSearch = search.trim()
  const hasQuery = normalizedSearch.length >= SEARCH_MIN_LENGTH

  // Filtrado 100% local — instantáneo, sin pegarle al server por cada tecla.
  const patients = useMemo(
    () => (hasQuery ? filterLocalPatients(localPatients, normalizedSearch) : []),
    [localPatients, normalizedSearch, hasQuery]
  )

  // Solo mostramos skeleton la primera vez (descarga inicial sin nada en IndexedDB todavía).
  const searching = hasQuery && syncing && localPatients.length === 0

  // ── Estado por defecto (sin búsqueda): todo derivado de la cartera local, sin pegarle al server ──

  // Stats de la franja superior.
  const stats = useMemo(() => computePatientStats(localPatients), [localPatients])

  // "Vistos recientemente": últimos pacientes por fecha de último turno.
  const recentPatients = useMemo(
    () =>
      localPatients
        .filter(p => p.last_appointment_at)
        .sort(
          (a, b) =>
            new Date(b.last_appointment_at!).getTime() - new Date(a.last_appointment_at!).getTime()
        )
        .slice(0, 8),
    [localPatients]
  )

  // Primera carga sin nada aún en IndexedDB.
  const loadingDefault = !hasQuery && !ready && localPatients.length === 0

  function openPatient(id: string) {
    setNavigatingTo(id)
    window.dispatchEvent(new Event('navigation-start'))
    router.push(`/patients/${id}`)
  }

  return (
    <div className="min-h-screen bg-app text-app">
      <main className="p-6 max-w-4xl mx-auto">

        {/* Acciones */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h2 className="text-xl font-bold text-app">Pacientes</h2>
            <p className="text-sm text-app3 mt-0.5">Gestioná tu cartera de pacientes</p>
          </div>
          <button
            onClick={() => limitReached ? openPlansModal() : setShowModal(true)}
            className={`flex items-center gap-2 font-semibold px-4 py-2.5 rounded-xl text-sm transition-all shadow-sm ${
              limitReached
                ? 'bg-surface2 border border-app text-app3 hover:border-[#00C4BC]/50 shadow-none'
                : 'bg-[#00C4BC] hover:bg-[#00aaa3] active:scale-95 text-white shadow-[#00C4BC]/20'
            }`}
          >
            <UserPlus size={16} />
            Nuevo paciente
          </button>
        </div>

        {/* Banner límite de pacientes */}
        {limitReached && sub && (
          <div className="mb-5 rounded-xl border border-[#00C4BC]/30 bg-[#00C4BC]/5 p-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-4">
              <div className="flex-1">
                <p className="text-sm font-bold text-app mb-1">
                  Llegaste al límite de {sub.features.maxPatients} pacientes del plan Starter
                </p>
                <p className="text-xs text-app3 mb-2">
                  Pasate a Growth y desbloqueá pacientes ilimitados, recordatorios automáticos por WhatsApp para reducir ausentismo, y más.
                </p>
                <div className="flex flex-wrap gap-3">
                  {[
                    { icon: Infinity, text: 'Pacientes ilimitados' },
                    { icon: MessageCircle, text: 'Recordatorios por WhatsApp' },
                    { icon: Users, text: 'Hasta 3 profesionales' },
                  ].map(({ icon: Icon, text }, i) => (
                    <span key={i} className="flex items-center gap-1.5 text-xs text-[#00C4BC] font-medium">
                      <Icon size={12} />
                      {text}
                    </span>
                  ))}
                </div>
              </div>
              <button
                onClick={openPlansModal}
                className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-semibold bg-[#00C4BC] hover:bg-[#00aaa3] text-white transition-colors active:scale-95 whitespace-nowrap flex-shrink-0"
              >
                Ver planes <ArrowRight size={14} />
              </button>
            </div>
          </div>
        )}

        {/* Búsqueda */}
        <div className="mb-5 relative">
          {searching
            ? <Loader2 size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-[#00C4BC] animate-spin pointer-events-none" />
            : <Search size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-app3 pointer-events-none" />
          }
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Buscar por nombre, teléfono o DNI..."
            autoFocus
            className="w-full bg-surface border border-app rounded-xl pl-10 pr-4 py-3 text-app focus:outline-none focus:border-[#00C4BC] transition-colors"
          />
        </div>

        {/* Franja de stats — solo en el estado por defecto (sin búsqueda) */}
        {/* Mientras carga se muestra la franja vacía (mismo tamaño) para que la lista no baje al llegar los datos */}
        {loadingDefault && (
          <div className="mb-5 grid grid-cols-3 gap-3 animate-pulse" aria-hidden>
            {[0, 1, 2].map(i => (
              <div key={i} className="bg-surface border border-app rounded-xl px-4 py-3">
                <div className="h-8 flex items-center"><div className="h-6 bg-surface2 rounded w-12" /></div>
                <div className="h-4 mt-0.5 flex items-center"><div className="h-3 bg-surface2 rounded w-20" /></div>
              </div>
            ))}
          </div>
        )}
        {!hasQuery && stats.total > 0 && (
          <div className="mb-5 grid grid-cols-3 gap-3">
            {[
              { label: 'En tu cartera', value: stats.total },
              { label: 'Atendidos (30 días)', value: stats.seen30 },
              { label: 'Con obra social', value: stats.withInsurance },
            ].map(({ label, value }) => (
              <div key={label} className="bg-surface border border-app rounded-xl px-4 py-3">
                <div className="text-2xl font-bold text-app tabular-nums">{value}</div>
                <div className="text-xs text-app3 mt-0.5">{label}</div>
              </div>
            ))}
          </div>
        )}

        {/* Lista */}
        <div className="bg-surface border border-app rounded-xl overflow-hidden">
          {!hasQuery ? (
            loadingDefault ? (
              <div className="animate-pulse">
                {/* Mismo header que "Atendidos recientemente" para que las filas no bajen al cargar */}
                <div className="px-5 py-2.5 border-b border-app bg-surface2/50">
                  <div className="h-4 flex items-center"><div className="h-3 bg-surface2 rounded w-44" /></div>
                </div>
                <div className="divide-y divide-app/40">
                {[...Array(5)].map((_, i) => <PatientRowSkeleton key={i} />)}
                </div>
              </div>
            ) : stats.total === 0 ? (
              <div className="px-6 py-16 text-center">
                <div className="w-12 h-12 rounded-full bg-surface2 flex items-center justify-center mx-auto mb-3">
                  <Users size={20} className="text-app3" />
                </div>
                <p className="text-app font-medium">Todavía no tenés pacientes</p>
                <p className="text-app3 text-sm mt-1">Creá tu primer paciente con el botón de arriba</p>
              </div>
            ) : recentPatients.length === 0 ? (
              <div className="px-6 py-16 text-center">
                <div className="w-12 h-12 rounded-full bg-surface2 flex items-center justify-center mx-auto mb-3">
                  <Search size={20} className="text-app3" />
                </div>
                <p className="text-app font-medium">Buscá un paciente</p>
                <p className="text-app3 text-sm mt-1">Por nombre, teléfono o DNI</p>
              </div>
            ) : (
              <>
                <div className="px-5 py-2.5 border-b border-app bg-surface2/50">
                  <span className="text-xs font-semibold text-app3 uppercase tracking-wider">Atendidos recientemente</span>
                </div>
                <div className="divide-y divide-app/40">
                  {recentPatients.map((p) => (
                    <PatientRow key={p.id} p={p} navigating={navigatingTo === p.id} onOpen={openPatient} />
                  ))}
                </div>
              </>
            )
          ) : searching ? (
            <div className="divide-y divide-app/40 animate-pulse">
              {[...Array(5)].map((_, i) => <PatientRowSkeleton key={i} />)}
            </div>
          ) : patients.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <div className="w-12 h-12 rounded-full bg-surface2 flex items-center justify-center mx-auto mb-3">
                <Search size={20} className="text-app3" />
              </div>
              <p className="text-app3 font-medium">No se encontraron pacientes</p>
            </div>
          ) : (
            <>
              <ListHeader />
              <div className="divide-y divide-app/40">
                {patients.map((p) => (
                  <PatientRow key={p.id} p={p} navigating={navigatingTo === p.id} onOpen={openPatient} />
                ))}
              </div>
            </>
          )}
        </div>
      </main>

      {showModal && (
        <NewPatientModal
          token={token}
          onClose={() => setShowModal(false)}
          onCreated={(id) => {
            setShowModal(false)
            setNavigatingTo(id)
            // Trae el delta (el paciente nuevo) a la cartera local en background.
            void resync()
            // Abre la ficha del paciente recién creado.
            router.push(`/patients/${id}`)
          }}
        />
      )}
    </div>
  )
}

function NewPatientModal({ token, onClose, onCreated }: {
  token: string
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const [form, setForm] = useState({
    first_name: '', last_name: '', phone: '',
    document_number: '', date_of_birth: '',
    gender: '',
    email: '', address: '', insurance_name: '', insurance_plan: '', insurance_number: '', allergies: '',
    current_medications: ''
  })
  const [contact, setContact] = useState<ContactForm>({ ...EMPTY_CONTACT })
  const [loading, setLoading] = useState(false)
  const [error, setError]     = useState('')
  const isMinor = isMinorAge(ageFromDob(form.date_of_birth))

  function set(field: string, value: string) {
    setForm(f => ({ ...f, [field]: value }))
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      const payload: Record<string, string> = { document_type: 'DNI' }
      for (const [k, v] of Object.entries(form)) {
        if (v !== '') payload[k] = v
      }
      const contactPayload = buildContactPayload(contact)
      const res = await apiFetch('/patients', {
        method: 'POST',
        token,
        body: JSON.stringify(contactPayload.contact_name || contactPayload.contact_phone
          ? { ...payload, ...contactPayload }
          : payload)
      })
      const created = res?.data ?? res
      if (!created?.id) {
        throw new Error('No se pudo abrir la ficha del paciente creado')
      }
      onCreated(created.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo crear el paciente')
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center p-4">
      <div className="bg-surface border border-app rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="p-6">
          <div className="w-9 h-1 bg-surface3 rounded-full mx-auto mb-5 sm:hidden" />
          <div className="flex items-center justify-between mb-5">
            <h2 className="text-lg font-bold text-app">Nuevo paciente</h2>
            <button onClick={onClose} className="text-app3 hover:text-app transition-colors p-1 rounded-lg hover:bg-surface2">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Nombre</label>
                <input value={form.first_name} onChange={e => set('first_name', e.target.value)}
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]"
                  required />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Apellido</label>
                <input value={form.last_name} onChange={e => set('last_name', e.target.value)}
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]"
                  required />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">{isMinor ? "Teléfono del paciente" : "Teléfono (WhatsApp)"}</label>
                <input value={form.phone} onChange={e => set('phone', e.target.value)}
                  type="tel" placeholder="+54 11 ..."
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Email</label>
                <input value={form.email} onChange={e => set('email', e.target.value)}
                  type="email"
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Domicilio</label>
              <input value={form.address} onChange={e => set('address', e.target.value)}
                placeholder="Calle, número, piso, depto..."
                className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">DNI</label>
                <input value={form.document_number} onChange={e => set('document_number', e.target.value)}
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Fecha de nacimiento</label>
                <input value={form.date_of_birth} onChange={e => set('date_of_birth', e.target.value)}
                  type="date"
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Sexo</label>
              <div className="flex gap-2">
                {[{ v: 'F', label: 'Femenino' }, { v: 'M', label: 'Masculino' }, { v: 'otro', label: 'Otro' }].map(opt => (
                  <button
                    key={opt.v}
                    type="button"
                    onClick={() => set('gender', form.gender === opt.v ? '' : opt.v)}
                    className={`flex-1 py-2 rounded-lg text-sm font-semibold border transition-all ${
                      form.gender === opt.v
                        ? opt.v === 'F'
                          ? 'bg-pink-500/20 border-pink-400 text-pink-400'
                          : opt.v === 'M'
                          ? 'bg-blue-500/20 border-blue-400 text-blue-400'
                          : 'bg-surface3 border-app2 text-app'
                        : 'bg-surface2 border-app text-app3 hover:border-app2'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Obra social</label>
                <input value={form.insurance_name} onChange={e => set('insurance_name', e.target.value)}
                  placeholder="OSDE, PAMI..."
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Plan</label>
                <input value={form.insurance_plan} onChange={e => set('insurance_plan', e.target.value)}
                  placeholder="410, Bronce..."
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Nro afiliado</label>
                <input value={form.insurance_number} onChange={e => set('insurance_number', e.target.value)}
                  placeholder="12345678"
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Alergias</label>
                <input value={form.allergies} onChange={e => set('allergies', e.target.value)}
                  placeholder="Penicilina, látex..."
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
              <div>
                <label className="block text-xs font-medium text-app3 mb-1 uppercase tracking-wider">Medicación actual</label>
                <input value={form.current_medications} onChange={e => set('current_medications', e.target.value)}
                  className="w-full bg-surface2 border border-app rounded-lg px-3 py-2.5 text-app text-sm focus:outline-none focus:border-[#00C4BC]" />
              </div>
            </div>

            <PatientContactFields
              value={contact}
              onChange={patch => setContact(c => ({ ...c, ...patch }))}
              age={ageFromDob(form.date_of_birth)}
            />

            <FormError message={error} />

            <div className="flex gap-3 pt-2">
              <button type="button" onClick={onClose}
                className="flex-1 bg-surface2 hover:bg-surface3 border border-app text-app font-semibold py-3 rounded-xl transition-colors">
                Cancelar
              </button>
              <button type="submit" disabled={loading}
                className="flex-1 bg-[#00C4BC] hover:bg-[#00aaa3] disabled:opacity-50 text-white font-semibold py-3 rounded-xl transition-all active:scale-95">
                {loading ? 'Guardando...' : 'Guardar paciente'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
