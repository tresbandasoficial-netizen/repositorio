'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getSesion } from '@/lib/auth/acceso'
import { bloqueoCajaCerrada } from '@/lib/auth/caja'
import { cuentaIdPorMetodo } from '@/lib/queries/cuentas'
import { asignarNumeroOrden } from '@/lib/queries/pedidos'
import { ItemVenta } from '@/app/actions/ventas'
import { normalizarTelefono } from '@/lib/utils/phone'
import { hoyBogota } from '@/lib/utils/format'
import { mensajeLineaSinTalla } from '@/lib/utils/talla'
import { MetodoPago, PagoFacturaInput, TipoMensajeria, TipoEntrega, QuienPagaEntrega } from '@/types'

export type PedidoFacturable = {
  id: string
  numero_orden: string
  total: number
  abonado: number
  saldo: number
  fecha_creacion: string
  sede_id: string
  sede_codigo: string
  // Artículos del pedido ("ADIDAS Conjunto Essentials / Talla M"), para
  // mostrarlos al elegir el pedido y armar el artículo del envío.
  articulos: string[]
  // Fotos de las prendas (una por artículo, en el mismo orden; solo las que tienen foto),
  // para reconocer el pedido a simple vista al facturar.
  imagenes: string[]
}

// Pedidos entregados y sin factura de un cliente, dentro de la sede del usuario
// (admin ve todas las sedes). Incluye abonos previos para mostrar la deuda neta.
export async function getPedidosFacturablesAction(clienteId: string): Promise<PedidoFacturable[]> {
  const sesion = await getSesion()
  const supabase = await createClient()

  let q = supabase
    .from('pedidos')
    .select('id, numero_orden, total, fecha_creacion, sede_id, sedes(codigo), pedido_items(id, marca, descripcion, talla, cantidad, imagen_url, articulos(fotos))')
    .eq('cliente_id', clienteId)
    .neq('estado', 'cancelado')
    .is('factura_id', null)
    .order('fecha_creacion')

  if (sesion.rol !== 'admin' && sesion.sede_id) q = q.eq('sede_id', sesion.sede_id)

  const { data } = await q
  const pedidos = ((data ?? []) as any[]).map(p => ({
    id: p.id as string,
    numero_orden: p.numero_orden as string,
    total: p.total as number,
    fecha_creacion: p.fecha_creacion as string,
    sede_id: p.sede_id as string,
    sede_codigo: (Array.isArray(p.sedes) ? p.sedes[0]?.codigo : p.sedes?.codigo) ?? '',
    articulos: ((p.pedido_items ?? []) as any[]).map(it =>
      `${it.marca} ${it.descripcion}${it.talla ? ` / Talla ${it.talla}` : ''}${it.cantidad > 1 ? ` x${it.cantidad}` : ''}`.trim()
    ),
    // La foto del pedido o, si no la tiene, la del catálogo del artículo.
    imagenes: ((p.pedido_items ?? []) as any[])
      .slice().sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map(it => {
        const art = Array.isArray(it.articulos) ? it.articulos[0] : it.articulos
        const foto = it.imagen_url || (Array.isArray(art?.fotos) ? art.fotos[0] : null)
        return (foto as string | null) ?? null
      })
      .filter((f): f is string => !!f),
  }))
  if (pedidos.length === 0) return []

  const ids = pedidos.map(p => p.id)
  const { data: pagos } = await supabase.from('pagos').select('pedido_id, monto').eq('anulado', false).neq('metodo', 'credito').in('pedido_id', ids)
  const abonado = new Map<string, number>()
  for (const pg of (pagos ?? []) as Array<{ pedido_id: string; monto: number }>) {
    abonado.set(pg.pedido_id, (abonado.get(pg.pedido_id) ?? 0) + pg.monto)
  }

  return pedidos.map(p => ({
    id: p.id,
    numero_orden: p.numero_orden,
    total: p.total,
    abonado: abonado.get(p.id) ?? 0,
    saldo: p.total - (abonado.get(p.id) ?? 0),
    fecha_creacion: p.fecha_creacion,
    sede_id: p.sede_id,
    sede_codigo: p.sede_codigo,
    articulos: p.articulos,
    imagenes: p.imagenes,
  }))
}

export type PedidoEncontrado = {
  cliente_id: string
  cliente_nombre: string
  cliente_telefono: string
  pedido_id: string
}

// Busca un pedido por su número de orden para facturarlo directamente.
export async function buscarPedidoFacturableAction(
  numeroOrden: string
): Promise<{ ok: true; data: PedidoEncontrado } | { ok: false; error: string }> {
  const sesion = await getSesion()
  const supabase = await createClient()

  const num = numeroOrden.trim().toUpperCase()
  if (!num) return { ok: false, error: 'Escribe un número de pedido' }

  const { data } = await supabase
    .from('pedidos')
    .select('id, cliente_id, sede_id, estado, factura_id, clientes(nombre, telefono_normalizado)')
    .eq('numero_orden', num)
    .maybeSingle()

  if (!data) return { ok: false, error: `No se encontró el pedido ${num}` }
  if (sesion.rol !== 'admin' && data.sede_id !== sesion.sede_id) {
    return { ok: false, error: `El pedido ${num} es de otra sede` }
  }
  if (data.estado === 'cancelado') {
    return { ok: false, error: `El pedido ${num} está cancelado, no se puede facturar` }
  }
  if (data.factura_id) {
    return { ok: false, error: `El pedido ${num} ya está facturado` }
  }

  const cli: any = Array.isArray(data.clientes) ? data.clientes[0] : data.clientes
  return {
    ok: true,
    data: {
      cliente_id: data.cliente_id,
      cliente_nombre: cli?.nombre ?? '',
      cliente_telefono: cli?.telefono_normalizado ?? '',
      pedido_id: data.id,
    },
  }
}

