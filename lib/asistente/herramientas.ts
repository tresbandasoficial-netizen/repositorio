import type Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@/lib/supabase/server'
import { getSesion, puedeAccederSede } from '@/lib/auth/acceso'
import { prendasDePedido } from '@/lib/pedidos/prendas'
import { EstadoPedido, MetodoPago, METODO_PAGO_LABELS, METODOS_PAGO, metodosDeSede, metodosParaRol } from '@/types'
import { crearFacturaUnificadaAction, getStockPedidosFacturarAction } from '@/app/actions/facturacion'
import { cambiarEstadoInlineAction, cambiarEstadoPrendaAction, registrarPagoAction } from '@/app/actions/pedidos'
import { crearDomicilioAction } from '@/app/actions/domicilios'
import { hoyBogota } from '@/lib/utils/format'
import { clientesConDeudaOculta } from '@/lib/auth/deuda-oculta'

// Herramientas que usan el chat del Asistente y la conexión con ChatGPT
// (app/api/mcp). Todas corren con la sesión del usuario: mismos permisos y
// mismas reglas que las pantallas.

// ─── Funciones de acceso a datos ──────────────────────────────────────────────

async function buscarPedidoBase(numeroOrden: string) {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('vista_pedidos_asesor')
    .select('id, numero_orden, estado, total, total_pagado, sede_id, sede_codigo, cliente_id, cliente_nombre')
    .eq('numero_orden', numeroOrden.toUpperCase().trim())
    .maybeSingle()
  if (error) throw new Error(`No se pudo leer el pedido: ${error.message}`)
  return data
}

async function buscarPedidoDetalle(numeroOrden: string) {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('pedidos')
    .select(`
      id, numero_orden, estado, total, tipo, tipo_entrega, direccion_entrega, notas,
      fecha_creacion, factura_id, cliente_id,
      sedes(codigo, nombre),
      clientes(nombre, telefono_normalizado),
      usuarios!pedidos_asesor_id_fkey(nombre),
      pedido_items(id, estado, marca, descripcion, talla, cantidad, precio_venta),
      pagos(monto, metodo, fecha, anulado)
    `)
    .eq('numero_orden', numeroOrden.toUpperCase().trim())
    .maybeSingle()

  if (error) throw new Error(`No se pudo leer el pedido: ${error.message}`)
  if (!data) return null
  // Lo pagado sale de la vista: sin anulados y con los pagos de la factura.
  const totalPagado = (await buscarPedidoBase(numeroOrden))?.total_pagado ?? 0
  const pagosVigentes = ((data.pagos as any[]) ?? []).filter((p: any) => !p.anulado)
  const saldo = data.total - totalPagado
  const sede = Array.isArray(data.sedes) ? data.sedes[0] : data.sedes as any
  const cliente = Array.isArray(data.clientes) ? data.clientes[0] : data.clientes as any
  const asesor = Array.isArray(data.usuarios) ? data.usuarios[0] : data.usuarios as any
  // Clienta cuya deuda este usuario no debe ver: sin saldo ni pagos.
  const sesion = await getSesion()
  const oculta = clientesConDeudaOculta(sesion.id).includes((data as any).cliente_id)

  return {
    id: data.id,
    numero_orden: data.numero_orden,
    estado: data.estado,
    total: data.total,
    total_pagado: oculta ? null : totalPagado,
    saldo: oculta ? null : saldo,
    tipo_entrega: data.tipo_entrega,
    direccion_entrega: data.direccion_entrega ?? null,
    notas: data.notas ?? null,
    facturado: !!data.factura_id,
    sede: sede?.codigo ?? '',
    cliente_nombre: cliente?.nombre ?? '',
    cliente_telefono: cliente?.telefono_normalizado ?? '',
    asesor: asesor?.nombre ?? '',
    // Numeradas como las etiquetas (-1, -2…): por id.
    prendas: [...((data.pedido_items as any[]) ?? [])]
      .sort((a: any, b: any) => a.id.localeCompare(b.id))
      .map((i: any, n: number) => `${n + 1}) [${i.estado}] ${i.marca ?? ''} ${i.descripcion}${i.talla ? ' T' + i.talla : ''} x${i.cantidad} = $${(i.precio_venta * i.cantidad).toLocaleString('es-CO')}`)
      .join(' | '),
    pagos: oculta ? '' : pagosVigentes
      .map((p: any) => `$${p.monto.toLocaleString('es-CO')} (${p.metodo}) ${p.fecha}`)
      .join(' | '),
  }
}

