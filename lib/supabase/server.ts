import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { tokenActual } from '@/lib/supabase/token'

export async function createClient() {
  // Conexión con ChatGPT: la sesión llega como token, no como cookie.
  const token = tokenActual()
  if (token) return clienteConToken(token)

  const cookieStore = await cookies()

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // Server component — cookies can't be set here
          }
        },
      },
    }
  )
}

// Mismo cliente y mismos permisos (RLS) del usuario dueño del token.
function clienteConToken(token: string) {
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: { getAll: () => [], setAll: () => {} },
      global: { headers: { Authorization: `Bearer ${token}` } },
    },
  )
  const getUser = supabase.auth.getUser.bind(supabase.auth)
  supabase.auth.getUser = (jwt?: string) => getUser(jwt ?? token)
  return supabase
}
