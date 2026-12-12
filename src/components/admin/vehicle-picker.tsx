'use client'

import type { Role } from '@prisma/client'
import { Bike, Car, KeyRound } from 'lucide-react'
import { FLEET_COLUMNS } from '@/lib/vehicle-usage'
import { cn } from '@/lib/utils'

type VehiclePickerProps = {
  role: Role
  required: boolean
  useVehicle: boolean
  onUseVehicleChange: (checked: boolean) => void
  choice: string
  onChoiceChange: (choice: string) => void
}

export function VehiclePicker({
  role,
  required,
  useVehicle,
  onUseVehicleChange,
  choice,
  onChoiceChange,
}: VehiclePickerProps) {
  const isFattorino = role === 'FATTORINO'
  const showChoices = isFattorino || useVehicle

  return (
    <div className="space-y-3">
      {isFattorino ? (
        <div className="flex items-baseline justify-between gap-3 ml-1">
          <p className="text-xs font-semibold text-[var(--pd-muted)]">Mezzo usato</p>
          <p
            className="text-[10px] font-semibold"
            style={{ color: required ? 'var(--pd-accent)' : 'var(--pd-muted)' }}
          >
            {required ? 'Obbligatorio' : 'Facoltativo'}
          </p>
        </div>
      ) : (
        <label
          className="flex items-start gap-3 rounded-[var(--pd-radius-lg)] px-4 py-3 cursor-pointer"
          style={{
            background: 'var(--pd-surface-muted)',
            border: '2px solid var(--pd-border)',
          }}
        >
          <input
            type="checkbox"
            checked={useVehicle}
            onChange={(event) => onUseVehicleChange(event.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--pd-accent)]"
          />
          <span className="min-w-0">
            <span className="block text-sm font-semibold" style={{ color: 'var(--pd-text)' }}>
              Ha usato uno scooter o un&apos;auto
            </span>
            <span className="block text-[11px] mt-0.5" style={{ color: 'var(--pd-muted)' }}>
              Spento di default. Attivalo solo se in questo turno ha preso un mezzo.
            </span>
          </span>
        </label>
      )}

      {showChoices && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Mezzo usato">
          {FLEET_COLUMNS.map((column) => {
            const selected = choice === column.key
            const Icon = column.key === 'AUTO_PRIVATA' ? KeyRound : column.key === 'AUTO' ? Car : Bike
            return (
              <button
                key={column.key}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  if (selected && isFattorino && !required) onChoiceChange('')
                  else onChoiceChange(column.key)
                }}
                className={cn(
                  'inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-[var(--pd-radius)] transition-all active:scale-95',
                  selected && 'pd-btn-primary'
                )}
                style={
                  selected
                    ? undefined
                    : {
                        background: 'var(--pd-surface-muted)',
                        color: 'var(--pd-text)',
                        border: '2px solid var(--pd-border)',
                        borderRadius: 'var(--pd-radius)',
                      }
                }
              >
                {<Icon className="h-3.5 w-3.5" />}
                {column.label}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
