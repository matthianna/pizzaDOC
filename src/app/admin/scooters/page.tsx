'use client'

import { useEffect, useState } from 'react'
import { MainLayout } from '@/components/layout/main-layout'
import { PageHeader } from '@/components/layout/page-header'
import { WeekNavigator } from '@/components/ui/week-navigator'
import { Bike } from 'lucide-react'
import { formatUsername, getRoleName, getShiftTypeName } from '@/lib/utils'
import {
  addWeekCalendarDays,
  formatDateLong,
  formatUtcWeekSubtitleIt,
  getWeekStart,
} from '@/lib/date-utils'
import { normalizeDate } from '@/lib/normalize-date'
import { FLEET_COLUMNS } from '@/lib/vehicle-usage'
import { useHaptics } from '@/hooks/use-haptics'

type CellPerson = {
  userId: string
  username: string
  role: string
  startTime: string
  endTime: string
}

type DayUsage = {
  dayOfWeek: number
  date: string
  dateKey: string
  slots: {
    PRANZO: Record<string, CellPerson[]>
    CENA: Record<string, CellPerson[]>
  }
}

type ScooterWeek = {
  weekStart: string
  days: DayUsage[]
  counts: Record<string, number>
  total: number
}

function personTitle(person: CellPerson): string {
  return `${formatUsername(person.username)} · ${getRoleName(person.role)} · ${person.startTime}–${person.endTime}`
}

function CellNames({ people }: { people: CellPerson[] }) {
  if (!people.length) {
    return (
      <span style={{ color: 'var(--pd-muted)' }} aria-hidden>
        —
      </span>
    )
  }

  return (
    <span className="font-semibold" style={{ color: 'var(--pd-text)' }} title={people.map(personTitle).join('\n')}>
      {people.map((person) => formatUsername(person.username)).join(', ')}
    </span>
  )
}

export default function AdminScootersPage() {
  const { lightClick } = useHaptics()
  const [weekStart, setWeekStart] = useState(() => getWeekStart(new Date()))
  const [data, setData] = useState<ScooterWeek | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setError(null)
      setData(null)
      try {
        const response = await fetch(
          `/api/admin/scooters?weekStart=${encodeURIComponent(weekStart.toISOString())}`,
          { cache: 'no-store', credentials: 'include' }
        )
        if (!response.ok) {
          const body = await response.json().catch(() => null)
          throw new Error(typeof body?.error === 'string' ? body.error : 'Errore nel caricamento')
        }
        const payload = (await response.json()) as ScooterWeek
        if (!cancelled) setData(payload)
      } catch (err) {
        if (!cancelled) {
          setData(null)
          setError(err instanceof Error ? err.message : 'Errore nel caricamento')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [weekStart])

  const weekEnd = addWeekCalendarDays(weekStart, 6)

  return (
    <MainLayout adminOnly contentWidth="6xl">
      <div className="pd-page pb-16 space-y-5">
        <PageHeader
          title="Scooter"
          subtitle="Chi ha usato ogni mezzo, giorno per giorno. Si registra insieme alle ore."
          dense
        />

        <WeekNavigator
          label={formatUtcWeekSubtitleIt(weekStart, weekEnd)}
          onPrev={() => {
            lightClick()
            setWeekStart((current) => addWeekCalendarDays(current, -7))
          }}
          onNext={() => {
            lightClick()
            setWeekStart((current) => addWeekCalendarDays(current, 7))
          }}
          onToday={() => {
            lightClick()
            setWeekStart(getWeekStart(new Date()))
          }}
          disabled={loading}
        />

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
          {FLEET_COLUMNS.map((column) => (
            <div
              key={column.key}
              className="px-3 py-2.5"
              style={{
                background: 'var(--pd-surface)',
                border: '1px solid var(--pd-border)',
                borderRadius: 'var(--pd-radius-lg)',
              }}
            >
              <p className="pd-display text-xl font-semibold tabular-nums" style={{ color: 'var(--pd-text)' }}>
                {loading ? '…' : (data?.counts[column.key] ?? 0)}
              </p>
              <p className="text-[11px] mt-0.5 font-medium" style={{ color: 'var(--pd-muted)' }}>
                {column.label}
              </p>
            </div>
          ))}
        </div>

        {error && (
          <div
            className="rounded-[var(--pd-radius-lg)] border px-5 py-4 text-sm font-semibold"
            style={{
              borderColor: 'var(--pd-border)',
              background: 'var(--pd-danger-soft)',
              color: 'var(--pd-danger)',
            }}
          >
            {error}
          </div>
        )}

        {!loading && data && data.total === 0 && (
          <p className="text-sm" style={{ color: 'var(--pd-muted)' }}>
            Nessun mezzo registrato in questa settimana.
          </p>
        )}

        <div className="space-y-4">
          {(data?.days ?? []).map((day) => (
            <section
              key={day.dateKey}
              style={{
                background: 'var(--pd-surface)',
                border: '1px solid var(--pd-border)',
                borderRadius: 'var(--pd-radius-lg)',
                boxShadow: 'var(--pd-shadow)',
              }}
            >
              <h2
                className="px-4 py-3 text-sm font-semibold capitalize"
                style={{ color: 'var(--pd-text)', borderBottom: '1px solid var(--pd-border)' }}
              >
                {formatDateLong(normalizeDate(day.date))}
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr style={{ background: 'var(--pd-surface-muted)' }}>
                      <th className="px-4 py-2 text-left text-[10px] font-semibold" style={{ color: 'var(--pd-muted)' }}>
                        Mezzo
                      </th>
                      <th className="px-4 py-2 text-left text-[10px] font-semibold" style={{ color: 'var(--pd-muted)' }}>
                        {getShiftTypeName('PRANZO')}
                      </th>
                      <th className="px-4 py-2 text-left text-[10px] font-semibold" style={{ color: 'var(--pd-muted)' }}>
                        {getShiftTypeName('CENA')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {FLEET_COLUMNS.map((column) => (
                      <tr key={column.key} style={{ borderTop: '1px solid var(--pd-border)' }}>
                        <td className="px-4 py-2.5 whitespace-nowrap font-semibold" style={{ color: 'var(--pd-text)' }}>
                          {column.label}
                        </td>
                        <td className="px-4 py-2.5">
                          <CellNames people={day.slots.PRANZO[column.key] ?? []} />
                        </td>
                        <td className="px-4 py-2.5">
                          <CellNames people={day.slots.CENA[column.key] ?? []} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}

          {loading && !data && (
            <div
              className="px-4 py-10 text-sm text-center"
              style={{ color: 'var(--pd-muted)' }}
            >
              <Bike className="h-5 w-5 mx-auto mb-2 opacity-60" />
              Caricamento mezzi…
            </div>
          )}
        </div>
      </div>
    </MainLayout>
  )
}
