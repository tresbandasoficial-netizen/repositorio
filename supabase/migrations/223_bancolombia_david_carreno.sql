-- Migration 223: cuenta y método de pago Bancolombia David Carreño (Bucaramanga).
-- Mismo patrón que 220 (Bancolombia Johan Gelvez). Saldo inicial 0 y corte el día de creación.
-- Revertir: borrar la cuenta (si no tiene movimientos) y volver a aplicar las listas de la 220.

insert into cuentas (nombre, tipo, metodo_pago, sede_id, activa, orden, saldo_inicial, fecha_corte, titular)
select 'Bancolombia David Carreño', 'bancolombia', 'bancolombia_david_carreno', id, true, 9, 0,
       (now() at time zone 'America/Bogota')::date, 'David Carreño'
from sedes where codigo = 'TR'
  and not exists (select 1 from cuentas where metodo_pago = 'bancolombia_david_carreno');

alter table pagos drop constraint pagos_metodo_check;
alter table pagos add constraint pagos_metodo_check check (metodo = any (array[
  'nequi_johan','nequi_marisol','nequi_luisa','bancolombia_ronaldo','bancolombia_johan',
  'bancolombia_carlos','bancolombia_cristian','bancolombia_huber','bancolombia_mayra',
  'bancolombia_jhan_carlos','bancolombia_angel','bancolombia_victor','bancolombia_linda',
  'bancolombia_johan_gelvez','bancolombia_david_carreno',
  'davivienda','addi','sistecredito','efectivo','credito','bold','bold_cucuta','bold_santa_rosa',
  'recaudo_mensajeria','bancolombia','nequi','daviplata','transferencia','datafono',
  'otro','cuenta','bono']));

alter table pagos_factura drop constraint pagos_factura_metodo_check;
alter table pagos_factura add constraint pagos_factura_metodo_check check (metodo = any (array[
  'nequi_johan','nequi_marisol','nequi_luisa','bancolombia_ronaldo','bancolombia_johan',
  'bancolombia_carlos','bancolombia_cristian','bancolombia_huber','bancolombia_mayra',
  'bancolombia_jhan_carlos','bancolombia_angel','bancolombia_victor','bancolombia_linda',
  'bancolombia_johan_gelvez','bancolombia_david_carreno',
  'davivienda','addi','sistecredito','efectivo','credito','bold','bold_cucuta','bold_santa_rosa',
  'recaudo_mensajeria','bancolombia','nequi','daviplata','transferencia','datafono',
  'otro','cuenta','bono']));
