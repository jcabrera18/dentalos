import { AlertCircle } from 'lucide-react'

// Mensaje de error de formulario que NO desplaza el layout cuando aparece.
// El contenedor se renderiza siempre con el alto de una línea reservado, así el
// botón de enviar (o lo que esté debajo) no salta cuando vuelve un error de la
// API justo después del click. Como el nodo existe desde el inicio, además
// funciona bien como región `aria-live`: los lectores de pantalla anuncian el
// mensaje cuando cambia.
// Un mensaje de varias líneas sigue creciendo; la reserva cubre el caso común.
export function FormError({
  message,
  className = '',
  size = 'sm',
  variant = 'app',
}: {
  message?: string | null
  className?: string
  size?: 'sm' | 'xs'
  // 'light': páginas públicas con fondo blanco fijo (no siguen el tema oscuro).
  variant?: 'app' | 'light'
}) {
  const sizeCls = size === 'xs' ? 'min-h-4 text-xs leading-4' : 'min-h-5 text-sm leading-5'
  const colorCls = variant === 'light' ? 'text-red-600' : 'text-red-600 dark:text-red-400'
  return (
    <div role="alert" aria-live="polite" className={`flex items-start gap-1.5 ${sizeCls} ${colorCls} ${className}`}>
      {message ? (
        <>
          <AlertCircle size={size === 'xs' ? 12 : 14} className={`flex-shrink-0 ${size === 'xs' ? 'mt-0.5' : 'mt-[3px]'}`} />
          <span>{message}</span>
        </>
      ) : null}
    </div>
  )
}
