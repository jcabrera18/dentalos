'use client'
import { useEffect, useState } from 'react'
import { Check, Loader2, RotateCcw, X } from 'lucide-react'

export type UndoToastData = {
  key: number            // cambia en cada toast nuevo (reinicia el timer y el estado)
  message: string
  // Debe resolver cuando la API confirmó (el cambio en pantalla ya es optimista).
  onUndo: () => Promise<void>
  undoneMessage?: string // texto tras deshacer OK (p. ej. "Volvió a Confirmado")
}

type Props = {
  toast: UndoToastData | null
  onClose: () => void
  durationMs?: number
  raised?: boolean       // subirlo si ya hay otro aviso abajo (p. ej. "enviar indicaciones")
}

type Phase = 'idle' | 'undoing' | 'done' | 'error'

// Aviso "Deshacer" tras un cambio de estado de turno. Se cierra solo a los 8 s.
// Al deshacer muestra el progreso ("Deshaciendo…" → "Listo") o el error de la API.
export function UndoToast({ toast, ...rest }: Props) {
  if (!toast) return null
  return <ToastBody key={toast.key} toast={toast} {...rest} />
}

function ToastBody({ toast, onClose, durationMs = 8000, raised = false }: Props & { toast: UndoToastData }) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (phase === 'undoing' || phase === 'error') return // abierto mientras trabaja o hay error
    const t = setTimeout(onClose, phase === 'done' ? 2500 : durationMs)
    return () => clearTimeout(t)
  }, [phase]) // eslint-disable-line react-hooks/exhaustive-deps

  async function undo() {
    if (phase !== 'idle') return
    setPhase('undoing')
    try {
      await toast.onUndo()
      setPhase('done')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo deshacer')
      setPhase('error')
    }
  }

  const text =
    phase === 'undoing' ? 'Deshaciendo…' :
    phase === 'done' ? (toast.undoneMessage ?? 'Cambio deshecho') :
    toast.message

  return (
    <div className={`fixed ${raised ? 'bottom-24' : 'bottom-4'} left-1/2 -translate-x-1/2 z-[60] w-[calc(100%-2rem)] max-w-md`} role="status" aria-live="polite">
      <div className="bg-surface border border-app rounded-2xl shadow-xl px-4 py-3 flex items-center gap-3">
        {phase === 'undoing' && <Loader2 size={16} className="text-[#00C4BC] animate-spin flex-shrink-0" />}
        {phase === 'done' && <Check size={16} className="text-[#00C4BC] flex-shrink-0" />}
        <div className="flex-1 min-w-0 text-sm">
          <div className="text-app truncate">{text}</div>
          {error && <div className="text-red-400 text-xs mt-0.5">{error}</div>}
        </div>
        {phase === 'idle' && (
          <button onClick={undo}
            className="flex items-center gap-1.5 text-sm font-semibold text-[#00C4BC] hover:text-[#00aaa3] flex-shrink-0">
            <RotateCcw size={14} /> Deshacer
          </button>
        )}
        {phase !== 'undoing' && (
          <button onClick={onClose} aria-label="Cerrar" className="text-app3 hover:text-app flex-shrink-0">
            <X size={16} />
          </button>
        )}
      </div>
    </div>
  )
}
