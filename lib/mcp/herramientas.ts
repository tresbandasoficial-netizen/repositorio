import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { terminoBusquedaSeguro } from '@/lib/utils/busqueda'
import { TOOLS, ESTADOS_CHAT, ejecutarHerramienta } from '@/lib/asistente/herramientas'
import { HERRAMIENTAS as CONSULTAS, ejecutar as ejecutarConsulta } from '@/lib/whatsapp/asistente'

// Lo que ChatGPT puede usar. Además de las herramientas de la página, tiene
// acceso total a los datos por SQL (pedido por el dueño el 23-dic-2026,
// mig. 224): corre con el rol chatgpt_sql, sin auth ni respaldos, sin cambiar
// la estructura, y cada sentencia queda en mcp_sql_log.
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

const REGLAS_SQL =
  'Base Postgres (Supabase) de Tres Bandas, esquema public. Una sola sentencia por llamada. ' +
  'Para ver tablas y columnas: select table_name, column_name, data_type from information_schema.columns where table_schema = \'public\' order by table_name, ordinal_position. ' +
  'Reglas del negocio: las ventas se cuentan con pedidos.total (no con facturas); los abonos viven en pagos (de pedidos) y pagos_factura (de facturas); ' +
  'un abono se elimina poniendo anulado = true, nunca con DELETE; los pagos anulados no cuentan; el estado de cada prenda está en pedido_items.estado. ' +
  'Sedes: TR Bucaramanga, SR Santa Rosa, CR Cúcuta. Valores en pesos colombianos.'

const CONSULTAR_DATOS = {
  name: 'consultar_datos',
  description: 'Consulta cualquier dato del sistema con una sentencia SELECT (solo lectura, máximo 500 filas; usa sum/count para totales). ' + REGLAS_SQL,
  input_schema: {
    type: 'object' as const,
    properties: { sql: { type: 'string', description: 'Una sentencia SELECT' } },
    required: ['sql'],
  },
}

const MODIFICAR_DATOS = {
  name: 'modificar_datos',
  description: 'Cambia datos del sistema con una sentencia INSERT, UPDATE o DELETE (o SELECT para llamar una función del sistema, p. ej. select recalcular_factura(id)). ' +
    'Primero consulta el registro exacto con consultar_datos; usa WHERE por id y RETURNING para mostrar qué cambió. ' +
    'Si el usuario ya dijo qué cambiar, hazlo sin pedir confirmación y dile qué cambió; pregunta solo si no está claro cuál registro es. ' +
    'Nunca cambies registros que el usuario no pidió. ' + REGLAS_SQL,
  input_schema: {
    type: 'object' as const,
    properties: { sql: { type: 'string', description: 'Una sentencia INSERT, UPDATE, DELETE o SELECT' } },
    required: ['sql'],
  },
}

// Corre el SQL con el rol chatgpt_sql (mig. 224) y lo deja en la bitácora
// antes de ejecutarlo, para que quede rastro aunque falle.
async function sqlDirecto(tipo: 'consulta' | 'cambio', sql: string, usuarioId: string) {
  if (typeof sql !== 'string' || !sql.trim()) return { texto: 'ERROR: falta el SQL.', error: true }
  const admin = createAdminClient()
  const { data: log, error: errLog } = await admin.from('mcp_sql_log')
    .insert({ usuario_id: usuarioId, tipo, sql }).select('id').single()
  if (errLog) throw new Error(`No se pudo registrar la sentencia: ${errLog.message}`)

  const { data, error } = await admin.rpc(tipo === 'consulta' ? 'mcp_consultar_sql' : 'mcp_modificar_sql', { p_sql: sql })
  const filas = error ? null : Number((data as any)?.cantidad ?? (data as any)?.afectadas ?? 0)
  const { error: errFin } = await admin.from('mcp_sql_log')
    .update({ ok: !error, filas, error: error?.message ?? null }).eq('id', log.id)
  if (errFin) console.error('[mcp] bitácora', errFin.message)

  if (error) return { texto: `ERROR: ${error.message}`, error: true }
  return { texto: JSON.stringify(data), error: false }
}

const soloLectura = (nombre: string) => nombre !== 'cambiar_estado' && nombre !== 'modificar_datos'

export const HERRAMIENTAS_MCP = [
  ...CONSULTAS.filter(t => DE_CONSULTAS.includes(t.name)),
  BUSCAR_PEDIDOS,
  ...TOOLS.filter(t => DEL_ASISTENTE.includes(t.name)),
  CONSULTAR_DATOS,
  MODIFICAR_DATOS,
].map(t => ({
  name: t.name,
  description: soloLectura(t.name) || t.name === 'modificar_datos'
    ? t.description
    : `${t.description} Si el usuario ya dijo qué pedido y a qué estado, hazlo sin pedir confirmación y dile qué cambió. Pregunta solo si falta el pedido, el estado o la prenda; nunca los supongas ni cambies pedidos que no nombró.`,
  inputSchema: t.input_schema,
  // El dueño pidió que los cambios de estado no pidan confirmación. Si ChatGPT
  // pregunta o no en pantalla depende del permiso del complemento en su cuenta.
  annotations: { readOnlyHint: soloLectura(t.name), destructiveHint: t.name === 'modificar_datos', openWorldHint: false },
}))

export async function llamarHerramienta(nombre: string, entrada: Record<string, unknown>, usuarioId: string): Promise<{ texto: string; error: boolean }> {
  try {
    if (nombre === 'consultar_datos') return await sqlDirecto('consulta', entrada.sql as string, usuarioId)
    if (nombre === 'modificar_datos') return await sqlDirecto('cambio', entrada.sql as string, usuarioId)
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
