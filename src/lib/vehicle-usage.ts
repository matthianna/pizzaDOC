import type { Role, ShiftType } from '@prisma/client'
import { formatUsername, getShiftTypeName } from '@/lib/utils'

/** Physical fleet chosen when hours are recorded. Independent of the scheduling `scooter_count` setting. */
export const SCOOTER_NUMBERS = [1, 2, 3, 4, 5] as const

export type ScooterNumber = (typeof SCOOTER_NUMBERS)[number]

/** Inclusive calendar day (Europe/Rome, YYYY-MM-DD). Fattorino shifts on or after this date require a vehicle. */
export const VEHICLE_REQUIRED_FROM_KEY = '2026-12-12'

export type VehicleSelection =
  | { type: 'SCOOTER'; number: ScooterNumber }
  | { type: 'AUTO' }
  | { type: 'AUTO_PRIVATA' }

export type StoredVehicle = {
  scooterNumber: number | null
  usedAuto: boolean
  usedPrivateAuto?: boolean
}

export const FLEET_COLUMNS: Array<{ key: string; label: string }> = [
  ...SCOOTER_NUMBERS.map((number) => ({
    key: String(number),
    label: `Scooter ${number}`,
  })),
  { key: 'AUTO', label: 'Auto' },
  { key: 'AUTO_PRIVATA', label: 'Auto privata' },
]

export function isScooterNumber(value: number): value is ScooterNumber {
  return (SCOOTER_NUMBERS as readonly number[]).includes(value)
}

export function vehicleFromStored(row: StoredVehicle | null | undefined): VehicleSelection | null {
  if (!row) return null
  if (row.usedPrivateAuto) return { type: 'AUTO_PRIVATA' }
  if (row.usedAuto) return { type: 'AUTO' }
  if (row.scooterNumber != null && isScooterNumber(row.scooterNumber)) {
    return { type: 'SCOOTER', number: row.scooterNumber }
  }
  return null
}

export function vehicleLabel(vehicle: VehicleSelection | StoredVehicle | null | undefined): string | null {
  if (!vehicle) return null
  const selection = 'type' in vehicle ? vehicle : vehicleFromStored(vehicle)
  if (!selection) return null
  if (selection.type === 'AUTO') return 'Auto'
  if (selection.type === 'AUTO_PRIVATA') return 'Auto privata'
  return `Scooter ${selection.number}`
}

export function vehicleKey(vehicle: VehicleSelection | null | undefined): string | null {
  if (!vehicle) return null
  if (vehicle.type === 'AUTO') return 'AUTO'
  if (vehicle.type === 'AUTO_PRIVATA') return 'AUTO_PRIVATA'
  return String(vehicle.number)
}

export function isVehicleRequiredForShift(role: Role | string, shiftDateKey: string): boolean {
  return role === 'FATTORINO' && shiftDateKey >= VEHICLE_REQUIRED_FROM_KEY
}

export function vehicleChoiceValue(vehicle: VehicleSelection | null | undefined): string {
  if (!vehicle) return ''
  if (vehicle.type === 'AUTO') return 'AUTO'
  if (vehicle.type === 'AUTO_PRIVATA') return 'AUTO_PRIVATA'
  return String(vehicle.number)
}

export function vehicleFromChoice(
  choice: string
): { ok: true; vehicle: VehicleSelection | null } | { ok: false; error: string } {
  if (!choice) return { ok: true, vehicle: null }
  if (choice === 'AUTO') return { ok: true, vehicle: { type: 'AUTO' } }
  if (choice === 'AUTO_PRIVATA') return { ok: true, vehicle: { type: 'AUTO_PRIVATA' } }
  const number = Number(choice)
  if (!Number.isInteger(number) || !isScooterNumber(number)) {
    return { ok: false, error: 'Scegli uno scooter da 1 a 5, l’auto o l’auto privata' }
  }
  return { ok: true, vehicle: { type: 'SCOOTER', number } }
}

export function parseVehicleInput(
  input: unknown
): { ok: true; vehicle: VehicleSelection | null } | { ok: false; error: string } {
  if (input == null) return { ok: true, vehicle: null }
  if (typeof input !== 'object') {
    return { ok: false, error: 'Scegli uno scooter da 1 a 5, l’auto o l’auto privata' }
  }
  const raw = input as { type?: unknown; number?: unknown }
  if (raw.type === 'AUTO') return { ok: true, vehicle: { type: 'AUTO' } }
  if (raw.type === 'AUTO_PRIVATA') return { ok: true, vehicle: { type: 'AUTO_PRIVATA' } }
  if (raw.type === 'SCOOTER') {
    const number = typeof raw.number === 'number' ? raw.number : Number(raw.number)
    if (!Number.isInteger(number) || !isScooterNumber(number)) {
      return { ok: false, error: 'Scegli uno scooter da 1 a 5, l’auto o l’auto privata' }
    }
    return { ok: true, vehicle: { type: 'SCOOTER', number } }
  }
  return { ok: false, error: 'Scegli uno scooter da 1 a 5, l’auto o l’auto privata' }
}

export function resolveVehicleForShift(input: {
  raw: unknown
  role: Role | string
  shiftDateKey: string
}): { ok: true; vehicle: VehicleSelection | null } | { ok: false; error: string } {
  const parsed = parseVehicleInput(input.raw)
  if (!parsed.ok) return parsed
  if (!parsed.vehicle && isVehicleRequiredForShift(input.role, input.shiftDateKey)) {
    return { ok: false, error: 'Per i fattorini indica lo scooter (1–5), l’auto o l’auto privata' }
  }
  return parsed
}

export function vehiclesEqual(a: VehicleSelection | null, b: VehicleSelection | null): boolean {
  if (a == null || b == null) return a === b
  if (a.type !== b.type) return false
  if (a.type === 'SCOOTER' && b.type === 'SCOOTER') return a.number === b.number
  return true
}

export function vehicleWriteData(vehicle: VehicleSelection): {
  scooterNumber: number | null
  usedAuto: boolean
  usedPrivateAuto: boolean
} {
  if (vehicle.type === 'AUTO') {
    return { scooterNumber: null, usedAuto: true, usedPrivateAuto: false }
  }
  if (vehicle.type === 'AUTO_PRIVATA') {
    return { scooterNumber: null, usedAuto: false, usedPrivateAuto: true }
  }
  return { scooterNumber: vehicle.number, usedAuto: false, usedPrivateAuto: false }
}

export function vehicleConflictMessage(
  vehicle: VehicleSelection,
  username: string,
  shiftType: ShiftType
): string {
  const who = formatUsername(username) || username
  const when = getShiftTypeName(shiftType).toLowerCase()
  if (vehicle.type === 'AUTO') {
    return `L'auto è già usata da ${who} a ${when}`
  }
  if (vehicle.type === 'AUTO_PRIVATA') {
    return `L'auto privata è già segnata per ${who} a ${when}`
  }
  return `Lo scooter ${vehicle.number} è già usato da ${who} a ${when}`
}