// ─── Ejecutores de herramientas ───────────────────────────────────────────────

async function ejecutarBuscarPedido(numeroOrden: string): Promise<string> {
  const d = await buscarPedidoDetalle(numeroOrden)
  if (!d) return `Pedido "${numeroOrden}" no encontrado.`
  return JSON.stringify(d)
}

// Estados y pagos pasan por las MISMAS acciones de las pantallas: así valen las
// mismas reglas (sede, factura antes de entregar, prenda por prenda, caja
// cerrada, cuenta según el método).
async function ejecutarCambiarEstado(numeroOrden: string, nuevoEstado: string, prendas?: number[]): Promise<string> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return 'No tienes permisos para cambiar estados.'
  if (!ESTADOS_CHAT.includes(nuevoEstado as EstadoPedido)) return `Desde el chat no se puede pasar un pedido a "${nuevoEstado}".`
  const pedido = await buscarPedidoBase(numeroOrden)
  if (!pedido) return `Pedido ${numeroOrden} no encontrado.`

  const supabase = await createClient()
  const lista = await prendasDePedido(supabase, pedido.id)
  if (lista.length > 1 && nuevoEstado !== 'entregado') {
    if (!prendas?.length) {
      return `${numeroOrden} tiene ${lista.length} prendas y cada una lleva su estado. Pregunta cuáles cambiar (por número, o todas).`
    }
    const salida: string[] = []
    for (const n of [...new Set(prendas)]) {
      const prenda = lista[n - 1]
      if (!prenda) { salida.push(`La prenda ${n} no existe.`); continue }
      const r = await cambiarEstadoPrendaAction(pedido.id, prenda.id, nuevoEstado as EstadoPedido)
      salida.push(r.ok ? `${r.ref} pasó a "${nuevoEstado}".` : `${numeroOrden}-${n}: ERROR, ${r.error}`)
    }
    return salida.join(' ')
  }

  const r = await cambiarEstadoInlineAction(pedido.id, pedido.estado as EstadoPedido, nuevoEstado as EstadoPedido)
  return r.ok ? `Pedido ${numeroOrden} actualizado a "${nuevoEstado}".` : `ERROR: ${r.error}`
}

async function ejecutarRegistrarPago(numeroOrden: string, monto: number, metodo: string, notas: string): Promise<string> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return 'No tienes permisos para registrar pagos.'
  const pedido = await buscarPedidoBase(numeroOrden)
  if (!pedido) return `Pedido ${numeroOrden} no encontrado.`
  if (pedido.estado === 'cancelado') return 'No se pueden registrar pagos en pedidos cancelados.'
  const errMetodo = metodoInvalido(metodo, pedido.sede_codigo, sesion.rol)
  if (errMetodo) return errMetodo
  const saldo = pedido.total - pedido.total_pagado
  if (monto > saldo) {
    // Clienta cuya deuda este usuario no debe ver: no se dice cuánto falta.
    return clientesConDeudaOculta(sesion.id).includes(pedido.cliente_id)
      ? 'El monto supera lo que falta por pagar de este pedido.'
      : `El monto supera el saldo ($${saldo.toLocaleString('es-CO')}).`
  }
  const r = await registrarPagoAction(pedido.id, {
    monto: Math.round(monto), metodo: metodo as MetodoPago, fecha: hoyBogota(), notas, cuenta_id: null,
  }, true)
  if (!r.ok) return `ERROR: ${r.error}`
  return `Pago de $${monto.toLocaleString('es-CO')} registrado en ${numeroOrden} (${METODO_PAGO_LABELS[metodo as MetodoPago]}).`
}

