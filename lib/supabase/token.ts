import { AsyncLocalStorage } from 'node:async_hooks'

// Token del usuario cuando la petición no trae cookie (conexión con ChatGPT).
// Vive solo durante esa petición; createClient() lo toma de aquí, así las
// acciones de siempre corren con la sesión de quien autorizó la conexión.
const almacen = new AsyncLocalStorage<string>()

export const conToken = <T>(token: string, fn: () => Promise<T>): Promise<T> => almacen.run(token, fn)
export const tokenActual = (): string | undefined => almacen.getStore()