export type CrearFacturaInput = {
  cliente_id: string
  pedido_ids: string[]
  fecha_vencimiento: string
  notas: string
  abono_inicial: number
  metodo_abono: MetodoPago
  cuenta_id?: string | null
}

export type CrearFacturaResult =
  | { ok: true; facturaId: string }
  | { ok: false; error: string }

// Crea una factura agrupando 1..N pedidos entregados del mismo cliente y sede.
export async function crearFacturaAction(data: CrearFacturaInput): Promise<CrearFacturaResult> {
  const sesion = await getSesion()
  const bloqueo = await bloqueoCajaCerrada(sesion)
  if (bloqueo) return { ok: false, error: bloqueo }
  const supabase = await createClient()

  if (data.pedido_ids.length === 0) return { ok: false, error: 'Selecciona al menos un pedido' }
  if (!data.fecha_vencimiento) return { ok: false, error: 'La fecha de vencimiento es obligatoria' }

  // La sede de la factura = sede de los pedidos. Validamos que todos compartan sede
  // y que el asesor tenga acceso a ella.
  const { data: pedidos, error: errPed } = await supabase
    .from('pedidos')
    .select('id, sede_id, cliente_id, estado, factura_id')
    .in('id', data.pedido_ids)

  if (errPed) return { ok: false, error: errPed.message }
  if (!pedidos || pedidos.length !== data.pedido_ids.length) {
    return { ok: false, error: 'Algún pedido no existe' }
  }

  const sedeIds = new Set(pedidos.map(p => p.sede_id))
  if (sedeIds.size > 1) return { ok: false, error: 'Todos los pedidos deben ser de la misma sede' }
  const sedeId = pedidos[0].sede_id

  if (sesion.rol !== 'admin' && sedeId !== sesion.sede_id) {
    return { ok: false, error: 'No puedes facturar pedidos de otra sede' }
  }
  if (pedidos.some(p => p.cliente_id !== data.cliente_id)) {
    return { ok: false, error: 'Todos los pedidos deben ser del mismo cliente' }
  }
  if (pedidos.some(p => p.estado === 'cancelado')) {
    return { ok: false, error: 'No se puede facturar un pedido cancelado' }
  }
  if (pedidos.some(p => p.factura_id)) {
    return { ok: false, error: 'Algún pedido ya está facturado' }
  }

  let cuentaInicial = data.cuenta_id || null
  const metodoInicial = data.metodo_abono || 'efectivo'
  if (!cuentaInicial) cuentaInicial = await cuentaIdPorMetodo(supabase, metodoInicial, sedeId)
  const abonos = data.abono_inicial > 0
    ? [{ monto: data.abono_inicial, metodo: metodoInicial, cuenta_id: cuentaInicial }]
    : null

  const { data: facturaId, error } = await supabase.rpc('crear_factura', {
    p_cliente_id:        data.cliente_id,
    p_sede_id:           sedeId,
    p_asesor_id:         sesion.id,
    p_fecha_vencimiento: data.fecha_vencimiento,
    p_pedido_ids:        data.pedido_ids,
    p_notas:             data.notas.trim() || null,
    p_abonos:            abonos,
  })

  if (error) return { ok: false, error: error.message }

  revalidatePath('/facturacion')
  return { ok: true as const, facturaId }
}

// ─── Factura unificada: pedidos existentes + productos nuevos del inventario ───

export type CrearFacturaUnificadaInput = {
  cliente_id: string | null
  cliente_nuevo?: { nombre: string; telefono: string; cedula: string } | null
  sede_id: string
  pedido_ids: string[]
  productos_nuevos: ItemVenta[]
  fecha_vencimiento: string
  abonos: PagoFacturaInput[]
  es_credito: boolean
  envio: number
  descuento: number
  notas: string
  // Entrega integrada (domicilio / envío)
  tipo_entrega: TipoEntrega
  mensajeria_entrega: TipoMensajeria | null
  valor_entrega: number
  quien_paga_entrega: QuienPagaEntrega | null
  direccion_entrega: string | null
  articulo_entrega: string | null
  // Artículos de los pedidos que el asesor confirmó que salieron del STOCK de
  // la sede (típico: llegaron en un envío como producto suelto porque se olvidó
  // marcar de qué pedido eran). Se descuentan del inventario al facturar.
  descontar_stock?: Array<{ pedido_item_id: string }>
}

// ── Stock en la sede de los artículos de los pedidos a facturar ──────────────
// Si un artículo de un pedido TAMBIÉN tiene existencias en el inventario de la
// sede, al facturar se pregunta si esa unidad salió del stock. Devuelve solo
// los items con stock > 0.
// `sugerido` decide si la casilla arranca marcada: NO si la prenda ya tiene
// compra asignada al pedido y no llegó a esta sede como producto suelto — esa
// unidad nunca entró al stock, y descontarla dejaba el inventario corto y el
// costo duplicado (TR7810, TR7130, TR7208…).
export type ItemStockFacturar = {
  pedido_item_id: string
  pedido_id: string
  numero_orden: string
  etiqueta: string
  cantidad: number
  stock: number
  sugerido: boolean
  tiene_compra: boolean
}

