-- Migration 225: flujo_caja_diario también da los días anteriores (60 días)
--
-- La vista solo devolvía la fila de HOY. El 21-nov-2026 el cierre automático
-- pasó de las 9:00 p.m. a la medianoche: a esa hora ya es el día siguiente, el
-- cron pide la fecha de AYER y la vista no tenía nada, así que los 70 cierres
-- automáticos desde ese día quedaron en $0 (los pagos sí están completos).
--
-- Mismas columnas, mismas fuentes y mismas reglas de la migración 090; lo único
-- que cambia es que hay una fila por cuenta y por día. Quien la use debe filtrar
-- por fecha (los dos sitios que la usan ya lo hacen: gastos.ts y el cron).
create or replace view flujo_caja_diario as
select
  dia as fecha, cuenta_id, sede_id, cuenta_nombre, tipo,
  ingresos_hoy, egresos_hoy,
  (ingresos_hoy - egresos_hoy) as neto_hoy
from (
  select
    d.dia, c.id as cuenta_id, c.sede_id, c.nombre as cuenta_nombre, c.tipo,
    ( coalesce((select sum(p.monto) from pagos p
        where p.cuenta_id = c.id and p.anulado = false and p.metodo <> 'credito' and p.fecha = d.dia), 0)
    + coalesce((select sum(pf.monto) from pagos_factura pf
        where pf.cuenta_id = c.id and pf.anulado = false and pf.metodo <> 'credito' and pf.fecha = d.dia), 0)
    + coalesce((select sum(pm.monto) from pagos_mensajeria pm
        where pm.cuenta_id = c.id and pm.tipo = 'pago'
          and (pm.creado_en at time zone 'America/Bogota')::date = d.dia), 0)
    + coalesce((select sum(t.monto) from traslados_caja t
        where t.destino_cuenta_id = c.id and t.fecha = d.dia), 0)
    )::integer as ingresos_hoy,
    ( coalesce((select sum(g.valor) from gastos g
        where g.cuenta_id = c.id and g.fecha = d.dia), 0)
    + coalesce((select sum(t.monto) from traslados_caja t
        where t.origen_cuenta_id = c.id and t.fecha = d.dia), 0)
    )::integer as egresos_hoy
  from cuentas c
  cross join (
    select (now() at time zone 'America/Bogota')::date - n as dia
    from generate_series(0, 60) n
  ) d
) x
order by dia desc, cuenta_nombre;
