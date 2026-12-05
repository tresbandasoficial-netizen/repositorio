'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { parsearPedido } from '@/lib/parser'
import { normalizarTelefono } from '@/lib/utils/phone'
import { hoyBogota } from '@/lib/utils/format'
import { asignarNumeroOrden } from '@/lib/queries/pedidos'
import { puedeTransicionar } from '@/lib/domain/estados'
import { EstadoPedido, MetodoPago, ParsedPedido, tallasDeCategoria } from '@/types'
import { getSesion, puedeAccederSede, puedeVerPedido } from '@/lib/auth/acceso'
import { bloqueoCajaCerrada } from '@/lib/auth/caja'
import { cuentaIdPorMetodo } from '@/lib/queries/cuentas'
import { prendasDePedido, EN_CAMINO, type PrendaPedido } from '@/lib/pedidos/prendas'

export type CrearPedidoResult =
  | { ok: true; pedidoId: string; numeroOrden: string; avisoCompra?: string }
  | { ok: false; error: string; siguienteNumero?: string }

// ── Compra de más → sugerencia por confirmar ─────────────────────────────────
// Si un artículo del pedido recién creado ya está COMPRADO sin dueño (item de
// compra sin_asignar del mismo artículo y la MISMA talla), ya NO se asigna
// solo (eso movía stock y estado sin que nadie lo revisara — caso TR7467).
// La coincidencia queda como sugerencia PENDIENTE en asignaciones_pendientes
// y el admin la confirma o descarta desde /compras. El pedido sigue su flujo
// normal hasta que la asignación se confirme.
async function _sugerirComprasLibres(pedidoId: string): Promise<string | undefined> {
  const admin = createAdminClient()

  const { data: itemsPed } = await admin
    .from('pedido_items')
    .select('id, articulo_id, codigo, talla, cantidad, marca, descripcion')
    .eq('pedido_id', pedidoId)
    .order('id')
  if (!itemsPed || itemsPed.length === 0) return undefined

  const usados = new Set<string>()
  const sugerencias: Array<{ compra_item_id: string; pedido_id: string; pedido_item_indice: number | null }> = []
  const avisos: string[] = []
  let indice = 0
  for (const it of itemsPed as any[]) {
    indice++
    const talla = (it.talla ?? '').trim().toUpperCase()
    if (!talla) continue // sin talla no hay certeza de que sea la misma unidad
    const cod = (it.codigo ?? '').trim().toUpperCase()
    if (!it.articulo_id && !cod) continue

    let q = admin
      .from('compra_items')
      .select('id, cantidad, compras(numero_factura, proveedor)')
      .is('pedido_id', null)
      .eq('destino', 'sin_asignar')
      .eq('talla', talla)
      .eq('cantidad', it.cantidad)
      .order('creado_en', { ascending: true })
      .limit(5)
    q = it.articulo_id ? q.eq('articulo_id', it.articulo_id) : q.eq('codigo', cod)
    const { data: candidatos } = await q

    const c = ((candidatos ?? []) as any[]).find(x => !usados.has(x.id))
    if (!c) continue
    usados.add(c.id)

    sugerencias.push({
      compra_item_id:     c.id,
      pedido_id:          pedidoId,
      pedido_item_indice: itemsPed.length > 1 ? indice : null,
    })
    const compra = Array.isArray(c.compras) ? c.compras[0] : c.compras
    avisos.push(`${it.marca ?? ''} ${it.descripcion} T${talla} → factura ${compra?.numero_factura ?? 's/n'} (${compra?.proveedor ?? '¿?'})`.trim())
  }

  if (sugerencias.length === 0) return undefined

  // La sugerencia NO asigna nada: ni compra, ni stock, ni estado. Todo eso
  // pasa solo cuando el admin confirma en /compras.
  const { error } = await admin
    .from('asignaciones_pendientes')
    .upsert(sugerencias, { onConflict: 'compra_item_id,pedido_id', ignoreDuplicates: true })
  if (error) {
    console.error('Error guardando sugerencias de compra:', error)
    return undefined
  }

  return `🔎 Puede que ya esté comprado — por confirmar en Compras: ${avisos.join(' · ')}`
}

// Devuelve el error si algún producto está enlazado a una ficha del catálogo
// sin código (SKU); null si todo está bien. Se valida en crear Y editar porque
// el catálogo tiene fichas sin código (creadas automáticamente desde compras).
async function fichaSinCodigo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  productos: Array<{ articulo_id?: string | null; descripcion: string }>,
): Promise<string | null> {
  const ids = [...new Set(productos.map(p => p.articulo_id).filter(Boolean))] as string[]
  if (ids.length === 0) return null
  const { data: fichas } = await supabase.from('articulos').select('id, codigo').in('id', ids)
  const sinSku = new Set(
    ((fichas ?? []) as Array<{ id: string; codigo: string | null }>)
      .filter(f => !(f.codigo ?? '').trim())
      .map(f => f.id)
  )
  if (sinSku.size === 0) return null
  const prod = productos.find(p => p.articulo_id && sinSku.has(p.articulo_id))
  return `El artículo "${prod?.descripcion || 'sin nombre'}" está enlazado a una ficha del catálogo SIN código (SKU). Ponle el código a esa ficha en Inventario, o escribe el código correcto y guárdalo como artículo del catálogo.`
}