// Método real (no crédito) y de los que ese rol puede elegir en la sede del pedido.
function metodoInvalido(metodo: string, sedeCodigo: string, rol: string): string | null {
  const permitidos: MetodoPago[] = metodosParaRol(metodosDeSede(sedeCodigo), rol).filter(m => m !== 'credito')
  if (permitidos.includes(metodo as MetodoPago)) return null
  return `Método de pago no válido para esa sede. Pregunta cuál fue: ${permitidos.map(m => METODO_PAGO_LABELS[m]).join(', ')}.`
}

async function ejecutarAgregarNota(numeroOrden: string, nota: string): Promise<string> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return 'No tienes permisos para editar notas.'
  const pedido = await buscarPedidoBase(numeroOrden)
  if (!pedido) return `Pedido ${numeroOrden} no encontrado.`
  if (!puedeAccederSede(sesion, pedido.sede_id)) return 'Sin acceso.'
  const supabase = await createClient()
  // Se suma a la nota que ya tenga el pedido: nunca la borra.
  const { data: actual, error: errNota } = await supabase.from('pedidos').select('notas').eq('id', pedido.id).single()
  if (errNota) return `Error: ${errNota.message}`
  const notaFinal = [actual.notas?.trim(), nota.trim()].filter(Boolean).join('\n')
  const { error } = await supabase.from('pedidos')
    .update({ notas: notaFinal, fecha_actualizacion: new Date().toISOString() })
    .eq('id', pedido.id)
  if (error) return `Error: ${error.message}`
  return `Nota agregada en ${numeroOrden}.`
}

// Misma acción de la pantalla Facturar. Desde el chat solo entrega en tienda,
// sin descuento ni envío; lo demás se hace en la pantalla.
async function ejecutarCrearFactura(input: {
  numeros_orden: string[]; pago_monto?: number; pago_metodo?: string; a_credito?: boolean; dias_vencimiento?: number
}): Promise<string> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return 'No tienes permisos para crear facturas.'
  const numeros = [...new Set((input.numeros_orden ?? []).map(n => n.toUpperCase().trim()))]
  if (numeros.length === 0) return 'Falta el número del pedido.'

  const pedidos: Array<NonNullable<Awaited<ReturnType<typeof buscarPedidoBase>>>> = []
  for (const n of numeros) {
    const p = await buscarPedidoBase(n)
    if (!p) return `Pedido ${n} no encontrado.`
    if (!puedeAccederSede(sesion, p.sede_id)) return `Sin acceso al pedido ${n}.`
    pedidos.push(p)
  }
  const { sede_id, sede_codigo, cliente_id } = pedidos[0]
  if (pedidos.some(p => p.cliente_id !== cliente_id || p.sede_id !== sede_id)) {
    return 'Los pedidos deben ser del mismo cliente y la misma sede para ir en una factura.'
  }

  const saldo = pedidos.reduce((s, p) => s + Math.max(0, p.total - p.total_pagado), 0)
  const monto = Math.round(input.pago_monto ?? 0)
  if (monto < 0 || monto > saldo) return 'El pago no puede ser negativo ni superar lo que falta por pagar.'
  if (monto > 0 && input.a_credito) return 'Con pago no se marca a crédito: lo que falte queda como saldo de la factura.'
  if (monto > 0) {
    const errMetodo = metodoInvalido(input.pago_metodo ?? '', sede_codigo, sesion.rol)
    if (errMetodo) return errMetodo
  }

  const ids = pedidos.map(p => p.id)
  const stock = (await getStockPedidosFacturarAction(ids, sede_id)).filter(s => s.sugerido)
  if (stock.length > 0) {
    return `No se facturó: ${stock.map(s => s.etiqueta).join(', ')} también está en el inventario y hay que decir si salió del stock. Factúralo en la pantalla Facturar.`
  }

  const venc = new Date(hoyBogota() + 'T12:00:00Z')
  venc.setUTCDate(venc.getUTCDate() + Math.max(1, input.dias_vencimiento || 30))
  const fecha_vencimiento = venc.toISOString().slice(0, 10)

  const r = await crearFacturaUnificadaAction({
    cliente_id,
    sede_id,
    pedido_ids: ids,
    productos_nuevos: [],
    fecha_vencimiento,
    abonos: monto > 0 ? [{ monto, metodo: input.pago_metodo as MetodoPago, cuenta_id: null }] : [],
    es_credito: !!input.a_credito,
    envio: 0,
    descuento: 0,
    notas: '',
    tipo_entrega: 'tienda',
    mensajeria_entrega: null,
    valor_entrega: 0,
    quien_paga_entrega: null,
    direccion_entrega: null,
    articulo_entrega: null,
  })
  if (!r.ok) return `ERROR al crear la factura: ${r.error}`

  const supabase = await createClient()
  const { data: fac } = await supabase.from('facturas').select('numero_factura').eq('id', r.facturaId).maybeSingle()
  return `Factura ${fac?.numero_factura ?? ''} creada para ${numeros.join(', ')}. El pedido quedó entregado. Vence el ${fecha_vencimiento}.`
}

