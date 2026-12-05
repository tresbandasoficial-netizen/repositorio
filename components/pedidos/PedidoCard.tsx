'use client'

import { useState, useTransition, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { PedidoRow } from '@/lib/queries/pedidos'
import { EstadoBadge } from './EstadoBadge'
import { SEGMENTO_CONFIG } from '@/components/recompras/BadgeSegmento'
import { FotoConPreview } from './FotoConPreview'
import { AvisarLlegoButton } from './AvisarLlegoButton'
import { AbonarInline } from './AbonarInline'
import { formatCOP, formatFecha, formatHora } from '@/lib/utils/format'
import { formatearTelefono } from '@/lib/utils/phone'
import { ChevronRight, Loader2 } from 'lucide-react'
import { EstadoPedido, ESTADO_LABELS, ESTADO_COLORES } from '@/types'
import { transicionesDisponibles } from '@/lib/domain/estados'
import { cambiarEstadoInlineAction } from '@/app/actions/pedidos'
import { cn } from '@/lib/utils/cn'

// Etiqueta chiquita del segmento RFM del cliente (Campeón, Leal, …) junto al
// nombre, para priorizar a simple vista a quién atender/comprar primero.
function SegmentoMini({ segmento }: { segmento?: PedidoRow['cliente_segmento'] }) {
  if (!segmento) return null
  const c = SEGMENTO_CONFIG[segmento]
  if (!c) return null
  return (
    <span
      title={`${c.label}: ${c.queHacer}`}
      className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap shrink-0 ${c.clases}`}
    >
      <span aria-hidden="true">{c.icono}</span>
      <span className="hidden lg:inline">{c.label}</span>
    </span>
  )
}

// Badge de estado clicable con menú de transiciones (se usa en la lista de
// pedidos y en el visor de la galería).
export function EstadoInline({ pedidoId, estadoActual, sedeCodigo, esAdmin, facturado }: { pedidoId: string; estadoActual: EstadoPedido; sedeCodigo: string; esAdmin: boolean; facturado: boolean }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const [isPending, startTransition] = useTransition()
  const [estadoLocal, setEstadoLocal] = useState<EstadoPedido>(estadoActual)
  const [errorEstado, setErrorEstado] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const esSantaRosa = sedeCodigo === 'SR'
  const disponibles = transicionesDisponibles(estadoLocal, esAdmin ? 'admin' : 'asesor')
    .filter(e => esSantaRosa || e !== 'santa_rosa')
  const esTerminal = disponibles.length === 0

  useEffect(() => {
    if (!open) return
    function onClickOutside(e: MouseEvent) {
      const target = e.target as Node
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    // El menú usa posición fija; si la página se desplaza o cambia de tamaño, ciérralo
    function onReposition() { setOpen(false) }
    document.addEventListener('mousedown', onClickOutside)
    window.addEventListener('scroll', onReposition, true)
    window.addEventListener('resize', onReposition)
    return () => {
      document.removeEventListener('mousedown', onClickOutside)
      window.removeEventListener('scroll', onReposition, true)
      window.removeEventListener('resize', onReposition)
    }
  }, [open])

  function handleBadgeClick(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    if (esTerminal || isPending) return
    if (!open && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      const menuAlto = disponibles.length * 36 + 8
      const espacioAbajo = window.innerHeight - rect.bottom
      const abrirArriba = espacioAbajo < menuAlto + 12 && rect.top > menuAlto + 12
      setCoords({
        top: abrirArriba ? rect.top - menuAlto - 6 : rect.bottom + 6,
        left: rect.left,
      })
    }
    setOpen(o => !o)
  }

  function handleSelect(e: React.MouseEvent, nuevoEstado: EstadoPedido) {
    e.preventDefault()
    e.stopPropagation()
    // Saltar de Pendiente directo a un estado avanzado: se permite, pero con
    // aviso — normalmente el pedido pasa a Comprado al registrarle la compra,
    // y sin compra queda sin costo (se puede asignar después). Si ya está
    // facturado no se avisa: la mercancía ya se entregó/vendió.
    if (!facturado && estadoLocal === 'pendiente' && ['usa', 'bucaramanga', 'santa_rosa', 'entregado'].includes(nuevoEstado)) {
      if (!window.confirm('⚠ Este pedido sigue en PENDIENTE: no tiene compra registrada.\n\n¿Seguro que lo pasas de estado? Recuerda registrarle la compra o el costo después para que las ganancias no queden infladas.')) {
        setOpen(false)
        return
      }
    }
    // Cancelar un pedido entregado o facturado es destructivo: confirmar.
    if (nuevoEstado === 'cancelado' && (estadoLocal === 'entregado' || facturado)) {
      const mensaje = facturado
        ? '¿Anular este pedido? Se anulará también su FACTURA: se revierten los abonos de la factura, se eliminan domicilios/gastos automáticos y deja de contar como venta. Queda registrado en el historial.'
        : '¿Cancelar este pedido que ya fue entregado? Se anularán sus abonos. La acción queda registrada en el historial.'
      if (!window.confirm(mensaje)) {
        setOpen(false)
        return
      }
    }
    setOpen(false)
    startTransition(async () => {
      setErrorEstado(null)
      const result = await cambiarEstadoInlineAction(pedidoId, estadoLocal, nuevoEstado)
      if (result.ok) {
        setEstadoLocal(nuevoEstado)
        router.refresh()
      } else {
        setErrorEstado(result.error ?? 'No se pudo cambiar el estado')
      }
    })
  }

  return (
    <div ref={ref} className="relative" onClick={e => { e.preventDefault(); e.stopPropagation() }}>
      {errorEstado && (
        <div className="absolute z-50 top-full left-0 mt-1 bg-red-50 border border-red-200 rounded-lg px-2 py-1 text-xs text-red-700 whitespace-nowrap shadow">
          {errorEstado}
        </div>
      )}
      <button
        ref={triggerRef}
        onClick={handleBadgeClick}
        disabled={esTerminal || isPending}
        className={cn(
          'flex items-center gap-1.5 transition-all',
          !esTerminal && !isPending && 'hover:opacity-80 cursor-pointer'
        )}
        title={esTerminal ? undefined : 'Clic para cambiar estado'}
      >
        {isPending
          ? <Loader2 size={13} className="animate-spin text-gray-400" />
          : <EstadoBadge estado={estadoLocal} enAlerta={false} />
        }
        {!esTerminal && !isPending && (
          <span className="text-gray-300 text-xs">▾</span>
        )}
      </button>

      {open && coords && createPortal(
        <div
          ref={menuRef}
          style={{ position: 'fixed', top: coords.top, left: coords.left }}
          onClick={e => { e.preventDefault(); e.stopPropagation() }}
          className="z-50 bg-white border border-gray-200 rounded-xl shadow-xl py-1 min-w-[150px]"
        >
          {disponibles.map(estado => (
            <button
              key={estado}
              onClick={(e) => handleSelect(e, estado)}
              className="w-full text-left px-3 py-2 text-xs hover:bg-gray-50 flex items-center gap-2 transition-colors"
            >
              <span className={cn('w-2 h-2 rounded-full shrink-0',
                ESTADO_COLORES[estado].replace('bg-', 'bg-').split(' ')[0]
              )} />
              <span className="text-gray-700">{ESTADO_LABELS[estado]}</span>
            </button>
          ))}
        </div>,
        document.body
      )}
    </div>
  )
}

interface PedidoCardProps {
  pedido: PedidoRow
  esAdmin: boolean
  seleccionado?: boolean
  onToggleSeleccion?: () => void
}

export function PedidoCard({ pedido, esAdmin, seleccionado = false, onToggleSeleccion }: PedidoCardProps) {
  const router = useRouter()
  const saldo = pedido.total - pedido.total_pagado
  const imagen = (pedido as any).primera_imagen as string | null

  function handleCardClick() {
    router.push(`/pedidos/${pedido.id}`)
  }

  const facturado = !!pedido.factura_id
  // Letrero "Comprado": la compra ya está registrada pero el estado sigue en
  // Pendiente — así las asesoras ven qué ya se pidió sin depender de que el
  // estado se avance a mano. En los demás estados el badge de estado ya lo dice.
  const sinFactura = !facturado && !!pedido.sin_factura_registrada
  const letreroComprado = !facturado && !sinFactura && pedido.estado === 'pendiente' && pedido.tiene_compra

  return (
    <div onClick={handleCardClick} className={cn('cursor-pointer transition-colors', facturado ? 'bg-green-50/50 hover:bg-green-50' : 'hover:bg-gray-50/60')}>
      {/* Móvil */}
      <div className="md:hidden px-4 py-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onToggleSeleccion && (
              <input
                type="checkbox"
                checked={seleccionado}
                onChange={onToggleSeleccion}
                onClick={e => e.stopPropagation()}
                title="Seleccionar para etiquetas"
                className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 shrink-0"
              />
            )}
            {imagen && (
              <FotoConPreview src={imagen} className="w-8 h-8 rounded-lg object-cover border border-gray-200 shrink-0" />
            )}
            <span className="font-mono font-bold text-sm text-gray-900">{pedido.numero_orden}</span>
            {pedido.es_zombie && <span className="text-xs text-orange-500" title="Pedido zombie">🧟</span>}
            {facturado && <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full">Facturado</span>}
            {letreroComprado && <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full">🛒 Comprado</span>}
            {sinFactura && <span className="text-[10px] font-semibold text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded-full">🧾 Sin factura registrada</span>}
          </div>
          <EstadoInline pedidoId={pedido.id} estadoActual={pedido.estado} sedeCodigo={pedido.sede_codigo} esAdmin={esAdmin} facturado={facturado} />
        </div>
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <p className="text-sm font-semibold text-gray-900 truncate">{pedido.cliente_nombre}</p>
              <SegmentoMini segmento={pedido.cliente_segmento} />
            </div>
            <p className="text-xs text-gray-400">{formatearTelefono(pedido.cliente_telefono)}</p>
          </div>
          <div className="text-right shrink-0">
            <p className="text-sm font-bold text-gray-900">{formatCOP(pedido.total)}</p>
            {saldo > 0 ? (
              <p className="text-xs text-red-500 font-medium">Saldo: {formatCOP(saldo)}</p>
            ) : (
              <p className="text-xs text-emerald-600 font-medium">Pagado ✓</p>
            )}
            <AvisarLlegoButton
              estado={pedido.estado}
              telefono={pedido.cliente_telefono}
              saldo={saldo}
              className="mt-1.5"
            />
            {pedido.estado !== 'cancelado' && (
              <AbonarInline pedidoId={pedido.id} numeroOrden={pedido.numero_orden} clienteNombre={pedido.cliente_nombre} saldo={saldo} sedeCodigo={pedido.sede_codigo} className="mt-1.5" />
            )}
          </div>
        </div>
      </div>

      {/* Desktop */}
      <div className="hidden md:flex px-6 py-4 items-center gap-4">
        {onToggleSeleccion && (
          <input
            type="checkbox"
            checked={seleccionado}
            onChange={onToggleSeleccion}
            onClick={e => e.stopPropagation()}
            title="Seleccionar para etiquetas"
            className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 shrink-0"
          />
        )}
        <div className="w-24 shrink-0 flex items-center gap-2">
          {imagen && (
            <FotoConPreview src={imagen} className="w-9 h-9 rounded-lg object-cover border border-gray-200 shrink-0" />
          )}
          <div>
            <div className="flex items-center gap-1.5">
              <span className="font-mono font-bold text-sm text-gray-900">{pedido.numero_orden}</span>
              {pedido.es_zombie && (
                <span className="text-xs text-orange-500" title="Pedido zombie: más de 30 días pendiente">🧟</span>
              )}
            </div>
            {facturado && (
              <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full">Facturado</span>
            )}
            {letreroComprado && (
              <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full whitespace-nowrap">🛒 Comprado</span>
            )}
            {sinFactura && (
              <span className="text-[10px] font-semibold text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded-full whitespace-nowrap">🧾 Sin factura registrada</span>
            )}
          </div>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <p className="text-sm font-semibold text-gray-900 truncate">{pedido.cliente_nombre}</p>
            <SegmentoMini segmento={pedido.cliente_segmento} />
          </div>
          <p className="text-xs text-gray-400">{formatearTelefono(pedido.cliente_telefono)}</p>
        </div>
        <div className="w-40 shrink-0">
          <EstadoInline pedidoId={pedido.id} estadoActual={pedido.estado} sedeCodigo={pedido.sede_codigo} esAdmin={esAdmin} facturado={facturado} />
          <AvisarLlegoButton
            estado={pedido.estado}
            telefono={pedido.cliente_telefono}
            saldo={saldo}
            className="mt-1.5"
          />
        </div>
        <div className="w-32 shrink-0 text-right">
          <p className="text-sm font-bold text-gray-900">{formatCOP(pedido.total)}</p>
          {saldo > 0 ? (
            <p className="text-xs text-red-500 font-medium">Saldo: {formatCOP(saldo)}</p>
          ) : (
            <p className="text-xs text-emerald-600 font-medium">Pagado</p>
          )}
          {pedido.estado !== 'cancelado' && (
            <AbonarInline pedidoId={pedido.id} numeroOrden={pedido.numero_orden} clienteNombre={pedido.cliente_nombre} saldo={saldo} sedeCodigo={pedido.sede_codigo} className="mt-1" />
          )}
        </div>
        {esAdmin && (
          <div className="w-32 shrink-0 text-right">
            <p className="text-xs font-medium text-gray-600 truncate">{pedido.asesor_nombre}</p>
            <p className="text-xs text-gray-400">{pedido.sede_codigo}</p>
          </div>
        )}
        <div className="w-24 shrink-0 text-right hidden lg:block">
          <p className="text-xs text-gray-400">{formatFecha(pedido.fecha_creacion)}</p>
          <p className="text-xs text-gray-400">{formatHora(pedido.fecha_creacion)}</p>
        </div>
        <ChevronRight size={14} className="text-gray-300 ml-1 shrink-0" />
      </div>
    </div>
  )
}
