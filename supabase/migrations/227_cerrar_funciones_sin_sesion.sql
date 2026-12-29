-- Migration 227: nadie sin iniciar sesión puede ejecutar funciones de la base
--
-- Las migraciones 092 y 111 le quitaron EXECUTE a `anon`, pero Postgres le da
-- EXECUTE a PUBLIC en cada función nueva y `anon` lo hereda de ahí. Por eso
-- anular_factura, registrar_pago_*, liquidar_mensajeria, etc. seguían abiertas
-- con la llave pública del navegador. Aquí se le quita a PUBLIC.
--
-- authenticated y service_role tienen su permiso propio en cada función, así
-- que la app no cambia; se comprueba al final y, si faltara alguno, no se aplica.
--
-- procesar_alertas se trata aparte porque la usa un cron.
do $$
declare f record;
begin
  for f in
    select p.oid, p.oid::regprocedure as firma
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and pg_get_userbyid(p.proowner) = 'postgres'
      and p.proname <> 'procesar_alertas'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
      and has_function_privilege('anon', p.oid, 'execute')
  loop
    execute format('revoke execute on function %s from public, anon', f.firma);
    if not has_function_privilege('authenticated', f.oid, 'execute')
       or not has_function_privilege('service_role', f.oid, 'execute') then
      raise exception 'La función % quedaría sin permiso para la app', f.firma;
    end if;
  end loop;
end $$;

-- Las funciones que se creen de ahora en adelante nacen cerradas. (Va sin
-- "in schema": el permiso de PUBLIC es global y por esquema no se puede quitar.)
alter default privileges for role postgres revoke execute on functions from public;
