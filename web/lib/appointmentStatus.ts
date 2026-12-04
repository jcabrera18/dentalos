// Espejo de ../dentalos-api/src/lib/appointmentStatus.ts (la API es la que decide;
// esto solo arma la UI: qué botón de "volver atrás" mostrar y qué estados ofrecer).
// Reglas en docs/business/business-rules.md § Agenda y turnos.

export type AppointmentStatus = 'pending' | 'confirmed' | 'in_progress' | 'completed' | 'absent' | 'cancelled'

const ACTIVE: AppointmentStatus[] = ['pending', 'confirmed', 'in_progress']
const RANK: Record<AppointmentStatus, number> = {
  pending: 0, confirmed: 1, in_progress: 2, completed: 3, absent: 3, cancelled: 3,
}
const REVERT_TARGETS: Record<AppointmentStatus, AppointmentStatus[]> = {
  pending: [],
  confirmed: ['pending'],
  in_progress: ['confirmed', 'pending'],
  completed: ['in_progress', 'confirmed', 'pending'],
  absent: ['confirmed', 'pending'],
  cancelled: ['pending', 'confirmed'],
}
const SAME_DAY_ONLY: AppointmentStatus[] = ['completed', 'absent'] // in_progress no es final: siempre se revierte

const argDate = (d: Date | string) =>
  new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })

export type StatusActor = { role: string | null | undefined; professionalId: string | null | undefined }
export type StatusAppt = { status: string; starts_at: string; professional_id: string; completed_by?: string | null }

export function canTransition(appt: StatusAppt, to: AppointmentStatus, actor: StatusActor, now = new Date()): boolean {
  const from = appt.status as AppointmentStatus
  if (!(from in RANK)) return false
  if (from === to) return true
  if (ACTIVE.includes(from) && !(RANK[to] < RANK[from])) return true
  if (to === 'cancelled') return true // "Eliminar turno" desde cualquier estado
  if (!REVERT_TARGETS[from].includes(to)) return false
  if (SAME_DAY_ONLY.includes(from) && argDate(appt.starts_at) < argDate(now)) return false // pasado el día, firme
  if (from === 'completed') {
    const isAdmin = actor.role === 'owner' || actor.role === 'admin'
    const markedIt = !!appt.completed_by && actor.professionalId === appt.completed_by
    if (!isAdmin && actor.professionalId !== appt.professional_id && !markedIt) return false
  }
  if (from === 'cancelled' && new Date(appt.starts_at).getTime() <= now.getTime()) return false
  return true
}

export function isRevertTransition(from: string, to: string): boolean {
  return from !== to && (REVERT_TARGETS[from as AppointmentStatus] ?? []).includes(to as AppointmentStatus)
}

// Botón principal de "volver atrás" en el panel del turno (un paso hacia atrás).
const REVERT_ACTION: Partial<Record<AppointmentStatus, { to: AppointmentStatus; label: string; confirm: string }>> = {
  in_progress: { to: 'confirmed',   label: 'Deshacer inicio',   confirm: 'El turno vuelve a "Confirmado".' },
  completed:   { to: 'in_progress', label: 'Reabrir atención',  confirm: 'El turno vuelve a "En atención".' },
  absent:      { to: 'confirmed',   label: 'Sí vino (deshacer)', confirm: 'El turno vuelve a "Confirmado".' },
  cancelled:   { to: 'pending',     label: 'Reactivar turno',   confirm: 'El turno vuelve a "Pendiente" si el horario sigue libre. No se avisa al paciente.' },
}

export function revertAction(appt: StatusAppt, actor: StatusActor, now = new Date()) {
  const action = REVERT_ACTION[appt.status as AppointmentStatus]
  if (!action || !canTransition(appt, action.to, actor, now)) return null
  return action
}

// Por qué NO se puede volver atrás (para explicarlo en vez de ocultar el botón sin aviso).
export function revertBlockedReason(appt: StatusAppt, actor: StatusActor, now = new Date()): string | null {
  const action = REVERT_ACTION[appt.status as AppointmentStatus]
  if (!action || canTransition(appt, action.to, actor, now)) return null
  if (SAME_DAY_ONLY.includes(appt.status as AppointmentStatus) && argDate(appt.starts_at) < argDate(now)) {
    return 'El día del turno ya pasó: el estado quedó firme.'
  }
  if (appt.status === 'completed') return 'Solo el profesional del turno, quien la marcó como atendida o un administrador puede reabrirla.'
  if (appt.status === 'cancelled') return 'El horario de este turno ya pasó: no se puede reactivar.'
  return null
}

export const STATUS_LABELS: Record<AppointmentStatus, string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmado',
  in_progress: 'En atención',
  completed: 'Atendido',
  absent: 'No vino',
  cancelled: 'Cancelado',
}
