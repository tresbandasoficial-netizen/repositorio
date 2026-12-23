import { NextResponse, type NextRequest } from 'next/server'
import { conToken } from '@/lib/supabase/token'
import { esAdminActivo, usuarioDelToken } from '@/lib/mcp/auth'
import { HERRAMIENTAS_MCP, llamarHerramienta } from '@/lib/mcp/herramientas'

// Servidor MCP para conectar ChatGPT con Tres Bandas (Streamable HTTP, sin
// estado: cada POST trae un mensaje JSON-RPC y responde JSON). Entra solo un
// administrador activo que autorizó la conexión en /oauth/consent.

export const maxDuration = 60

const VERSIONES = ['2025-11-25', '2025-06-18', '2025-03-26']

type Mensaje = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const respuesta = (id: Mensaje['id'], result: unknown) => NextResponse.json({ jsonrpc: '2.0', id, result })
const fallo = (id: Mensaje['id'], code: number, message: string, status = 200) =>
  NextResponse.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, { status })

export async function POST(request: NextRequest) {
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  const usuarioId = token ? await usuarioDelToken(token) : null
  if (!token || !usuarioId) {
    const meta = `${request.nextUrl.origin}/.well-known/oauth-protected-resource/api/mcp`
    return NextResponse.json({ error: 'No autorizado' }, {
      status: 401,
      headers: { 'WWW-Authenticate': `Bearer resource_metadata="${meta}"${token ? ', error="invalid_token"' : ''}` },
    })
  }
  if (!(await esAdminActivo(usuarioId))) return NextResponse.json({ error: 'Solo administradores' }, { status: 403 })

  let m: Mensaje
  try {
    m = await request.json()
  } catch {
    return fallo(null, -32700, 'JSON inválido', 400)
  }
  if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.method !== 'string') {
    return fallo(null, -32600, 'Mensaje inválido', 400)
  }
  // Notificaciones (sin id): se aceptan y no llevan respuesta.
  if (m.id === undefined) return new NextResponse(null, { status: 202 })

  switch (m.method) {
    case 'initialize': {
      const pedida = String(m.params?.protocolVersion ?? '')
      return respuesta(m.id, {
        protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'tres-bandas', version: '1.0.0' },
        instructions:
          'Sistema de Tres Bandas, tienda de ropa y tenis en Colombia: Bucaramanga (TR), Santa Rosa (SR) y Cúcuta (CR). ' +
          'Valores en pesos colombianos. Responde en español y nunca inventes cifras. ' +
          'TR8809-2 es la prenda 2 del pedido TR8809. ' +
          'Tienes acceso total a los datos con consultar_datos (leer) y modificar_datos (cambiar). ' +
          'Antes de cambiar algo, consulta el registro exacto y cambia solo lo que el usuario pidió.',
      })
    }
    case 'ping':
      return respuesta(m.id, {})
    case 'tools/list':
      return respuesta(m.id, { tools: HERRAMIENTAS_MCP })
    case 'tools/call': {
      const nombre = String(m.params?.name ?? '')
      const entrada = (m.params?.arguments ?? {}) as Record<string, unknown>
      const r = await conToken(token, () => llamarHerramienta(nombre, entrada, usuarioId))
      console.log('[mcp]', nombre, usuarioId, r.error ? 'error' : 'ok')
      return respuesta(m.id, { content: [{ type: 'text', text: r.texto }], isError: r.error })
    }
    default:
      return fallo(m.id, -32601, `Método no disponible: ${m.method}`)
  }
}

// Sin canal de eventos ni sesiones.
export function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}
