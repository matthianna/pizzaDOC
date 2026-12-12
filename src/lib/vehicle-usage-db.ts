import { type ShiftType } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import {
  addWeekCalendarDays,
  shiftCalendarDateUtc,
  utcCalendarDateKey,
} from '@/lib/date-utils'
import { normalizeDate } from '@/lib/normalize-date'
import { logAuditAction } from '@/lib/audit-logger'
import {
  vehicleConflictMessage,
  vehicleFromStored,
  vehicleLabel,
  vehicleWriteData,
  vehiclesEqual,
  type VehicleSelection,
} from '@/lib/vehicle-usage'

type UsageDb = Parameters<
  Extract<Parameters<typeof prisma.$transaction>[0], (tx: never) => Promise<unknown>>
>[0]

export class VehicleUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VehicleUsageError'
  }
}

export function isVehicleUsageError(error: unknown): error is VehicleUsageError {
  return error instanceof VehicleUsageError || (error instanceof Error && error.name === 'VehicleUsageError')
}

export type VehicleChange = 'created' | 'updated' | 'deleted' | 'unchanged'

/**
 * Same physical vehicle cannot be on two shifts that share calendar day and shift type
 * (pranzo / cena). The shift being saved is excluded.
 */
export async function findVehicleConflict(
  db: UsageDb,
  args: {
    excludeShiftId: string
    weekStart: Date | string
    dayOfWeek: number
    shiftType: ShiftType
    vehicle: VehicleSelection
  }
): Promise<string | null> {
  if (args.vehicle.type === 'AUTO_PRIVATA') return null

  const targetKey = utcCalendarDateKey(shiftCalendarDateUtc(args.weekStart, args.dayOfWeek))
  const weekStart = normalizeDate(args.weekStart)
  const vehicleWhere =
    args.vehicle.type === 'AUTO'
      ? { usedAuto: true, usedPrivateAuto: false }
      : { scooterNumber: args.vehicle.number, usedAuto: false, usedPrivateAuto: false }

  const rows = await db.shift_scooter_usages.findMany({
    where: {
      shiftId: { not: args.excludeShiftId },
      ...vehicleWhere,
      shifts: {
        shiftType: args.shiftType,
        dayOfWeek: args.dayOfWeek,
        schedules: {
          weekStart: {
            gte: addWeekCalendarDays(weekStart, -2),
            lte: addWeekCalendarDays(weekStart, 2),
          },
        },
      },
    },
    select: {
      user: { select: { username: true } },
      shifts: {
        select: {
          dayOfWeek: true,
          shiftType: true,
          schedules: { select: { weekStart: true } },
        },
      },
    },
  })

  const hit = rows.find((row) => {
    const key = utcCalendarDateKey(
      shiftCalendarDateUtc(row.shifts.schedules.weekStart, row.shifts.dayOfWeek)
    )
    return key === targetKey
  })

  if (!hit) return null
  return vehicleConflictMessage(args.vehicle, hit.user.username, args.shiftType)
}

export async function applyShiftVehicle(
  db: UsageDb,
  args: {
    shiftId: string
    userId: string
    vehicle: VehicleSelection | null
    now?: Date
  }
): Promise<VehicleChange> {
  const now = args.now ?? new Date()
  const existing = await db.shift_scooter_usages.findUnique({
    where: { shiftId: args.shiftId },
    select: { userId: true, scooterNumber: true, usedAuto: true, usedPrivateAuto: true },
  })
  const previous = vehicleFromStored(existing)

  if (vehiclesEqual(previous, args.vehicle)) {
    if (existing && args.vehicle && existing.userId !== args.userId) {
      await db.shift_scooter_usages.update({
        where: { shiftId: args.shiftId },
        data: { userId: args.userId, updatedAt: now },
      })
      return 'updated'
    }
    return 'unchanged'
  }

  if (!args.vehicle) {
    if (!existing) return 'unchanged'
    await db.shift_scooter_usages.delete({ where: { shiftId: args.shiftId } })
    return 'deleted'
  }

  const data = vehicleWriteData(args.vehicle)
  if (existing) {
    await db.shift_scooter_usages.update({
      where: { shiftId: args.shiftId },
      data: {
        ...data,
        userId: args.userId,
        recordedAt: now,
        updatedAt: now,
      },
    })
    return 'updated'
  }

  await db.shift_scooter_usages.create({
    data: {
      id: crypto.randomUUID(),
      shiftId: args.shiftId,
      userId: args.userId,
      ...data,
      updatedAt: now,
    },
  })
  return 'created'
}

export async function auditVehicleChange(args: {
  userId: string
  userUsername: string
  targetUsername: string
  shiftId: string
  change: VehicleChange
  vehicle: VehicleSelection | null
}): Promise<void> {
  if (args.change === 'unchanged') return
  const label = vehicleLabel(args.vehicle)
  const action =
    args.change === 'created'
      ? 'SCOOTER_USAGE_CREATE'
      : args.change === 'deleted'
        ? 'SCOOTER_USAGE_DELETE'
        : 'SCOOTER_USAGE_EDIT'
  const description =
    args.change === 'deleted'
      ? `Rimosso il mezzo dal turno di ${args.targetUsername}`
      : args.change === 'created'
        ? `Registrato ${label} per ${args.targetUsername}`
        : `Aggiornato il mezzo di ${args.targetUsername}: ${label}`

  await logAuditAction({
    userId: args.userId,
    userUsername: args.userUsername,
    action,
    description,
    metadata: {
      shiftId: args.shiftId,
      targetUsername: args.targetUsername,
      vehicle: args.vehicle,
      change: args.change,
    },
  })
}