// Lógica compartida: crea el pedido desde datos ya parseados/editados
async function _crearPedidoConDatos(
  datos: ParsedPedido,
  numeroOrdenManual: string
): Promise<CrearPedidoResult> {
  const sesionPre = await getSesion()
  if (sesionPre.rol === 'visor') return { ok: false, error: 'Sin permisos para crear pedidos' }
  const bloqueo = await bloqueoCajaCerrada(sesionPre)
  if (bloqueo) return { ok: false, error: bloqueo }
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'No autenticado' }

  const { data: usuario } = await supabase
    .from('usuarios')
    .select('id, nombre, sede_id, sedes(id, codigo)')
    .eq('id', user.id)
    .single()
  if (!usuario) return { ok: false, error: 'Usuario no encontrado' }

  const { data: sede } = await supabase
    .from('sedes')
    .select('id, codigo')
    .eq('codigo', datos.sede)
    .single()
  if (!sede) return { ok: false, error: `Sede "${datos.sede}" no encontrada en la base de datos` }

  // El asesor solo puede crear pedidos en su propia sede (admin puede en cualquiera).
  if (!puedeAccederSede(sesionPre, sede.id)) {
    return { ok: false, error: 'No puedes crear pedidos en otra sede' }
  }

  // La venta se puede registrar a nombre de otro asesor ACTIVO de la misma
  // sede, o de un administrador (Johan/Ronaldo piden que el equipo les pase
  // pedidos a su nombre). Los pagos siguen firmados por quien los registra.
  // RLS solo deja leer el propio usuario, por eso la validación usa admin.
  let asesorVentaId = usuario.id
  if (datos.asesor_id && datos.asesor_id !== usuario.id) {
    const admin = createAdminClient()
    const { data: asesorSel } = await admin
      .from('usuarios')
      .select('id, rol, sede_id')
      .eq('id', datos.asesor_id)
      .eq('activo', true)
      .single()
    if (!asesorSel || (asesorSel.rol !== 'admin' && asesorSel.sede_id !== sede.id)) {
      return { ok: false, error: 'El asesor seleccionado no es válido para esta sede' }
    }
    asesorVentaId = asesorSel.id
  }

  // El número lo asigna el consecutivo oficial del servidor — el valor que
  // venga del formulario se ignora (evita dedazos y duplicados).
  const numeroOrden = await asignarNumeroOrden(datos.sede)
  if (!numeroOrden) return { ok: false, error: 'No se pudo asignar el número de pedido. Intenta de nuevo.' }

  const telefonoNormalizado = normalizarTelefono(datos.cliente_telefono)
  if (!telefonoNormalizado) return { ok: false, error: 'Teléfono del cliente inválido' }

  // Todo artículo debe venir vinculado al catálogo (código de producto).
  const productoSinCodigo = datos.productos.find(p => !(p as any).articulo_id)
  if (productoSinCodigo) {
    return {
      ok: false,
      error: `El artículo "${productoSinCodigo.descripcion || 'sin nombre'}" no tiene código de producto. Selecciónalo del catálogo antes de crear el pedido.`,
    }
  }

  // El enlace no basta: la ficha enlazada debe tener código (SKU). El catálogo
  // tiene fichas sin código (las crea compras automáticamente) y enlazarlas
  // dejaba el pedido sin SKU rastreable.
  const errorFicha = await fichaSinCodigo(supabase, datos.productos)
  if (errorFicha) return { ok: false, error: errorFicha }

  // La talla es obligatoria PARA TODOS en ropa y tenis (los accesorios no
  // llevan talla). Evita pedidos sin talla que descuadran el inventario.
  const productoSinTalla = datos.productos.find(
    p => tallasDeCategoria((p as any).categoria).length > 0 && !((p.talla ?? '').trim())
  )
  if (productoSinTalla) {
    return {
      ok: false,
      error: `El artículo "${productoSinTalla.descripcion || 'sin nombre'}" necesita talla. La talla es obligatoria en ropa y tenis.`,
    }
  }

  // Datos obligatorios de cada artículo, EN TODAS LAS SEDES (pedido por el
  // usuario). Se valida aquí y no solo en el formulario porque este es el único
  // embudo: por aquí pasan el formulario, el parser de WhatsApp y la voz.
  for (const p of datos.productos) {
    const quien = p.descripcion?.trim() ? `"${p.descripcion.trim()}"` : 'sin nombre'
    if (!p.descripcion?.trim()) {
      return { ok: false, error: 'Hay un artículo sin nombre. El nombre es obligatorio.' }
    }
    if (!p.marca?.trim()) {
      return { ok: false, error: `El artículo ${quien} no tiene marca. La marca es obligatoria.` }
    }
    if (!(p as any).categoria) {
      return { ok: false, error: `El artículo ${quien} no dice si es ropa, tenis o accesorio. La categoría es obligatoria.` }
    }
    if ((p as any).categoria !== 'accesorios' && !(p as any).sexo) {
      return { ok: false, error: `El artículo ${quien} no dice si es de hombre, mujer o niño. Es obligatorio salvo en accesorios.` }
    }
    if (!(p.cantidad >= 1)) {
      return { ok: false, error: `El artículo ${quien} tiene cantidad inválida.` }
    }
    if (!(p.precio_venta > 0)) {
      return { ok: false, error: `El artículo ${quien} no tiene precio de venta. El precio es obligatorio.` }
    }
  }

  // La foto del producto es obligatoria en todos los artículos (asesores):
  // identifica qué se compró (etiquetas, compras, revisión de mercancía).
  if (sesionPre.rol === 'asesor') {
    const productoSinFoto = datos.productos.find(p => !(p as any).imagen_url)
    if (productoSinFoto) {
      return {
        ok: false,
        error: `El artículo "${productoSinFoto.descripcion || 'sin nombre'}" no tiene foto. Carga la imagen del producto antes de crear el pedido.`,
      }
    }
  }

  const { data: clienteExistente } = await supabase
    .from('clientes')
    .select('id, nombre, cedula')
    .eq('telefono_normalizado', telefonoNormalizado)
    .single()

  let clienteId: string

  // Dirección y ciudad del pedido se guardan también en la ficha del cliente
  // (la ciudad sale en las etiquetas de impresión). Siempre la más reciente.
  const direccionCliente = datos.direccion?.trim() || null
  const ciudadCliente = datos.ciudad?.trim() || null

  if (clienteExistente) {
    clienteId = clienteExistente.id
    const cambios: Record<string, string> = {}
    if (datos.cliente_doc && !clienteExistente.cedula) {
      cambios.cedula = datos.cliente_doc.replace(/^CC\s*/i, '').trim()
    }
    if (direccionCliente) cambios.direccion = direccionCliente
    if (ciudadCliente) cambios.ciudad = ciudadCliente
    if (Object.keys(cambios).length > 0) {
      await supabase.from('clientes').update(cambios).eq('id', clienteId)
    }
  } else {
    const cedulaLimpia = datos.cliente_doc
      ? datos.cliente_doc.replace(/^CC\s*/i, '').trim()
      : null
    const { data: nuevoCliente, error: errCliente } = await supabase
      .from('clientes')
      .insert({
        telefono_normalizado: telefonoNormalizado,
        nombre: datos.cliente_nombre.trim(),
        cedula: cedulaLimpia,
        direccion: direccionCliente,
        ciudad: ciudadCliente,
      })
      .select('id')
      .single()
    if (errCliente || !nuevoCliente) return { ok: false, error: `Error creando cliente: ${errCliente?.message}` }
    clienteId = nuevoCliente.id
  }

  const items = datos.productos.map((p) => ({
    articulo_id:  (p as any).articulo_id ?? null,
    marca:        p.marca,
    descripcion:  p.descripcion,
    talla:        p.talla ?? '',
    cantidad:     p.cantidad,
    precio_venta: p.precio_venta,
    imagen_url:   (p as any).imagen_url ?? null,
    color:        (p as any).color ?? null,
    sexo:         (p as any).sexo ?? null,
    categoria:    (p as any).categoria ?? null,
  }))
  const total = datos.productos.reduce((s, p) => s + p.precio_venta * p.cantidad, 0)

  // Abonos: si vienen múltiples (pago dividido por varias cuentas) usamos el
  // primero al crear el pedido (atómico) y el resto se insertan después con el
  // RPC validado registrar_pago_pedido. Si no, comportamiento clásico de un abono.
  const abonosMultiples = (datos.abonos ?? []).filter(a => a.monto > 0)
  const primerAbono = abonosMultiples.length > 0
    ? abonosMultiples[0]
    : { monto: datos.abono, metodo: datos.metodo_pago_abono }

  // Rutear el abono a la cuenta que corresponde al método (efectivo → caja de la
  // sede; bancolombia_carlos, nequi_johan… → su cuenta global). Así el saldo se
  // actualiza solo en el flujo de caja.
  let cuentaAbono = (datos as any).cuenta_id_abono ?? null
  if (!cuentaAbono && primerAbono.monto > 0) {
    cuentaAbono = await cuentaIdPorMetodo(supabase, primerAbono.metodo, sede.id)
  }

  const { data: pedidoId, error: errPedido } = await supabase.rpc('crear_pedido', {
    p_numero_orden:     numeroOrden,
    p_sede_id:          sede.id,
    p_asesor_id:        asesorVentaId,
    p_cliente_id:       clienteId,
    p_total:            total,
    p_tipo_entrega:     datos.tipo_entrega,
    p_direccion_entrega: datos.direccion ?? null,
    p_notas:            datos.notas ?? null,
    p_items:            items,
    p_abono:            primerAbono.monto,
    p_metodo_pago:      primerAbono.metodo,
    p_cuenta_id:        cuentaAbono,
  })

  if (errPedido) {
    return { ok: false, error: `Error creando pedido: ${errPedido.message}` }
  }

  // Abonos adicionales (del segundo en adelante) — RPC atómico con validación de saldo.
  const hoy = hoyBogota()
  for (const abono of abonosMultiples.slice(1)) {
    const cuentaAdic = await cuentaIdPorMetodo(supabase, abono.metodo, sede.id)
    const { error: errPago } = await supabase.rpc('registrar_pago_pedido', {
      p_pedido_id: pedidoId,
      p_monto:     abono.monto,
      p_metodo:    abono.metodo,
      p_fecha:     hoy,
      p_asesor_id: usuario.id,
      p_cuenta_id: cuentaAdic,
      p_notas:     null,
    })
    if (errPago) {
      return { ok: false, error: `Pedido creado, pero falló un abono adicional: ${errPago.message}` }
    }
  }

  // ¿Este artículo ya se compró de más? Queda la sugerencia para que el admin
  // confirme (o descarte) la asignación en /compras — ya no se asigna sola.
  let avisoCompra: string | undefined
  try {
    avisoCompra = await _sugerirComprasLibres(pedidoId)
  } catch (e) {
    console.error('Error sugiriendo compras libres al pedido nuevo:', e)
  }

  return { ok: true as const, pedidoId, numeroOrden, avisoCompra }
}

export async function crearPedidoAction(
  textoResumen: string,
  numeroOrdenManual: string
): Promise<CrearPedidoResult> {
  const parseResult = parsearPedido(textoResumen)
  if (!parseResult.ok) return { ok: false, error: parseResult.error }
  return _crearPedidoConDatos(parseResult.data, numeroOrdenManual)
}

