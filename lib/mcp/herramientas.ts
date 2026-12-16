import { createClient } from '@/lib/supabase/server'
import { terminoBusquedaSeguro } from '@/lib/utils/busqueda'
import { TOOLS, ESTADOS_CHAT, ejecutarHerramienta } from '@/lib/asistente/herramientas'
import { HERRAMIENTAS as CONSULTAS, ejecutar as ejecutarConsulta } from '@/lib/whatsapp/asistente'

// Lo que ChatGPT puede usar. Los saldos de cuentas, gastos y compras quedan por
// fuera a propósito, igual que pagos, cancelaciones y todo lo que borre.
const DE_CONSULTAS = ['ventas', 'stock', 'cartera']
const DEL_ASISTENTE = ['buscar_pedido', 'cambiar_estado']

const BUSCAR_PEDIDOS = {
  name: 'buscar_pedidos',
  description: 'Lista pedidos por cliente, estado o sede (los más recientes primero, máximo 25). Para el detalle de uno usa buscar_pedido.',
  input_schema: {
    type: 'object' as const,
    properties: {
      cliente: { type: 'string', description: 'Nombre del cliente o parte de él' },
      estado: { type: 'string', enum: [...ESTADOS_CHAT, 'cancelado'] as string[] },
      sede: { type: 'string', enum: ['TR', 'SR', 'CR'], description: 'TR Bucaramanga, SR Santa Rosa, CR Cúcuta' },
    },
  },
}

async function buscarPedidos(e: { cliente?: string; estado?: string; sede?: string }) {
  const supabase = await createClient()
  let q = supabase
    .from('vista_pedidos_asesor')
    .select('numero_orden, cliente_nombre, estado, total, total_pagado, sede_codigo, asesor_nombre, fecha_creacion', { count: 'exact' })
    .order('fecha_creacion', { ascending: false })
    .limit(25)
  const cliente = terminoBusquedaSeguro(e.cliente ?? '')
  if (cliente) q = q.ilike('cliente_nombre', `%${cliente}%`)
  if (e.estado) q = q.eq('estado', e.estado)
  if (e.sede) q = q.eq('sede_codigo', e.sede)
  const { data, error, count } = await q
  if (error) throw new Error(error.message)
  return { total_encontrados: count, pedidos: data }
}

const soloLectura = (nombre: string) => nombre !== 'cambiar_estado'

export const HERRAMIENTAS_MCP = [
  ...CONSULTAS.filter(t => DE_CONSULTAS.includes(t.name)),
  BUSCAR_PEDIDOS,
  ...TOOLS.filter(t => DEL_ASISTENTE.includes(t.name)),
].map(t => ({
  name: t.name,
  description: soloLectura(t.name)
    ? t.description
    : `${t.description} Si el usuario ya dijo qué pedido y a qué estado, hazlo sin pedir confirmación y dile qué cambió. Pregunta solo si falta el pedido, el estado o la prenda; nunca los supongas ni cambies pedidos que no nombró.`,
  inputSchema: t.input_schema,
  // El dueño pidió que los cambios de estado no pidan confirmación. Si ChatGPT
  // pregunta o no en pantalla depende del permiso del complemento en su cuenta.
  annotations: { readOnlyHint: soloLectura(t.name), destructiveHint: false, openWorldHint: false },
}))

export async function llamarHerramienta(nombre: string, entrada: Record<string, unknown>): Promise<{ texto: string; error: boolean }> {
  try {
    if (nombre === 'buscar_pedidos') return { texto: JSON.stringify(await buscarPedidos(entrada)), error: false }
    if (DE_CONSULTAS.includes(nombre)) {
      const r = await ejecutarConsulta(nombre, entrada)
      return { texto: JSON.stringify(r), error: typeof r === 'object' && r !== null && 'error' in r }
    }
    if (DEL_ASISTENTE.includes(nombre)) {
      const texto = await ejecutarHerramienta(nombre, entrada, true)
      return { texto, error: texto.startsWith('ERROR') }
    }
    return { texto: 'Herramienta desconocida.', error: true }
  } catch (e) {
    return { texto: `ERROR: ${e instanceof Error ? e.message : String(e)}`, error: true }
  }
}