export async function getStockPedidosFacturarAction(
  pedidoIds: string[],
  sedeId: string,
): Promise<ItemStockFacturar[]> {
  if (pedidoIds.length === 0 || !sedeId) return []
  await getSesion()
  const supabase = await createClient()

  const { data: items } = await supabase
    .from('pedido_items')
    .select('id, pedido_id, articulo_id, codigo, marca, descripcion, talla, cantidad, pedidos(numero_orden)')
    .in('pedido_id', pedidoIds.slice(0, 50))

  const conFicha = ((items ?? []) as any[]).filter(i => i.articulo_id)
  if (conFicha.length === 0) return []

  const { data: stockRows } = await supabase
    .from('vista_stock_por_sede')
    .select('articulo_id, talla, stock')
    .eq('sede_id', sedeId)
    .in('articulo_id', [...new Set(conFicha.map(i => i.articulo_id as string))])

  const norm = (t: string | null | undefined) => (t ?? '').trim().toUpperCase()
  const stockDe = new Map<string, number>()
  for (const s of (stockRows ?? []) as Array<{ articulo_id: string; talla: string | null; stock: number }>) {
    stockDe.set(`${s.articulo_id}|${norm(s.talla)}`, s.stock ?? 0)
  }

  // Compras asignadas y envíos sueltos: con el cliente admin porque compra_items
  // no es visible para asesores. Solo se leen columnas sin costos.
  const admin = createAdminClient()
  const articuloIds = [...new Set(conFicha.map(i => i.articulo_id as string))]
  const hace60 = new Date(Date.now() - 60 * 86400_000).toISOString()
  const [{ data: compras }, { data: sueltos }] = await Promise.all([
    admin.from('compra_items')
      .select('pedido_id, articulo_id, codigo, talla')
      .in('pedido_id', pedidoIds.slice(0, 50)),
    admin.from('movimientos_inventario')
      .select('articulo_id, talla')
      .eq('sede_id', sedeId)
      .eq('tipo', 'entrada')
      .like('notas', 'Envío #%')
      .in('articulo_id', articuloIds)
      .gte('creado_en', hace60),
  ])
  const llegoSuelto = new Set(
    ((sueltos ?? []) as Array<{ articulo_id: string; talla: string | null }>)
      .map(m => `${m.articulo_id}|${norm(m.talla)}`)
  )
  const comprasDe = (compras ?? []) as Array<{ pedido_id: string; articulo_id: string | null; codigo: string | null; talla: string | null }>

  return conFicha
    .map(i => {
      const ped = Array.isArray(i.pedidos) ? i.pedidos[0] : i.pedidos
      const clave = `${i.articulo_id}|${norm(i.talla)}`
      const tieneCompra = comprasDe.some(c =>
        c.pedido_id === i.pedido_id &&
        norm(c.talla) === norm(i.talla) &&
        (c.articulo_id === i.articulo_id || (!!i.codigo && norm(c.codigo) === norm(i.codigo)))
      )
      return {
        pedido_item_id: i.id as string,
        pedido_id:      i.pedido_id as string,
        numero_orden:   ped?.numero_orden ?? '',
        etiqueta:       `${i.marca ?? ''} ${i.descripcion}${i.talla ? ` · T ${i.talla}` : ''} ×${i.cantidad}`.trim(),
        cantidad:       i.cantidad as number,
        stock:          stockDe.get(clave) ?? 0,
        sugerido:       !tieneCompra || llegoSuelto.has(clave),
        tiene_compra:   tieneCompra,
      }
    })
    .filter(r => r.stock > 0)
}