export async function crearPedidoDesdeDataAction(
  datos: ParsedPedido,
  numeroOrdenManual: string
): Promise<CrearPedidoResult> {
  return _crearPedidoConDatos(datos, numeroOrdenManual)
}

// ─── Cambiar estado ───────────────────────────────────────────────────────────

export type CambiarEstadoResult =
  | { ok: true }
  | { ok: false; error: string }

// Estado por PRENDA (mig. 205): un pedido con varias prendas no avanza de estado como un todo,
// porque cambiar_estado_pedido mueve TODAS sus prendas aunque no hayan llegado o comprado
// todas. Solo se permite entregar o cancelar el pedido completo; lo demás se hace por prenda
// (lista de prendas del pedido o galería). Devuelve el mensaje de bloqueo, o null si se puede.
async function bloqueoVariasPrendas(
  supabase: Awaited<ReturnType<typeof createClient>>,
  pedidoId: string,
  nuevoEstado: EstadoPedido,
): Promise<string | null> {
  if (nuevoEstado === 'entregado' || nuevoEstado === 'cancelado') return null
  let prendas: PrendaPedido[]
  try {
    prendas = await prendasDePedido(supabase, pedidoId)
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  if (prendas.length <= 1) return null
  return `Este pedido tiene ${prendas.length} prendas y cada una lleva su propio estado: cámbialo prenda por prenda (en el detalle del pedido o en la galería), no el pedido completo.`
}

export async function cambiarEstadoAction(
  pedidoId: string,
  _estadoActualIgnorado: EstadoPedido,
  nuevoEstado: EstadoPedido
): Promise<CambiarEstadoResult> {
  const sesion = await getSesion()
  const supabase = await createClient()

  // Leer el estado actual desde la BD — no confiar en el valor que manda el cliente.
  const { data: pedido } = await supabase
    .from('vista_pedidos_asesor')
    .select('sede_id, estado')
    .eq('id', pedidoId)
    .single()

  if (!pedido || !puedeAccederSede(sesion, pedido.sede_id)) {
    return { ok: false, error: 'Sin acceso a este pedido' }
  }

  const estadoActual = pedido.estado as EstadoPedido
  if (!puedeTransicionar(estadoActual, nuevoEstado, sesion.rol)) {
    return {
      ok: false,
      error: sesion.rol === 'asesor' && nuevoEstado === 'cancelado'
        ? 'Solo el administrador puede cancelar pedidos.'
        : `Transición inválida: ${estadoActual} → ${nuevoEstado}`,
    }
  }
  const bloqueo = await bloqueoVariasPrendas(supabase, pedidoId, nuevoEstado)
  if (bloqueo) return { ok: false, error: bloqueo }

  // Regla: no se puede entregar sin factura (salvo venta inmediata).
  if (nuevoEstado === 'entregado') {
    const { data: ped } = await supabase.from('pedidos').select('factura_id, tipo').eq('id', pedidoId).single()
    if (ped && !ped.factura_id && ped.tipo !== 'venta_inmediata') {
      return { ok: false, error: 'Debes facturar el pedido antes de entregarlo.' }
    }
  }

  // Cancelar un pedido facturado anula también su factura (revierte los pagos de
  // la factura, borra domicilios/gastos automáticos y desvincula el pedido), para
  // que la venta no siga contando. Solo admin (igual que anularFacturaAction).
  if (nuevoEstado === 'cancelado') {
    const { data: ped } = await supabase.from('pedidos').select('factura_id').eq('id', pedidoId).single()
    if (ped?.factura_id) {
      if (sesion.rol !== 'admin') {
        return { ok: false, error: 'Este pedido está facturado. Solo el administrador puede anularlo.' }
      }
      const { error: errAnular } = await supabase.rpc('anular_factura', { p_factura_id: ped.factura_id })
      if (errAnular) return { ok: false, error: `No se pudo anular la factura del pedido: ${errAnular.message}` }
    }
  }

  const { error } = await supabase.rpc('cambiar_estado_pedido', {
    p_pedido_id:    pedidoId,
    p_nuevo_estado: nuevoEstado,
    p_usuario_id:   sesion.id,
  })

  if (error) return { ok: false, error: error.message }

  redirect(`/pedidos/${pedidoId}`)
}

// Igual que cambiarEstadoAction pero sin redirect (para cambio inline desde la lista)
// `pedidoCompleto`: solo la vista "por pedido" de la galería lo pide a propósito (mover TODAS
// las prendas). Sin eso, un pedido con varias prendas no cambia de estado como un todo.
export async function cambiarEstadoInlineAction(
  pedidoId: string,
  _estadoActualIgnorado: EstadoPedido,
  nuevoEstado: EstadoPedido,
  pedidoCompleto = false,
): Promise<CambiarEstadoResult> {
  const sesion = await getSesion()
  const supabase = await createClient()

  const { data: pedido } = await supabase
    .from('vista_pedidos_asesor')
    .select('sede_id, estado')
    .eq('id', pedidoId)
    .single()

  if (!pedido || !puedeAccederSede(sesion, pedido.sede_id)) {
    return { ok: false, error: 'Sin acceso a este pedido' }
  }

  const estadoActual = pedido.estado as EstadoPedido
  if (!puedeTransicionar(estadoActual, nuevoEstado, sesion.rol)) {
    return { ok: false, error: `Transición inválida: ${estadoActual} → ${nuevoEstado}` }
  }
  if (!pedidoCompleto) {
    const bloqueo = await bloqueoVariasPrendas(supabase, pedidoId, nuevoEstado)
    if (bloqueo) return { ok: false, error: bloqueo }
  }

  // Regla: no se puede entregar sin factura (salvo venta inmediata).
  if (nuevoEstado === 'entregado') {
    const { data: ped } = await supabase.from('pedidos').select('factura_id, tipo').eq('id', pedidoId).single()
    if (ped && !ped.factura_id && ped.tipo !== 'venta_inmediata') {
      return { ok: false, error: 'Debes facturar el pedido antes de entregarlo.' }
    }
  }

  // Cancelar un pedido facturado anula también su factura (revierte los pagos de
  // la factura, borra domicilios/gastos automáticos y desvincula el pedido), para
  // que la venta no siga contando. Solo admin (igual que anularFacturaAction).
  if (nuevoEstado === 'cancelado') {
    const { data: ped } = await supabase.from('pedidos').select('factura_id').eq('id', pedidoId).single()
    if (ped?.factura_id) {
      if (sesion.rol !== 'admin') {
        return { ok: false, error: 'Este pedido está facturado. Solo el administrador puede anularlo.' }
      }
      const { error: errAnular } = await supabase.rpc('anular_factura', { p_factura_id: ped.factura_id })
      if (errAnular) return { ok: false, error: `No se pudo anular la factura del pedido: ${errAnular.message}` }
    }
  }

  const { error } = await supabase.rpc('cambiar_estado_pedido', {
    p_pedido_id:    pedidoId,
    p_nuevo_estado: nuevoEstado,
    p_usuario_id:   sesion.id,
  })

  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

// ─── Marcar COMPRADO sin factura ni valor (mig. 213 y 219) ───────────────────
// Para avisar "este pedido ya se compró" sin tener la factura de compra ni el
// valor: deja de salir "sin compra" en galería/alertas y, si estaba en
// Pendiente, pasa a Comprado. NO pone costo: la ganancia sigue sin costo hasta
// que el admin asigne la compra (o el costo manual). `marcar=false` quita la marca.
//
// POR PRENDA (mig. 219): `prendasPorPedido` trae, por pedido, los ids de las prendas
// elegidas. Si de un pedido con varias prendas llegan solo algunas, SOLO esas se marcan
// y pasan a comprado; las demás siguen como estaban. Antes se movía el pedido completo
// (TR8428-1 marcada → TR8428-2 también). Sin `prendasPorPedido` se marca el pedido entero.
export async function marcarCompradoSinFacturaAction(
  pedidoIds: string[],
  marcar = true,
  prendasPorPedido?: Record<string, string[]>,
): Promise<{ ok: true; marcados: number } | { ok: false; error: string }> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos' }
  const ids = [...new Set(pedidoIds)]
  if (ids.length === 0) return { ok: false, error: 'Sin pedidos seleccionados' }

  const supabase = await createClient()
  const admin = createAdminClient()

  const { data: pedidos } = await admin
    .from('pedidos')
    .select('id, numero_orden, sede_id, estado, comprado_marcado_en')
    .in('id', ids)
  const lista = (pedidos ?? []) as Array<{ id: string; numero_orden: string; sede_id: string; estado: string; comprado_marcado_en: string | null }>
  if (lista.length === 0) return { ok: false, error: 'Pedidos no encontrados' }
  if (lista.some(p => !puedeAccederSede(sesion, p.sede_id))) return { ok: false, error: 'Sin acceso a alguno de los pedidos' }

  const ahora = () => new Date().toISOString()
  let marcados = 0
  const errores: string[] = []
  for (const p of lista) {
    if (p.estado === 'cancelado' || p.estado === 'entregado') {
      errores.push(`${p.numero_orden}: ya está ${p.estado}`)
      continue
    }

    // ¿Se eligieron solo algunas prendas de un pedido con varias?
    let prendas: PrendaPedido[]
    try {
      prendas = await prendasDePedido(admin, p.id)
    } catch (e) {
      errores.push(`${p.numero_orden}: ${e instanceof Error ? e.message : String(e)}`)
      continue
    }
    const elegidasIds = prendasPorPedido?.[p.id]
    const elegidas = elegidasIds ? prendas.filter(x => elegidasIds.includes(x.id)) : prendas
    if (elegidasIds && elegidas.length !== new Set(elegidasIds).size) {
      errores.push(`${p.numero_orden}: la pantalla está desactualizada — recarga la página`)
      continue
    }
    const parcial = prendas.length > 1 && elegidas.length > 0 && elegidas.length < prendas.length

    if (parcial) {
      // Marca SOLO las prendas elegidas.
      const idsElegidas = elegidas.map(x => x.id)
      const { error: errMarca } = await admin
        .from('pedido_items')
        .update({ comprado_marcado_en: marcar ? ahora() : null })
        .in('id', idsElegidas)
      if (errMarca) { errores.push(`${p.numero_orden}: ${errMarca.message}`); continue }

      if (marcar) {
        const pendientes = elegidas.filter(x => x.estado === 'pendiente').map(x => x.id)
        if (pendientes.length > 0) {
          const { error: errEstado } = await supabase.rpc('cambiar_estado_prendas', {
            p_pedido_id:    p.id,
            p_item_ids:     pendientes,
            p_nuevo_estado: 'comprado',
            p_usuario_id:   sesion.id,
          })
          if (errEstado) { errores.push(`${p.numero_orden}: quedó marcada pero no cambió de estado (${errEstado.message})`); continue }
        }
      }

      // La marca del pedido completo solo vale si TODAS sus prendas están marcadas.
      const { data: marcas, error: errMarcas } = await admin
        .from('pedido_items')
        .select('id, comprado_marcado_en')
        .eq('pedido_id', p.id)
      if (errMarcas) { errores.push(`${p.numero_orden}: ${errMarcas.message}`); continue }
      const todas = (marcas ?? []).every(m => m.comprado_marcado_en != null)
      const { error: errPedido } = await admin
        .from('pedidos')
        .update(todas
          ? { comprado_marcado_en: p.comprado_marcado_en ?? ahora(), comprado_marcado_por: sesion.id }
          : { comprado_marcado_en: null, comprado_marcado_por: null })
        .eq('id', p.id)
      if (errPedido) { errores.push(`${p.numero_orden}: ${errPedido.message}`); continue }

      const refs = elegidas.map(x => `${p.numero_orden}-${prendas.findIndex(y => y.id === x.id) + 1}`).join(', ')
      await admin.from('historial_cambios').insert({
        tabla:          'pedidos',
        registro_id:    p.id,
        campo:          'comprado_marcado',
        valor_anterior: p.comprado_marcado_en ? 'sí' : 'no',
        valor_nuevo:    `${marcar ? 'sí' : 'no'} (prenda ${refs})`,
        usuario_id:     sesion.id,
      })
      marcados++
      continue
    }

    // Pedido completo (una sola prenda, o se eligieron todas).
    const { error } = await admin
      .from('pedidos')
      .update(marcar
        ? { comprado_marcado_en: ahora(), comprado_marcado_por: sesion.id }
        : { comprado_marcado_en: null, comprado_marcado_por: null })
      .eq('id', p.id)
    if (error) { errores.push(`${p.numero_orden}: ${error.message}`); continue }

    // Las prendas también quedan marcadas, para poder quitar la marca de una sola después.
    const { error: errItems } = await admin
      .from('pedido_items')
      .update({ comprado_marcado_en: marcar ? ahora() : null })
      .eq('pedido_id', p.id)
    if (errItems) { errores.push(`${p.numero_orden}: ${errItems.message}`); continue }

    await admin.from('historial_cambios').insert({
      tabla:          'pedidos',
      registro_id:    p.id,
      campo:          'comprado_marcado',
      valor_anterior: p.comprado_marcado_en ? 'sí' : 'no',
      valor_nuevo:    marcar ? 'sí' : 'no',
      usuario_id:     sesion.id,
    })

    if (marcar && p.estado === 'pendiente') {
      const { error: errEstado } = await supabase.rpc('cambiar_estado_pedido', {
        p_pedido_id:    p.id,
        p_nuevo_estado: 'comprado',
        p_usuario_id:   sesion.id,
      })
      if (errEstado) { errores.push(`${p.numero_orden}: quedó marcado pero no cambió de estado (${errEstado.message})`); }
    }
    marcados++
  }

  revalidatePath('/pedidos')
  revalidatePath('/pedidos/galeria')
  revalidatePath('/alertas')
  if (marcados === 0) return { ok: false, error: errores.join(' · ') || 'No se marcó ningún pedido' }
  if (errores.length > 0) return { ok: false, error: `Marcados ${marcados}. ${errores.join(' · ')}` }
  return { ok: true, marcados }
}

// ─── Marcar llegada a Bucaramanga (desde impresión de etiquetas) ─────────────
// Cuando se imprimen las etiquetas es porque la mercancía llegó: los pedidos
// pasan a estado 'bucaramanga'. Solo avanza pedidos en pendiente/comprado/usa;
// no toca los que ya están en bucaramanga/santa_rosa/entregado/cancelado.
//
// POR PRENDA: `itemIds` trae las prendas elegidas (de la galería, vista "por artículo").
// De un pedido con varias prendas, si llegan algunas de sus prendas SOLO esas pasan a
// Bucaramanga y las demás siguen en camino. Antes se movía el pedido completo y la
// prenda que no había llegado también quedaba "en Bucaramanga". Un pedido sin prendas
// elegidas (vista "por pedido" o números escritos a mano) sigue pasando completo.

export type MarcarLlegadaResult =
  | { ok: true; marcados: number; omitidos: string[] }
  | { ok: false; error: string }

export async function marcarLlegadaBucaramangaAction(
  pedidoIds: string[],
  itemIds?: string[],
): Promise<MarcarLlegadaResult> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos para cambiar estados' }
  if (pedidoIds.length === 0) return { ok: false, error: 'Sin pedidos' }
  const supabase = await createClient()

  const { data } = await supabase
    .from('vista_pedidos_asesor')
    .select('id, numero_orden, estado, sede_id')
    .in('id', pedidoIds)

  const pedidos = (data ?? []) as Array<{ id: string; numero_orden: string; estado: string; sede_id: string }>
  const AVANZABLES = ['pendiente', 'comprado', 'usa']

  let marcados = 0
  const omitidos: string[] = []
  for (const p of pedidos) {
    // Avance logístico (solo hacia adelante, auditado): la mercancía de todas
    // las sedes llega a Bucaramanga, así que aplica entre sedes.
    if (!puedeVerPedido(sesion, p.sede_id)) { omitidos.push(p.numero_orden); continue }
    if (p.estado === 'bucaramanga') continue // ya está, nada que hacer

    // ¿Se eligieron prendas concretas de este pedido? Solo esas.
    if (itemIds && itemIds.length > 0) {
      let prendas: PrendaPedido[]
      try {
        prendas = await prendasDePedido(supabase, p.id)
      } catch (e) {
        omitidos.push(`${p.numero_orden} (${e instanceof Error ? e.message : String(e)})`)
        continue
      }
      const elegidas = prendas.filter(x => itemIds.includes(x.id))
      if (elegidas.length > 0) {
        if (p.estado === 'cancelado' || p.estado === 'entregado' || p.estado === 'santa_rosa') {
          omitidos.push(`${p.numero_orden} (${p.estado})`)
          continue
        }
        const aMover = elegidas.filter(x => EN_CAMINO.includes(x.estado)).map(x => x.id)
        if (aMover.length === 0) continue // esas prendas ya habían llegado
        const { error: errPrendas } = await supabase.rpc('cambiar_estado_prendas', {
          p_pedido_id:    p.id,
          p_item_ids:     aMover,
          p_nuevo_estado: 'bucaramanga',
          p_usuario_id:   sesion.id,
        })
        if (errPrendas) omitidos.push(`${p.numero_orden} (${errPrendas.message})`)
        else marcados++
        continue
      }
    }

    if (!AVANZABLES.includes(p.estado)) { omitidos.push(`${p.numero_orden} (${p.estado})`); continue }
    const { error } = await supabase.rpc('cambiar_estado_pedido', {
      p_pedido_id:    p.id,
      p_nuevo_estado: 'bucaramanga',
      p_usuario_id:   sesion.id,
    })
    if (error) omitidos.push(`${p.numero_orden} (${error.message})`)
    else marcados++
  }

  revalidatePath('/pedidos')
  return { ok: true, marcados, omitidos }
}

