import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { appTodayUtcMidnight, hoursEntryOpensAt, shiftCalendarDateUtc } from '@/lib/date-utils'
import { vehicleFromStored } from '@/lib/vehicle-usage'

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    
    const roles = session?.user?.roles
    if (!session?.user?.id || !Array.isArray(roles) || !roles.includes('ADMIN')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const todayOps = appTodayUtcMidnight()

    const shiftsWithoutHours = await prisma.shifts.findMany({
      where: {
        schedules: {
          weekStart: {
            lte: todayOps,
          },
        },
        worked_hours: {
          is: null // Nessuna riga in worked_hours (relazione one-to-one)
        },
        user: {
          isActive: true,
          trackHours: true
        }
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            primaryRole: true,
            isActive: true,
            trackHours: true
          }
        },
        schedules: {
          select: {
            weekStart: true
          }
        },
        worked_hours: {
          select: {
            id: true,
            status: true
          }
        },
        shift_scooter_usages: {
          select: { scooterNumber: true, usedAuto: true, usedPrivateAuto: true },
        },
      }
    })

    // Query 2: Turni con ore RIFIUTATE
    const shiftsWithRejectedHours = await prisma.shifts.findMany({
      where: {
        schedules: {
          weekStart: {
            lte: todayOps,
          },
        },
        worked_hours: {
          is: {
            status: 'REJECTED'
          }
        },
        user: {
          isActive: true,
          trackHours: true
        }
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            primaryRole: true,
            isActive: true,
            trackHours: true
          }
        },
        worked_hours: {
          select: {
            id: true,
            status: true
          }
        },
        schedules: {
          select: {
            weekStart: true
          }
        },
        shift_scooter_usages: {
          select: { scooterNumber: true, usedAuto: true, usedPrivateAuto: true },
        },
      }
    })

    // Combina i risultati
    const allShifts = [...shiftsWithoutHours, ...shiftsWithRejectedHours]

    // Il turno compare da quando inizia il servizio: pranzo 11:30, cena 18:00
    const missingHours = allShifts
      .map((shift) => {
        const shiftDay = shiftCalendarDateUtc(shift.schedules.weekStart, shift.dayOfWeek)
        const openInst = hoursEntryOpensAt(shiftDay, shift.shiftType)

        return {
          shiftId: shift.id,
          workedHoursId: shift.worked_hours?.id ?? null,
          userId: shift.user.id,
          username: shift.user.username,
          primaryRole: shift.user.primaryRole,
          dayOfWeek: shift.dayOfWeek,
          shiftType: shift.shiftType,
          role: shift.role,
          startTime: shift.startTime,
          endTime: shift.endTime,
          weekStart: shift.schedules.weekStart,
          shiftDate: shiftDay.toISOString(),
          shiftDateObj: shiftDay,
          openMs: openInst.getTime(),
          hoursStatus: shift.worked_hours?.status || null,
          vehicle: vehicleFromStored(shift.shift_scooter_usages),
        }
      })
      .filter((shift) => shift.openMs <= Date.now())
      .sort((a, b) => a.shiftDateObj.getTime() - b.shiftDateObj.getTime()) // ✅ Ordina per data crescente

    // Raggruppa per utente
    const groupedByUser = missingHours.reduce((acc, item) => {
      if (!acc[item.userId]) {
        acc[item.userId] = {
          userId: item.userId,
          username: item.username,
          primaryRole: item.primaryRole,
          shifts: []
        }
      }
      acc[item.userId].shifts.push({
        shiftId: item.shiftId,
        workedHoursId: item.workedHoursId,
        dayOfWeek: item.dayOfWeek,
        shiftType: item.shiftType,
        role: item.role,
        startTime: item.startTime,
        endTime: item.endTime,
        weekStart: item.weekStart,
        shiftDate: item.shiftDate, // ✅ Ora è una stringa ISO
        hoursStatus: item.hoursStatus,
        vehicle: item.vehicle,
      })
      return acc
    }, {} as Record<string, any>)

    const result = Object.values(groupedByUser).sort((a: any, b: any) => 
      a.username.localeCompare(b.username)
    )

    const rejectedCount = missingHours.filter(h => h.hoursStatus === 'REJECTED').length
    const notSubmittedCount = missingHours.filter(h => !h.hoursStatus).length
    
    console.log(`📊 [API /admin/hours-summary/missing] Query turni senza ore: ${shiftsWithoutHours.length}`)
    console.log(`📊 [API /admin/hours-summary/missing] Query turni con ore rifiutate: ${shiftsWithRejectedHours.length}`)
    console.log(`📊 [API /admin/hours-summary/missing] Totale dopo filtro passati: ${missingHours.length}`)
    console.log(`   - ❌ Ore non inviate: ${notSubmittedCount}`)
    console.log(`   - 🔴 Ore rifiutate: ${rejectedCount}`)
    console.log(`📊 [API /admin/hours-summary/missing] Utenti con turni da completare: ${result.length}`)

    return NextResponse.json({
      totalMissing: result.length,
      missingHours: result
    })
  } catch (error) {
    console.error('Error fetching missing hours:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