export async function crearFacturaUnificadaAction(
  data: CrearFacturaUnificadaInput
): Promise<CrearFacturaResult> {
  const sesion = await getSesion()
  const bloqueo = await bloqueoCajaCerrada(sesion)
  if (bloqueo) return { ok: false, error: bloqueo }
  const supabase = await createClient()

  if (data.pedido_ids.length === 0 && data.productos_nuevos.length === 0) {
    return { ok: false, error: 'Agrega al menos un pedido o un producto' }
  }
  if (!data.fecha_vencimiento) return { ok: false, error: 'La fecha de vencimiento es obligatoria' }

  // Todo producto vendido directo debe venir vinculado al catálogo (código).
  const productoSinCodigo = data.productos_nuevos.find(it => !it.articulo_id)
  if (productoSinCodigo) {
    return { ok: false, error: `El producto "${productoSinCodigo.descripcion || 'sin nombre'}" no tiene código de producto. Selecciónalo del catálogo antes de facturar.` }
  }

  // Ropa y tenis siempre con talla. La categoría del formulario se completa con
  // la del catálogo para que no se pueda saltar la regla.
  {
    const ids = data.productos_nuevos.filter(it => !it.categoria && it.articulo_id).map(it => it.articulo_id as string)
    const { data: arts } = ids.length
      ? await supabase.from('articulos').select('id, categoria').in('id', ids)
      : { data: [] as Array<{ id: string; categoria: string | null }> }
    const catPorId = new Map((arts ?? []).map(a => [a.id, a.categoria]))
    const sinTalla = mensajeLineaSinTalla(
      data.productos_nuevos.map(it => ({ ...it, categoria: it.categoria || catPorId.get(it.articulo_id ?? '') || '' })),
    )
    if (sinTalla) return { ok: false, error: sinTalla }
  }

  // Regla: si NO es a crédito, el valor del pago es obligatorio. No se permite
  // emitir con pago en $0 sin marcar explícitamente "A crédito" (evita facturas
  // que entran como crédito implícito y descuadran el flujo de caja).
  // EXCEPCIÓN: si el pedido ya está pagado por completo (no queda saldo por
  // cobrar), se factura sin pago nuevo — el dinero ya entró antes.
  const totalAbonos = data.abonos.reduce((s, a) => s + (a.monto || 0), 0)
  if (!data.es_credito && totalAbonos <= 0) {
    // Saldo real por cobrar = (total de pedidos − abonos previos) + productos + envío − descuento.
    // Se calcula igual que el RPC crear_factura para que la validación coincida con el total resultante.
    let saldoPedidos = 0
    if (data.pedido_ids.length > 0) {
      const [{ data: peds }, { data: pagosPrev }] = await Promise.all([
        supabase.from('pedidos').select('total').in('id', data.pedido_ids),
        supabase.from('pagos').select('monto').in('pedido_id', data.pedido_ids).eq('anulado', false).neq('metodo', 'credito'),
      ])
      const bruto = (peds ?? []).reduce((s, p) => s + (p.total ?? 0), 0)
      const prepagado = (pagosPrev ?? []).reduce((s, pg) => s + (pg.monto ?? 0), 0)
      saldoPedidos = Math.max(0, bruto - prepagado)
    }
    const totalProductosNuevos = data.productos_nuevos.reduce((s, it) => s + it.precio_venta * it.cantidad, 0)
    const totalACobrar = Math.max(0, saldoPedidos + totalProductosNuevos + (data.envio || 0) - (data.descuento || 0))

    if (totalACobrar > 0) {
      return { ok: false, error: 'Registra cómo pagó el cliente (el valor del pago) o marca "A crédito".' }
    }
  }

  const sedeId = sesion.rol === 'admin' ? data.sede_id : sesion.sede_id
  if (!sedeId) return { ok: false, error: 'Selecciona una sede' }
  if (sesion.rol !== 'admin' && data.sede_id && data.sede_id !== sesion.sede_id) {
    return { ok: false, error: 'No puedes facturar en otra sede' }
  }

  // Rutear cada abono a la cuenta de su método (efectivo → caja de la sede; demás
  // → su cuenta global) para que el saldo se actualice solo en el flujo de caja.
  const abonos = await Promise.all(data.abonos.map(async a =>
    a.cuenta_id ? a : { ...a, cuenta_id: await cuentaIdPorMetodo(supabase, a.metodo, sedeId) }
  ))

  // Resolver cliente: existente o crear uno nuevo.
  let clienteId = data.cliente_id
  if (!clienteId && data.cliente_nuevo) {
    if (!data.cliente_nuevo.nombre.trim()) return { ok: false, error: 'El nombre del cliente es obligatorio' }
    const tel = normalizarTelefono(data.cliente_nuevo.telefono)
    if (!tel) return { ok: false, error: 'Teléfono del cliente inválido' }

    const { data: existente } = await supabase
      .from('clientes').select('id').eq('telefono_normalizado', tel).maybeSingle()
    if (existente) {
      clienteId = existente.id
    } else {
      const { data: nuevo, error: errCli } = await supabase
        .from('clientes')
        .insert({ telefono_normalizado: tel, nombre: data.cliente_nuevo.nombre.trim(), cedula: data.cliente_nuevo.cedula.trim() || null })
        .select('id').single()
      if (errCli || !nuevo) return { ok: false, error: `Error creando cliente: ${errCli?.message}` }
      clienteId = nuevo.id
    }
  }
  if (!clienteId) return { ok: false, error: 'Selecciona o crea un cliente' }

  const pedidoIds = [...data.pedido_ids]

  // 1. Si hay productos nuevos Y hay pedidos previos, se crea una venta (entregada) que entra a la factura.
  // Si solo hay productos nuevos (sin pedidos previos), NO crear número de pedido, solo factura.
  if (data.productos_nuevos.length > 0 && data.pedido_ids.length > 0) {
    for (const it of data.productos_nuevos) {
      if (it.cantidad <= 0) return { ok: false, error: 'Cantidad inválida en un producto' }
      if (it.precio_venta < 0) return { ok: false, error: 'Precio inválido en un producto' }
    }
    const { data: sede } = await supabase.from('sedes').select('codigo').eq('id', sedeId).single()
    if (!sede) return { ok: false, error: 'Sede no encontrada' }

    // Los productos agregados al facturar son una venta inmediata, NO un pedido.
    // Se marcan con prefijo 'VL-'. Toman su número del consecutivo oficial
    // (cada número se usa una sola vez entre pedidos y ventas).
    const numeroBase = await asignarNumeroOrden(sede.codigo)
    if (!numeroBase) return { ok: false, error: 'No se pudo asignar el número de la venta. Intenta de nuevo.' }
    const numeroOrden = 'VL-' + numeroBase
    const totalNuevos = data.productos_nuevos.reduce((s, it) => s + it.precio_venta * it.cantidad, 0)

    const { data: ventaPedidoId, error: errVenta } = await supabase.rpc('registrar_venta_inmediata', {
      p_numero_orden: numeroOrden,
      p_sede_id:      sedeId,
      p_asesor_id:    sesion.id,
      p_cliente_id:   clienteId,
      p_total:        totalNuevos,
      p_items:        data.productos_nuevos.map(it => ({
        articulo_id: it.articulo_id,
        marca: it.marca.trim(),
        descripcion: it.descripcion.trim(),
        talla: it.talla.trim(),
        cantidad: it.cantidad,
        precio_venta: it.precio_venta,
        color: it.color,
        sexo: it.sexo,
        categoria: it.categoria,
      })),
      p_abono:       0,   // el pago se registra a nivel de factura
      p_cuenta_id:   null,
      p_notas:       'Productos agregados al facturar',
      p_metodo:      'efectivo',
    })
    if (errVenta) return { ok: false, error: `Error creando la venta: ${errVenta.message}` }
    pedidoIds.push(ventaPedidoId)
  } else if (data.productos_nuevos.length > 0 && data.pedido_ids.length === 0) {
    // Solo venta del local (sin pedidos previos): guardar productos en la factura sin número de pedido
    for (const it of data.productos_nuevos) {
      if (it.cantidad <= 0) return { ok: false, error: 'Cantidad inválida en un producto' }
      if (it.precio_venta < 0) return { ok: false, error: 'Precio inválido en un producto' }
    }
    // Los productos se guardarán directamente en la factura via un insert después
  }

  // 2. Crear la factura
  let facturaId: string
  let error: any

  if (pedidoIds.length === 0) {
    // Venta del local sin pedidos previos
    const { data: fId, error: err } = await supabase.rpc('crear_factura_venta_local', {
      p_cliente_id:        clienteId,
      p_sede_id:           sedeId,
      p_asesor_id:         sesion.id,
      p_fecha_vencimiento: data.fecha_vencimiento,
      p_productos:         data.productos_nuevos.map(it => ({
        articulo_id: it.articulo_id,
        marca: it.marca.trim(),
        descripcion: it.descripcion.trim(),
        talla: it.talla.trim(),
        cantidad: it.cantidad,
        precio_venta: it.precio_venta,
        color: it.color,
        sexo: it.sexo,
        categoria: it.categoria,
      })),
      p_abonos:            abonos.length > 0 ? abonos : null,
      p_envio:             data.envio || 0,
      p_descuento:         data.descuento || 0,
      p_notas:             data.notas.trim() || null,
      p_tipo_entrega:       data.tipo_entrega || 'tienda',
      p_mensajeria_entrega: data.mensajeria_entrega,
      p_valor_entrega:      data.valor_entrega || 0,
      p_quien_paga_entrega: data.quien_paga_entrega,
      p_direccion_entrega:  data.direccion_entrega,
      p_articulo_entrega:   data.articulo_entrega,
    })
    facturaId = fId
    error = err
  } else {
    // Factura con pedidos previos (y posiblemente productos nuevos)
    const { data: fId, error: err } = await supabase.rpc('crear_factura', {
      p_cliente_id:        clienteId,
      p_sede_id:           sedeId,
      p_asesor_id:         sesion.id,
      p_fecha_vencimiento: data.fecha_vencimiento,
      p_pedido_ids:        pedidoIds,
      p_notas:             data.notas.trim() || null,
      p_abonos:            abonos.length > 0 ? abonos : null,
      p_envio:             data.envio || 0,
      p_descuento:         data.descuento || 0,
      p_tipo_entrega:       data.tipo_entrega || 'tienda',
      p_mensajeria_entrega: data.mensajeria_entrega,
      p_valor_entrega:      data.valor_entrega || 0,
      p_quien_paga_entrega: data.quien_paga_entrega,
      p_direccion_entrega:  data.direccion_entrega,
      p_articulo_entrega:   data.articulo_entrega,
    })
    facturaId = fId
    error = err
  }

  if (error) return { ok: false, error: error.message }

  // Descontar del inventario los artículos que el asesor confirmó que salieron
  // del stock de la sede. Secundario: si falla, la factura ya quedó emitida.
  if (data.descontar_stock && data.descontar_stock.length > 0) {
    try {
      const admin = createAdminClient()
      const ids = data.descontar_stock.map(d => d.pedido_item_id).slice(0, 100)
      const { data: itemsDesc } = await admin
        .from('pedido_items')
        .select('id, pedido_id, articulo_id, talla, cantidad, pedidos(numero_orden)')
        .in('id', ids)
      for (const it of (itemsDesc ?? []) as any[]) {
        // Solo artículos con ficha y de los pedidos de ESTA factura.
        if (!it.articulo_id || !pedidoIds.includes(it.pedido_id)) continue
        const ped = Array.isArray(it.pedidos) ? it.pedidos[0] : it.pedidos
        await admin.from('movimientos_inventario').insert({
          articulo_id: it.articulo_id,
          talla:       it.talla || null,
          sede_id:     sedeId,
          delta:       -(it.cantidad || 1),
          tipo:        'salida',
          pedido_id:   it.pedido_id,
          usuario_id:  sesion.id,
          notas:       `Salió del stock al facturar el pedido ${ped?.numero_orden ?? ''}`.trim(),
        })
      }
      revalidatePath('/inventario')
    } catch (e) {
      console.error('Error descontando stock al facturar:', e)
    }
  }

  // El recaudo de mensajería (líneas con metodo='recaudo_mensajeria') lo crea el
  // RPC crear_factura / crear_factura_venta_local de forma atómica.
  if (data.abonos.some(a => a.monto > 0 && a.metodo === 'recaudo_mensajeria')) {
    revalidatePath('/mensajerias')
  }

  revalidatePath('/facturacion')
  return { ok: true as const, facturaId }
}

