'use client'

import { useState } from 'react'
import {
  ComposedChart,
  Area,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts'
import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'

interface DatoDia {
  fecha: string
  pedidos: number
  ventas: number
  por_sede?: Record<string, number>
  ventas_por_sede_tipo?: Record<string, { pedido: number; tienda: number }>
}

// Filtro de sede del panel (los datos por sede ya vienen en cada día)
type SedeFiltro = 'ALL' | 'TR' | 'SR' | 'CR'
const SEDES_FILTRO: Array<{ codigo: SedeFiltro; nombre: string }> = [
  { codigo: 'ALL', nombre: 'Todas' },
  { codigo: 'TR', nombre: 'Bucaramanga' },
  { codigo: 'SR', nombre: 'Santa Rosa' },
  { codigo: 'CR', nombre: 'Cúcuta' },
]

function pedidosDia(d: DatoDia, sede: SedeFiltro): number {
  return sede === 'ALL' ? d.pedidos : (d.por_sede?.[sede] ?? 0)
}
function ventasDia(d: DatoDia, sede: SedeFiltro): number {
  if (sede === 'ALL') return d.ventas
  const v = d.ventas_por_sede_tipo?.[sede]
  return (v?.pedido ?? 0) + (v?.tienda ?? 0)
}

interface Props {
  datos: DatoDia[]   // días del mes actual y del mes anterior completo
  hoy: string        // YYYY-MM-DD en hora Colombia
}

type Metrica = 'ventas' | 'pedidos' | 'ticket'

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']

function formatCOP(v: number) {
  return `$ ${Math.round(v).toLocaleString('es-CO')}`
}
function formatValor(metrica: Metrica, v: number) {
  return metrica === 'pedidos' ? String(Math.round(v)) : formatCOP(v)
}

// Estilo "información general": tarjetas de métricas arriba (con el cambio %
// frente a los MISMOS días del mes anterior) y la gráfica día a día del mes
// actual, con el mes anterior completo punteado para comparar.
export function PedidosAreaChart({ datos, hoy }: Props) {
  const [metrica, setMetrica] = useState<Metrica>('ventas')
  const [sede, setSede] = useState<SedeFiltro>('ALL')

  const [anio, mes, diaHoy] = hoy.split('-').map(Number)
  const anioPrev = mes === 1 ? anio - 1 : anio
  const mesPrev = mes === 1 ? 12 : mes - 1
  const diasEnMes = (a: number, m: number) => new Date(Date.UTC(a, m, 0)).getUTCDate()
  const diasMes = diasEnMes(anio, mes)
  const diasMesPrev = diasEnMes(anioPrev, mesPrev)
  const nombreMes = MESES[mes - 1]
  const nombrePrev = MESES[mesPrev - 1]

  // Serie del día 1 al `hastaDia` de un mes, rellenando los días sin ventas.
  // Los montos y conteos se toman de la sede elegida (o de todas).
  const mapaFechas = new Map(datos.map(d => [d.fecha, d]))
  const serieMes = (a: number, m: number, hastaDia: number) =>
    Array.from({ length: hastaDia }, (_, i) => {
      const x = mapaFechas.get(`${a}-${String(m).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`)
      return { pedidos: x ? pedidosDia(x, sede) : 0, ventas: x ? ventasDia(x, sede) : 0 }
    })
  const dias = serieMes(anio, mes, diaHoy)
  const prevSerie = serieMes(anioPrev, mesPrev, diasMesPrev)

  const valorDia = (d: { pedidos: number; ventas: number }): number =>
    metrica === 'ventas' ? d.ventas
    : metrica === 'pedidos' ? d.pedidos
    : (d.pedidos > 0 ? Math.round(d.ventas / d.pedidos) : 0)

  const serie = Array.from({ length: Math.max(diasMes, diasMesPrev) }, (_, i) => ({
    dia: i + 1,
    label: i === 0 || (i + 1) % 5 === 0 ? String(i + 1) : '',
    valor: dias[i] ? valorDia(dias[i]) : null,   // los días que faltan no se dibujan
    previo: prevSerie[i] ? valorDia(prevSerie[i]) : null,
  }))

  // ── Totales (de la sede elegida) y cambio % frente a los mismos días ────────
  const sumar = (s: Array<{ pedidos: number; ventas: number }>): Record<Metrica, number> => {
    const ventas = s.reduce((t, d) => t + d.ventas, 0)
    const pedidos = s.reduce((t, d) => t + d.pedidos, 0)
    return { ventas, pedidos, ticket: pedidos > 0 ? Math.round(ventas / pedidos) : 0 }
  }
  const actual = sumar(dias)
  const corte = Math.min(diaHoy, diasMesPrev)
  const prevCorte = sumar(prevSerie.slice(0, corte))
  const prevTotal = sumar(prevSerie)

  const TARJETAS = ([
    { id: 'ventas',  titulo: 'Total ventas' },
    { id: 'pedidos', titulo: 'Pedidos' },
    { id: 'ticket',  titulo: 'Ticket promedio' },
  ] as Array<{ id: Metrica; titulo: string }>).map(t => ({
    ...t,
    valor: formatValor(t.id, actual[t.id]),
    cambio: prevCorte[t.id] === 0 ? null : ((actual[t.id] - prevCorte[t.id]) / prevCorte[t.id]) * 100,
    previoCorte: formatValor(t.id, prevCorte[t.id]),
    previoTotal: formatValor(t.id, prevTotal[t.id]),
  }))

  const ejeY = (v: number) =>
    metrica === 'pedidos' ? String(v)
    : v >= 1_000_000 ? `$${(v / 1_000_000).toFixed(1).replace('.0', '')}M`
    : v >= 1_000 ? `$${Math.round(v / 1_000)}K`
    : `$${v}`

  return (
    <div className="bg-white rounded-3xl p-5 shadow-sm border border-gray-100">
      <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
        <h2 className="text-sm font-bold text-gray-900">{nombreMes} vs {nombrePrev.toLowerCase()}</h2>
        {/* Selector de sede: filtra tarjetas y gráfica al instante */}
        <div className="flex items-center gap-1 bg-gray-100 rounded-xl p-1">
          {SEDES_FILTRO.map(s => (
            <button
              key={s.codigo}
              onClick={() => setSede(s.codigo)}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-colors ${
                sede === s.codigo ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {s.nombre}
            </button>
          ))}
        </div>
      </div>

      {/* Tarjetas de métricas: la elegida se resalta y manda la gráfica */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-4">
        {TARJETAS.map(t => {
          const activa = metrica === t.id
          return (
            <button
              key={t.id}
              onClick={() => setMetrica(t.id)}
              className={`text-left rounded-xl border px-3.5 py-2.5 transition-all ${
                activa ? 'bg-blue-600 border-blue-600 shadow-md shadow-blue-200' : 'bg-white border-gray-200 hover:border-blue-300'
              }`}
            >
              <p className={`text-xs font-medium ${activa ? 'text-blue-100' : 'text-gray-500'}`}>{t.titulo}</p>
              <p className={`text-base font-bold flex items-center gap-1.5 flex-wrap ${activa ? 'text-white' : 'text-gray-900'}`}>
                {t.valor}
                {t.cambio !== null && (
                  <span className={`text-xs font-semibold ${
                    activa ? (t.cambio >= 0 ? 'text-green-200' : 'text-red-200')
                    : (t.cambio >= 0 ? 'text-green-600' : 'text-red-500')
                  }`}>
                    {t.cambio >= 0 ? '↗' : '↘'} {Math.abs(t.cambio).toFixed(1)}%
                  </span>
                )}
              </p>
              <p className={`text-[11px] mt-1 ${activa ? 'text-blue-100' : 'text-gray-500'}`}>
                {nombrePrev} 1–{corte}: <span className="font-semibold">{t.previoCorte}</span>
              </p>
              {corte < diasMesPrev && (
                <p className={`text-[11px] ${activa ? 'text-blue-100' : 'text-gray-400'}`}>
                  Mes completo: {t.previoTotal}
                </p>
              )}
            </button>
          )
        })}
      </div>

      <ResponsiveContainer width="100%" height={200}>
        <ComposedChart data={serie} margin={{ top: 4, right: 4, left: -10, bottom: 0 }}>
          <defs>
            <linearGradient id="gradMetrica" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%"  stopColor="#3b82f6" stopOpacity={0.18} />
              <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
          <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} interval={0} />
          <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} allowDecimals={false} tickFormatter={ejeY} width={54} />
          <Tooltip
            contentStyle={{ background: '#1e293b', border: 'none', borderRadius: '12px', color: '#f8fafc', fontSize: 12, padding: '8px 12px' }}
            formatter={(v, name) => [formatValor(metrica, Number(v) || 0), name === 'previo' ? nombrePrev : nombreMes]}
            labelFormatter={(_, payload) => {
              const p = payload?.[0]?.payload
              return p ? `Día ${p.dia}` : ''
            }}
            cursor={{ stroke: '#3b82f6', strokeWidth: 1, strokeDasharray: '4 2' }}
          />
          {/* Mes anterior punteado, para comparar */}
          <Line type="linear" dataKey="previo" stroke="#93c5fd" strokeWidth={1.5} strokeDasharray="5 4" dot={false} activeDot={{ r: 3, fill: '#93c5fd' }} />
          {/* Métrica elegida */}
          <Area type="linear" dataKey="valor" stroke="#3b82f6" strokeWidth={2.5} fill="url(#gradMetrica)" dot={diaHoy === 1 ? { r: 4, fill: '#3b82f6' } : false} activeDot={{ r: 4, fill: '#3b82f6', stroke: '#fff', strokeWidth: 2 }} />
        </ComposedChart>
      </ResponsiveContainer>

      <div className="flex items-center justify-between gap-2 flex-wrap mt-2">
        <div className="flex items-center gap-3 text-xs text-gray-400">
          <span className="flex items-center gap-1.5"><span className="w-4 h-0.5 rounded bg-blue-500 inline-block" /> {nombreMes} (1 al {diaHoy})</span>
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t-2 border-dashed border-blue-300 inline-block" /> {nombrePrev} (mes completo)
          </span>
        </div>
        <Link href="/estadisticas" className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 font-semibold">
          Ver estadísticas completas <ArrowUpRight size={11} />
        </Link>
      </div>
    </div>
  )
}
