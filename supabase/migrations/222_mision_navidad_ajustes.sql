-- Migration 222: ajustes manuales a la Misión Navidad (ranking del viaje).
-- El dueño (4-dic-2026) pidió sumarle a Luisa (Santa Rosa), como venta en el ranking, los abonos
-- de cartera que subió: Linda Maye $10.000.000 y Jenifer Gonzales $15.000.000. Son abonos a facturas y
-- pedidos de antes del 1-nov, por eso la cuenta normal de la misión (facturas desde el 1-nov) no los cuenta.
-- Esta tabla solo la leen/escriben el servidor y el admin; NO toca pedidos, facturas ni pagos.
-- Los ajustes suman al ranking del viaje, no a la meta de $650M de Bucaramanga.
-- Revertir: borrar las filas (o la tabla).

create table if not exists public.mision_navidad_ajustes (
  id         uuid primary key default uuid_generate_v4(),
  asesor_id  uuid not null references public.usuarios(id),
  monto      bigint not null,
  motivo     text not null,
  creado_en  timestamptz not null default now(),
  creado_por uuid references public.usuarios(id)
);

alter table public.mision_navidad_ajustes enable row level security;
revoke all on public.mision_navidad_ajustes from public, anon, authenticated;
grant all on public.mision_navidad_ajustes to service_role;

insert into public.mision_navidad_ajustes (asesor_id, monto, motivo, creado_por)
select '35aea4c1-4974-492d-b86e-2ddb345165f1', v.monto, v.motivo, '85fa5dbd-b320-4d23-b5e7-ade8566cf4d2'
from (values
  (10000000::bigint, 'Abonos de Linda Maye (22-oct-2026, $10.000.000 en efectivo) — se cuentan como venta por orden del dueño'),
  (15000000::bigint, 'Abonos de Jenifer Gonzales (6-oct $7.000.000 y 9-nov $8.000.000) — se cuentan como venta por orden del dueño')
) as v(monto, motivo)
where not exists (
  select 1 from public.mision_navidad_ajustes a
  where a.asesor_id = '35aea4c1-4974-492d-b86e-2ddb345165f1' and a.monto = v.monto
);