// ─── Registrar pago ───────────────────────────────────────────────────────────

export type RegistrarPagoResult =
  | { ok: true }
  | { ok: false; error: string }

export async function registrarPagoAction(
  pedidoId: string,
  data: { monto: number; metodo: MetodoPago; fecha: string; notas: string; cuenta_id?: string | null },
  // sinRedirect: lo usa el botón "Abonar" de la lista y la galería (se queda en la misma pantalla).
  sinRedirect = false,
): Promise<RegistrarPagoResult> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos para registrar pagos' }
  const bloqueo = await bloqueoCajaCerrada(sesion)
  if (bloqueo) return { ok: false, error: bloqueo }
  const supabase = await createClient()

  // Verificar acceso a la sede antes de tocar datos financieros.
  const { data: pedido } = await supabase
    .from('vista_pedidos_asesor')
    .select('sede_id')
    .eq('id', pedidoId)
    .single()

  if (!pedido) return { ok: false, error: 'Pedido no encontrado' }
  if (!puedeAccederSede(sesion, pedido.sede_id)) return { ok: false, error: 'Sin acceso a este pedido' }
  if (data.monto <= 0) return { ok: false, error: 'El monto debe ser mayor a cero' }

  // Rutear el pago a la cuenta de su método (efectivo → caja de la sede; demás →
  // su cuenta global), para que el saldo se actualice solo en el flujo de caja.
  let cuentaId = data.cuenta_id || null
  if (!cuentaId) cuentaId = await cuentaIdPorMetodo(supabase, data.metodo, pedido.sede_id)

  // El RPC bloquea el pedido con FOR UPDATE antes de validar el saldo,
  // evitando que dos asesores simultáneos sobreabonen el mismo pedido.
  const { error } = await supabase.rpc('registrar_pago_pedido', {
    p_pedido_id: pedidoId,
    p_monto:     data.monto,
    p_metodo:    data.metodo,
    p_fecha:     data.fecha,
    p_asesor_id: sesion.id,
    p_cuenta_id: cuentaId,
    p_notas:     data.notas.trim() || null,
  })

  if (error) return { ok: false, error: error.message }

  if (sinRedirect) {
    revalidatePath('/pedidos')
    revalidatePath('/pedidos/galeria')
    revalidatePath(`/pedidos/${pedidoId}`)
    return { ok: true }
  }
  redirect(`/pedidos/${pedidoId}`)
}

