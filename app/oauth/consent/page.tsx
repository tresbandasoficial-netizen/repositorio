import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { esAdminActivo, esChatGPT } from '@/lib/mcp/auth'
import { decidirConexion } from './actions'

export const metadata = { title: 'Conectar ChatGPT – Tres Bandas' }

// Supabase manda aquí al usuario cuando ChatGPT pide permiso para conectarse.
export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string }>
}) {
  const { authorization_id: id } = await searchParams
  if (!id) return <Aviso texto="Falta la solicitud. Vuelve a ChatGPT e intenta conectar otra vez." />

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(`/login?${new URLSearchParams({ siguiente: `/oauth/consent?authorization_id=${encodeURIComponent(id)}` })}`)
  if (!(await esAdminActivo(user.id))) return <Aviso texto="Solo un administrador puede conectar ChatGPT." />

  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(id)
  if (error || !data) return <Aviso texto="La solicitud venció o no es válida. Vuelve a ChatGPT e intenta conectar otra vez." />

  // Ya lo había autorizado antes.
  if (!('authorization_id' in data)) {
    if (!esChatGPT(data.redirect_url)) return <Aviso texto="Esta solicitud no viene de ChatGPT. No se conectó nada." />
    redirect(data.redirect_url)
  }
  if (!esChatGPT(data.redirect_uri)) return <Aviso texto="Esta solicitud no viene de ChatGPT. No se conectó nada." />

  return (
    <Marco>
      <h1 className="text-lg font-bold text-gray-900">¿Conectar ChatGPT con Tres Bandas?</h1>
      <p className="text-sm text-gray-500 mt-1">Entraste como {user.email}</p>
      <div className="mt-5 space-y-4 text-sm text-gray-700">
        <div>
          <p className="font-semibold text-gray-900">Podrá</p>
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li>Ver todos los datos del sistema: pedidos, clientes, pagos, cuentas, gastos, inventario y cartera</li>
            <li>Cambiar, crear o borrar esos datos, sin pedir confirmación</li>
            <li>Cada cambio queda registrado</li>
          </ul>
        </div>
        <div>
          <p className="font-semibold text-gray-900">No está incluido</p>
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li>Contraseñas y usuarios de inicio de sesión</li>
            <li>La copia de seguridad de los pagos</li>
            <li>Cambiar la estructura de la base (crear o borrar tablas)</li>
          </ul>
        </div>
        <p className="text-xs text-gray-500">Lo que consultes desde ChatGPT le llega a OpenAI. Conecta solo si tú lo pediste.</p>
      </div>
      <form action={decidirConexion} className="mt-6 flex gap-3">
        <input type="hidden" name="authorization_id" value={id} />
        <button name="decision" value="no" className="flex-1 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-700 hover:bg-gray-50">
          No conectar
        </button>
        <button name="decision" value="si" className="flex-1 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-bold hover:bg-blue-700">
          Conectar
        </button>
      </form>
    </Marco>
  )
}

function Marco({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-sm border border-gray-100 p-6">{children}</div>
    </main>
  )
}

function Aviso({ texto }: { texto: string }) {
  return <Marco><p className="text-sm text-gray-700">{texto}</p></Marco>
}
