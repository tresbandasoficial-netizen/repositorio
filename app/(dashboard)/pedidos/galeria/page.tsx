import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getPedidos } from '@/lib/queries/pedidos'
import { GaleriaPedidos, type ItemGaleria } from '@/components/pedidos/GaleriaPedidos'
import { AutoSubmitSelect } from '@/components/ui/AutoSubmitSelect'
import { EstadoPedido, ESTADO_LABELS } from '@/types'
import { List, ChevronLeft, ChevronRight } from 'lucide-react'

// Cruza los artículos del pedido con las compras ya asignadas para saber
// cuáles piezas YA se compraron. El cruce va de lo exacto a lo aproximado:
// 0) el índice que quedó grabado al asignar la compra, 1) mismo artículo del
// catálogo, 2) mismo código, 3) misma talla, 4) lo que quede en orden (para
// compras viejas sin código).
//
// La pasada 0 es la que MANDA: cuando alguien asignó la compra a "TR6969-2" eso
// es una decisión explícita y no se debe adivinar por encima. Antes se ignoraba
// el índice y se caía a la pasada de talla, así que en un pedido con dos pares
// de la misma talla el visto bueno se lo llevaba el primero — marcaba comprado
// el artículo equivocado.
// `costeados[i]` = el item i tiene costo manual PROPIO (pedido_items.costo_manual):
// ya está resuelto, no está "sin comprar" y no debe consumir unidades de compra
// en el cruce (se las quitaría a una pieza que sí las necesita).
function marcarComprados(
  items: ItemGaleria[],
  compras: Array<{
    codigo: string | null; talla: string | null; articulo_id: string | null
    cantidad: number; pedido_item_indice: number | null
  }>,
  costeados?: boolean[],
): void {
  const unidades: Array<{
    codigo: string | null; talla: string | null; articulo_id: string | null
    indice: number | null; usada: boolean
  }> = []
  for (const c of compras) {
    // Un índice fuera de rango es de ANTES de separar el pedido (apuntaba a la
    // posición en el pedido original) — se ignora para caer a las pasadas
    // aproximadas, si no la pieza quedaba "sin comprar" para siempre.
    const indiceValido = c.pedido_item_indice != null &&
      c.pedido_item_indice >= 1 && c.pedido_item_indice <= items.length
    for (let i = 0; i < (c.cantidad || 1); i++) {
      unidades.push({
        codigo: c.codigo?.trim().toUpperCase() || null,
        talla: c.talla?.trim().toLowerCase() || null,
        articulo_id: c.articulo_id ?? null,
        indice: indiceValido ? c.pedido_item_indice : null,
        usada: false,
      })
    }
  }
  const restante = items.map((it, idx) => (costeados?.[idx] ? 0 : (it.cantidad || 1)))
  // El índice grabado es 1-based sobre los items en su orden original.
  const pasadas: Array<(u: (typeof unidades)[0], it: ItemGaleria, idx: number) => boolean> = [
    (u, _it, idx) => u.indice != null && u.indice === idx + 1,
    (u, it) => u.indice == null && !!it.articulo_id && u.articulo_id === it.articulo_id,
    (u, it) => u.indice == null && !!it.codigo && u.codigo === it.codigo.trim().toUpperCase(),
    (u, it) => u.indice == null && !!it.talla && u.talla === it.talla.trim().toLowerCase(),
    u => u.indice == null,
  ]
  for (const coincide of pasadas) {
    items.forEach((it, idx) => {
      while (restante[idx] > 0) {
        const u = unidades.find(u => !u.usada && coincide(u, it, idx))
        if (!u) break
        u.usada = true
        restante[idx]--
      }
    })
  }
  items.forEach((it, idx) => { it.comprado = restante[idx] <= 0 })
}

// Factura de VENTA (la del cliente). Va aparte del estado para poder combinarlos.
const FACTURACION = [
  { value: '',   label: 'Facturados y sin facturar' },
  { value: 'no', label: '📝 Sin facturar' },
  { value: 'si', label: '✅ Ya facturados' },
]