// ─── Editar pedido ────────────────────────────────────────────────────────────
// Solo campos operacionales (notas, entrega). Los items y el total son inmutables.

export type EditarPedidoResult =
  | { ok: true }
  | { ok: false; error: string }

export async function editarPedidoAction(
  pedidoId: string,
  data: {
    numero_orden: string
    notas: string
    tipo_entrega: 'sede' | 'domicilio'
    direccion_entrega: string
    cliente_nombre: string
    cliente_telefono: string
    cliente_id: string
    productos: Array<{ articulo_id?: string | null; marca: string; descripcion: string; talla: string; cantidad: number; precio_venta: number; imagen_url?: string | null }>
  }
): Promise<EditarPedidoResult> {
  const sesion = await getSesion()
  const supabase = await createClient()

  const { data: pedidoCheck } = await supabase
    .from('vista_pedidos_asesor')
    .select('sede_id, estado, sede_codigo')
    .eq('id', pedidoId)
    .single()

  if (!pedidoCheck) return { ok: false, error: 'Pedido no encontrado' }
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos para editar pedidos' }
  if (!puedeAccederSede(sesion, pedidoCheck.sede_id)) return { ok: false, error: 'Sin acceso a este pedido' }
  if (pedidoCheck.estado === 'cancelado') return { ok: false, error: 'No se puede editar un pedido cancelado' }

  const nuevoNumero = data.numero_orden.trim().toUpperCase()
  if (!nuevoNumero) return { ok: false, error: 'El número de pedido es obligatorio' }
  const sedeCodigo = (pedidoCheck as any).sede_codigo as string
  // El código de sede puede venir con prefijo: ventas locales "VL-TR6969" o
  // "VL-FAC-TR-2026-0350" y saldos migrados "SALDO-SR-XXX" también son números
  // válidos de su sede — exigir que empiece pelado con TR/SR/CR bloqueaba
  // editar esos pedidos.
  const numeroBase = nuevoNumero.replace(/^(VL-|SALDO-)?(FAC-)?/, '')
  if (!numeroBase.startsWith(sedeCodigo)) {
    return { ok: false, error: `El número debe ser de la sede ${sedeCodigo} (ej: ${sedeCodigo}6492, VL-${sedeCodigo}…)` }
  }
  if (data.tipo_entrega === 'domicilio' && !data.direccion_entrega.trim()) {
    return { ok: false, error: 'La dirección de entrega es obligatoria para domicilio' }
  }
  if (!data.cliente_nombre.trim()) return { ok: false, error: 'El nombre del cliente es obligatorio' }
  if (data.productos.length === 0) return { ok: false, error: 'Debe haber al menos un producto' }

  const errorFicha = await fichaSinCodigo(supabase, data.productos)
  if (errorFicha) return { ok: false, error: errorFicha }

  // El teléfono se valida ANTES de cualquier escritura: si viene mal, nada
  // queda a medias (el cambio de cliente de abajo ya escribe en la BD).
  const telefonoNormalizado = normalizarTelefono(data.cliente_telefono)
  if (!telefonoNormalizado) return { ok: false, error: 'Teléfono inválido' }

  // ¿Cambio de cliente? (solo admin): el pedido se puede mover a OTRO cliente
  // cuando quedó registrado a nombre equivocado. Con factura activa no se
  // permite — la factura pertenece al cliente original y quedaría descuadrada
  // (es uno de los chequeos de vista_descuadres_cartera).
  const { data: pedidoActual } = await supabase
    .from('pedidos')
    .select('cliente_id, factura_id')
    .eq('id', pedidoId)
    .maybeSingle()
  if (!pedidoActual) return { ok: false, error: 'Pedido no encontrado' }

  let notasFinales = data.notas.trim()
  const cambiaCliente = Boolean(data.cliente_id) && data.cliente_id !== pedidoActual.cliente_id
  if (cambiaCliente) {
    if (sesion.rol !== 'admin') {
      return { ok: false, error: 'Solo un administrador puede cambiar el pedido a otro cliente' }
    }
    if (pedidoActual.factura_id) {
      return { ok: false, error: 'El pedido está facturado: anula la factura antes de cambiarlo de cliente' }
    }
    const admin = createAdminClient()
    const { data: nuevoCliente } = await admin
      .from('clientes')
      .select('id, nombre')
      .eq('id', data.cliente_id)
      .maybeSingle()
    if (!nuevoCliente) return { ok: false, error: 'El cliente seleccionado no existe' }
    const { data: viejoCliente } = await admin
      .from('clientes').select('nombre').eq('id', pedidoActual.cliente_id).maybeSingle()

    const { error: errCli } = await admin
      .from('pedidos')
      .update({ cliente_id: data.cliente_id, fecha_actualizacion: new Date().toISOString() })
      .eq('id', pedidoId)
    if (errCli) return { ok: false, error: `No se pudo cambiar el cliente: ${errCli.message}` }

    // La constancia va en las notas del pedido (el RPC de abajo las reescribe,
    // así que se agrega aquí al texto final y no con un update aparte).
    const constancia = `👤 Cliente cambiado: ${viejoCliente?.nombre ?? '¿?'} → ${nuevoCliente.nombre}`
    notasFinales = notasFinales ? `${notasFinales}\n${constancia}` : constancia
  }

  // Actualizar cliente (operación independiente — no afecta los items del
  // pedido). Si hubo cambio de cliente, aplica sobre el cliente NUEVO.
  await supabase
    .from('clientes')
    .update({ nombre: data.cliente_nombre.trim(), telefono_normalizado: telefonoNormalizado })
    .eq('id', data.cliente_id)

  const nuevoTotal = data.productos.reduce((s, p) => s + p.precio_venta * p.cantidad, 0)

  // Actualizar pedido + reemplazar items en una sola transacción atómica.
  // Si el insert de items falla, el delete ya efectuado se revierte automáticamente.
  const { error } = await supabase.rpc('editar_pedido', {
    p_pedido_id:         pedidoId,
    p_numero_orden:      nuevoNumero,
    p_notas:             notasFinales || null,
    p_tipo_entrega:      data.tipo_entrega,
    p_direccion_entrega: data.tipo_entrega === 'domicilio' ? data.direccion_entrega.trim() : null,
    p_total:             nuevoTotal,
    p_usuario_id:        sesion.id,
    p_items:             data.productos.map(p => ({
      articulo_id:  p.articulo_id ?? null,
      marca:        p.marca.trim(),
      descripcion:  p.descripcion.trim(),
      talla:        p.talla.trim(),
      cantidad:     p.cantidad,
      precio_venta: p.precio_venta,
      imagen_url:   p.imagen_url ?? null,
    })),
  })

  if (error) {
    if (error.code === '23505') return { ok: false, error: `El número "${nuevoNumero}" ya está en uso.` }
    return { ok: false, error: error.message }
  }

  // Si el pedido pertenece a una factura, recalcular su total/estado para que no
  // se descuadre al cambiar los productos.
  const { data: ped } = await supabase.from('pedidos').select('factura_id').eq('id', pedidoId).maybeSingle()
  if ((ped as any)?.factura_id) {
    await supabase.rpc('recalcular_factura', { p_factura_id: (ped as any).factura_id })
    revalidatePath(`/facturacion/${(ped as any).factura_id}`)
  }

  redirect(`/pedidos/${pedidoId}`)
}

