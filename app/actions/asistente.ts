'use server'

import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@/lib/supabase/server'
import { getSesion } from '@/lib/auth/acceso'
import { METODO_PAGO_LABELS, METODOS_PAGO } from '@/types'
import { clientesConDeudaOculta } from '@/lib/auth/deuda-oculta'
import { TOOLS, ejecutarHerramienta } from '@/lib/asistente/herramientas'

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

// Para guardar algo, el mensaje anterior tuvo que terminar en "¿Confirmas?" y la
// respuesta ser un sí. Lo revisa el código, no el modelo.
const ES_UN_SI = /^\s*(s[ií]|ok|okay|dale|listo|claro|correcto|confirm\w*|hazlo|h[aá]gale|de una)(?![\wáéíóúñ])/i

export type MensajeChat = { role: 'user' | 'assistant'; content: string }

// ─── Contexto de pedidos pendientes (resumen liviano) ─────────────────────────

async function getPedidosPendientes() {
  const supabase = await createClient()
  const { data } = await supabase
    .from('vista_pedidos_asesor')
    .select(
      'cliente_id,numero_orden,estado,total,total_pagado,en_alerta,es_zombie,' +
      'tipo_entrega,fecha_creacion,fecha_actualizacion,' +
      'sede_codigo,cliente_nombre,cliente_telefono,asesor_nombre,notas'
    )
    .not('estado', 'in', '("entregado","cancelado")')
    .order('fecha_creacion', { ascending: true })
    .limit(120)
  return data ?? []
}

function formatearContexto(pedidos: any[], deudaOculta: string[] = []) {
  const hoy = new Date()
  return pedidos.map(p => {
    const dias = Math.floor((hoy.getTime() - new Date(p.fecha_creacion).getTime()) / 86400000)
    const saldo = p.total - p.total_pagado
    const flags = [p.en_alerta && 'ALERTA', p.es_zombie && 'ZOMBIE', dias > 7 && `${dias}días`].filter(Boolean).join(',')
    // Clienta cuya deuda este usuario no debe ver: no se menciona su saldo.
    const textoSaldo = deudaOculta.includes(p.cliente_id)
      ? 'saldo:no disponible'
      : saldo > 0 ? `saldo:$${saldo.toLocaleString('es-CO')}` : 'PAGADO'
    return [
      `[${p.numero_orden}]`, p.cliente_nombre, p.cliente_telefono,
      `estado:${p.estado}`, `total:$${p.total.toLocaleString('es-CO')}`,
      textoSaldo,
      `dias:${dias}`, `asesor:${p.asesor_nombre}`, p.sede_codigo,
      p.tipo_entrega === 'domicilio' ? 'DOMI' : 'SEDE',
      flags || null, p.notas ? `nota:"${p.notas}"` : null,
    ].filter(Boolean).join(' | ')
  }).join('\n')
}

// ─── System prompt ────────────────────────────────────────────────────────────

const SYSTEM = `Eres el asistente interno de Tres Bandas, tienda de ropa y calzado en Bucaramanga, Colombia, con sedes TR (Bucaramanga), CR (Cúcuta) y SR (Santa Rosa).

Puedes hacer lo siguiente usando las herramientas disponibles:
- Consultar detalles completos de cualquier pedido (buscar_pedido)
- Cambiar el estado de un pedido (cambiar_estado)
- Registrar pagos y abonos (registrar_pago)
- Agregar notas a pedidos (agregar_nota)
- Crear facturas para pedidos (crear_factura)
- Crear domicilios sin factura para mandados, cambios o encargos (crear_domicilio)

REGLA PRINCIPAL: antes de guardar cualquier cosa, busca el pedido, di exactamente qué vas a hacer (número, cliente, prendas, valores, método de pago) y termina con "¿Confirmas?". Ejecuta solo cuando el usuario responda que sí. Si responde con un cambio, vuelve a decir cómo queda y pregunta otra vez. Nunca digas que algo quedó hecho si la herramienta no lo confirmó; si devuelve un error, dilo tal cual.
Si falta un dato (método de pago, cuánto pagó, qué prenda), pregúntalo: no lo adivines.

Facturar: el pedido queda entregado. Si hay saldo, pregunta cuánto paga y por qué medio, o si queda a crédito. Desde el chat solo se factura con entrega en tienda y sin descuento: si es domicilio, envío o lleva descuento, dile que lo haga en la pantalla Facturar. Usa crear_domicilio SOLO para mandados o encargos que no son una venta.

No puedes cancelar pedidos, anular facturas ni borrar o modificar pagos: eso se hace en la pantalla del pedido o de la factura.

Estados del pedido: pendiente → comprado → usa (en camino desde Estados Unidos) → bucaramanga (llegó a Bucaramanga) → santa_rosa (llegó a Santa Rosa) → entregado. Un pedido con varias prendas lleva un estado por prenda: TR8809-2 es la prenda 2 del pedido TR8809.

Métodos de pago disponibles: ${METODOS_PAGO.map(m => `${m} (${METODO_PAGO_LABELS[m]})`).join(', ')}.

Responde siempre en español, de forma directa y concisa. Cuando ejecutes acciones, confirma brevemente qué hiciste y el resultado.`

