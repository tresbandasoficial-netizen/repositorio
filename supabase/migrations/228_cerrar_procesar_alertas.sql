-- Migration 228: procesar_alertas solo la ejecuta el servidor o un usuario con sesión
--
-- Va después de la 227: había que publicar primero el cron de alertas con el
-- cliente de servicio (app/api/cron/alertas/route.ts).
revoke execute on function public.procesar_alertas() from public, anon;