export type RegistrarPagoFacturaInput = {
  factura_id: string
  monto: number
  metodo: MetodoPago
  fecha: string
  notas: string
  cuenta_id: string | null
  mensajeria?: TipoMensajeria | null
}

export type SimpleResult = { ok: true } | { ok: false; error: string }

export async function registrarPagoFacturaAction(data: RegistrarPagoFacturaInput): Promise<SimpleResult> {
  const sesion = await getSesion()
  const bloqueo = await bloqueoCajaCerrada(sesion)
  if (bloqueo) return { ok: false, error: bloqueo }
  const supabase = await createClient()

  if (data.monto <= 0) return { ok: false, error: 'El monto debe ser mayor a cero' }

  // Verificar acceso a la factura por sede.
  const { data: factura } = await supabase
    .from('facturas')
    .select('sede_id, estado')
    .eq('id', data.factura_id)
    .single()
  if (!factura) return { ok: false, error: 'Factura no encontrada' }
  if (sesion.rol !== 'admin' && factura.sede_id !== sesion.sede_id) {
    return { ok: false, error: 'Sin acceso a esta factura' }
  }

  // Rutear el pago a la cuenta de su método (efectivo → caja de la sede de la
  // factura; demás → su cuenta global) para que el saldo se actualice solo.
  let cuentaId = data.cuenta_id || null
  if (!cuentaId) cuentaId = await cuentaIdPorMetodo(supabase, data.metodo, factura.sede_id)

  const { error } = await supabase.rpc('registrar_pago_factura', {
    p_factura_id: data.factura_id,
    p_monto:      data.monto,
    p_metodo:     data.metodo,
    p_fecha:      data.fecha,
    p_asesor_id:  sesion.id,
    p_cuenta_id:  cuentaId,
    p_notas:      data.notas.trim() || null,
  })

  if (error) return { ok: false, error: error.message }

  // Recaudo Mensajería: la mensajería cobró este abono al cliente y se lo debe
  // a TB. Crea la deuda (concepto='recaudo') para que aparezca en el cuadre.
  if (data.metodo === 'recaudo_mensajeria' && data.mensajeria) {
    await supabase.from('pagos_mensajeria').insert({
      mensajeria:     data.mensajeria,
      tipo:           'deuda',
      monto:          data.monto,
      fecha:          data.fecha,
      factura_id:     data.factura_id,
      concepto:       'recaudo',
      estado:         'pendiente',
      responsable_id: sesion.id,
      notas:          `Recaudo mensajería · Factura`,
    })
    revalidatePath('/mensajerias')
  }

  // Si el cliente pagó por otra vía mientras el domicilio iba en camino, el
  // mensajero ya no debe recoger (o debe recoger menos). Con recaudo_mensajeria
  // NO se sincroniza: ese pago ES la plata que el mensajero recogió.
  if (data.metodo !== 'recaudo_mensajeria') {
    await sincronizarDomicilioFactura(data.factura_id)
  }

  revalidatePath(`/facturacion/${data.factura_id}`)
  redirect(`/facturacion/${data.factura_id}`)
}