// ─── Editar pago (solo admin) ─────────────────────────────────────────────────
// Permite corregir el monto Y el método de un pago del pedido. Al cambiar el
// método, el pago se re-enruta a la cuenta correcta (efectivo → caja de la
// sede del pedido; electrónicos → su cuenta global), para que el flujo de
// caja quede cuadrado.

export async function editarPagoAction(
  pagoId: string,
  data: { monto: number; metodo: MetodoPago }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo los administradores pueden editar pagos' }
  if (!data.monto || data.monto <= 0) return { ok: false, error: 'El monto debe ser mayor a cero' }

  const adminClient = createAdminClient()

  const { data: pago } = await adminClient
    .from('pagos')
    .select('monto, metodo, pedido:pedidos(sede_id)')
    .eq('id', pagoId)
    .single()

  if (!pago) return { ok: false, error: 'Pago no encontrado' }

  const sedeId = (Array.isArray((pago as any).pedido) ? (pago as any).pedido[0] : (pago as any).pedido)?.sede_id ?? null
  const cuentaId = await cuentaIdPorMetodo(adminClient, data.metodo, sedeId)

  const { error } = await adminClient
    .from('pagos')
    .update({ monto: data.monto, metodo: data.metodo, cuenta_id: cuentaId })
    .eq('id', pagoId)

  if (error) return { ok: false, error: error.message }

  const cambios: Array<{ campo: string; antes: string; ahora: string }> = []
  if (pago.monto !== data.monto)   cambios.push({ campo: 'monto', antes: String(pago.monto), ahora: String(data.monto) })
  if (pago.metodo !== data.metodo) cambios.push({ campo: 'metodo', antes: pago.metodo, ahora: data.metodo })
  for (const c of cambios) {
    await adminClient.from('historial_cambios').insert({
      tabla:          'pagos',
      registro_id:    pagoId,
      campo:          c.campo,
      valor_anterior: c.antes,
      valor_nuevo:    c.ahora,
      usuario_id:     sesion.id,
    })
  }

  return { ok: true }
}

// ─── Costo manual del pedido (solo admin) ─────────────────────────────────────
// Para pedidos sin compra asignada ni salida de inventario: el admin digita el
// costo total y la ganancia se calcula con ese valor. null = volver al
// costo automático.

export async function asignarCostoManualAction(
  pedidoId: string,
  costo: number | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede asignar el costo' }
  if (costo !== null && (isNaN(costo) || costo < 0)) return { ok: false, error: 'Costo inválido' }

  const adminClient = createAdminClient()

  const { data: pedido } = await adminClient
    .from('pedidos')
    .select('costo_manual')
    .eq('id', pedidoId)
    .single()
  if (!pedido) return { ok: false, error: 'Pedido no encontrado' }

  const { error } = await adminClient
    .from('pedidos')
    .update({ costo_manual: costo })
    .eq('id', pedidoId)
  if (error) return { ok: false, error: error.message }

  await adminClient.from('historial_cambios').insert({
    tabla:          'pedidos',
    registro_id:    pedidoId,
    campo:          'costo_manual',
    valor_anterior: pedido.costo_manual != null ? String(pedido.costo_manual) : null,
    valor_nuevo:    costo != null ? String(costo) : null,
    usuario_id:     sesion.id,
  })

  // Cuadre de inventario: si la venta de este pedido sacó mercancía que nunca
  // ENTRÓ al sistema (stock en negativo), ponerle el costo manual también
  // registra la entrada que falta para que el stock quede en 0 y no en −1.
  // Solo se compensa el faltante real: nunca se infla stock que estaba bien.
  if (costo !== null) {
    const { data: salidas } = await adminClient
      .from('movimientos_inventario')
      .select('articulo_id, talla, sede_id, delta')
      .eq('pedido_id', pedidoId)
      .eq('tipo', 'salida')

    const grupos = new Map<string, { articulo_id: string; talla: string | null; sede_id: string; unidades: number }>()
    for (const m of (salidas ?? []) as Array<{ articulo_id: string; talla: string | null; sede_id: string; delta: number }>) {
      const clave = `${m.articulo_id}|${m.talla ?? ''}|${m.sede_id}`
      const g = grupos.get(clave) ?? { articulo_id: m.articulo_id, talla: m.talla, sede_id: m.sede_id, unidades: 0 }
      g.unidades += Math.abs(m.delta || 0)
      grupos.set(clave, g)
    }

    if (grupos.size > 0) {
      const { data: itemsPed } = await adminClient
        .from('pedido_items').select('cantidad').eq('pedido_id', pedidoId)
      const unidadesPedido = (itemsPed ?? []).reduce((s, it: any) => s + (it.cantidad || 1), 0) || 1
      const costoUnit = Math.round(costo / unidadesPedido)

      for (const g of grupos.values()) {
        let q = adminClient
          .from('movimientos_inventario')
          .select('delta')
          .eq('articulo_id', g.articulo_id)
          .eq('sede_id', g.sede_id)
          .limit(5000)
        q = g.talla === null ? q.is('talla', null) : q.eq('talla', g.talla)
        const { data: movs } = await q
        const stock = (movs ?? []).reduce((s, m: any) => s + (m.delta || 0), 0)
        if (stock >= 0) continue

        const entrada = Math.min(g.unidades, -stock)
        await adminClient.from('movimientos_inventario').insert({
          articulo_id:        g.articulo_id,
          talla:              g.talla,
          sede_id:            g.sede_id,
          delta:              entrada,
          tipo:               'entrada',
          pedido_id:          pedidoId,
          costo_unitario_cop: costoUnit,
          usuario_id:         sesion.id,
          notas:              'Cuadre por costo manual: mercancía vendida sin ingreso previo',
        })
      }
    }
  }

  revalidatePath(`/pedidos/${pedidoId}`)
  revalidatePath('/ganancias')
  revalidatePath('/inventario')
  return { ok: true }
}

