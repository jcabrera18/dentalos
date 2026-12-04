'use client'
import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react'
import { authedApiFetch } from '@/lib/queries'
import { STATUS_LABELS, type AppointmentStatus } from '@/lib/appointmentStatus'
import { FormError } from '@/components/FormError'

type Linked = { payments: number; encounters: number; treatment_sessions: number; consents: number; indications: number }

const LINKED_LABELS: Array<[keyof Linked, string, string]> = [
  ['payments',           'pago registrado',          'pagos registrados'],
  ['encounters',         'evolución clínica',        'evoluciones clínicas'],
  ['treatment_sessions', 'sesión de tratamiento',    'sesiones de tratamiento'],
  ['consents',           'consentimiento',           'consentimientos'],
  ['indications',        'indicación enviada',       'indicaciones enviadas'],
]

// Confirmación de "volver atrás" el estado de un turno. Muestra lo que quedó asociado
// al turno (no se borra nada) y hace el PATCH; la API valida las reglas.
export function RevertStatusDialog({ appt, to, description, onClose, onDone }: {
  appt: { id: string; status: string }
  to: AppointmentStatus
  description: string
  onClose: () => void
  onDone: (updated: unknown) => void
}) {
  const [linked, setLinked] = useState<Linked | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    authedApiFetch(`/appointments/${appt.id}/linked`)
      .then(res => { if (alive) setLinked(res?.data ?? null) })
      .catch(() => { /* el aviso es informativo: si falla, se puede revertir igual */ })
    return () => { alive = false }
  }, [appt.id])

  const items = linked
    ? LINKED_LABELS.filter(([k]) => linked[k] > 0).map(([k, one, many]) => `${linked[k]} ${linked[k] === 1 ? one : many}`)
    : []

  async function confirm() {
    setSaving(true)
    setError(null)
    try {
      const res = await authedApiFetch(`/appointments/${appt.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: to }),
      })
      onDone(res?.data)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cambiar el estado')
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[70] bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-surface border border-app rounded-2xl w-full max-w-sm p-5 space-y-4" onClick={e => e.stopPropagation()}>
        <div>
          <h3 className="font-semibold text-app">
            ¿Volver a “{STATUS_LABELS[to]}”?
          </h3>
          <p className="text-sm text-app2 mt-1">{description}</p>
        </div>

        {items.length > 0 && (
          <div className="bg-amber-400/10 border border-amber-400/20 rounded-xl px-3 py-2.5 text-sm flex gap-2">
            <AlertTriangle size={15} className="text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="text-app2">
              Este turno tiene {items.join(', ')}. No se borra nada: si corresponde, revisalo a mano
              {linked && linked.payments > 0 && <strong className="text-app"> (el cobro sigue registrado en caja)</strong>}.
            </div>
          </div>
        )}

        <FormError message={error} />

        <div className="flex gap-2">
          <button onClick={onClose} disabled={saving}
            className="flex-1 bg-surface2 hover:bg-surface2/70 text-app2 font-semibold py-2.5 rounded-xl text-sm">
            Cancelar
          </button>
          <button onClick={confirm} disabled={saving}
            className="flex-1 flex items-center justify-center gap-1.5 bg-[#00C4BC] hover:bg-[#00aaa3] disabled:opacity-50 text-white font-semibold py-2.5 rounded-xl text-sm">
            {saving ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
            {saving ? 'Guardando…' : 'Volver atrás'}
          </button>
        </div>
      </div>
    </div>
  )
}
