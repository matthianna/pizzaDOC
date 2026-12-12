import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import type { ShiftType } from '@prisma/client'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import {
  addWeekCalendarDays,
  ensureUtcMondayWeekStart,
  getWeekDays,
  getWeekStart,
  getDayOfWeek,
  shiftCalendarDateUtc,
  utcCalendarDateKey,
} from '@/lib/date-utils'
import { FLEET_COLUMNS, vehicleFromStored, vehicleKey } from '@/lib/vehicle-usage'

type CellPerson = {
  userId: string
  username: string
  role: string
  startTime: string
  endTime: string
}

function emptyColumnMap(): Record<string, CellPerson[]> {
  return Object.fromEntries(FLEET_COLUMNS.map((column) => [column.key, []]))
}

// GET /api/admin/scooters?weekStart= — who used which vehicle, by day and shift
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    const roles = session?.user?.roles
    if (!session?.user?.id || !Array.isArray(roles) || !roles.includes('ADMIN')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const rawWeek = new URL(request.url).searchParams.get('weekStart')
    let weekStart = getWeekStart(new Date())
    if (rawWeek) {
      const parsed = new Date(rawWeek)
      if (Number.isNaN(parsed.getTime())) {
        return NextResponse.json({ error: 'Settimana non valida' }, { status: 400 })
      }
      weekStart = ensureUtcMondayWeekStart(parsed)
    }

    const weekDays = getWeekDays(weekStart)
    const dayKeys = new Set(weekDays.map((day) => utcCalendarDateKey(day)))

    const usages = await prisma.shift_scooter_usages.findMany({
      where: {
        shifts: {
          schedules: {
            weekStart: {
              gte: addWeekCalendarDays(weekStart, -2),
              lte: addWeekCalendarDays(weekStart, 2),
            },
          },
        },
      },
      select: {
        scooterNumber: true,
        usedAuto: true,
        usedPrivateAuto: true,
        user: { select: { id: true, username: true } },
        shifts: {
          select: {
            dayOfWeek: true,
            shiftType: true,
            role: true,
            startTime: true,
            endTime: true,
            schedules: { select: { weekStart: true } },
            worked_hours: { select: { startTime: true, endTime: true } },
          },
        },
      },
    })

    const days = weekDays.map((day) => ({
      dayOfWeek: getDayOfWeek(day),
      date: day.toISOString(),
      dateKey: utcCalendarDateKey(day),
      slots: {
        PRANZO: emptyColumnMap(),
        CENA: emptyColumnMap(),
      } as Record<'PRANZO' | 'CENA', Record<string, CellPerson[]>>,
    }))
    const byKey = new Map(days.map((day) => [day.dateKey, day]))
    const counts = Object.fromEntries(FLEET_COLUMNS.map((column) => [column.key, 0])) as Record<string, number>

    for (const usage of usages) {
      const vehicle = vehicleFromStored(usage)
      const key = vehicleKey(vehicle)
      if (!key || !(key in counts)) continue

      const shiftDay = shiftCalendarDateUtc(usage.shifts.schedules.weekStart, usage.shifts.dayOfWeek)
      const dateKey = utcCalendarDateKey(shiftDay)
      if (!dayKeys.has(dateKey)) continue

      const day = byKey.get(dateKey)
      const shiftType = usage.shifts.shiftType as ShiftType
      if (!day || (shiftType !== 'PRANZO' && shiftType !== 'CENA')) continue

      day.slots[shiftType][key].push({
        userId: usage.user.id,
        username: usage.user.username,
        role: usage.shifts.role,
        startTime: usage.shifts.worked_hours?.startTime ?? usage.shifts.startTime,
        endTime: usage.shifts.worked_hours?.endTime ?? usage.shifts.endTime,
      })
      counts[key] += 1
    }

    const total = Object.values(counts).reduce((sum, count) => sum + count, 0)

    return NextResponse.json({
      weekStart: weekStart.toISOString(),
      days,
      counts,
      total,
    })
  } catch (error) {
    console.error('Error fetching scooter usage:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