// Costo manual de UN producto del pedido (solo admin): se digita en la tabla de
// productos del detalle. La ganancia suma estos costos con los de compras
// asignadas y salidas de inventario; null = quitar el costo del producto.
export async function asignarCostoItemAction(
  itemId: string,
  costo: number | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede asignar el costo' }
  if (costo !== null && (isNaN(costo) || costo < 0)) return { ok: false, error: 'Costo inválido' }

  const adminClient = createAdminClient()

  const { data: item } = await adminClient
    .from('pedido_items')
    .select('pedido_id, costo_manual')
    .eq('id', itemId)
    .single()
  if (!item) return { ok: false, error: 'Producto no encontrado' }

  const { error } = await adminClient
    .from('pedido_items')
    .update({ costo_manual: costo })
    .eq('id', itemId)
  if (error) return { ok: false, error: error.message }

  await adminClient.from('historial_cambios').insert({
    tabla:          'pedido_items',
    registro_id:    itemId,
    campo:          'costo_manual',
    valor_anterior: item.costo_manual != null ? String(item.costo_manual) : null,
    valor_nuevo:    costo != null ? String(costo) : null,
    usuario_id:     sesion.id,
  })

  revalidatePath(`/pedidos/${item.pedido_id}`)
  revalidatePath('/ganancias')
  return { ok: true }
}

// ─── Eliminar pedido ──────────────────────────────────────────────────────────

export type EliminarPedidoResult =
  | { ok: true }
  | { ok: false; error: string }

export async function eliminarPedidoAction(pedidoId: string): Promise<EliminarPedidoResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: usuario } = await supabase
    .from('usuarios')
    .select('rol')
    .eq('id', user.id)
    .single()

  if (usuario?.rol !== 'admin') return { ok: false, error: 'Solo los administradores pueden eliminar pedidos' }

  const adminClient = createAdminClient()

  // Candado (21-ago-2026): eliminar borra los pagos en cascada, y si eran plata
  // real el ingreso desaparece del flujo de caja pero el dinero físico sigue en
  // la cuenta → descuadre sin rastro. Un pedido con abonos reales o facturado
  // NO se elimina hasta resolver la plata.
  const [{ data: pedido }, { data: pagosReales }] = await Promise.all([
    adminClient.from('pedidos').select('numero_orden, factura_id').eq('id', pedidoId).maybeSingle(),
    adminClient.from('pagos').select('monto').eq('pedido_id', pedidoId)
      .eq('anulado', false).neq('metodo', 'credito'),
  ])
  if (!pedido) return { ok: false, error: 'Pedido no encontrado' }

  if (pedido.factura_id) {
    return {
      ok: false,
      error: 'Este pedido está FACTURADO. Anula primero la factura (ahí se revierten sus pagos) y luego sí podrás eliminarlo.',
    }
  }

  const totalAbonos = (pagosReales ?? []).reduce((s, p) => s + (p.monto ?? 0), 0)
  if (totalAbonos > 0) {
    return {
      ok: false,
      error: `Este pedido tiene $${totalAbonos.toLocaleString('es-CO')} en abonos reales — si lo eliminas, esa plata desaparece del flujo de caja y la cuenta queda descuadrada. Primero resuelve el abono: devuélvelo al cliente (como gasto), pásalo a bono, o anúlalo desde el perfil del cliente si fue un error. Después podrás eliminar el pedido.`,
    }
  }

  const { error } = await adminClient
    .from('pedidos')
    .delete()
    .eq('id', pedidoId)

  if (error) return { ok: false, error: error.message }

  redirect('/pedidos')
}

export type PedidoPorEntregar = {
  id: string
  numero_orden: string
  cliente_nombre: string
  estado: EstadoPedido
  total: number
  total_pagado: number
  fecha_creacion: string
  sede_codigo: string
}

// Pedidos de un asesor que faltan por entregar (ni entregados ni cancelados).
// Para la ventana del dashboard "Por entregar".
export async function pedidosPorEntregarAction(asesorId: string): Promise<PedidoPorEntregar[]> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('vista_pedidos_asesor')
    .select('id, numero_orden, cliente_nombre, estado, total, total_pagado, fecha_creacion, sede_codigo')
    .eq('asesor_id', asesorId)
    .not('estado', 'in', '("entregado","cancelado")')
    .order('fecha_creacion', { ascending: true })
    .limit(300)
  return (data ?? []) as PedidoPorEntregar[]
}

export type SepararPedidoResult =
  | { ok: true; partes: string[] }
  | { ok: false; error: string }

// Separa un pedido de varios artículos en un pedido por artículo
// (TR6835 → TR6835-1, TR6835-2, …) para facturar/enviar solo lo que ya llegó.
// El RPC reparte los abonos entre las partes sin mover un peso de la caja y
// se lleva las compras ya asignadas a la parte de su artículo.
export async function separarPedidoAction(pedidoId: string): Promise<SepararPedidoResult> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos para separar pedidos' }
  const supabase = await createClient()

  try {
    const { data, error } = await supabase.rpc('separar_pedido_por_articulos', { p_pedido_id: pedidoId })
    if (error) return { ok: false, error: error.message }
    revalidatePath('/pedidos')
    revalidatePath('/pedidos/galeria')
    revalidatePath('/facturacion')
    return { ok: true, partes: ((data as any)?.partes ?? []) as string[] }
  } catch {
    return { ok: false, error: 'No se pudo separar el pedido. Recarga la página (F5) e intenta de nuevo.' }
  }
}

export type CambiarEstadoPrendaResult =
  | { ok: true; ref: string }
  | { ok: false; error: string }

