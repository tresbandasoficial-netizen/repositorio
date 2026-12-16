'use server'

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { esAdminActivo, esChatGPT } from '@/lib/mcp/auth'

export async function decidirConexion(form: FormData) {
  const id = String(form.get('authorization_id') ?? '')
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!id || !user || !(await esAdminActivo(user.id))) redirect('/')

  // Se vuelve a revisar a quién se le da el permiso: no basta con la pantalla.
  const { data: detalle, error: errDetalle } = await supabase.auth.oauth.getAuthorizationDetails(id)
  if (errDetalle || !detalle) throw new Error('La solicitud venció. Vuelve a ChatGPT e intenta otra vez.')
  const destino = 'authorization_id' in detalle ? detalle.redirect_uri : detalle.redirect_url
  if (!esChatGPT(destino)) throw new Error('Esta solicitud no viene de ChatGPT.')

  const opciones = { skipBrowserRedirect: true }
  const { data, error } = form.get('decision') === 'si'
    ? await supabase.auth.oauth.approveAuthorization(id, opciones)
    : await supabase.auth.oauth.denyAuthorization(id, opciones)
  if (error || !data) throw new Error(`No se pudo completar: ${error?.message ?? 'sin respuesta'}`)
  redirect(data.redirect_url)
}