// ─── Server actions ───────────────────────────────────────────────────────────

function textoDe(r: Anthropic.Message): string {
  const bloque = r.content.find(b => b.type === 'text')
  return bloque && bloque.type === 'text' ? bloque.text : ''
}

function mensajeError(e: any): string {
  const msg = e?.error?.error?.message || e?.message || String(e)
  if (/api[_\s-]?key|authentication|x-api-key/i.test(msg))
    return '⚠️ La API Key de Claude no es válida o no está configurada. Verifica ANTHROPIC_API_KEY en Vercel.'
  if (/credit|billing|quota|insufficient/i.test(msg))
    return '⚠️ La cuenta de Claude no tiene créditos disponibles. Recarga saldo en console.anthropic.com.'
  return `⚠️ No se pudo consultar a Claude: ${msg}`
}

export async function resumenAsistenteAction(): Promise<string> {
  const sesion = await getSesion()
  if (!sesion) return 'Sin acceso.'
  const pedidos = await getPedidosPendientes()
  if (!pedidos.length) return '¡No hay pedidos pendientes! Todo está al día. ✅'
  const hoy = new Intl.DateTimeFormat('es-CO', { dateStyle: 'full' }).format(new Date())
  try {
    const r = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 700,
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: `Hoy es ${hoy}.\n\nPedidos pendientes (${pedidos.length}):\n${formatearContexto(pedidos, clientesConDeudaOculta(sesion.id))}\n\nGenera un resumen ejecutivo: cuántos hay, el estado general, el saldo total por cobrar y qué requiere atención inmediata. Sé directo.`,
      }],
    })
    return textoDe(r)
  } catch (e) { return mensajeError(e) }
}

export async function alertasAsistenteAction(): Promise<string> {
  const sesion = await getSesion()
  if (!sesion) return 'Sin acceso.'
  const pedidos = await getPedidosPendientes()
  if (!pedidos.length) return 'Sin alertas activas.'
  const hoy = new Intl.DateTimeFormat('es-CO', { dateStyle: 'full' }).format(new Date())
  try {
    const r = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: `Hoy es ${hoy}.\n\nPedidos pendientes:\n${formatearContexto(pedidos, clientesConDeudaOculta(sesion.id))}\n\nLista SOLO los casos urgentes: zombies, +7 días sin moverse, enviados +3 días sin confirmar entrega, en alerta. Máximo 6 casos. Por cada uno: número, cliente, motivo y qué hacer.`,
      }],
    })
    return textoDe(r)
  } catch (e) { return mensajeError(e) }
}

export async function chatAsistenteAction(
  pregunta: string,
  historial: MensajeChat[]
): Promise<string> {
  const sesion = await getSesion()
  if (!sesion) return 'Sin acceso.'
  const pedidos = await getPedidosPendientes()
  const hoy = new Intl.DateTimeFormat('es-CO', { dateStyle: 'full' }).format(new Date())
  const ctx = pedidos.length
    ? `${pedidos.length} pedidos pendientes:\n${formatearContexto(pedidos, clientesConDeudaOculta(sesion.id))}`
    : 'Sin pedidos pendientes.'

  // El visor es de solo lectura: solo se le exponen herramientas de consulta.
  const herramientas = sesion.rol === 'visor'
    ? TOOLS.filter(t => t.name === 'buscar_pedido')
    : TOOLS

  const anterior = historial[historial.length - 1]
  const confirmado = anterior?.role === 'assistant' && /¿\s*confirmas/i.test(anterior.content) && ES_UN_SI.test(pregunta)

  const mensajes: Anthropic.MessageParam[] = [
    { role: 'user', content: `Contexto (${hoy}):\n${ctx}` },
    { role: 'assistant', content: 'Entendido, tengo el contexto. ¿En qué te ayudo?' },
    ...historial.map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    { role: 'user', content: pregunta },
  ]

  try {
    let response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1500,
      system: SYSTEM,
      messages: mensajes,
      tools: herramientas,
      tool_choice: { type: 'auto' },
    })

    // Loop agentic: permite múltiples rondas de herramientas (ej: buscar → facturar → domicilio)
    let turnos = 0
    while (response.stop_reason === 'tool_use' && turnos < 6) {
      const toolResults: Anthropic.ToolResultBlockParam[] = []

      for (const block of response.content) {
        if (block.type !== 'tool_use') continue
        const resultado = await ejecutarHerramienta(block.name, block.input as any, confirmado)
          .catch((e: unknown) => `ERROR: ${e instanceof Error ? e.message : String(e)}`)
        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: resultado })
      }

      mensajes.push({ role: 'assistant', content: response.content })
      mensajes.push({ role: 'user', content: toolResults })

      response = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1500,
        system: SYSTEM,
        messages: mensajes,
        tools: herramientas,
        tool_choice: { type: 'auto' },
      })
      turnos++
    }

    return textoDe(response)
  } catch (e) { return mensajeError(e) }
}