async function ejecutarCrearDomicilio(params: {
  cliente_nombre: string
  cliente_telefono: string
  direccion: string
  mensajeria: 'exneider' | 'servigo'
  valor_pedido: number
  valor_domicilio: number
  cobrar_al_cliente: boolean
  articulo: string
  numero_pedido: string
  notas: string
}): Promise<string> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return 'No tienes permisos para crear domicilios.'
  const result = await crearDomicilioAction({
    fecha:             hoyBogota(),
    cliente_nombre:    params.cliente_nombre,
    cliente_telefono:  params.cliente_telefono,
    direccion:         params.direccion,
    mensajeria:        params.mensajeria as any,
    tipo_cobro:        'mensajero',
    cobrar_al_cliente: true,
    metodo_pago:       'efectivo',
    valor_pedido:      params.valor_pedido,
    valor_domicilio:   params.valor_domicilio,
    articulo:          params.articulo,
    cuenta_id:         null,
    numero_pedido:     params.numero_pedido,
    notas:             params.notas ?? '',
  })
  if (!result.ok) return `Error al crear domicilio: ${result.error}`
  return `Domicilio creado para ${params.cliente_nombre} — ${params.mensajeria}, ${params.direccion}.`
}

// ─── Definición de herramientas ───────────────────────────────────────────────

const METODOS_ENUM = METODOS_PAGO.filter(m => m !== 'credito') as string[]

// Cancelar queda por fuera: devuelve plata y puede anular la factura.
export const ESTADOS_CHAT: EstadoPedido[] = ['pendiente', 'comprado', 'usa', 'bucaramanga', 'santa_rosa', 'entregado']

// Todo lo que guarda algo exige confirmación (ver ejecutarHerramienta).
const SOLO_LECTURA = new Set(['buscar_pedido'])

