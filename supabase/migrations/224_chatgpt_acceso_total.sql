-- Acceso total de ChatGPT a los datos (pedido por el dueño, 23-dic-2026).
-- ChatGPT puede leer y cambiar cualquier dato del esquema public, igual que un
-- administrador con acceso directo a la base. Topes que quedan:
--   * corre con el rol chatgpt_sql: datos de public sí; auth, storage y
--     respaldos (copia y auditoría de pagos) no;
--   * solo SELECT / INSERT / UPDATE / DELETE: no cambia la estructura (nada de
--     DROP, ALTER, TRUNCATE, CREATE);
--   * cada sentencia queda en mcp_sql_log (la escribe el servidor, no ChatGPT);
--   * las funciones solo las llama el servidor (service_role), nunca un usuario
--     de la página.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'chatgpt_sql') then
    create role chatgpt_sql nologin bypassrls;
  end if;
end $$;

grant chatgpt_sql to postgres;

grant usage on schema public to chatgpt_sql;
grant select, insert, update, delete on all tables in schema public to chatgpt_sql;
grant usage, select, update on all sequences in schema public to chatgpt_sql;
grant execute on all functions in schema public to chatgpt_sql;
alter default privileges for role postgres in schema public
  grant select, insert, update, delete on tables to chatgpt_sql;
alter default privileges for role postgres in schema public
  grant usage, select, update on sequences to chatgpt_sql;
alter default privileges for role postgres in schema public
  grant execute on functions to chatgpt_sql;

-- Bitácora de lo que ChatGPT ejecuta. ChatGPT no la puede tocar.
create table if not exists public.mcp_sql_log (
  id          bigserial primary key,
  usuario_id  uuid references public.usuarios(id),
  tipo        text not null check (tipo in ('consulta', 'cambio')),
  sql         text not null,
  ok          boolean,
  filas       integer,
  error       text,
  creado_en   timestamptz not null default now()
);
alter table public.mcp_sql_log enable row level security;
revoke all on public.mcp_sql_log from chatgpt_sql, anon, authenticated;
revoke all on sequence public.mcp_sql_log_id_seq from chatgpt_sql, anon, authenticated;

-- Una sola sentencia, sin ';' en el medio.
create or replace function public.mcp_sql_limpio(p_sql text) returns text
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare q text;
begin
  q := regexp_replace(btrim(coalesce(p_sql, '')), ';\s*$', '');
  if q = '' then raise exception 'SQL vacío'; end if;
  if position(';' in q) > 0 then
    raise exception 'Envía una sola sentencia por llamada (sin ";" en el medio).';
  end if;
  return q;
end $$;

-- Consultas: solo lectura (la transacción queda en solo lectura), máx. 500 filas.
create or replace function public.mcp_consultar_sql(p_sql text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare q text; k text; res jsonb;
begin
  q := mcp_sql_limpio(p_sql);
  k := lower(substring(q from '^\s*\(?\s*(\w+)'));
  if k not in ('select', 'with', 'values', 'table') then
    raise exception 'Esta herramienta solo consulta (SELECT). Para cambiar datos usa modificar_datos.';
  end if;
  perform set_config('transaction_read_only', 'on', true);
  execute format('select coalesce(jsonb_agg(t), ''[]''::jsonb) from (select * from (%s) s limit 500) t', q) into res;
  return jsonb_build_object(
    'filas', res,
    'cantidad', jsonb_array_length(res),
    'aviso', case when jsonb_array_length(res) = 500 then 'Se muestran máximo 500 filas: usa filtros o totales (sum, count).' end
  );
end $$;

-- Cambios: INSERT / UPDATE / DELETE, o SELECT para llamar funciones del sistema.
create or replace function public.mcp_modificar_sql(p_sql text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare q text; k text; res jsonb; n bigint;
begin
  q := mcp_sql_limpio(p_sql);
  k := lower(substring(q from '^\s*(\w+)'));
  if k not in ('insert', 'update', 'delete', 'select', 'with') then
    raise exception 'Solo se permiten INSERT, UPDATE, DELETE o SELECT. La estructura de la base no se cambia desde aquí.';
  end if;
  if k = 'select' or q ~* '\mreturning\M' then
    execute format('with t as (%s) select coalesce(jsonb_agg(t), ''[]''::jsonb) from t', q) into res;
    return jsonb_build_object('filas', res, 'afectadas', jsonb_array_length(res));
  end if;
  execute q;
  get diagnostics n = row_count;
  return jsonb_build_object('afectadas', n);
end $$;

-- El dueño de las dos funciones es chatgpt_sql: corren con sus permisos, no
-- con los de postgres. (Para traspasarlas necesita CREATE en public un momento.)
grant create on schema public to chatgpt_sql;
alter function public.mcp_consultar_sql(text) owner to chatgpt_sql;
alter function public.mcp_modificar_sql(text) owner to chatgpt_sql;
revoke create on schema public from chatgpt_sql;

revoke all on function public.mcp_consultar_sql(text) from public, anon, authenticated;
revoke all on function public.mcp_modificar_sql(text) from public, anon, authenticated;
revoke all on function public.mcp_sql_limpio(text) from public, anon, authenticated;
grant execute on function public.mcp_consultar_sql(text) to service_role;
grant execute on function public.mcp_modificar_sql(text) to service_role;
grant execute on function public.mcp_sql_limpio(text) to chatgpt_sql;
