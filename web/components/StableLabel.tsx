// Etiqueta de botón que no cambia de ancho al alternar estados
// ("Guardar" → "Guardando..." → "✓ Guardado"). Apila todas las variantes en la
// misma celda de grid y oculta las inactivas con `visibility: hidden`, así el
// botón mide siempre lo que su etiqueta más larga y no empuja a sus vecinos
// (evita layout shift / mis-taps). Solo la activa queda expuesta a lectores de
// pantalla.
export function StableLabel({ current, all }: { current: string; all: string[] }) {
  const labels = all.includes(current) ? all : [current, ...all]
  return (
    <span className="inline-grid justify-items-center">
      {labels.map(label => (
        <span
          key={label}
          className={`[grid-area:1/1] ${label === current ? '' : 'invisible'}`}
          aria-hidden={label === current ? undefined : true}
        >
          {label}
        </span>
      ))}
    </span>
  )
}
