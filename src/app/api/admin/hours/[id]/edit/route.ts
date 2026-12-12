import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { logAuditAction } from '@/lib/audit-logger'
import { validateAdminWorkedTimes } from '@/lib/admin-worked-time-rules'
import { formatDecimalHoursIt } from '@/lib/format-hours-display'
import { shiftCalendarDateUtc, utcCalendarDateKey } from '@/lib/date-utils'
import { resolveVehicleForShift, vehicleFromStored } from '@/lib/vehicle-usage'
import {
  applyShiftVehicle,
  auditVehicleChange,
  findVehicleConflict,
  isVehicleUsageError,
  VehicleUsageError,
} from '@/lib/vehicle-usage-db'

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions)
    
    if (!session || !session.user.roles.includes('ADMIN')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id } = await params
    const body = await request.json()
    const { startTime, endTime, vehicle: vehicleRaw } = body

    if (!startTime || !endTime) {
      return NextResponse.json(
        { error: 'Orario di inizio e fine obbligatori' },
        { status: 400 }
      )
    }

    const existing = await prisma.worked_hours.findUnique({
      where: { id },
      select: {
        status: true,
        startTime: true,
        endTime: true,
        totalHours: true,
        shiftId: true,
        userId: true,
        user: { select: { username: true } },
        shifts: {
          select: {
            shiftType: true,
            role: true,
            dayOfWeek: true,
            schedules: { select: { weekStart: true } },
          },
        },
      },
    })

    if (!existing) {
      return NextResponse.json({ error: 'Ore non trovate' }, { status: 404 })
    }

    const validated = validateAdminWorkedTimes(
      existing.shifts.shiftType,
      startTime,
      endTime
    )
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const shiftDateKey = utcCalendarDateKey(
      shiftCalendarDateUtc(existing.shifts.schedules.weekStart, existing.shifts.dayOfWeek)
    )
    const resolvedVehicle = resolveVehicleForShift({
      raw: vehicleRaw,
      role: existing.shifts.role,
      shiftDateKey,
    })
    if (!resolvedVehicle.ok) {
      return NextResponse.json({ error: resolvedVehicle.error }, { status: 400 })
    }

    const totalHours = validated.totalHours

    const shouldApproveOnSave =
      existing.status === 'REJECTED' || existing.status === 'PENDING'

    const now = new Date()
    const updatedHours = await prisma.$transaction(async (tx) => {
      if (resolvedVehicle.vehicle) {
        const conflict = await findVehicleConflict(tx, {
          excludeShiftId: existing.shiftId,
          weekStart: existing.shifts.schedules.weekStart,
          dayOfWeek: existing.shifts.dayOfWeek,
          shiftType: existing.shifts.shiftType,
          vehicle: resolvedVehicle.vehicle,
        })
        if (conflict) throw new VehicleUsageError(conflict)
      }

      const vehicleChange = await applyShiftVehicle(tx, {
        shiftId: existing.shiftId,
        userId: existing.userId,
        vehicle: resolvedVehicle.vehicle,
        now,
      })

      const updated = await tx.worked_hours.update({
        where: { id },
        data: {
          startTime,
          endTime,
          totalHours,
          updatedAt: now,
          ...(shouldApproveOnSave
            ? {
                status: 'APPROVED',
                rejectionReason: null,
                reviewedAt: now,
              }
            : {}),
        },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              primaryRole: true,
            },
          },
          shifts: {
            include: {
              schedules: true,
              shift_scooter_usages: {
                select: { scooterNumber: true, usedAuto: true, usedPrivateAuto: true },
              },
            },
          },
        },
      })

      return { updated, vehicleChange }
    })

    const saved = updatedHours.updated

    await logAuditAction({
      userId: session.user.id,
      userUsername: session.user.username,
      action: 'HOURS_EDIT',
      description:
        existing.status === 'REJECTED'
          ? `Corrette e riapprovate ore di ${saved.user.username}: ${startTime}-${endTime} (${formatDecimalHoursIt(totalHours)})`
          : existing.status === 'PENDING'
            ? `Salvate e approvate ore di ${saved.user.username}: ${startTime}-${endTime} (${formatDecimalHoursIt(totalHours)})`
            : `Modificate ore di ${saved.user.username}: ${startTime}-${endTime} (${formatDecimalHoursIt(totalHours)})`,
      metadata: {
        workedHoursId: saved.id,
        userId: saved.userId,
        targetUsername: saved.user.username,
        before: {
          startTime: existing.startTime,
          endTime: existing.endTime,
          totalHours: existing.totalHours,
          status: existing.status,
        },
        after: {
          startTime,
          endTime,
          totalHours,
          status: shouldApproveOnSave ? 'APPROVED' : existing.status,
          vehicle: resolvedVehicle.vehicle,
        },
        ...(existing.status === 'REJECTED' ? { fromRejected: true } : {}),
        ...(existing.status === 'PENDING' ? { fromPending: true } : {}),
      },
    })

    await auditVehicleChange({
      userId: session.user.id,
      userUsername: session.user.username,
      targetUsername: saved.user.username,
      shiftId: existing.shiftId,
      change: updatedHours.vehicleChange,
      vehicle: resolvedVehicle.vehicle,
    })

    const withVehicle: any = saved
    return NextResponse.json({
      ...withVehicle,
      shift: {
        ...withVehicle.shifts,
        schedule: { weekStart: withVehicle.shifts.schedules.weekStart },
        vehicle: vehicleFromStored(withVehicle.shifts.shift_scooter_usages) ?? resolvedVehicle.vehicle,
      },
    })
  } catch (error) {
    if (isVehicleUsageError(error)) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    console.error('Error updating worked hours:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

