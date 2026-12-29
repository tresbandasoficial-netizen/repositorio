-- Migration 226: recalcular los cierres automáticos que quedaron en $0
--
-- Ver migración 225. Solo toca cierres hechos por el cron de medianoche que
-- están en cero y sin detalle; los cierres hechos a mano no se tocan, ni ningún
-- pago. Antes se guarda copia completa de cierres_caja en `respaldos`.
create table if not exists respaldos.cierres_caja_20261229 as table public.cierres_caja;
revoke all on respaldos.cierres_caja_20261229 from public, anon, authenticated;

with dia as (
  select fecha, sede_id,
    sum(ingresos_hoy)::integer as ingresos,
    sum(egresos_hoy)::integer  as egresos,
    jsonb_agg(jsonb_build_object(
      'cuenta_id', cuenta_id, 'cuenta_nombre', cuenta_nombre, 'tipo', tipo,
      'ingresos', ingresos_hoy, 'egresos', egresos_hoy, 'neto', neto_hoy
    ) order by cuenta_nombre) as detalle
  from flujo_caja_diario
  where ingresos_hoy > 0 or egresos_hoy > 0
  group by fecha, sede_id
)
update cierres_caja c
set total_ingresos  = d.ingresos,
    total_egresos   = d.egresos,
    neto            = d.ingresos - d.egresos,
    detalle_cuentas = d.detalle
from dia d
where d.fecha = c.fecha and d.sede_id = c.sede_id
  and c.notas = 'Cierre automático (12:00 a.m.)'
  and c.fecha between '2026-11-21' and '2026-12-28'
  and c.total_ingresos = 0 and c.total_egresos = 0
  and c.detalle_cuentas = '[]'::jsonb;