// Busca una factura por número para vincularla a un domicilio.
export async function buscarFacturaPorNumeroAction(numero: string): Promise<{
  id: string
  saldo: number
  cliente_nombre: string
  numero_factura: string
} | null> {
  const num = numero.trim().toUpperCase()
  if (!num) return null
  const supabase = await createClient()
  const { data } = await supabase
    .from('vista_facturas')
    .select('id, saldo, cliente_nombre, numero_factura')
    .ilike('numero_factura', num)
    .maybeSingle()
  if (!data || (data as any).saldo <= 0) return null
  return data as { id: string; saldo: number; cliente_nombre: string; numero_factura: string }
}

// Anular factura: libera los pedidos vinculados. Solo admin.
export async function anularFacturaAction(facturaId: string): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede anular facturas' }
  const supabase = await createClient()

  const { error } = await supabase.rpc('anular_factura', { p_factura_id: facturaId, p_usuario_id: sesion.id })
  if (error) return { ok: false, error: error.message }

  revalidatePath('/facturacion')
  return { ok: true }
}

// Cambiar el asesor de una factura (solo admin): corrige facturas registradas
// bajo el asesor equivocado. También actualiza la VENTA LOCAL de la factura
// (pedido VL, tipo venta_inmediata) para que el ranking y las metas del mes
// le cuenten la venta al asesor correcto. Los pedidos por ENCARGO enlazados no
// se tocan: esa venta es de quien tomó el pedido.
export async function cambiarAsesorFacturaAction(
  facturaId: string,
  nuevoAsesorId: string
): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede cambiar el asesor' }
  if (!nuevoAsesorId) return { ok: false, error: 'Selecciona el asesor' }
  const supabase = await createClient()

  const { data: factura } = await supabase
    .from('facturas')
    .select('id, asesor_id, numero_factura')
    .eq('id', facturaId)
    .maybeSingle()
  if (!factura) return { ok: false, error: 'Factura no encontrada' }
  if (factura.asesor_id === nuevoAsesorId) return { ok: true }

  const { error } = await supabase
    .from('facturas')
    .update({ asesor_id: nuevoAsesorId, actualizado_en: new Date().toISOString() })
    .eq('id', facturaId)
  if (error) return { ok: false, error: error.message }

  await supabase
    .from('pedidos')
    .update({ asesor_id: nuevoAsesorId })
    .eq('factura_id', facturaId)
    .eq('tipo', 'venta_inmediata')

  await supabase.from('historial_cambios').insert({
    tabla:          'facturas',
    registro_id:    facturaId,
    campo:          'asesor_id',
    valor_anterior: factura.asesor_id,
    valor_nuevo:    nuevoAsesorId,
    usuario_id:     sesion.id,
  })

  revalidatePath(`/facturacion/${facturaId}`)
  revalidatePath('/facturacion')
  revalidatePath('/dashboard')
  return { ok: true }
}

// ── Edición de facturas (solo admin) ─────────────────────────────────────────

export type EditarFacturaDatosInput = {
  cliente_id: string
  fecha_vencimiento: string
  notas: string
  envio: number
  descuento: number
}

// Edita los datos de la factura (cliente, vencimiento, notas, envío, descuento).
// El RPC recalcula total y estado. Solo admin.
export async function editarFacturaDatosAction(
  facturaId: string,
  data: EditarFacturaDatosInput,
): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede editar facturas' }
  if (!data.cliente_id) return { ok: false, error: 'Selecciona el cliente' }
  if (!data.fecha_vencimiento) return { ok: false, error: 'La fecha de vencimiento es obligatoria' }

  const supabase = await createClient()
  const { error } = await supabase.rpc('editar_factura_datos', {
    p_factura_id:        facturaId,
    p_cliente_id:        data.cliente_id,
    p_fecha_vencimiento: data.fecha_vencimiento,
    p_notas:             data.notas.trim() || null,
    p_envio:             data.envio || 0,
    p_descuento:         data.descuento || 0,
  })
  if (error) return { ok: false, error: error.message }

  revalidatePath('/facturacion')
  revalidatePath(`/facturacion/${facturaId}`)
  revalidatePath('/flujo-caja')
  return { ok: true }
}

export type EditarAbonoInput = {
  monto: number
  metodo: MetodoPago
  fecha: string
  // Obligatoria cuando el método es 'recaudo_mensajeria': qué mensajería cobró.
  mensajeria?: TipoMensajeria | null
}