const ESTADOS: Array<{ value: string; label: string }> = [
  { value: '',            label: 'Todos los estados' },
  // No es un estado: son los pedidos a los que NUNCA se les registró la compra,
  // en cualquier estado. El estado se avanza a mano, así que hay pedidos en
  // "comprado" o "en USA" sin compra — por estado no se encuentran.
  { value: 'sin_compra',  label: '⚠ Sin comprar (sin compra registrada)' },
  { value: 'sin_factura', label: '🧾 Sin factura registrada (comprado sin valor)' },
  { value: 'pendiente',   label: ESTADO_LABELS.pendiente },
  { value: 'comprado',    label: ESTADO_LABELS.comprado },
  { value: 'usa',         label: ESTADO_LABELS.usa },
  { value: 'bucaramanga', label: ESTADO_LABELS.bucaramanga },
  { value: 'santa_rosa',  label: ESTADO_LABELS.santa_rosa },
  { value: 'entregado',   label: ESTADO_LABELS.entregado },
]

// Galería: los pedidos como tarjetas con la foto del producto en grande.
export default async function GaleriaPedidosPage({
  searchParams,
}: {
  searchParams: Promise<{ estado?: string; q?: string; marca?: string; pagina?: string; desde?: string; hasta?: string; sede?: string; facturado?: string }>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: usuario } = await supabase
    .from('usuarios')
    .select('rol, sede_id, sedes(codigo)')
    .eq('id', user.id)
    .single()
  if (!usuario) redirect('/login')

  const esAdmin = usuario.rol === 'admin'
  const params = await searchParams
  const pagina = Math.max(1, parseInt(params.pagina ?? '1', 10) || 1)

  // "sin_compra" no es un estado: es "no tiene compra registrada", en cualquier
  // estado. Por eso viaja aparte y no como filtro de estado.
  const soloSinCompra = params.estado === 'sin_compra'
  const soloSinFactura = params.estado === 'sin_factura'

  // Filtro explícito de sede (chips TR/SR/CR): cuando viene, manda sobre el
  // alcance por defecto del asesor.
  const sedeFiltro = ['TR', 'SR', 'CR'].includes(params.sede ?? '') ? params.sede : undefined
  const facturadoFiltro = params.facturado === 'si' || params.facturado === 'no' ? params.facturado : undefined

  // Contador de pedidos SIN FACTURA DE COMPRA (solo admin): mismos criterios
  // del filtro "⚠ Falta comprar" para que el número cuadre con lo que sale al
  // hacer clic. head:true = solo el conteo, sin traer filas.
  let sinCompraTotal: number | null = null
  if (esAdmin) {
    const { count } = await supabase
      .from('vista_pedidos_asesor')
      .select('id', { count: 'exact', head: true })
      .not('tipo', 'in', '("venta_inmediata","saldo_anterior")')
      .not('estado', 'in', '(cancelado,entregado)')
      .eq('tiene_compra', false)
    sinCompraTotal = count ?? null
  }

  const resultado = await getPedidos({
    estado: (soloSinCompra || soloSinFactura) ? undefined : (params.estado as EstadoPedido | undefined),
    porPrenda: true,
    sinCompra: soloSinCompra,
    sinFactura: soloSinFactura,
    facturado: facturadoFiltro,
    q:      params.q,
    marca:  params.marca,
    fecha_desde: params.desde,
    fecha_hasta: params.hasta,
    pagina,
    porPagina: 30, // cuadrícula de 6 × 5 imágenes
    // Igual que la lista: el asesor ve su sede por defecto; al buscar, todas.
    // Los asesores de Bucaramanga ven TAMBIÉN Santa Rosa (la mercancía de SR
    // pasa por TR y ellos la despachan).
    ...(sedeFiltro
      ? { sede: sedeFiltro }
      : (!esAdmin && usuario.sedes && !params.q
          ? ((usuario.sedes as any).codigo === 'TR'
              ? { sedes: ['TR', 'SR'] }
              : { sede: (usuario.sedes as any).codigo })
          : {})),
  })
  const { pedidos, total, totalPaginas } = resultado

  // Artículos de los pedidos en pantalla (con su foto) + compras ya asignadas
  // (para pintar en verde las piezas que ya se compraron).
  const itemsPorPedido: Record<string, ItemGaleria[]> = {}
  const facturasCompraPorPedido: Record<string, Array<{ id: string; numero: string | null }>> = {}
  if (pedidos.length > 0) {
    const ids = pedidos.map(p => p.id)
    const [{ data: items }, { data: compras }] = await Promise.all([
      supabase
        .from('pedido_items')
        .select('id, pedido_id, estado, codigo, marca, descripcion, talla, cantidad, precio_venta, sexo, categoria, imagen_url, articulo_id, costo_manual, comprado_marcado_en, articulos(codigo, sexo, categoria)')
        .in('pedido_id', ids)
        .order('id'),
      // compra_items es solo de admin por RLS: con el cliente del asesor llegaba
      // vacío y la cinta "Comprado" (que es para todos) nunca le salía. Se lee
      // con el cliente admin, SOLO de los pedidos que ya ve en pantalla y sin
      // costos; la factura de compra (proveedor) sigue siendo solo del admin.
      createAdminClient()
        .from('compra_items')
        .select(esAdmin
          ? 'pedido_id, codigo, talla, articulo_id, cantidad, pedido_item_indice, compra_id, compras(numero_factura)'
          : 'pedido_id, codigo, talla, articulo_id, cantidad, pedido_item_indice')
        .in('pedido_id', ids),
    ])
    // Solo el HECHO de tener costo manual (boolean) — el monto no viaja al
    // cliente: ItemGaleria lo ven también los asesores.
    const costeadosPorPedido: Record<string, boolean[]> = {}
    const marcadasPrenda = new Set<string>()   // prendas marcadas "comprado" a mano (mig. 219)
    for (const it of (items ?? []) as any[]) {
      const art = Array.isArray(it.articulos) ? it.articulos[0] : it.articulos
      ;(costeadosPorPedido[it.pedido_id] ??= []).push(it.costo_manual != null)
      if (it.comprado_marcado_en) marcadasPrenda.add(it.id)
      ;(itemsPorPedido[it.pedido_id] ??= []).push({
        id: it.id,
        estado: it.estado ?? null,
        codigo: it.codigo ?? art?.codigo ?? null,
        marca: it.marca,
        descripcion: it.descripcion,
        talla: it.talla,
        cantidad: it.cantidad,
        precio_venta: it.precio_venta,
        sexo: it.sexo ?? art?.sexo ?? null,
        categoria: it.categoria ?? art?.categoria ?? null,
        imagen_url: it.imagen_url ?? null,
        articulo_id: it.articulo_id ?? null,
        comprado: false,
      })
    }
    const comprasPorPedido: Record<string, Array<{
      codigo: string | null; talla: string | null; articulo_id: string | null
      cantidad: number; pedido_item_indice: number | null
    }>> = {}
    for (const c of (compras ?? []) as any[]) {
      ;(comprasPorPedido[c.pedido_id] ??= []).push(c)

      // Facturas de compra del pedido, para poder abrirlas desde la galería.
      // Un pedido puede traer artículos de varias compras, así que es una lista
      // y se de-duplica por compra.
      const compra = Array.isArray(c.compras) ? c.compras[0] : c.compras
      if (c.compra_id) {
        const lista = (facturasCompraPorPedido[c.pedido_id] ??= [])
        if (!lista.some(f => f.id === c.compra_id)) {
          lista.push({ id: c.compra_id, numero: compra?.numero_factura ?? null })
        }
      }
    }
    for (const pid of Object.keys(itemsPorPedido)) {
      marcarComprados(itemsPorPedido[pid], comprasPorPedido[pid] ?? [], costeadosPorPedido[pid])
      // Una prenda marcada a mano como comprada deja de salir en rojo, aunque sus hermanas no.
      for (const it of itemsPorPedido[pid]) if (marcadasPrenda.has(it.id)) it.comprado = true
    }
    // Un pedido con COSTO MANUAL ya tiene su costo resuelto: sus prendas no
    // deben salir en rojo "sin comprar" (el admin lo costeó a mano).
    for (const p of pedidos) {
      if ((p as any).con_costo_manual || (p as any).comprado_marcado) {
        for (const it of itemsPorPedido[p.id] ?? []) it.comprado = true
      }
    }
  }

  // Conteo por marca sobre TODOS los pedidos del estado elegido, no sobre la
  // página de 30 que se está mostrando. Va en un RPC para no traer miles de filas.
  const { data: conteoMarcas } = await supabase
    .rpc('conteo_articulos_por_marca', {
      p_estado: (soloSinCompra || soloSinFactura) ? null : (params.estado || null),
      p_solo_sin_compra: soloSinCompra,
    })
  const marcas = (conteoMarcas ?? []) as Array<{ marca: string; articulos: number; pedidos: number }>

  function urlCon(cambios: Record<string, string | undefined>) {
    const p = new URLSearchParams()
    const merged = { estado: params.estado, q: params.q, marca: params.marca, desde: params.desde, hasta: params.hasta, sede: sedeFiltro, facturado: facturadoFiltro, pagina: undefined as string | undefined, ...cambios }
    if (merged.estado) p.set('estado', merged.estado)
    if (merged.q) p.set('q', merged.q)
    if (merged.desde) p.set('desde', merged.desde)
    if (merged.hasta) p.set('hasta', merged.hasta)
    if (merged.marca) p.set('marca', merged.marca)
    if (merged.sede) p.set('sede', merged.sede)
    if (merged.facturado) p.set('facturado', merged.facturado)
    if (merged.pagina && merged.pagina !== '1') p.set('pagina', merged.pagina)
    const qs = p.toString()
    return `/pedidos/galeria${qs ? `?${qs}` : ''}`
  }

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-5 gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold text-gray-900">Galería de pedidos</h1>
            {/* Contador de pedidos sin factura de compra (solo admin): clic
                para ver exactamente esos. */}
            {sinCompraTotal !== null && sinCompraTotal > 0 && (
              <Link
                href="/pedidos/galeria?estado=sin_compra"
                title="Pedidos activos sin compra asignada — clic para verlos"
                className="inline-flex items-center gap-1.5 rounded-full bg-red-100 border border-red-300 text-red-800 text-sm font-bold px-3 py-1 hover:bg-red-200 transition-colors"
              >
                🛒 {sinCompraTotal.toLocaleString('es-CO')} sin compra
              </Link>
            )}
          </div>
          <p className="text-sm text-gray-400 mt-0.5">{total} pedido{total !== 1 ? 's' : ''} · fotos en grande</p>
        </div>
        <Link
          href="/pedidos"
          className="inline-flex items-center gap-2 bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 text-sm font-semibold px-4 py-2.5 rounded-2xl transition-colors"
        >
          <List size={15} />
          Ver como lista
        </Link>
      </div>

      {/* Filtros (GET, sin JS) */}
      <form method="get" className="flex gap-2 mb-5 flex-wrap">
        {/* Filtra apenas se escoge el estado, sin oprimir "Filtrar" */}
        <AutoSubmitSelect
          name="estado"
          defaultValue={params.estado ?? ''}
          className="rounded-xl border border-gray-200 px-3 py-2.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {ESTADOS.map(e => <option key={e.value} value={e.value}>{e.label}</option>)}
        </AutoSubmitSelect>
        {/* Factura de venta: separa lo ya facturado de lo que falta facturar */}
        <AutoSubmitSelect
          name="facturado"
          defaultValue={facturadoFiltro ?? ''}
          className={`rounded-xl border px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${
            facturadoFiltro ? 'border-emerald-300 bg-emerald-50 text-emerald-800 font-medium' : 'border-gray-200 bg-white'
          }`}
        >
          {FACTURACION.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
        </AutoSubmitSelect>
        <input
          type="search"
          name="q"
          defaultValue={params.q ?? ''}
          placeholder="Buscar número, cliente, teléfono o código del artículo…"
          className="flex-1 min-w-48 rounded-xl border border-gray-200 px-3 py-2.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        {/* Rango de fechas (fecha de creación del pedido) */}
        <div className="flex items-center gap-1.5">
          <label className="text-xs text-gray-400 font-medium">Desde</label>
          <input
            type="date"
            name="desde"
            defaultValue={params.desde ?? ''}
            className="rounded-xl border border-gray-200 px-3 py-2.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <label className="text-xs text-gray-400 font-medium">Hasta</label>
          <input
            type="date"
            name="hasta"
            defaultValue={params.hasta ?? ''}
            className="rounded-xl border border-gray-200 px-3 py-2.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        <button
          type="submit"
          className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold rounded-xl transition-colors"
        >
          Filtrar
        </button>
        {/* La marca y la sede viajan en el form para no perderlas al filtrar */}
        {params.marca && <input type="hidden" name="marca" value={params.marca} />}
        {sedeFiltro && <input type="hidden" name="sede" value={sedeFiltro} />}
        {(params.estado || params.q || params.marca || params.desde || params.hasta || sedeFiltro || facturadoFiltro) && (
          <Link
            href="/pedidos/galeria"
            className="px-4 py-2.5 text-sm font-medium text-gray-500 hover:text-gray-700 border border-gray-200 rounded-xl bg-white hover:bg-gray-50 transition-colors"
          >
            Limpiar
          </Link>
        )}
      </form>

      {/* Filtro por sede: TR / SR / CR (para todos — el asesor puede mirar
          cualquier sede explícitamente) */}
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <span className="text-xs font-medium text-gray-400 uppercase tracking-wide mr-1">Sede</span>
        <Link
          href={urlCon({ sede: undefined })}
          className={`rounded-xl border px-3 py-1.5 text-sm transition-colors ${
            !sedeFiltro
              ? 'bg-blue-600 border-blue-600 text-white font-semibold'
              : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
          }`}
        >
          {esAdmin ? 'Todas' : 'Mi vista'}
        </Link>
        {(['TR', 'SR', 'CR'] as const).map(s => (
          <Link
            key={s}
            href={urlCon({ sede: s })}
            className={`rounded-xl border px-3 py-1.5 text-sm font-mono transition-colors ${
              sedeFiltro === s
                ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
            }`}
          >
            {s}
          </Link>
        ))}
      </div>

      {/* Filtro por marca: el número es cuántos ARTÍCULOS hay de esa marca en el
          estado elegido — con "Pendiente" es justo lo que falta por pedir. */}
      {marcas.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 mb-5">
          <span className="text-xs font-medium text-gray-400 uppercase tracking-wide mr-1">Marca</span>
          <Link
            href={urlCon({ marca: undefined })}
            className={`rounded-xl border px-3 py-1.5 text-sm transition-colors ${
              !params.marca
                ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
            }`}
          >
            Todas
          </Link>
          {marcas.map(m => {
            const activa = params.marca?.toLowerCase() === m.marca.toLowerCase()
            return (
              <Link
                key={m.marca}
                href={urlCon({ marca: activa ? undefined : m.marca })}
                title={`${m.articulos} artículos en ${m.pedidos} pedidos`}
                className={`rounded-xl border px-3 py-1.5 text-sm transition-colors ${
                  activa
                    ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                    : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
                }`}
              >
                {m.marca} <span className="tabular-nums opacity-80">({m.articulos})</span>
              </Link>
            )
          })}
        </div>
      )}

      {pedidos.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 px-6 py-16 text-center text-gray-400 text-sm">
          No hay pedidos con estos filtros
        </div>
      ) : (
        <GaleriaPedidos
          pedidos={pedidos}
          itemsPorPedido={itemsPorPedido}
          facturasCompraPorPedido={facturasCompraPorPedido}
          q={params.q}
          marca={params.marca}
          estadoFiltro={params.estado}
          esAdmin={esAdmin}
          puedeSeleccionar={usuario.rol !== 'visor'}
        />
      )}

      {/* Paginación */}
      {totalPaginas > 1 && (
        <div className="flex items-center justify-between pt-5">
          <Link
            href={urlCon({ pagina: String(pagina - 1) })}
            aria-disabled={pagina === 1}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border border-gray-200 rounded-xl bg-white text-gray-700 hover:bg-gray-50 transition-colors ${pagina === 1 ? 'opacity-40 pointer-events-none' : ''}`}
          >
            <ChevronLeft size={15} /> Anterior
          </Link>
          <span className="text-sm text-gray-400 font-medium">{pagina} / {totalPaginas}</span>
          <Link
            href={urlCon({ pagina: String(pagina + 1) })}
            aria-disabled={pagina >= totalPaginas}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border border-gray-200 rounded-xl bg-white text-gray-700 hover:bg-gray-50 transition-colors ${pagina >= totalPaginas ? 'opacity-40 pointer-events-none' : ''}`}
          >
            Siguiente <ChevronRight size={15} />
          </Link>
        </div>
      )}
    </div>
  )
}