// Cambia el estado de UNA prenda sin tocar las demás (mig. 205): el pedido
// sigue siendo uno y su estado pasa a ser el de su prenda más atrasada. Pedido
// de Johan/Ronaldo: las prendas llegan en tiempos distintos. Cancelar una sola
// prenda sí separa el pedido, porque cambia la plata (cancelar_prenda_parte).
export async function cambiarEstadoPrendaAction(
  pedidoId: string,
  itemId: string,
  nuevoEstado: EstadoPedido
): Promise<CambiarEstadoPrendaResult> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos' }
  const supabase = await createClient()

  const { data: pedido } = await supabase
    .from('pedidos')
    .select('id, numero_orden, estado, sede_id, factura_id')
    .eq('id', pedidoId)
    .single()
  if (!pedido || !puedeAccederSede(sesion, pedido.sede_id)) {
    return { ok: false, error: 'Sin acceso a este pedido' }
  }
  if (nuevoEstado === 'entregado') {
    return { ok: false, error: 'Entregar se hace desde el pedido completo (requiere factura), no por prenda.' }
  }

  let prendas: PrendaPedido[]
  try {
    prendas = await prendasDePedido(supabase, pedidoId)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const itemIdx = prendas.findIndex(p => p.id === itemId)
  if (itemIdx < 0) return { ok: false, error: 'La pantalla está desactualizada — recarga la página.' }
  const prenda = prendas[itemIdx]
  const ref = prendas.length > 1 ? `${pedido.numero_orden}-${itemIdx + 1}` : pedido.numero_orden

  if (!puedeTransicionar(prenda.estado as EstadoPedido, nuevoEstado, sesion.rol)) {
    return { ok: false, error: `Transición inválida: ${prenda.estado} → ${nuevoEstado}` }
  }

  if (nuevoEstado !== 'cancelado') {
    const { error } = await supabase.rpc('cambiar_estado_prendas', {
      p_pedido_id:    pedidoId,
      p_item_ids:     [itemId],
      p_nuevo_estado: nuevoEstado,
      p_usuario_id:   sesion.id,
    })
    if (error) return { ok: false, error: error.message }
    revalidatePath('/pedidos')
    revalidatePath('/pedidos/galeria')
    revalidatePath(`/pedidos/${pedidoId}`)
    return { ok: true, ref }
  }

  // ── Cancelar SOLO esta prenda: separa el pedido y cancela su parte ──────────
  if (pedido.factura_id) {
    return { ok: false, error: 'El pedido ya está facturado — no se puede cancelar una sola prenda.' }
  }
  if (prendas.length === 1) {
    return { ok: false, error: 'Este pedido tiene una sola prenda — cancélalo completo desde su detalle.' }
  }

  // Los abonos del cliente deben caber en las prendas que siguen vivas — si
  // abonó más que lo que queda, primero hay que devolver o anular la
  // diferencia. (El RPC cancelar_prenda_parte lo revalida en la transacción;
  // este chequeo temprano evita separar el pedido en vano.)
  const [{ data: itemsPrecio, error: errItems }, { data: pagosPed, error: errPagos }] = await Promise.all([
    supabase.from('pedido_items').select('id, precio_venta, cantidad').eq('pedido_id', pedidoId).order('id'),
    supabase.from('pagos').select('monto, metodo').eq('pedido_id', pedidoId).eq('anulado', false),
  ])
  if (errItems) return { ok: false, error: `No se pudieron leer las prendas: ${errItems.message}` }
  if (errPagos) return { ok: false, error: `No se pudieron leer los abonos: ${errPagos.message}` }
  const abonosReales = ((pagosPed ?? []) as Array<{ monto: number; metodo: string }>)
    .filter(p => p.metodo !== 'credito')
    .reduce((s, p) => s + (p.monto || 0), 0)
  const valorRestante = ((itemsPrecio ?? []) as Array<{ id: string; precio_venta: number; cantidad: number }>)
    .reduce((s, it) => it.id === itemId ? s : s + it.precio_venta * it.cantidad, 0)
  if (abonosReales > valorRestante) {
    return {
      ok: false,
      error: `El cliente tiene abonados $${abonosReales.toLocaleString('es-CO')} y las prendas que quedan valen $${valorRestante.toLocaleString('es-CO')} — anula o devuelve la diferencia antes de cancelar esta prenda.`,
    }
  }

  const { data, error } = await supabase.rpc('separar_pedido_por_articulos', { p_pedido_id: pedidoId })
  if (error) return { ok: false, error: `No se pudo separar el pedido: ${error.message}` }
  const partes = ((data as { partes?: string[] } | null)?.partes ?? []) as string[]
  const numeroParte = partes[itemIdx] ?? `${pedido.numero_orden}-${itemIdx + 1}`
  const { data: parte, error: errParte } = await supabase
    .from('pedidos')
    .select('id')
    .eq('numero_orden', numeroParte)
    .single()
  if (errParte || !parte) return { ok: false, error: `Se separó, pero no se encontró la parte ${numeroParte}` }

  // Todo en UNA transacción (mig. 189): mueve los abonos a las partes vivas,
  // libera la compra asignada (vuelve al stock si ya llegó) y cancela la
  // parte por el flujo oficial. Si algo no cuadra, falla completo sin tocar
  // nada — jamás queda plata a medio mover.
  const { error: errCancelar } = await supabase.rpc('cancelar_prenda_parte', {
    p_parte_id:   parte.id,
    p_usuario_id: sesion.id,
  })
  if (errCancelar) return { ok: false, error: errCancelar.message }

  revalidatePath('/pedidos')
  revalidatePath('/pedidos/galeria')
  revalidatePath('/inventario')
  return { ok: true, ref: numeroParte }
}

export type MarcarLlegadaPrendasResult =
  | { ok: true; partes: string[] }
  | { ok: false; error: string }

// Marca la llegada a Bucaramanga de SOLO las prendas elegidas de un pedido
// (índices de la galería, 0 = primera). Las demás siguen en camino; el pedido
// queda en el estado de su prenda más atrasada.
export async function marcarLlegadaPrendasAction(
  pedidoId: string,
  itemIdxs: number[],
): Promise<MarcarLlegadaPrendasResult> {
  const sesion = await getSesion()
  if (sesion.rol === 'visor') return { ok: false, error: 'Sin permisos' }
  if (itemIdxs.length === 0) return { ok: false, error: 'Sin prendas seleccionadas' }
  const supabase = await createClient()

  const { data: pedido } = await supabase
    .from('pedidos')
    .select('id, numero_orden, sede_id')
    .eq('id', pedidoId)
    .single()
  if (!pedido || !puedeAccederSede(sesion, pedido.sede_id)) {
    return { ok: false, error: 'Sin acceso a este pedido' }
  }

  let prendas: PrendaPedido[]
  try {
    prendas = await prendasDePedido(supabase, pedidoId)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (itemIdxs.some(i => i < 0 || i >= prendas.length)) {
    return { ok: false, error: 'La galería está desactualizada — recarga la página.' }
  }

  const ref = (i: number) => prendas.length > 1 ? `${pedido.numero_orden}-${i + 1}` : pedido.numero_orden
  const aMover = itemIdxs.filter(i => EN_CAMINO.includes(prendas[i].estado))

  if (aMover.length > 0) {
    const { error } = await supabase.rpc('cambiar_estado_prendas', {
      p_pedido_id:    pedidoId,
      p_item_ids:     aMover.map(i => prendas[i].id),
      p_nuevo_estado: 'bucaramanga',
      p_usuario_id:   sesion.id,
    })
    if (error) return { ok: false, error: error.message }
  }

  revalidatePath('/pedidos')
  revalidatePath('/pedidos/galeria')
  return { ok: true, partes: aMover.map(ref) }
}

// Cambiar el asesor de un pedido (solo admin): corrige pedidos registrados
// bajo el asesor equivocado — el ranking y las metas del mes le cuentan la
// venta al asesor correcto. Si el pedido es una venta local (VL) facturada,
// la factura también pasa al asesor nuevo para que ambos queden iguales.
// Los pagos ya registrados no se tocan: cada abono es de quien lo recibió.
export async function cambiarAsesorPedidoAction(
  pedidoId: string,
  nuevoAsesorId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sesion = await getSesion()
  if (sesion.rol !== 'admin') return { ok: false, error: 'Solo el administrador puede cambiar el asesor' }
  if (!nuevoAsesorId) return { ok: false, error: 'Selecciona el asesor' }
  const admin = createAdminClient()

  const { data: pedido } = await admin
    .from('pedidos')
    .select('id, asesor_id, tipo, factura_id')
    .eq('id', pedidoId)
    .maybeSingle()
  if (!pedido) return { ok: false, error: 'Pedido no encontrado' }
  if (pedido.asesor_id === nuevoAsesorId) return { ok: true }

  const { data: usuarios } = await admin
    .from('usuarios')
    .select('id, nombre, rol, activo')
    .in('id', [pedido.asesor_id, nuevoAsesorId].filter(Boolean) as string[])
  const nuevo = usuarios?.find(u => u.id === nuevoAsesorId)
  if (!nuevo || !nuevo.activo || nuevo.rol === 'visor') {
    return { ok: false, error: 'El asesor seleccionado no es válido' }
  }

  const { error } = await admin
    .from('pedidos')
    .update({ asesor_id: nuevoAsesorId, fecha_actualizacion: new Date().toISOString() })
    .eq('id', pedidoId)
  if (error) return { ok: false, error: error.message }

  // Venta local facturada: la factura lleva el mismo asesor que su pedido VL.
  if (pedido.tipo === 'venta_inmediata' && pedido.factura_id) {
    await admin
      .from('facturas')
      .update({ asesor_id: nuevoAsesorId, actualizado_en: new Date().toISOString() })
      .eq('id', pedido.factura_id)
  }

  // En el historial van los NOMBRES (no los ids) para que el detalle se lea bien.
  await admin.from('historial_cambios').insert({
    tabla:          'pedidos',
    registro_id:    pedidoId,
    campo:          'asesor',
    valor_anterior: usuarios?.find(u => u.id === pedido.asesor_id)?.nombre ?? null,
    valor_nuevo:    nuevo.nombre,
    usuario_id:     sesion.id,
  })

  revalidatePath(`/pedidos/${pedidoId}`)
  revalidatePath('/pedidos')
  revalidatePath('/dashboard')
  return { ok: true }
}