export const TOOLS: Anthropic.Tool[] = [
  {
    name: 'buscar_pedido',
    description: 'Busca un pedido por número de orden y devuelve todos sus detalles: cliente, estado, saldo, ítems, pagos, dirección de entrega, si ya está facturado. Úsalo SIEMPRE antes de crear factura o domicilio.',
    input_schema: {
      type: 'object' as const,
      properties: {
        numero_orden: { type: 'string', description: 'Número del pedido (ej: TR2540)' },
      },
      required: ['numero_orden'],
    },
  },
  {
    name: 'cambiar_estado',
    description: 'Cambia el estado de un pedido. Si tiene varias prendas, indica cuáles. No sirve para cancelar.',
    input_schema: {
      type: 'object' as const,
      properties: {
        numero_orden: { type: 'string' },
        nuevo_estado: {
          type: 'string',
          enum: ESTADOS_CHAT as string[],
        },
        prendas: { type: 'array', items: { type: 'number' }, description: 'Números de prenda a cambiar (1, 2…), como salen en buscar_pedido. Obligatorio si el pedido tiene varias prendas.' },
      },
      required: ['numero_orden', 'nuevo_estado'],
    },
  },
  {
    name: 'registrar_pago',
    description: 'Registra un pago o abono en un pedido.',
    input_schema: {
      type: 'object' as const,
      properties: {
        numero_orden: { type: 'string' },
        monto: { type: 'number', description: 'Monto en pesos colombianos' },
        metodo: { type: 'string', enum: METODOS_ENUM },
        notas: { type: 'string' },
      },
      required: ['numero_orden', 'monto', 'metodo'],
    },
  },
  {
    name: 'agregar_nota',
    description: 'Agrega una nota al pedido, sin borrar la que ya tenga.',
    input_schema: {
      type: 'object' as const,
      properties: {
        numero_orden: { type: 'string' },
        nota: { type: 'string' },
      },
      required: ['numero_orden', 'nota'],
    },
  },
  {
    name: 'crear_factura',
    description: 'Crea la factura de uno o varios pedidos del mismo cliente y sede, con entrega EN TIENDA. El pedido queda entregado. Usa buscar_pedido primero para saber el saldo. Si queda saldo, hay que decir cómo pagó o que es a crédito.',
    input_schema: {
      type: 'object' as const,
      properties: {
        numeros_orden: { type: 'array', items: { type: 'string' }, description: 'Pedidos a facturar' },
        pago_monto: { type: 'number', description: 'Lo que paga el cliente al facturar, en pesos. Omitir si el pedido ya está pago o es a crédito.' },
        pago_metodo: { type: 'string', enum: METODOS_ENUM },
        a_credito: { type: 'boolean', description: 'true solo si el usuario dijo que el saldo queda a crédito' },
        dias_vencimiento: { type: 'number', description: 'Días hasta el vencimiento. Default: 30' },
      },
      required: ['numeros_orden'],
    },
  },
  {
    name: 'crear_domicilio',
    description: 'Crea un domicilio SIN factura: para mandados, cambios o encargos que no son una venta. Si es la entrega de una venta, usa crear_factura con entrega a domicilio en su lugar.',
    input_schema: {
      type: 'object' as const,
      properties: {
        cliente_nombre:    { type: 'string' },
        cliente_telefono:  { type: 'string' },
        direccion:         { type: 'string', description: 'Dirección de entrega' },
        mensajeria:        { type: 'string', enum: ['exneider', 'servigo'], description: 'Mensajero que hace la entrega' },
        valor_pedido:      { type: 'number', description: 'Valor a recoger al cliente. 0 si es un mandado sin cobro.' },
        valor_domicilio:   { type: 'number', description: 'Costo del domicilio' },
        cobrar_al_cliente: { type: 'boolean', description: 'true si el cliente paga el domicilio, false si lo paga la tienda' },
        articulo:          { type: 'string', description: 'Descripción de lo que se lleva (ej: cambio de talla, encargo...)' },
        numero_pedido:     { type: 'string', description: 'Referencia opcional (mandado, cambio, etc.)' },
        notas:             { type: 'string', description: 'Instrucciones adicionales para el mensajero' },
      },
      required: ['cliente_nombre', 'direccion', 'mensajeria'],
    },
  },
]

// ─── Loop agentic: ejecuta todas las herramientas hasta obtener respuesta final ─

export async function ejecutarHerramienta(nombre: string, input: any, confirmado: boolean): Promise<string> {
  if (!SOLO_LECTURA.has(nombre) && !confirmado) {
    return 'NO SE HIZO: falta la confirmación. Dile al usuario exactamente qué vas a hacer (pedido, cliente, valores) y termina con "¿Confirmas?".'
  }
  switch (nombre) {
    case 'buscar_pedido':
      return ejecutarBuscarPedido(input.numero_orden)
    case 'cambiar_estado':
      return ejecutarCambiarEstado(input.numero_orden, input.nuevo_estado, input.prendas)
    case 'registrar_pago':
      return ejecutarRegistrarPago(input.numero_orden, input.monto, input.metodo, input.notas || '')
    case 'agregar_nota':
      return ejecutarAgregarNota(input.numero_orden, input.nota)
    case 'crear_factura':
      return ejecutarCrearFactura(input)
    case 'crear_domicilio':
      return ejecutarCrearDomicilio(input)
    default:
      return 'Herramienta desconocida.'
  }
}
