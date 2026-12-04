'use client'

import { FotoConPreview } from '@/components/pedidos/FotoConPreview'
import { useState, useEffect, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { buscarClientesAction, ClienteBusqueda } from '@/app/actions/clientes'
import {
  getPedidosFacturablesAction, crearFacturaUnificadaAction, buscarPedidoFacturableAction, PedidoFacturable,
  getStockPedidosFacturarAction, ItemStockFacturar,
} from '@/app/actions/facturacion'
import { separarPedidoAction } from '@/app/actions/pedidos'
import { formatCOP, formatFecha, formatMiles, hoyBogota } from '@/lib/utils/format'
import { mensajeLineaSinTalla } from '@/lib/utils/talla'
import { MetodoPago, PagoFacturaInput, TipoEntrega, QuienPagaEntrega, TipoMensajeria, MENSAJERIA_LABELS, labelMetodo, METODO_PAGO_LABELS } from '@/types'
import { useMetodosSede } from '@/components/layout/RolContext'
import { Linea, nuevaLinea, LineaProducto } from '@/components/ventas/LineaProducto'

type SedeOpcion = { id: string; codigo: string; nombre: string }

function venceDefault() {
  const hoy = hoyBogota()
  const d = new Date(hoy + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + 30)
  return d.toISOString().slice(0, 10)
}

const inputCls = 'w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

export function NuevaFacturaForm({ sedes, asesorNombre = '' }: { sedes: SedeOpcion[]; asesorNombre?: string }) {
  const router = useRouter()

  const [sedeId, setSedeId] = useState(sedes[0]?.id ?? '')
  const sedeActual = sedes.find(s => s.id === sedeId)
  const sedeCodigo = sedeActual?.codigo ?? ''
  const metodosSede = useMetodosSede(sedeCodigo)

  // Cliente
  const [busqueda, setBusqueda] = useState('')
  const [resultados, setResultados] = useState<ClienteBusqueda[]>([])
  const [cliente, setCliente] = useState<ClienteBusqueda | null>(null)
  const [pedidoRef, setPedidoRef] = useState('')   // número del pedido buscado (para mostrar "Pedido encontrado")

  // Pedidos existentes
  const [pedidos, setPedidos] = useState<PedidoFacturable[]>([])
  const [seleccionados, setSeleccionados] = useState<Set<string>>(new Set())
  const [cargando, setCargando] = useState(false)
  const [separando, setSeparando] = useState<string | null>(null)
  const [avisoSeparado, setAvisoSeparado] = useState('')

  // Productos nuevos del inventario
  const [lineas, setLineas] = useState<Linea[]>([])

  // Pregunta de stock: artículos de los pedidos elegidos que TAMBIÉN tienen
  // existencias en el inventario de la sede (caso típico: llegaron en un envío
  // como producto suelto porque se olvidó marcar de qué pedido eran). El asesor
  // marca cuáles salieron del stock y se descuentan al facturar.
  const [stockPregunta, setStockPregunta] = useState<ItemStockFacturar[]>([])
  const [salieronDelStock, setSalieronDelStock] = useState<Set<string>>(new Set())

  // Búsqueda por número de pedido
  const [numPedido, setNumPedido] = useState('')
  const [buscandoPedido, setBuscandoPedido] = useState(false)

  // Cliente nuevo
  const [mostrarNuevo, setMostrarNuevo] = useState(false)
  const [nNombre, setNNombre] = useState('')
  const [nTelefono, setNTelefono] = useState('')
  const [nCedula, setNCedula] = useState('')

  function usarClienteNuevo() {
    if (!nNombre.trim()) { setError('Escribe el nombre del cliente'); return }
    if (!nTelefono.trim()) { setError('Escribe el teléfono del cliente'); return }
    setError('')
    setCliente({ id: '__nuevo__', nombre: nNombre.trim(), telefono_normalizado: nTelefono.trim(), cedula: nCedula.trim() || null, ultima_direccion: null })
    setPedidos([])
    setSeleccionados(new Set())
    setMostrarNuevo(false)
  }

  // Config factura
  const [vence, setVence] = useState(venceDefault())
  const [abonos, setAbonos] = useState<PagoFacturaInput[]>([])
  const [esCredito, setEsCredito] = useState(false)
  const [envio, setEnvio] = useState('')
  const [descuento, setDescuento] = useState('')
  const [mensajeria, setMensajeria] = useState('')
  const [notas, setNotas] = useState('')

  // Tipo de entrega (domicilio / envío)
  const [tipoEntrega, setTipoEntrega] = useState<TipoEntrega>('tienda')
  const [mensajeriaEntrega, setMensajeriaEntrega] = useState<TipoMensajeria>('servigo')
  const [valorEntrega, setValorEntrega] = useState('')
  const [quienPagaDom, setQuienPagaDom] = useState<'cliente' | 'tb'>('cliente')
  const [quienPagaEnvio, setQuienPagaEnvio] = useState<QuienPagaEntrega>('cliente')
  const [dirEntrega, setDirEntrega] = useState('')
  const [articuloEntrega, setArticuloEntrega] = useState('')

  const [error, setError] = useState('')
  const [pending, start] = useTransition()

  useEffect(() => {
    if (cliente) return
    const t = setTimeout(async () => {
      if (busqueda.trim().length < 2) { setResultados([]); return }
      setResultados(await buscarClientesAction(busqueda))
    }, 250)
    return () => clearTimeout(t)
  }, [busqueda, cliente])

  // Pre-fill dirección from client's last known address when switching to domicilio
  useEffect(() => {
    if (tipoEntrega !== 'domicilio') return
    if (!dirEntrega && cliente?.ultima_direccion) {
      setDirEntrega(cliente.ultima_direccion)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tipoEntrega, cliente])

  async function elegirCliente(c: ClienteBusqueda, preseleccion?: string, numeroPedido?: string) {
    setCliente(c)
    setResultados([])
    setBusqueda(c.nombre)
    setPedidoRef(numeroPedido ?? '')
    setCargando(true)
    const ped = await getPedidosFacturablesAction(c.id)
    setPedidos(ped)
    setSeleccionados(preseleccion ? new Set([preseleccion]) : new Set())
    setCargando(false)
  }

  async function buscarPorPedido() {
    if (!numPedido.trim()) return
    setBuscandoPedido(true)
    setError('')
    const r = await buscarPedidoFacturableAction(numPedido)
    setBuscandoPedido(false)
    if (!r.ok) { setError(r.error); return }
    await elegirCliente(
      { id: r.data.cliente_id, nombre: r.data.cliente_nombre, telefono_normalizado: r.data.cliente_telefono, cedula: null, ultima_direccion: null },
      r.data.pedido_id,
      numPedido.trim().toUpperCase(),
    )
  }

  // Separa un pedido de varios artículos en una parte por artículo
  // (TR6835 → TR6835-1, TR6835-2…) y recarga la lista para elegir cuáles facturar.
  async function separarPedido(pedidoId: string) {
    if (!cliente) return
    setSeparando(pedidoId)
    setError('')
    setAvisoSeparado('')
    try {
      const r = await separarPedidoAction(pedidoId)
      if (!r.ok) { setError(r.error); return }
      const ped = await getPedidosFacturablesAction(cliente.id)
      setPedidos(ped)
      setSeleccionados(prev => { const next = new Set(prev); next.delete(pedidoId); return next })
      setAvisoSeparado(`Pedido separado en: ${r.partes.join(', ')}. Marca las partes que vas a facturar.`)
    } catch {
      setError('No se pudo separar el pedido. Recarga la página (F5) e intenta de nuevo.')
    } finally {
      setSeparando(null)
    }
  }

  function reset() {
    setCliente(null); setPedidos([]); setSeleccionados(new Set()); setLineas([]); setBusqueda('')
    setMostrarNuevo(false); setNNombre(''); setNTelefono(''); setNCedula('')
    setNumPedido(''); setPedidoRef(''); setError('')
    setDirEntrega(''); setArticuloEntrega('')
  }

  // Pedidos visibles = los de la sede seleccionada
  const pedidosSede = pedidos.filter(p => p.sede_id === sedeId)

  function toggle(id: string) {
    const next = new Set(seleccionados)
    if (next.has(id)) next.delete(id); else next.add(id)
    setSeleccionados(next)
  }

  function setLinea(key: number, patch: Partial<Linea>) {
    setLineas(ls => ls.map(l => l.key === key ? { ...l, ...patch } : l))
  }

  const pedidosElegidos = pedidosSede.filter(p => seleccionados.has(p.id))

  // Al cambiar los pedidos elegidos (o la sede), consultar si sus artículos
  // están en el stock de la sede para hacer la pregunta.
  const idsElegidos = pedidosElegidos.map(p => p.id).sort().join(',')
  useEffect(() => {
    let vivo = true
    if (!idsElegidos) { setStockPregunta([]); setSalieronDelStock(new Set()); return }
    getStockPedidosFacturarAction(idsElegidos.split(','), sedeId).then(r => {
      if (!vivo) return
      setStockPregunta(r)
      // Marcados por defecto solo los sugeridos: la unidad llegó como producto
      // suelto, o el pedido no tiene compra propia. Si tiene compra asignada y
      // no llegó suelta, lo que hay en stock es OTRA unidad.
      setSalieronDelStock(new Set(r.filter(it => it.sugerido).map(it => it.pedido_item_id)))
    })
    return () => { vivo = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsElegidos, sedeId])

  function toggleSalioStock(id: string) {
    setSalieronDelStock(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }
  const totalPedidos    = pedidosElegidos.reduce((s, p) => s + p.saldo, 0)
  const lineasValidas   = lineas.filter(l => l.descripcion.trim() && l.precio_venta > 0)

  // Artículo del domicilio/envío: TODOS los artículos de los pedidos elegidos
  // (no solo el número de orden) + los productos nuevos digitados.
  const articuloDefault = [
    ...pedidosElegidos.flatMap(p => p.articulos.length > 0 ? p.articulos : [p.numero_orden]),
    ...lineasValidas.map(l => [l.marca, l.descripcion].filter(Boolean).join(' ')),
  ].join(' / ')

  // Auto-fill artículo when switching to domicilio (only if still empty)
  useEffect(() => {
    if (tipoEntrega !== 'domicilio') return
    if (!articuloEntrega && articuloDefault) {
      setArticuloEntrega(articuloDefault)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tipoEntrega, articuloDefault])
  const totalProductos  = lineasValidas.reduce((s, l) => s + l.precio_venta * l.cantidad, 0)
  const subtotal        = totalPedidos + totalProductos
  const envioNum        = parseInt(envio.replace(/\D/g, '')) || 0
  const descuentoNum    = parseInt(descuento.replace(/\D/g, '')) || 0
  const totalNeto       = Math.max(0, subtotal + envioNum - descuentoNum)
  const hayAlgo         = pedidosElegidos.length > 0 || lineasValidas.length > 0

  const abonoNum        = esCredito ? 0 : abonos.reduce((sum, a) => sum + a.monto, 0)
  const saldoPendiente  = Math.max(0, totalNeto - abonoNum)

  // ── Entrega: cuánto cobra el mensajero ──
  const valorEntregaNum = parseInt(valorEntrega.replace(/\D/g, '')) || 0
  // El recaudo es explícito: la suma de las líneas con método "Recaudo Mensajería".
  const recaudoMensajeria = esCredito ? 0 : abonos
    .filter(a => a.metodo === 'recaudo_mensajeria')
    .reduce((s, a) => s + a.monto, 0)
  // El mensajero cobra el recaudo; si es domicilio y lo paga el cliente, suma el domicilio.
  const cobraMensajero  = recaudoMensajeria
    + (tipoEntrega === 'domicilio' && quienPagaDom === 'cliente' ? valorEntregaNum : 0)

  function agregarAbono() {
    // Sin método por defecto: hay que elegirlo (antes arrancaba en "efectivo" y
    // las transferencias se iban a la caja sin que nadie lo notara).
    setAbonos([...abonos, {monto: 0, metodo: '' as MetodoPago, cuenta_id: null}])
  }

  function eliminarAbono(idx: number) {
    setAbonos(abonos.filter((_, i) => i !== idx))
  }

  function actualizarAbono(idx: number, patch: Partial<PagoFacturaInput>) {
    const nuevos = [...abonos]
    nuevos[idx] = {...nuevos[idx], ...patch}
    setAbonos(nuevos)
  }

  function crear() {
    if (!cliente) { setError('Selecciona un cliente'); return }
    if (!hayAlgo) { setError('Agrega al menos un pedido o un producto'); return }
    if (descuentoNum > subtotal + envioNum) { setError('El descuento no puede superar el subtotal'); return }
    if (abonoNum > totalNeto) { setError('El pago no puede superar el total'); return }
    // El valor del pago es obligatorio salvo que sea a crédito —pero solo si
    // queda algo por cobrar. Si el pedido ya está pago (total 0), se factura igual.
    if (!esCredito && abonoNum <= 0 && totalNeto > 0) {
      setError('Registra cómo pagó el cliente (el valor del pago) o marca "A crédito".'); return
    }
    // Cada abono con plata debe tener su método elegido a conciencia.
    if (!esCredito && abonos.some(a => a.monto > 0 && !a.metodo)) {
      setError('Elige el método de pago de cada abono (¿efectivo, Bancolombia, Nequi…?)'); return
    }
    // Validar que cada recaudo mensajería tenga mensajería asignada
    if (!esCredito && abonos.some(a => a.monto > 0 && a.metodo === 'recaudo_mensajeria' && !a.mensajeria)) {
      setError('Selecciona la mensajería que recauda en cada línea de Recaudo Mensajería'); return
    }
    // Todo producto vendido directo debe estar vinculado al catálogo (código).
    const idxSinCodigo = lineasValidas.findIndex(l => !l.articulo_id)
    if (idxSinCodigo !== -1) {
      setError(`El producto ${idxSinCodigo + 1} no tiene código: búscalo en el catálogo o guárdalo como artículo nuevo antes de facturar.`)
      return
    }
    // Ropa y tenis siempre con talla (si no, el inventario se descuenta mal).
    const sinTalla = mensajeLineaSinTalla(lineasValidas)
    if (sinTalla) { setError(sinTalla); return }
    setError('')

    const notasFinal = mensajeria.trim()
      ? `${notas.trim() ? notas.trim() + ' · ' : ''}Mensajería: ${mensajeria.trim()}`
      : notas

    start(async () => {
      const esNuevo = cliente.id === '__nuevo__'
      const r = await crearFacturaUnificadaAction({
        cliente_id: esNuevo ? null : cliente.id,
        cliente_nuevo: esNuevo ? { nombre: cliente.nombre, telefono: cliente.telefono_normalizado, cedula: cliente.cedula ?? '' } : null,
        sede_id: sedeId,
        pedido_ids: pedidosElegidos.map(p => p.id),
        productos_nuevos: lineasValidas.map(({ articulo_id, marca, descripcion, talla, cantidad, precio_venta, color, sexo, categoria }) => ({
          articulo_id, marca, descripcion, talla, cantidad, precio_venta, color, sexo, categoria,
        })),
        fecha_vencimiento: vence,
        abonos: esCredito ? [] : abonos.filter(a => a.monto > 0),
        es_credito: esCredito,
        envio: envioNum,
        descuento: descuentoNum,
        notas: notasFinal,
        tipo_entrega: tipoEntrega,
        mensajeria_entrega: tipoEntrega === 'domicilio' ? mensajeriaEntrega : null,
        valor_entrega: tipoEntrega === 'tienda' ? 0 : valorEntregaNum,
        quien_paga_entrega: tipoEntrega === 'domicilio' ? quienPagaDom
          : tipoEntrega === 'envio' ? quienPagaEnvio : null,
        direccion_entrega: tipoEntrega === 'domicilio' ? (dirEntrega.trim() || null) : null,
        articulo_entrega: tipoEntrega === 'domicilio' ? (articuloEntrega.trim() || null) : null,
        descontar_stock: [...salieronDelStock].map(id => ({ pedido_item_id: id })),
      })
      if (!r.ok) { setError(r.error); return }
      router.push(`/facturacion/${r.facturaId}`)
    })
  }

  // El pago es obligatorio salvo que sea a crédito, salvo que ya no quede saldo
  // por cobrar (pedido pagado por completo → total 0 → se factura sin pago nuevo).
  const pagoOk = esCredito || abonoNum > 0 || totalNeto <= 0
  const puedeEmitir = !!cliente && hayAlgo && pagoOk && !pending

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Facturar</h1>
          <p className="text-sm text-gray-500">Crea y emite la factura de venta</p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/facturacion"
            className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
            Ver facturas emitidas
          </Link>
          <button type="button" onClick={crear} disabled={!puedeEmitir}
            className="rounded-lg bg-blue-600 text-white px-4 py-2 text-sm font-semibold hover:bg-blue-700 disabled:opacity-50 transition-colors">
            {pending ? 'Emitiendo…' : 'Emitir factura'}
          </button>
        </div>
      </div>

      {/* Buscadores */}
      <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_auto] gap-3 items-end">
        <div>
          <label className="block text-xs font-medium text-gray-500 mb-1">Buscar pedido</label>
          <div className="flex gap-2">
            <input type="text" value={numPedido} onChange={e => setNumPedido(e.target.value.toUpperCase())}
              onKeyDown={e => e.key === 'Enter' && buscarPorPedido()} placeholder="N° de pedido (ej: TR1234)"
              className={inputCls} />
            <button type="button" onClick={buscarPorPedido} disabled={buscandoPedido || !numPedido.trim()}
              className="rounded-lg bg-blue-600 text-white px-3 text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
              {buscandoPedido ? '…' : '🔍'}
            </button>
          </div>
        </div>
        <div className="relative">
          <label className="block text-xs font-medium text-gray-500 mb-1">O buscar cliente</label>
          <input type="text" value={busqueda}
            onChange={e => { setBusqueda(e.target.value); if (cliente) reset() }}
            placeholder="Nombre o teléfono…" className={inputCls} />
          {!cliente && resultados.length > 0 && (
            <div className="absolute z-20 left-0 right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden">
              {resultados.map(c => (
                <button key={c.id} type="button" onClick={() => elegirCliente(c)}
                  className="w-full text-left px-3 py-2 hover:bg-gray-50 text-sm border-b border-gray-50 last:border-0">
                  <span className="font-medium text-gray-900">{c.nombre}</span>
                  <span className="text-gray-400 ml-2">{c.telefono_normalizado}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="button" onClick={() => { setMostrarNuevo(v => !v); setError('') }}
          className="rounded-lg bg-blue-50 text-blue-700 px-4 py-2 text-sm font-semibold hover:bg-blue-100 whitespace-nowrap">
          + Nuevo cliente
        </button>
      </div>

      {/* Panel cliente nuevo */}
      {mostrarNuevo && !cliente && (
        <div className="bg-white rounded-xl border border-blue-200 p-4 space-y-3">
          <p className="text-sm font-semibold text-gray-900">Datos del cliente nuevo</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input type="text" value={nNombre} onChange={e => setNNombre(e.target.value)} placeholder="Nombre" className={inputCls} />
            <input type="text" value={nTelefono} onChange={e => setNTelefono(e.target.value)} placeholder="Teléfono" className={inputCls} />
            <input type="text" value={nCedula} onChange={e => setNCedula(e.target.value)} placeholder="Cédula (opcional)" className={inputCls} />
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={usarClienteNuevo}
              className="rounded-lg bg-blue-600 text-white px-4 py-2 text-sm font-semibold hover:bg-blue-700">Continuar</button>
            <button type="button" onClick={() => setMostrarNuevo(false)}
              className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">Cancelar</button>
          </div>
        </div>
      )}

      {/* Sede (solo admin / multi-sede) */}
      {sedes.length > 1 && (
        <div className="bg-white rounded-xl border border-gray-100 p-4">
          <label className="block text-xs font-medium text-gray-500 mb-1">Sede</label>
          <select value={sedeId} onChange={e => { setSedeId(e.target.value); setSeleccionados(new Set()) }} className={inputCls}>
            {sedes.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
          </select>
        </div>
      )}

      {!cliente ? (
        <div className="bg-white rounded-xl border border-dashed border-gray-200 p-10 text-center">
          <p className="text-sm text-gray-400">Busca un pedido por su número o un cliente para comenzar.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {/* ── Columna izquierda ── */}
          <div className="lg:col-span-2 space-y-5">
            {/* Cliente */}
            <div className="bg-white rounded-xl border border-gray-100 p-5 flex items-center gap-4">
              <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center text-gray-400 flex-none">👤</div>
              <div className="flex-1">
                <p className="text-[11px] font-semibold text-gray-400 uppercase">Cliente</p>
                <p className="font-bold text-gray-900">{cliente.nombre}</p>
                <p className="text-xs text-gray-500">
                  {cliente.telefono_normalizado}{sedeCodigo && ` · ${sedeCodigo}`}
                </p>
              </div>
              {pedidoRef && (
                <div className="border-l border-gray-100 pl-4">
                  <p className="text-[11px] font-semibold text-gray-400 uppercase flex items-center gap-1.5">
                    Pedido <span className="text-green-600 normal-case font-medium bg-green-50 rounded px-1.5 py-0.5">Pedido encontrado</span>
                  </p>
                  <p className="font-bold text-gray-900 font-mono mt-0.5">{pedidoRef}</p>
                </div>
              )}
              <button type="button" onClick={reset} className="text-sm font-medium text-gray-500 hover:text-gray-700 flex-none">Cambiar</button>
            </div>

            {/* Pedidos sin facturar */}
            <div className="bg-white rounded-xl border border-gray-100 p-5">
              <p className="text-sm font-bold text-gray-900 mb-3">Pedidos sin facturar</p>
              {avisoSeparado && (
                <div className="mb-3 rounded-lg bg-purple-50 border border-purple-200 px-3 py-2 text-xs text-purple-800">
                  ✂ {avisoSeparado}
                </div>
              )}
              {cargando ? (
                <p className="text-sm text-gray-400">Cargando…</p>
              ) : pedidosSede.length === 0 ? (
                <p className="text-sm text-gray-400">No tiene pedidos pendientes de facturar en {sedeCodigo}.</p>
              ) : (
                <div className="space-y-2">
                  {pedidosSede.map(p => (
                    <div key={p.id}
                      className={`p-3 rounded-lg border transition-colors ${
                        seleccionados.has(p.id) ? 'border-blue-300 bg-blue-50' : 'border-gray-100 hover:bg-gray-50'
                      }`}>
                      <label className="flex items-center gap-3 cursor-pointer">
                        <input type="checkbox" checked={seleccionados.has(p.id)} onChange={() => toggle(p.id)} className="w-4 h-4 accent-blue-600" />
                        {/* Fotos de lo que trae el pedido, para reconocerlo a simple vista */}
                        {p.imagenes.length > 0 ? (
                          <div className="flex -space-x-2 flex-none">
                            {p.imagenes.slice(0, 3).map((src, i) => (
                              <FotoConPreview key={i} src={src} className="w-14 h-14 rounded-lg object-cover border-2 border-white shadow-sm bg-gray-50" />
                            ))}
                            {p.imagenes.length > 3 && (
                              <span className="w-14 h-14 rounded-lg border-2 border-white bg-gray-100 text-xs font-semibold text-gray-500 flex items-center justify-center">
                                +{p.imagenes.length - 3}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="w-14 h-14 rounded-lg bg-gray-50 border border-dashed border-gray-200 text-[10px] text-gray-300 flex items-center justify-center flex-none text-center leading-tight">Sin foto</span>
                        )}
                        <div className="flex-1 min-w-0">
                          <p className="font-mono text-sm font-medium text-gray-900">
                            {p.numero_orden}
                            {p.articulos.length > 1 && (
                              <span className="ml-2 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-blue-100 text-blue-700">
                                {p.articulos.length} artículos
                              </span>
                            )}
                          </p>
                          {p.articulos.map((a, i) => (
                            <p key={i} className="text-xs text-gray-500 truncate">· {a}</p>
                          ))}
                          <p className="text-xs text-gray-400">{formatFecha(p.fecha_creacion)}</p>
                        </div>
                        <div className="text-right text-xs leading-relaxed">
                          <p className="text-gray-500">Abonado: <span className="font-semibold text-green-600">{formatCOP(p.abonado)}</span></p>
                          <p className="text-gray-900 font-bold text-sm">Falta: {formatCOP(p.saldo)}</p>
                        </div>
                      </label>
                      {/* ¿Solo va a enviar algunos artículos? Separa el pedido en
                          partes (TR6835-1, TR6835-2…) y factura las que envía. */}
                      {p.articulos.length > 1 && (
                        <button
                          type="button"
                          disabled={separando === p.id}
                          onClick={() => separarPedido(p.id)}
                          className="mt-2 ml-7 text-xs font-semibold text-purple-600 hover:text-purple-800 disabled:opacity-50 underline"
                        >
                          {separando === p.id ? 'Separando…' : `✂ Separar en ${p.articulos.length} partes para facturar solo lo que envías`}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Pregunta de stock: ¿la unidad que se lleva el cliente salió
                  del inventario de la tienda? (llegó como producto suelto) */}
              {stockPregunta.length > 0 && (
                <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2">
                  <p className="text-sm font-bold text-amber-800">
                    ⚠ Hay existencias de estos artículos en el inventario de {sedeCodigo}
                  </p>
                  <p className="text-xs text-amber-700">
                    Marca solo las unidades que el cliente se lleva <strong>del inventario de la tienda</strong>
                    (llegaron en un envío como producto suelto). Si la prenda del pedido llegó por su propia
                    compra, déjala sin marcar: lo que hay en stock es otra unidad.
                  </p>
                  <div className="space-y-1.5">
                    {stockPregunta.map(it => (
                      <label key={it.pedido_item_id} className="flex items-center gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={salieronDelStock.has(it.pedido_item_id)}
                          onChange={() => toggleSalioStock(it.pedido_item_id)}
                          className="w-4 h-4 accent-amber-600 shrink-0"
                        />
                        <span className="text-gray-800">
                          {it.etiqueta} <span className="text-gray-400 font-mono text-xs">({it.numero_orden})</span>
                          {' '}— hay <strong>{it.stock}</strong> en stock
                          {it.tiene_compra && !it.sugerido && (
                            <span className="block text-xs text-gray-500">
                              Este pedido ya tiene su propia compra asignada: normalmente NO sale del stock.
                            </span>
                          )}
                        </span>
                      </label>
                    ))}
                  </div>
                  {salieronDelStock.size > 0 && (
                    <p className="text-xs font-semibold text-amber-800">
                      ✓ Al emitir la factura se descuenta{salieronDelStock.size !== 1 ? 'n' : ''}{' '}
                      {salieronDelStock.size} unidad{salieronDelStock.size !== 1 ? 'es' : ''} del inventario.
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Productos */}
            <div className="bg-white rounded-xl border border-gray-100 p-5">
              <div className="flex items-center justify-between mb-3">
                <p className="text-sm font-bold text-gray-900">Productos</p>
                <button type="button" onClick={() => setLineas(ls => [...ls, nuevaLinea()])}
                  className="text-sm font-medium text-blue-600 hover:underline">+ Agregar producto</button>
              </div>
              {lineas.length === 0 ? (
                <p className="text-sm text-gray-400">Agrega productos del inventario que se vendan en el momento.</p>
              ) : (
                <div className="space-y-3">
                  {lineas.map((l, idx) => (
                    <LineaProducto key={l.key} linea={l} sedeId={sedeId} sedeCodigo={sedeCodigo}
                      numero={idx + 1}
                      onChange={patch => setLinea(l.key, patch)}
                      onRemove={() => setLineas(ls => ls.filter(x => x.key !== l.key))} />
                  ))}
                </div>
              )}
            </div>

            {/* Información adicional + Crear artículo */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="bg-white rounded-xl border border-gray-100 p-5 space-y-3">
                <p className="text-sm font-bold text-gray-900">Información adicional</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Sede</label>
                    <input type="text" readOnly value={sedeActual ? `${sedeActual.nombre} (${sedeActual.codigo})` : ''}
                      className={`${inputCls} bg-gray-50 text-gray-600`} />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Fecha factura</label>
                    <input type="text" readOnly value={formatFecha(hoyBogota())}
                      className={`${inputCls} bg-gray-50 text-gray-600`} />
                  </div>
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Mensajería (opcional)</label>
                  <input type="text" value={mensajeria} onChange={e => setMensajeria(e.target.value)}
                    placeholder="Empresa o mensajero" className={inputCls} />
                </div>
              </div>

              <div className="bg-blue-50/50 rounded-xl border border-blue-100 p-5">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-lg bg-blue-100 flex items-center justify-center text-blue-600 flex-none">📦</div>
                  <div>
                    <p className="text-sm font-bold text-gray-900">Crear artículo nuevo</p>
                    <p className="text-xs text-gray-500 mt-0.5">¿No existe? Agrégalo con su código; se guarda solo en el catálogo.</p>
                  </div>
                </div>
                <button type="button" onClick={() => setLineas(ls => [...ls, nuevaLinea()])}
                  className="mt-3 rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50">
                  + Crear artículo
                </button>
              </div>
            </div>

            {/* Banner listo / falta pago */}
            {hayAlgo && (
              pagoOk ? (
                <div className="bg-green-50 border border-green-200 rounded-xl p-4 flex items-center gap-3">
                  <div className="w-7 h-7 rounded-full bg-green-100 flex items-center justify-center text-green-600 flex-none">✓</div>
                  <div>
                    <p className="text-sm font-semibold text-green-800">Todo listo para emitir la factura</p>
                    <p className="text-xs text-green-600">Revisa la información y haz clic en Emitir factura.</p>
                  </div>
                </div>
              ) : (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center gap-3">
                  <div className="w-7 h-7 rounded-full bg-amber-100 flex items-center justify-center text-amber-600 flex-none">!</div>
                  <div>
                    <p className="text-sm font-semibold text-amber-800">Falta registrar el pago</p>
                    <p className="text-xs text-amber-600">Registra cómo pagó el cliente (el valor del pago) o marca "A crédito" para emitir.</p>
                  </div>
                </div>
              )
            )}
          </div>

          {/* ── Columna derecha ── */}
          <div className="space-y-5">
            {/* Resumen */}
            <div className="bg-white rounded-xl border border-gray-100 p-5 space-y-3">
              <p className="text-sm font-bold text-gray-900">Resumen</p>
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-500">Subtotal</span>
                <span className="font-medium text-gray-900">{formatCOP(subtotal)}</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-500">Envío</span>
                <input type="text" inputMode="numeric" value={formatMiles(envio)} onChange={e => setEnvio(e.target.value.replace(/\D/g, ''))}
                  placeholder="0" className="w-28 text-right rounded-lg border border-gray-200 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-500">Descuento</span>
                <input type="text" inputMode="numeric" value={formatMiles(descuento)} onChange={e => setDescuento(e.target.value.replace(/\D/g, ''))}
                  placeholder="0" className="w-28 text-right rounded-lg border border-gray-200 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div className="flex items-center justify-between pt-3 border-t border-gray-100">
                <span className="text-sm font-bold text-gray-900">Total venta</span>
                <span className="text-xl font-bold text-blue-600">{formatCOP(totalNeto)}</span>
              </div>
            </div>

            {/* Abono / Saldo */}
            <div className="bg-blue-50/60 rounded-xl border border-blue-100 p-5 space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-600">Pago recibido</span>
                <span className="font-bold text-blue-600">{formatCOP(abonoNum)}</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-600">Saldo pendiente</span>
                <span className={`font-bold ${saldoPendiente > 0 ? 'text-red-600' : 'text-green-600'}`}>{formatCOP(saldoPendiente)}</span>
              </div>
              {recaudoMensajeria > 0 && (
                <div className="flex items-center justify-between text-xs pt-2 border-t border-blue-100">
                  <span className="text-amber-600">🛵 Lo recauda la mensajería</span>
                  <span className="font-semibold text-amber-600">{formatCOP(recaudoMensajeria)}</span>
                </div>
              )}
            </div>

            {/* Información de pago */}
            <div className="bg-white rounded-xl border border-gray-100 p-5 space-y-4">
              <p className="text-sm font-bold text-gray-900">Información de pago</p>

              <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                <input type="checkbox" checked={esCredito} onChange={e => { setEsCredito(e.target.checked); if (e.target.checked) setAbonos([]) }}
                  className="w-4 h-4 accent-blue-600" />
                A crédito (no recibe dinero ahora)
              </label>

              {!esCredito && (
                <>
                  {/* Múltiples abonos */}
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-gray-700">Método de pago (opcional)</label>
                    {abonos.length === 0 ? (
                      <p className="text-xs text-gray-400 italic">Sin pagos (a crédito)</p>
                    ) : (
                      <div className="space-y-2">
                        {abonos.map((abono, idx) => (
                          <div key={idx} className="space-y-1.5">
                            <div className="flex gap-2 items-end">
                              {/* Monto */}
                              <div className="flex-1">
                                <label className="block text-xs text-gray-500 mb-1">Monto</label>
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  value={formatMiles(abono.monto || '')}
                                  onChange={e => actualizarAbono(idx, {monto: parseInt(e.target.value.replace(/\D/g, ''), 10) || 0})}
                                  placeholder="0"
                                  className="w-full rounded-lg border border-gray-200 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                                />
                              </div>
                              {/* Método */}
                              <div className="flex-1">
                                <label className="block text-xs text-gray-500 mb-1">Método</label>
                                <select
                                  value={abono.metodo}
                                  onChange={e => {
                                    const m = e.target.value as MetodoPago
                                    actualizarAbono(idx, {
                                      metodo: m,
                                      cuenta_id: null,
                                      mensajeria: m === 'recaudo_mensajeria' ? (abono.mensajeria ?? 'servigo') : null,
                                    })
                                  }}
                                  className={`w-full rounded-lg border px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${abono.metodo ? 'border-gray-200' : 'border-amber-300 bg-amber-50/50'}`}
                                >
                                  <option value="">— Elige el método —</option>
                                  {metodosSede.map(m => <option key={m} value={m}>{labelMetodo(m, sedeCodigo)}</option>)}
                                  <option value="recaudo_mensajeria">{METODO_PAGO_LABELS['recaudo_mensajeria']}</option>
                                </select>
                              </div>
                              {/* Eliminar */}
                              <button
                                type="button"
                                onClick={() => eliminarAbono(idx)}
                                className="text-red-500 hover:text-red-700 px-2 py-1.5 text-sm"
                              >
                                ✕
                              </button>
                            </div>
                            {/* Sub-selector de mensajería para recaudo */}
                            {abono.metodo === 'recaudo_mensajeria' && (
                              <div className="flex items-center gap-2 pl-1">
                                <span className="text-xs text-gray-500">🛵 Recauda:</span>
                                <select
                                  value={abono.mensajeria ?? 'servigo'}
                                  onChange={e => actualizarAbono(idx, {mensajeria: e.target.value as TipoMensajeria})}
                                  className="rounded-lg border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                                >
                                  {(Object.keys(MENSAJERIA_LABELS) as TipoMensajeria[]).map(m => (
                                    <option key={m} value={m}>{MENSAJERIA_LABELS[m]}</option>
                                  ))}
                                </select>
                                <span className="text-xs text-gray-400">la cobra al cliente y se la debe a TB</span>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={agregarAbono}
                      className="text-sm text-blue-600 hover:text-blue-700 font-medium mt-2"
                    >
                      + Agregar método de pago
                    </button>
                    {abonoNum > totalNeto && (
                      <p className="text-xs text-red-600 mt-1">
                        La suma ({formatCOP(abonoNum)}) no puede exceder el total ({formatCOP(totalNeto)})
                      </p>
                    )}
                  </div>

                  {/* Botón "Pagó todo" */}
                  {abonoNum < totalNeto && (
                    <button
                      type="button"
                      onClick={() => {
                        if (abonos.length === 0) {
                          // El método queda vacío a propósito: se elige aparte.
                          setAbonos([{monto: totalNeto, metodo: '' as MetodoPago, cuenta_id: null}])
                        } else {
                          const nuevos = [...abonos]
                          nuevos[0] = {...nuevos[0], monto: totalNeto}
                          setAbonos(nuevos)
                        }
                      }}
                      className="w-full rounded-lg bg-gray-100 text-gray-700 px-3 py-1.5 text-xs font-medium hover:bg-gray-200"
                    >
                      Pagó todo ({formatCOP(totalNeto)})
                    </button>
                  )}
                </>
              )}

              <div>
                <label className="block text-xs text-gray-500 mb-1">Fecha de vencimiento</label>
                <input type="date" value={vence} onChange={e => setVence(e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Asesor</label>
                <input type="text" readOnly value={asesorNombre} className={`${inputCls} bg-gray-50 text-gray-600`} />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Notas (opcional)</label>
                <input type="text" value={notas} onChange={e => setNotas(e.target.value)} className={inputCls} />
              </div>

              {esCredito && (
                <p className="text-xs text-amber-600">🕓 A crédito: el cliente queda debiendo el total. No entra dinero ahora; queda en cartera.</p>
              )}
            </div>

            {/* Tipo de entrega */}
            <div className="bg-white rounded-xl border border-gray-100 p-5 space-y-4">
              <p className="text-sm font-bold text-gray-900">Tipo de entrega</p>

              <div className="grid grid-cols-3 gap-1.5 p-1 bg-gray-100 rounded-lg">
                {([
                  ['tienda', 'Tienda'],
                  ['domicilio', 'Domicilio'],
                  ['envio', 'Envío'],
                ] as [TipoEntrega, string][]).map(([val, label]) => (
                  <button key={val} type="button" onClick={() => setTipoEntrega(val)}
                    className={`rounded-md py-2 text-xs font-medium transition-colors ${
                      tipoEntrega === val ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-200'
                    }`}>
                    {label}
                  </button>
                ))}
              </div>

              {/* DOMICILIO */}
              {tipoEntrega === 'domicilio' && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Dirección de entrega</label>
                    <input
                      type="text"
                      value={dirEntrega}
                      onChange={e => setDirEntrega(e.target.value)}
                      placeholder="Dirección del cliente"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Artículo</label>
                    <input
                      type="text"
                      value={articuloEntrega}
                      onChange={e => setArticuloEntrega(e.target.value)}
                      placeholder="Qué se envía (ej: TR1234, Air Max 90)"
                      className={inputCls}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-gray-500 mb-1">Mensajería</label>
                      <select value={mensajeriaEntrega} onChange={e => setMensajeriaEntrega(e.target.value as TipoMensajeria)} className={inputCls}>
                        {(Object.keys(MENSAJERIA_LABELS) as TipoMensajeria[]).map(m => (
                          <option key={m} value={m}>{MENSAJERIA_LABELS[m]}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-500 mb-1">Valor domicilio</label>
                      <input type="text" inputMode="numeric" value={formatMiles(valorEntrega)}
                        onChange={e => setValorEntrega(e.target.value.replace(/\D/g, ''))}
                        placeholder="0" className={inputCls} />
                    </div>
                  </div>
                  <div>
                    <p className="block text-xs text-gray-500 mb-1.5">¿Quién paga el domicilio?</p>
                    <div className="grid grid-cols-2 gap-2">
                      {([['cliente', 'Cliente'], ['tb', 'Tres Bandas']] as ['cliente' | 'tb', string][]).map(([val, label]) => (
                        <button key={val} type="button" onClick={() => setQuienPagaDom(val)}
                          className={`rounded-lg border-2 py-2 text-sm font-medium transition-colors ${
                            quienPagaDom === val ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                          }`}>
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Instrucción al mensajero (en vivo) */}
                  <div className="bg-indigo-50 border border-indigo-100 rounded-lg p-3">
                    <p className="text-[11px] font-semibold text-indigo-400 uppercase mb-1">💬 Instrucción al mensajero</p>
                    {cobraMensajero > 0 ? (
                      <>
                        <p className="text-sm font-bold text-indigo-800">Cobrar al cliente: {formatCOP(cobraMensajero)}</p>
                        {recaudoMensajeria > 0 && valorEntregaNum > 0 && quienPagaDom === 'cliente' ? (
                          <p className="text-xs text-indigo-500 mt-0.5">{formatCOP(recaudoMensajeria)} recaudo + {formatCOP(valorEntregaNum)} domicilio</p>
                        ) : recaudoMensajeria === 0 ? (
                          <p className="text-xs text-indigo-500 mt-0.5">Solo el domicilio</p>
                        ) : null}
                      </>
                    ) : (
                      <p className="text-sm font-bold text-green-700">No cobrar · solo entregar</p>
                    )}
                    {!esCredito && recaudoMensajeria === 0 && (
                      <p className="text-[11px] text-indigo-400 mt-1">Agrega un método de pago "Recaudo Mensajería" si el mensajero cobra el pedido al cliente.</p>
                    )}
                  </div>
                </div>
              )}

              {/* ENVÍO */}
              {tipoEntrega === 'envio' && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Valor envío</label>
                    <input type="text" inputMode="numeric" value={formatMiles(valorEntrega)}
                      onChange={e => setValorEntrega(e.target.value.replace(/\D/g, ''))}
                      placeholder="0" className={inputCls} />
                  </div>
                  <div>
                    <p className="block text-xs text-gray-500 mb-1.5">¿Quién paga el envío?</p>
                    <div className="grid grid-cols-3 gap-2">
                      {([
                        ['cliente', 'Cliente'],
                        ['contra_entrega', 'Contra entrega'],
                        ['tb', 'Tres Bandas'],
                      ] as [QuienPagaEntrega, string][]).map(([val, label]) => (
                        <button key={val} type="button" onClick={() => setQuienPagaEnvio(val)}
                          className={`rounded-lg border-2 px-1 py-2 text-xs font-medium transition-colors ${
                            quienPagaEnvio === val ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                          }`}>
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {quienPagaEnvio === 'contra_entrega' && (
                    <p className="text-xs text-gray-500">El cliente paga el envío al recibir. Solo queda el registro operativo.</p>
                  )}
                </div>
              )}
            </div>

            {error && <p className="text-sm text-red-600">{error}</p>}

            <button type="button" onClick={crear} disabled={!puedeEmitir}
              className="w-full rounded-lg bg-blue-600 text-white py-3 text-sm font-semibold hover:bg-blue-700 disabled:opacity-50 transition-colors">
              {pending ? 'Emitiendo…' : `Emitir factura · ${formatCOP(totalNeto)}`}
            </button>
          </div>
        </div>
      )}

      {error && !cliente && <p className="text-sm text-red-600">{error}</p>}
    </div>
  )
}