// Deja la deuda de recaudo con la mensajería acorde al método del abono:
//  - pasa A recaudo_mensajeria: se crea (o se ajusta) la deuda pendiente;
//  - sale DE recaudo_mensajeria: se borra la deuda pendiente (la plata nunca la
//    recogió la mensajería). Lo ya liquidado no se toca (se bloquea antes).
async function sincronizarRecaudoMensajeria(opts: {
  facturaId: string
  metodoAnterior: string | null
  metodoNuevo: string
  monto: number
  fecha: string
  mensajeria: TipoMensajeria | null | undefined
  responsableId: string
}) {
  const admin = createAdminClient()
  const base = () => admin.from('pagos_mensajeria')
    .select('id').eq('factura_id', opts.facturaId).eq('tipo', 'deuda')
    .eq('concepto', 'recaudo').eq('estado', 'pendiente')

  if (opts.metodoNuevo === 'recaudo_mensajeria' && opts.mensajeria) {
    const { data: pendientes } = await base()
    if (opts.metodoAnterior === 'recaudo_mensajeria' && pendientes && pendientes.length > 0) {
      await admin.from('pagos_mensajeria')
        .update({ monto: opts.monto, mensajeria: opts.mensajeria, fecha: opts.fecha })
        .eq('id', pendientes[0].id)
    } else {
      await admin.from('pagos_mensajeria').insert({
        mensajeria:     opts.mensajeria,
        tipo:           'deuda',
        monto:          opts.monto,
        fecha:          opts.fecha,
        factura_id:     opts.facturaId,
        concepto:       'recaudo',
        estado:         'pendiente',
        responsable_id: opts.responsableId,
        notas:          'Recaudo mensajería · Factura (editado)',
      })
    }
  } else if (opts.metodoAnterior === 'recaudo_mensajeria' && opts.metodoNuevo !== 'recaudo_mensajeria') {
    await admin.from('pagos_mensajeria').delete()
      .eq('factura_id', opts.facturaId).eq('tipo', 'deuda')
      .eq('concepto', 'recaudo').eq('estado', 'pendiente')
  }
  revalidatePath('/mensajerias')
}

// Edita un abono de la factura: método (re-enruta la cuenta), monto y fecha.
// El RPC recalcula el estado de la factura. Solo admin.
// Sincroniza el domicilio PENDIENTE de una factura después de corregir sus
// pagos (caso Erika Valbuena, 14-ago-2026: se corrigió el método de pago a
// transferencia pero el domicilio siguió diciendo "cobra efectivo" y el cuadre
// con la mensajería quedó con un recaudo que nunca existió).
//   - Si la factura queda SIN saldo: el mensajero ya no recoge nada → el
//     domicilio pasa a transferencia (tb_cobra, valor 0), la deuda de recaudo
//     pendiente se borra, y si TB debe el flete se registra esa deuda.
//   - Si queda saldo y el mensajero SÍ estaba recogiendo: se ajusta el valor a
//     recoger (domicilio + deuda de recaudo) al saldo real.
// Solo toca domicilios pendientes y deudas pendientes; lo liquidado no se toca.
async function sincronizarDomicilioFactura(facturaId: string) {
  const admin = createAdminClient()

  const [{ data: fac }, { data: pagosF }, { data: doms }] = await Promise.all([
    admin.from('facturas').select('total').eq('id', facturaId).maybeSingle(),
    admin.from('pagos_factura').select('monto').eq('factura_id', facturaId)
      .eq('anulado', false).neq('metodo', 'credito'),
    admin.from('domicilios')
      .select('id, valor_pedido, valor_domicilio, mensajeria, cliente_nombre, direccion, responsable:asesor_id')
      .eq('factura_id', facturaId).eq('estado', 'pendiente'),
  ])
  if (!fac || !doms || doms.length === 0) return

  const saldo = (fac.total ?? 0) - (pagosF ?? []).reduce((s, p: any) => s + (p.monto || 0), 0)

  for (const dom of doms as any[]) {
    if (saldo <= 0 && dom.valor_pedido > 0) {
      // Factura pagada: nada que recoger.
      await admin.from('domicilios')
        .update({
          metodo_pago:          'transferencia',
          tipo_cobro:           'tb_cobra',
          valor_pedido:         0,
          cobrar_al_cliente:    true,
          pendiente_mensajeria: dom.valor_domicilio > 0,
        })
        .eq('id', dom.id)

      await admin.from('pagos_mensajeria').delete()
        .eq('factura_id', facturaId).eq('tipo', 'deuda')
        .eq('concepto', 'recaudo').eq('estado', 'pendiente')

      // Si el flete existe y ya nadie lo cobra en la puerta, TB se lo debe a la
      // mensajería (misma regla de tb_cobra al crear).
      if (dom.valor_domicilio > 0) {
        const { data: yaExiste } = await admin.from('pagos_mensajeria').select('id')
          .eq('domicilio_id', dom.id).eq('tipo', 'deuda')
          .eq('concepto', 'domicilio_tb').eq('estado', 'pendiente').limit(1)
        if (!yaExiste || yaExiste.length === 0) {
          await admin.from('pagos_mensajeria').insert({
            mensajeria:     dom.mensajeria,
            tipo:           'deuda',
            concepto:       'domicilio_tb',
            estado:         'pendiente',
            monto:          dom.valor_domicilio,
            fecha:          hoyBogota(),
            domicilio_id:   dom.id,
            factura_id:     facturaId,
            responsable_id: dom.responsable,
            notas:          `Domicilio ${dom.cliente_nombre} — ${dom.direccion} (factura pagada por transferencia)`,
          })
        }
      }
    } else if (saldo > 0 && dom.valor_pedido > 0 && dom.valor_pedido !== saldo) {
      // El mensajero sigue recogiendo, pero el saldo real cambió.
      await admin.from('domicilios').update({ valor_pedido: saldo }).eq('id', dom.id)
      await admin.from('pagos_mensajeria').update({ monto: saldo })
        .eq('factura_id', facturaId).eq('tipo', 'deuda')
        .eq('concepto', 'recaudo').eq('estado', 'pendiente')
    }
  }

  revalidatePath('/domicilios')
  revalidatePath('/mensajerias')
}

