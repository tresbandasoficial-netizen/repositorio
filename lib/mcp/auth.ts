import { createClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'

export const AUTH_SERVER = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1`

// A dónde puede volver la autorización. Cualquier app puede pedir registrarse
// en Supabase; aquí solo se acepta ChatGPT.
export function esChatGPT(uri: string): boolean {
  try {
    const u = new URL(uri)
    return u.protocol === 'https:' && (u.hostname === 'chatgpt.com' || u.hostname === 'chat.openai.com')
  } catch {
    return false
  }
}

// Solo administradores activos.
export async function esAdminActivo(usuarioId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from('usuarios').select('rol, activo').eq('id', usuarioId).maybeSingle()
  if (error) throw new Error(`No se pudo revisar el usuario: ${error.message}`)
  return data?.rol === 'admin' && data.activo === true
}

// Valida el token con Supabase. Exige que lo haya emitido la conexión
// autorizada (client_id), no una sesión normal de la página.
export async function usuarioDelToken(token: string): Promise<string | null> {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data.user) return null
  try {
    const datos = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    if (!datos.client_id) return null
  } catch {
    return null
  }
  return data.user.id
}
