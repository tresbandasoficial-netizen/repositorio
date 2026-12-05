'use client'

import { useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { MetodoPago, labelMetodo } from '@/types'
import { useMetodosSede, useRol } from '@/components/layout/RolContext'
import { registrarPagoAction } from '@/app/actions/pedidos'
import { formatCOP, formatMiles, hoyBogota } from '@/lib/utils/format'

// Botón "Abonar": registra un abono (pago) de un pedido aquí mismo, sin abrir la pantalla
// del pedido. Usa la misma acción que "Registrar pago" (valida el saldo y rutea a la cuenta del
// método), solo que sin redirigir. Sale en la lista de pedidos y en el visor de la galería.
export function AbonarInline({
  pedidoId,
  numeroOrden,
  clienteNombre,
  saldo,
  sedeCodigo,
  className = '',
  ancho = false,
}: {
  pedidoId: string
  numeroOrden: string
  clienteNombre: string
  saldo: number
  sedeCodigo?: string
  className?: string
  ancho?: boolean
}) {
  const router = useRouter()
  const rol = useRol()
  const metodos = useMetodosSede(sedeCodigo).map(v => ({ value: v as MetodoPago, label: labelMetodo(v, sedeCodigo) }))

  const [abierto, setAbierto] = useState(false)
  const [monto, setMonto] = useState('')
  // Sin método por defecto: se debe elegir (igual que en "Registrar pago").
  const [metodo, setMetodo] = useState<MetodoPago | ''>('')
  const [fecha, setFecha] = useState(hoyBogota())
  const [notas, setNotas] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [hecho, setHecho] = useState(false)
  const [pendiente, empezar] = useTransition()

  if (rol === 'visor' || saldo <= 0) return null

  function abrir(e: React.MouseEvent) {
    e.stopPropagation()
    e.preventDefault()
    setMonto(String(saldo))
    setMetodo('')
    setFecha(hoyBogota())
    setNotas('')
    setError(null)
    setAbierto(true)
  }

  function cerrar() {
    setAbierto(false)
  }

  function guardar(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const valor = parseInt(monto.replace(/\D/g, ''), 10)
    if (isNaN(valor) || valor <= 0) { setError('Escribe un monto mayor a cero'); return }
    if (valor > saldo) { setError(`El abono no puede pasar del saldo (${formatCOP(saldo)})`); return }
    if (!metodo) { setError('Elige el método de pago (¿efectivo, Bancolombia, Nequi…?)'); return }
    empezar(async () => {
      const r = await registrarPagoAction(pedidoId, { monto: valor, metodo, fecha, notas, cuenta_id: null }, true)
      if (!r.ok) { setError(r.error); return }
      setAbierto(false)
      setHecho(true)
      setTimeout(() => setHecho(false), 4000)
      router.refresh()
    })
  }

  return (
    <>
      <button
        type="button"
        onClick={abrir}
        className={
          (ancho
            ? 'w-full flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold rounded-xl py-2.5 transition-colors '
            : 'inline-flex items-center rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-2.5 py-1 transition-colors ') + className
        }
      >
        {hecho ? '✓ Abono registrado' : '+ Abonar'}
      </button>

      {abierto && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/50 p-3"
          onClick={e => { e.stopPropagation(); cerrar() }}
        >
          <form
            onSubmit={guardar}
            onClick={e => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl space-y-4"
          >
            <div>
              <h3 className="text-base font-bold text-gray-900">Registrar abono</h3>
              <p className="text-xs text-gray-500">{numeroOrden} · {clienteNombre} · Saldo {formatCOP(saldo)}</p>
            </div>

            <label className="block text-xs font-medium text-gray-700">
              Monto del abono
              <input
                inputMode="numeric"
                value={monto ? formatMiles(monto) : ''}
                onChange={e => setMonto(e.target.value.replace(/\D/g, ''))}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm"
                autoFocus
              />
            </label>

            <label className="block text-xs font-medium text-gray-700">
              Método de pago
              <select
                value={metodo}
                onChange={e => setMetodo(e.target.value as MetodoPago | '')}
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm"
              >
                <option value="">Elige el método…</option>
                {metodos.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-gray-700">
                Fecha
                <input
                  type="date"
                  value={fecha}
                  onChange={e => setFecha(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm"
                />
              </label>
              <label className="block text-xs font-medium text-gray-700">
                Notas <span className="font-normal text-gray-400">(opcional)</span>
                <input
                  value={notas}
                  onChange={e => setNotas(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm"
                  placeholder="Referencia"
                />
              </label>
            </div>

            {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">{error}</p>}

            <div className="flex gap-2">
              <button
                type="submit"
                disabled={pendiente}
                className="flex-1 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 py-2.5 text-sm font-bold text-white transition-colors"
              >
                {pendiente ? 'Registrando…' : 'Registrar abono'}
              </button>
              <button
                type="button"
                onClick={cerrar}
                className="rounded-xl border border-gray-300 bg-white px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                Cancelar
              </button>
            </div>
          </form>
        </div>,
        document.body
      )}
    </>
  )
}