export async function editarAbonoFacturaAction(
  abonoId: string,
  data: EditarAbonoInput,
): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede editar abonos' }
  if (data.monto <= 0) return { ok: false, error: 'El monto debe ser mayor a cero' }

  if (data.metodo === 'recaudo_mensajeria' && !data.mensajeria) {
    return { ok: false, error: 'Elige la mensajería que recauda (Exneider o Servigo)' }
  }

  const supabase = await createClient()

  // Sede de la factura para enrutar el efectivo a la caja correcta.
  const { data: abono } = await supabase
    .from('pagos_factura')
    .select('factura_id, metodo, facturas(sede_id)')
    .eq('id', abonoId)
    .maybeSingle()
  const sedeId = (abono as any)?.facturas?.sede_id ?? null
  const metodoAnterior: string | null = (abono as any)?.metodo ?? null

  // Si el recaudo ya lo liquidó la mensajería, el método no se puede cambiar
  // (se rompería el cuadre ya hecho con el mensajero).
  if (metodoAnterior === 'recaudo_mensajeria' && data.metodo !== 'recaudo_mensajeria' && (abono as any)?.factura_id) {
    const { data: liquidados } = await createAdminClient().from('pagos_mensajeria').select('id')
      .eq('factura_id', (abono as any).factura_id).eq('tipo', 'deuda')
      .eq('concepto', 'recaudo').eq('estado', 'liquidado').limit(1)
    if (liquidados && liquidados.length > 0) {
      return { ok: false, error: 'La mensajería ya cuadró este recaudo; no se puede cambiar el método de pago.' }
    }
  }

  const cuentaId = await cuentaIdPorMetodo(supabase, data.metodo, sedeId)

  const { error } = await supabase.rpc('editar_abono_factura', {
    p_abono_id:  abonoId,
    p_monto:     data.monto,
    p_metodo:    data.metodo,
    p_cuenta_id: cuentaId,
    p_fecha:     data.fecha,
  })
  if (error) return { ok: false, error: error.message }

  // El pago cambió: la deuda de recaudo con la mensajería, el domicilio pendiente
  // y el recaudo deben reflejar el nuevo método y el saldo real.
  if ((abono as any)?.factura_id) {
    await sincronizarRecaudoMensajeria({
      facturaId: (abono as any).factura_id,
      metodoAnterior,
      metodoNuevo: data.metodo,
      monto: data.monto,
      fecha: data.fecha,
      mensajeria: data.mensajeria,
      responsableId: sesion.id,
    })
    // Con recaudo_mensajeria NO se sincroniza el domicilio: ese pago ES lo que
    // el mensajero recoge.
    if (data.metodo !== 'recaudo_mensajeria') await sincronizarDomicilioFactura((abono as any).factura_id)
  }

  revalidatePath('/facturacion')
  revalidatePath('/flujo-caja')
  return { ok: true }
}

// Agrega un abono más a la factura desde el editor (solo admin). Sirve para
// repartir un pago en varios métodos: p. ej. la factura se registró toda en
// efectivo pero el cliente transfirió una parte a Davivienda y otra a Bancolombia.
// A diferencia de registrarPagoFacturaAction no redirige: el editor se refresca.
export async function agregarAbonoFacturaAction(data: {
  factura_id: string
  monto: number
  metodo: MetodoPago
  fecha: string
  notas: string
  mensajeria?: TipoMensajeria | null
}): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede agregar abonos desde la edición' }
  if (!(data.monto > 0)) return { ok: false, error: 'El monto debe ser mayor a cero' }
  if (data.metodo === 'credito') {
    return { ok: false, error: 'Elige un método de pago real (efectivo, banco, Nequi…)' }
  }
  if (data.metodo === 'recaudo_mensajeria' && !data.mensajeria) {
    return { ok: false, error: 'Elige la mensajería que recauda (Exneider o Servigo)' }
  }

  const supabase = await createClient()
  const { data: factura } = await supabase
    .from('facturas').select('sede_id, estado').eq('id', data.factura_id).single()
  if (!factura) return { ok: false, error: 'Factura no encontrada' }
  if (factura.estado === 'anulada') return { ok: false, error: 'La factura está anulada' }

  const cuentaId = await cuentaIdPorMetodo(supabase, data.metodo, factura.sede_id)

  const { error } = await supabase.rpc('registrar_pago_factura', {
    p_factura_id: data.factura_id,
    p_monto:      data.monto,
    p_metodo:     data.metodo,
    p_fecha:      data.fecha,
    p_asesor_id:  sesion.id,
    p_cuenta_id:  cuentaId,
    p_notas:      data.notas.trim() || null,
  })
  if (error) return { ok: false, error: error.message }

  if (data.metodo === 'recaudo_mensajeria') {
    // La mensajería cobró este abono al cliente y se lo debe a TB (cuadre de mensajerías).
    await sincronizarRecaudoMensajeria({
      facturaId: data.factura_id, metodoAnterior: null, metodoNuevo: data.metodo,
      monto: data.monto, fecha: data.fecha, mensajeria: data.mensajeria, responsableId: sesion.id,
    })
  } else {
    await sincronizarDomicilioFactura(data.factura_id)
  }

  revalidatePath('/facturacion')
  revalidatePath(`/facturacion/${data.factura_id}`)
  revalidatePath('/flujo-caja')
  return { ok: true }
}

// Anula un abono de la factura y recalcula su estado. Solo admin.
export async function eliminarAbonoFacturaAction(abonoId: string): Promise<SimpleResult> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede eliminar abonos' }

  const supabase = await createClient()
  const { data: abono } = await supabase
    .from('pagos_factura').select('factura_id').eq('id', abonoId).maybeSingle()

  const { error } = await supabase.rpc('eliminar_abono_factura', { p_abono_id: abonoId })
  if (error) return { ok: false, error: error.message }

  // El saldo cambió: si el mensajero estaba recogiendo, ajustar el valor.
  if ((abono as any)?.factura_id) await sincronizarDomicilioFactura((abono as any).factura_id)

  revalidatePath('/facturacion')
  revalidatePath('/flujo-caja')
  return { ok: true }
}
