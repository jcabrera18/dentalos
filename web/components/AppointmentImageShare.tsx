'use client'

import { useState } from 'react'
import { Copy, Download, MapPin, X } from 'lucide-react'
import { generateAppointmentImage, type AppointmentCardData } from '@/components/generateReceipt'

export type AppointmentImagePreview = { url: string; blob: Blob; data: AppointmentCardData }

function fileNameFor(data: AppointmentCardData) {
  return `turno-${data.patientName.replace(/\s+/g, '_').toLowerCase()}.png`
}

/**
 * Genera la imagen del turno y la comparte.
 * Mobile: hoja de compartir nativa (WhatsApp, etc.) → devuelve null.
 * Desktop (o sin share de archivos): devuelve la preview para mostrar el modal.
 */
export async function shareAppointmentImage(data: AppointmentCardData): Promise<AppointmentImagePreview | null> {
  const { dataUrl, blob } = await generateAppointmentImage(data)
  const file = new File([blob], fileNameFor(data), { type: 'image/png' })
  // SOLO el archivo: combinar archivo + texto hace que WhatsApp pegue la imagen dos veces.
  if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
    } catch {
      // usuario canceló el share nativo — no-op
    }
    return null
  }
  return { url: dataUrl, blob, data }
}

/** Modal de preview (desktop) para copiar / descargar la imagen del turno. */
export function AppointmentImagePreviewModal({ preview, onClose }: {
  preview: AppointmentImagePreview
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)

  function handleDownload() {
    const url = URL.createObjectURL(preview.blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileNameFor(preview.data)
    a.click()
    URL.revokeObjectURL(url)
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': preview.blob })])
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      handleDownload()
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-surface border border-app rounded-2xl max-w-sm w-full overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 pt-4">
          <div>
            <h3 className="font-semibold text-app">Imagen del turno</h3>
            <p className="text-xs text-app3 mt-0.5">Copiá o descargá para enviar por WhatsApp</p>
          </div>
          <button onClick={onClose} className="text-app3 hover:text-app p-1 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={preview.url} alt="Turno" className="w-full rounded-lg border border-app" />
          <div className="flex gap-3 mt-4">
            <button
              onClick={handleCopy}
              className="flex-1 flex items-center justify-center gap-2 bg-[#00C4BC] hover:bg-[#00aaa3] text-white font-semibold py-3 rounded-xl transition-colors cursor-pointer"
            >
              <Copy className="w-4 h-4" />
              {copied ? '¡Copiado!' : 'Copiar'}
            </button>
            <button
              onClick={handleDownload}
              className="flex-1 flex items-center justify-center gap-2 bg-surface2 hover:bg-surface3 border border-app text-app font-semibold py-3 rounded-xl transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" />
              Descargar
            </button>
          </div>
          {preview.data.clinicAddress && (
            <a
              href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(preview.data.clinicAddress)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 bg-surface2 hover:bg-surface3 border border-app text-app text-sm font-semibold py-2.5 rounded-xl transition-colors cursor-pointer mt-3"
            >
              <MapPin className="w-4 h-4" />
              Cómo llegar
            </a>
          )}
        </div>
      </div>
    </div>
  )
}
