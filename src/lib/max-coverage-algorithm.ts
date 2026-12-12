import { prisma } from './prisma'
import { Role, ShiftType, TransportType } from '@prisma/client'
import { isPriorityUser } from './utils'
import { addWeekCalendarDays, ensureUtcMondayWeekStart, utcCalendarDateKey } from './date-utils'
import { normalizeDate } from './normalize-date'

interface UserProfile {
  id: string
  username: string
  primaryRole: Role
  roles: Role[]
  primaryTransport: TransportType | null
  transports: TransportType[]
  availabilities: {
    dayOfWeek: number
    shiftType: ShiftType
    isAvailable: boolean
  }[]
}

interface ShiftRequirement {
  dayOfWeek: number
  shiftType: ShiftType
  role: Role
  requiredStaff: number
  priority: number
}

interface ScheduleShift {
  userId: string
  dayOfWeek: number
  shiftType: ShiftType
  role: Role
  startTime: string
  endTime: string
  priority: number
  score: number
}

interface ScheduleResult {
  shifts: ScheduleShift[]
  statistics: {
    totalShifts: number
    rolesAssigned: Record<Role, number>
    userWorkload: Record<string, number>
    gaps: {
      dayOfWeek: number
      shiftType: ShiftType
      role: Role
      required: number
      assigned: number
      missing: number
    }[]
    quality: {
      coverageScore: number
      overallScore: number
    }
  }
}

interface CandidateScore {
  user: UserProfile
  score: number
  reason: string
}

interface StartTimeDistribution {
  dayOfWeek: number
  shiftType: ShiftType
  role: Role
  startTime: string
  targetCount: number
}

/**
 * Improved max-coverage scheduler (v2).
 * Classic snapshot lives in max-coverage-algorithm-classic.ts.
 */
export class MaxCoverageAlgorithmImproved {
  
  // Orari personalizzati per utenti speciali
  private readonly CUSTOM_START_TIMES: Record<string, { pranzo: string; cena: string }> = {
    'mario.dipietro': { pranzo: '11:00', cena: '17:00' },
    'valentino.dipietro': { pranzo: '11:00', cena: '17:00' }
  }

  // Preferenze ruolo fisse (vincolo stretto finché quel ruolo ha ancora bisogno di gente)
  // Mario è dinamico: vedi getMarioPreferredRole()
  // Sala: Michele > Giulia (poi gli altri via scoring)
  private readonly VIP_ROLE_PREFERENCES: Record<string, Role> = {
    'valentino.dipietro': 'PIZZAIOLO',
    'michele.caiazzo': 'SALA',
    'giulia': 'SALA'
  }

  /** Ordine preferenza Sala (indice più basso = priorità più alta) */
  private readonly SALA_PRIORITY: string[] = ['michele.caiazzo', 'giulia']

  private getSalaPriorityRank(username: string): number {
    const idx = this.SALA_PRIORITY.indexOf(username.toLowerCase())
    return idx === -1 ? 100 : idx
  }

  /** userId → primaryTransport (in-memory cache for scooter checks) */
  private transportByUserId = new Map<string, TransportType | null>()
  /** Preloaded start-time distributions for the generate run */
  private startTimeDistributions: StartTimeDistribution[] = []
  /** Remaining high-priority gaps (for week-level opportunity cost) */
  private remainingPriorityGaps: ShiftRequirement[] = []

  /**
   * Verifica se un utente ha orari personalizzati
   */
  private hasCustomStartTime(username: string): boolean {
    return username in this.CUSTOM_START_TIMES
  }

  /**
   * Ottiene l'orario personalizzato per un utente (se esiste)
   */
  private getCustomStartTime(username: string, shiftType: ShiftType): string | null {
    const custom = this.CUSTOM_START_TIMES[username]
    if (!custom) return null
    return shiftType === 'PRANZO' ? custom.pranzo : custom.cena
  }

  /**
   * Verifica se un utente è prioritario
   */
  private isPriorityUser(username: string): boolean {
    return isPriorityUser(username) || username in this.VIP_ROLE_PREFERENCES || username === 'mario.dipietro'
  }

  /**
   * Mario: se in cucina ci sono già 2 → va al forno (PIZZAIOLO).
   * Se il forno è ancora a 0, Valentino non può coprirlo, e altri cuochi
   * disponibili coprono tutto il gap di cucina → va al forno (così non
   * occupa l'unico posto cucina lasciando il forno vuoto).
   * Altrimenti, se in cucina c'è al massimo 1 e serve ancora cucina → CUCINA.
   */
  private getMarioPreferredRole(
    turnGaps?: Record<Role, { required: number; assigned: number; gap: number }>,
    ctx?: {
      users: UserProfile[]
      schedule: ScheduleShift[]
      dayOfWeek: number
      shiftType: ShiftType
    }
  ): Role {
    if (!turnGaps) return 'PIZZAIOLO'
    const cucina = turnGaps.CUCINA
    if (cucina && cucina.required > 0 && cucina.assigned >= 2) {
      return 'PIZZAIOLO'
    }

    const forno = turnGaps.PIZZAIOLO
    const fornoVuoto = !!forno && forno.required > 0 && forno.assigned === 0
    if (fornoVuoto && ctx && cucina && cucina.gap > 0) {
      const valentinoLibero = this.valentinoCanTakePizzaiolo(
        ctx.users,
        ctx.schedule,
        ctx.dayOfWeek,
        ctx.shiftType
      )
      const altriInCucina = this.countOtherCucinaAvailable(
        ctx.users,
        ctx.schedule,
        ctx.dayOfWeek,
        ctx.shiftType
      )
      if (!valentinoLibero && altriInCucina >= cucina.gap) {
        return 'PIZZAIOLO'
      }
    }

    if (cucina && cucina.required > 0 && cucina.assigned <= 1 && cucina.gap > 0) {
      return 'CUCINA'
    }
    return 'PIZZAIOLO'
  }

  /** Valentino libero su questo turno e in grado di prendere il forno. */
  private valentinoCanTakePizzaiolo(
    users: UserProfile[],
    schedule: ScheduleShift[],
    dayOfWeek: number,
    shiftType: ShiftType
  ): boolean {
    const valentino = users.find(u => u.username === 'valentino.dipietro')
    if (!valentino || !valentino.roles.includes('PIZZAIOLO')) return false
    const already = schedule.some(
      s => s.userId === valentino.id && s.dayOfWeek === dayOfWeek && s.shiftType === shiftType
    )
    if (already) return false
    const availability = valentino.availabilities.find(
      a => a.dayOfWeek === dayOfWeek && a.shiftType === shiftType
    )
    return !!availability?.isAvailable
  }

  /** Cuochi diversi da Mario, disponibili e non già assegnati a questo turno. */
  private countOtherCucinaAvailable(
    users: UserProfile[],
    schedule: ScheduleShift[],
    dayOfWeek: number,
    shiftType: ShiftType
  ): number {
    return users.filter(u => {
      if (u.username === 'mario.dipietro') return false
      if (!u.roles.includes('CUCINA')) return false
      const already = schedule.some(
        s => s.userId === u.id && s.dayOfWeek === dayOfWeek && s.shiftType === shiftType
      )
      if (already) return false
      const availability = u.availabilities.find(
        a => a.dayOfWeek === dayOfWeek && a.shiftType === shiftType
      )
      return !!availability?.isAvailable
    }).length
  }

  private marioPreferenceLabel(
    turnGaps: Record<Role, { required: number; assigned: number; gap: number }>,
    pref: Role
  ): string {
    if (pref === 'CUCINA') return 'mario→cucina (≤1 in cucina)'
    if (turnGaps.CUCINA && turnGaps.CUCINA.assigned >= 2) return 'mario→forno (cucina già a 2)'
    return 'mario→forno (cucina coperta da altri)'
  }
  
  /**
   * Ottiene i limiti di trasporto configurati
   */
  private async getTransportLimits(): Promise<{ maxScooter: number }> {
    const scooterSetting = await prisma.systemSettings.findUnique({
      where: { key: 'scooter_count' }
    })
    
    return {
      maxScooter: parseInt(scooterSetting?.value || '4')
    }
  }
  
  /**
   * Preload start-time distributions once per generate run
   */
  private async preloadStartTimeDistributions(): Promise<void> {
    const rows = await prisma.shift_start_time_distributions.findMany({
      where: {
        isActive: true,
        targetCount: { gt: 0 }
      },
      orderBy: { startTime: 'asc' }
    })
    this.startTimeDistributions = rows.map(r => ({
      dayOfWeek: r.dayOfWeek,
      shiftType: r.shiftType as ShiftType,
      role: r.role as Role,
      startTime: r.startTime,
      targetCount: r.targetCount
    }))
  }

  private buildTransportCache(users: UserProfile[]): void {
    this.transportByUserId.clear()
    for (const user of users) {
      this.transportByUserId.set(user.id, user.primaryTransport)
    }
  }

  /**
   * Verifica se si può aggiungere un altro scooter al turno (in-memory)
   */
  private checkScooterLimit(
    candidate: UserProfile,
    currentSchedule: ScheduleShift[],
    dayOfWeek: number,
    shiftType: ShiftType,
    maxScooter: number
  ): boolean {
    if (!candidate.roles.includes('FATTORINO') || candidate.primaryTransport !== 'SCOOTER') {
      return true
    }

    const sameShiftFattorini = currentSchedule.filter(s =>
      s.dayOfWeek === dayOfWeek &&
      s.shiftType === shiftType &&
      s.role === 'FATTORINO'
    )

    let scooterCount = 0
    for (const shift of sameShiftFattorini) {
      if (this.transportByUserId.get(shift.userId) === 'SCOOTER') {
        scooterCount++
      }
    }

    return scooterCount < maxScooter
  }

  /**
   * Ottiene gli orari standard per i turni
   */
  private getGlobalShiftTimes(shiftType: ShiftType): { start: string; end: string } {
    return shiftType === 'PRANZO' 
      ? { start: '11:30', end: '14:00' }
      : { start: '18:00', end: '22:00' }
  }

  /**
   * Ottiene l'orario di inizio ottimale basandosi sulle distribuzioni precaricate
   */
  private getOptimalStartTime(
    shiftType: ShiftType, 
    role: Role, 
    dayOfWeek: number,
    assignedStartTimes: Map<string, number>,
    username?: string
  ): string {
    if (username && this.hasCustomStartTime(username)) {
      const customTime = this.getCustomStartTime(username, shiftType)
      if (customTime) {
        console.log(`      🌟 ${username}: orario personalizzato ${customTime}`)
        return customTime
      }
    }

    const distributions = this.startTimeDistributions.filter(
      d => d.dayOfWeek === dayOfWeek && d.shiftType === shiftType && d.role === role
    )

    if (distributions.length === 0) {
      return shiftType === 'PRANZO' ? '11:30' : '18:00'
    }

    let bestSlot = distributions[0].startTime
    let maxSpace = -1

    for (const dist of distributions) {
      const key = `${dayOfWeek}_${shiftType}_${role}_${dist.startTime}`
      const currentCount = assignedStartTimes.get(key) || 0
      const availableSpace = dist.targetCount - currentCount

      if (availableSpace > maxSpace) {
        maxSpace = availableSpace
        bestSlot = dist.startTime
      }
    }

    return bestSlot
  }

  /**
   * Priorità per i ruoli
   */
  private getRolePriority(role: Role): number {
    const priorities = {
      'PIZZAIOLO': 10,
      'CUCINA': 8,
      'FATTORINO': 6,
      'SALA': 4,
      'ADMIN': 1
    }
    return priorities[role] || 0
  }

  /**
   * Priorità per i turni (weekend e cene più importanti)
   */
  private getShiftPriority(dayOfWeek: number, shiftType: ShiftType): number {
    let priority = 1
    if (dayOfWeek === 4 || dayOfWeek === 5 || dayOfWeek === 6) priority += 2 // Ven/Sab/Dom
    if (shiftType === 'CENA') priority += 1
    return priority
  }

  /**
   * Analizza la scarsità/abbondanza di ogni ruolo nel sistema
   */
  private analyzeRoleScarcity(
    users: UserProfile[], 
    requirements: ShiftRequirement[]
  ): Record<Role, { demand: number; supply: number; scarcityScore: number }> {
    const analysis: Record<Role, { demand: number; supply: number; scarcityScore: number }> = {
      PIZZAIOLO: { demand: 0, supply: 0, scarcityScore: 0 },
      CUCINA: { demand: 0, supply: 0, scarcityScore: 0 },
      FATTORINO: { demand: 0, supply: 0, scarcityScore: 0 },
      SALA: { demand: 0, supply: 0, scarcityScore: 0 },
      ADMIN: { demand: 0, supply: 0, scarcityScore: 0 }
    }

    requirements.forEach(req => {
      analysis[req.role].demand += req.requiredStaff
    })

    // SUPPLY: available person-slots (role holders × available turns), weighted
    users.forEach(user => {
      const availableSlots = user.availabilities.filter(a => a.isAvailable).length
      if (availableSlots === 0) return

      user.roles.forEach(role => {
        const weight = role === user.primaryRole ? 1.0 : 0.7
        analysis[role].supply += weight * Math.min(1, availableSlots / 4)
      })
    })

    Object.keys(analysis).forEach(role => {
      const r = role as Role
      if (analysis[r].supply > 0) {
        analysis[r].scarcityScore = analysis[r].demand / analysis[r].supply
      } else {
        analysis[r].scarcityScore = 999
      }
    })

    return analysis
  }

  /**
   * ALGORITMO PRINCIPALE - Genera lo schedule ottimizzato
   */
  async generateMaxCoverageSchedule(weekStart: Date): Promise<ScheduleResult> {
    console.log('\n🚀 ===== ALGORITMO MIGLIORATO (v2) DI SCHEDULING =====')
    console.log(`📅 Settimana: ${weekStart.toISOString().split('T')[0]}`)
    
    // 1. Carica tutti i dati necessari
    const users = await this.loadUserProfiles(weekStart)
    const requirements = await this.loadShiftRequirements(weekStart)
    const transportLimits = await this.getTransportLimits()
    await this.preloadStartTimeDistributions()
    this.buildTransportCache(users)
    
    // Fresh regenerate: never seed from existing DB shifts
    const existingShifts: ScheduleShift[] = []
    
    console.log(`\n📊 Dati caricati:`)
    console.log(`   👥 Utenti attivi: ${users.length}`)
    console.log(`   📋 Requisiti turni: ${requirements.length}`)
    console.log(`   🔄 Seed turni esistenti: 0 (fresh regenerate)`)
    console.log(`   🛵 Limite scooter per turno: ${transportLimits.maxScooter}`)
    console.log(`   ⏰ Distribuzioni orari: ${this.startTimeDistributions.length}`)
    
    // 1.5 Analizza scarsità ruoli (fondamentale per scoring intelligente!)
    const roleScarcity = this.analyzeRoleScarcity(users, requirements)
    console.log(`\n📊 Analisi scarsità ruoli:`)
    Object.entries(roleScarcity).forEach(([role, stats]) => {
      if (stats.demand > 0) {
        const status = stats.scarcityScore > 1.5 ? '🔴 CRITICO' : 
                       stats.scarcityScore > 1.0 ? '🟡 SCARSO' : 
                       '🟢 OK'
        console.log(`   ${status} ${role}: domanda=${stats.demand.toFixed(0)} offerta=${stats.supply.toFixed(1)} scarsità=${stats.scarcityScore.toFixed(2)}`)
      }
    })
    
    // Statistiche disponibilità
    const totalAvailabilities = users.reduce((sum, u) => sum + u.availabilities.filter(a => a.isAvailable).length, 0)
    const usersWithAvailabilities = users.filter(u => u.availabilities.some(a => a.isAvailable)).length
    console.log(`\n✅ Disponibilità dichiarate:`)
    console.log(`   Total disponibilità: ${totalAvailabilities}`)
    console.log(`   Utenti con disponibilità: ${usersWithAvailabilities}/${users.length}`)
    
    if (usersWithAvailabilities === 0) {
      console.warn('\n⚠️  ATTENZIONE: Nessun utente ha disponibilità per questa settimana!')
      return {
        shifts: existingShifts,
        statistics: this.calculateStatistics(existingShifts, requirements, users)
      }
    }
    
    // 2. Min-coverage first: 1° posto per ogni ruolo del turno, poi 2° posto, ecc.
    // (evita di riempire 2 Cucina prima di avere 1 Fattorino / 1 Sala)
    const sortedRequirements = this.orderRequirementsMinCoverageFirst(
      this.prioritizeRequirements(requirements)
    )
    this.remainingPriorityGaps = [...sortedRequirements]
    
    console.log(`\n🎯 Requisiti ordinati per priorità:`)
    sortedRequirements.slice(0, 5).forEach(req => {
      console.log(`   ${this.getDayName(req.dayOfWeek)} ${req.shiftType} ${req.role}: ${req.requiredStaff} persone (priorità: ${req.priority})`)
    })
    
    // 3. FASE 0: Assegnamento Prioritario per VIP ai RUOLI PIZZAIOLO/CUCINA
    console.log(`\n\n🌟 === FASE 0: ASSEGNAMENTO VIP AI RUOLI PIZZAIOLO/CUCINA ===`)
    console.log(`   valentino.dipietro → PIZZAIOLO (vincolato)`)
    console.log(`   mario.dipietro → PIZZAIOLO e/o CUCINA secondo priorità requisiti`)
    
    const vipPreferredRequirements = sortedRequirements.filter(req => 
      req.role === 'PIZZAIOLO' || req.role === 'CUCINA'
    )
    
    let schedule = await this.intelligentAssignment(
      users, 
      vipPreferredRequirements,
      existingShifts, 
      transportLimits,
      'vip',
      roleScarcity
    )
    
    // 4. FASE 1: Assegnamento Ottimale con Ruoli Primari
    console.log(`\n\n🥇 === FASE 1: ASSEGNAMENTO CON RUOLI PRIMARI ===`)
    schedule = await this.intelligentAssignment(
      users, 
      sortedRequirements,
      schedule, 
      transportLimits,
      'primary',
      roleScarcity
    )
    
    // 4.5 FASE 1.5: Focus su Ruoli Critici con Ruoli Secondari
    let gaps = this.findGaps(schedule, requirements)
    if (gaps.length > 0) {
      const criticalGaps = gaps.filter(gap => roleScarcity[gap.role].scarcityScore > 1.5)
      
      if (criticalGaps.length > 0) {
        console.log(`\n\n🔴 === FASE 1.5: FOCUS SU RUOLI CRITICI (ruoli secondari) ===`)
        console.log(`   Ruoli critici da coprire: ${criticalGaps.map(g => g.role).join(', ')}`)
        
        const criticalRequirements = this.orderRequirementsMinCoverageFirst(
          this.gapsToRequirements(criticalGaps, requirements)
        )
        schedule = await this.intelligentAssignment(
          users, 
          criticalRequirements, 
          schedule, 
          transportLimits,
          'secondary',
          roleScarcity
        )
      }
    }
    
    // 5. FASE 2: Completamento con Ruoli Secondari
    gaps = this.findGaps(schedule, requirements)
    if (gaps.length > 0) {
      console.log(`\n\n🥈 === FASE 2: COMPLETAMENTO CON RUOLI SECONDARI ===`)
      console.log(`   Gap rimanenti da colmare: ${gaps.length}`)
      
      const gapRequirements = this.orderRequirementsMinCoverageFirst(
        this.gapsToRequirements(gaps, requirements)
      )
      schedule = await this.intelligentAssignment(
        users, 
        gapRequirements, 
        schedule, 
        transportLimits,
        'secondary',
        roleScarcity
      )
    }
    
    // 6. FASE 3: Flessibilità Vincoli Riposo
    gaps = this.findGaps(schedule, requirements)
    if (gaps.length > 0) {
      console.log(`\n\n🔥 === FASE 3: RILASSAMENTO VINCOLI RIPOSO ===`)
      console.log(`   Gap critici rimanenti: ${gaps.length}`)
      
      const gapRequirements = this.orderRequirementsMinCoverageFirst(
        this.gapsToRequirements(gaps, requirements)
      )
      schedule = await this.intelligentAssignment(
        users, 
        gapRequirements, 
        schedule, 
        transportLimits,
        'flexible',
        roleScarcity
      )
    }

    // 7. FASE POST-OTTIMIZZAZIONE
    console.log(`\n\n🔧 === FASE POST-OTTIMIZZAZIONE ===`)
    console.log(`   Analisi turno per turno per possibili miglioramenti...`)
    const assignedStartTimes = new Map<string, number>()
    schedule.forEach(shift => {
      const key = `${shift.dayOfWeek}_${shift.shiftType}_${shift.role}_${shift.startTime}`
      assignedStartTimes.set(key, (assignedStartTimes.get(key) || 0) + 1)
    })
    schedule = await this.refineSchedule(schedule, requirements, users, transportLimits, assignedStartTimes)

    // 7.4 Mario dinamico: se cucina è già a ≥2 e il forno ha ancora gap → Mario va PIZZAIOLO
    console.log(`\n\n👨‍🍳 === APPLICA REGOLA MARIO (cucina≥2 → forno) ===`)
    schedule = this.applyMarioRolePreference(schedule, requirements, users)
    
    // 7.5 OTTIMIZZAZIONE COORDINAMENTO VIP
    console.log(`\n\n🎯 === OTTIMIZZAZIONE COORDINAMENTO VIP ===`)
    schedule = this.optimizeVIPCoordination(schedule, requirements, users)

    // 7.6 Bilancio carico FATTORINI: sostituisci chi lavora troppo con colleghi più scarichi
    console.log(`\n\n🛵 === BILANCIO CARICO FATTORINI ===`)
    schedule = this.rebalanceFattoriniWorkload(schedule, users, transportLimits, assignedStartTimes)
    
    // 8. Calcola statistiche finali
    const statistics = this.calculateStatistics(schedule, requirements, users)
    
    // 9. Report finale
    const finalGaps = this.findGaps(schedule, requirements)
    console.log(`\n\n✅ ===== RISULTATI FINALI =====`)
    console.log(`📊 Turni generati: ${schedule.length}`)
    console.log(`📈 Copertura: ${(statistics.quality.coverageScore * 100).toFixed(1)}%`)
    console.log(`⚠️  Gap rimanenti: ${finalGaps.length}`)
    
    const workloadValues = Object.values(statistics.userWorkload)
    if (workloadValues.length > 0) {
      const avgWorkload = workloadValues.reduce((a, b) => a + b, 0) / workloadValues.length
      const maxWorkload = Math.max(...workloadValues)
      const minWorkload = Math.min(...workloadValues)
      console.log(`\n👥 Distribuzione turni:`)
      console.log(`   Media: ${avgWorkload.toFixed(1)} turni/persona`)
      console.log(`   Min: ${minWorkload} turni`)
      console.log(`   Max: ${maxWorkload} turni`)
    }
    
    if (finalGaps.length > 0) {
      console.log(`\n⚠️  Gap non risolti:`)
      finalGaps.slice(0, 10).forEach(gap => {
        const potentialCandidates = users.filter(u => u.roles.includes(gap.role))
        console.log(`   - ${this.getDayName(gap.dayOfWeek)} ${gap.shiftType} ${gap.role}: mancano ${gap.missing}/${gap.required}`)
        console.log(`     (${potentialCandidates.length} persone hanno il ruolo)`)
      })
    }
    
    return {
      shifts: schedule,
      statistics
    }
  }

  /**
   * Applica la regola dinamica di Mario a fine generazione:
   * se è in CUCINA e lì ci sono già ≥2 mentre il forno ha ancora gap → spostalo in PIZZAIOLO.
   * (Non fa il percorso inverso: altrimenti oscillerebbe C↔P.)
   */
  private applyMarioRolePreference(
    schedule: ScheduleShift[],
    requirements: ShiftRequirement[],
    users: UserProfile[]
  ): ScheduleShift[] {
    const mario = users.find(u => u.username === 'mario.dipietro')
    if (!mario || !mario.roles.includes('PIZZAIOLO')) return schedule

    const turnKeys = new Set<string>()
    schedule.forEach(s => turnKeys.add(`${s.dayOfWeek}_${s.shiftType}`))

    let moves = 0
    for (const turnKey of Array.from(turnKeys)) {
      const [dayOfWeek, shiftType] = turnKey.split('_')
      const day = parseInt(dayOfWeek)
      const shift = shiftType as ShiftType

      const marioIdx = schedule.findIndex(
        s => s.userId === mario.id && s.dayOfWeek === day && s.shiftType === shift
      )
      if (marioIdx === -1) continue
      if (schedule[marioIdx].role !== 'CUCINA') continue

      const gaps = this.calculateTurnGaps(schedule, requirements, day, shift)
      if (gaps.CUCINA.assigned < 2) continue
      if (gaps.PIZZAIOLO.gap <= 0) continue

      console.log(
        `   🔄 Mario ${this.getDayName(day)} ${shift}: CUCINA → PIZZAIOLO (cucina ${gaps.CUCINA.assigned}/${gaps.CUCINA.required}, forno ${gaps.PIZZAIOLO.assigned}/${gaps.PIZZAIOLO.required})`
      )
      schedule[marioIdx].role = 'PIZZAIOLO'
      moves++
    }

    if (moves === 0) {
      console.log(`   ℹ️  Nessuno spostamento Mario necessario`)
    } else {
      console.log(`   ✅ Mario riallineato su ${moves} turni`)
    }
    return schedule
  }

  /**
   * Ribilancia i turni FATTORINO: se qualcuno ha molti più turni di un collega
   * libero sullo stesso turno, sostituiscilo (senza abbassare la copertura).
   */
  private rebalanceFattoriniWorkload(
    schedule: ScheduleShift[],
    users: UserProfile[],
    transportLimits: { maxScooter: number },
    assignedStartTimes: Map<string, number>
  ): ScheduleShift[] {
    const fatCount = (userId: string) =>
      schedule.filter(s => s.userId === userId && s.role === 'FATTORINO').length

    let swaps = 0
    let guard = 0
    const maxSwaps = 80

    while (guard++ < maxSwaps) {
      const fatShifts = schedule
        .map((s, index) => ({ s, index }))
        .filter(({ s }) => s.role === 'FATTORINO')
        .sort((a, b) => fatCount(b.s.userId) - fatCount(a.s.userId))

      let swapped = false

      for (const { s: heavyShift, index: heavyIdx } of fatShifts) {
        const heavyUser = users.find(u => u.id === heavyShift.userId)
        if (!heavyUser) continue
        const heavyLoad = fatCount(heavyUser.id)
        if (heavyLoad <= 1) continue

        const day = heavyShift.dayOfWeek
        const shift = heavyShift.shiftType
        const assignedIds = new Set(
          schedule
            .filter(x => x.dayOfWeek === day && x.shiftType === shift)
            .map(x => x.userId)
        )

        const lighter = users
          .filter(u => {
            if (!u.roles.includes('FATTORINO')) return false
            if (assignedIds.has(u.id)) return false
            const av = u.availabilities.find(
              a => a.dayOfWeek === day && a.shiftType === shift
            )
            if (!av?.isAvailable) return false
            // Solo se il carico è chiaramente inferiore (almeno 2 turni in meno)
            return fatCount(u.id) <= heavyLoad - 2
          })
          .sort((a, b) => fatCount(a.id) - fatCount(b.id) || a.username.localeCompare(b.username))

        for (const lightUser of lighter) {
          // Scooter check for the replacement
          if (lightUser.primaryTransport === 'SCOOTER') {
            const withoutHeavy = schedule.filter((_, i) => i !== heavyIdx)
            const canAdd = this.checkScooterLimit(
              lightUser,
              withoutHeavy,
              day,
              shift,
              transportLimits.maxScooter
            )
            if (!canAdd && !lightUser.transports.some(t => t !== 'SCOOTER')) {
              continue
            }
          }

          console.log(
            `   🔄 ${heavyUser.username} (fat=${heavyLoad}) ←sostituito da← ${lightUser.username} (fat=${fatCount(lightUser.id)}) su ${this.getDayName(day)} ${shift}`
          )

          // Decremen old start-time key, assign new person keeping similar start if possible
          const oldKey = `${day}_${shift}_FATTORINO_${heavyShift.startTime}`
          assignedStartTimes.set(oldKey, Math.max(0, (assignedStartTimes.get(oldKey) || 1) - 1))

          const startTime = this.getOptimalStartTime(
            shift,
            'FATTORINO',
            day,
            assignedStartTimes,
            lightUser.username
          )
          schedule[heavyIdx] = {
            ...heavyShift,
            userId: lightUser.id,
            startTime,
            endTime: heavyShift.endTime
          }
          const newKey = `${day}_${shift}_FATTORINO_${startTime}`
          assignedStartTimes.set(newKey, (assignedStartTimes.get(newKey) || 0) + 1)

          swaps++
          swapped = true
          break
        }
        if (swapped) break
      }

      if (!swapped) break
    }

    if (swaps === 0) {
      console.log(`   ℹ️  Carico fattorini già bilanciato`)
    } else {
      console.log(`   ✅ ${swaps} sostituzioni per bilanciare i fattorini`)
    }
    return schedule
  }

  /**
   * Ottimizza il coordinamento tra valentino e mario.
   * Valentino resta sempre sul forno quando possibile.
   * Mario segue getMarioPreferredRole (non è sempre CUCINA).
   */
  private optimizeVIPCoordination(
    schedule: ScheduleShift[],
    requirements: ShiftRequirement[],
    users: UserProfile[]
  ): ScheduleShift[] {
    let swapsCount = 0

    const turnKeys = new Set<string>()
    schedule.forEach(shift => {
      turnKeys.add(`${shift.dayOfWeek}_${shift.shiftType}`)
    })

    for (const turnKey of Array.from(turnKeys)) {
      const [dayOfWeek, shiftType] = turnKey.split('_')
      const day = parseInt(dayOfWeek)
      const shift = shiftType as ShiftType

      let valentinoShift: ScheduleShift | undefined
      let marioShift: ScheduleShift | undefined

      for (const s of schedule.filter(x => x.dayOfWeek === day && x.shiftType === shift)) {
        const userProfile = users.find(u => u.id === s.userId)
        if (userProfile?.username === 'valentino.dipietro') valentinoShift = s
        else if (userProfile?.username === 'mario.dipietro') marioShift = s
      }

      if (!valentinoShift || !marioShift) continue

      const valentinoUser = users.find(u => u.id === valentinoShift!.userId)!
      const marioUser = users.find(u => u.id === marioShift!.userId)!
      const gaps = this.calculateTurnGaps(schedule, requirements, day, shift)
      const marioPref = this.getMarioPreferredRole(gaps, {
        users,
        schedule,
        dayOfWeek: day,
        shiftType: shift
      })

      console.log(`   🔍 ${this.getDayName(day)} ${shift}:`)
      console.log(
        `      valentino: ${valentinoShift.role}, mario: ${marioShift.role} (mario preferisce ${marioPref})`
      )

      const valentinoRole = valentinoShift.role
      const marioRole = marioShift.role

      // Valentino in cucina + Mario al forno → swap classico
      if (valentinoRole === 'CUCINA' && marioRole === 'PIZZAIOLO') {
        if (
          valentinoUser.roles.includes('PIZZAIOLO') &&
          marioUser.roles.includes('CUCINA')
        ) {
          console.log(
            `      🔄 SWAP: valentino ${valentinoRole}→PIZZAIOLO, mario ${marioRole}→CUCINA`
          )
          const valentinoIndex = schedule.findIndex(
            s =>
              s.userId === valentinoShift!.userId &&
              s.dayOfWeek === day &&
              s.shiftType === shift &&
              s.role === valentinoRole
          )
          const marioIndex = schedule.findIndex(
            s =>
              s.userId === marioShift!.userId &&
              s.dayOfWeek === day &&
              s.shiftType === shift &&
              s.role === marioRole
          )
          if (valentinoIndex !== -1 && marioIndex !== -1) {
            schedule[valentinoIndex].role = 'PIZZAIOLO'
            schedule[marioIndex].role = 'CUCINA'
            swapsCount++
            console.log(`      ✅ Swap completato!`)
          }
        } else {
          console.log(`      ⚠️  Swap non possibile: ruoli mancanti`)
        }
        continue
      }

      if (valentinoRole === 'PIZZAIOLO' && marioRole === marioPref) {
        console.log(`      ✅ Configurazione già ottimale!`)
      } else {
        console.log(`      ℹ️  Nessuno swap Valentino↔Mario applicabile`)
      }
    }

    if (swapsCount > 0) {
      console.log(`\n   ✅ Coordinamento VIP ottimizzato: ${swapsCount} swap effettuati`)
    } else {
      console.log(`\n   ℹ️  Nessuno swap Valentino↔Mario necessario`)
    }

    return schedule
  }

  /**
   * Post-ottimizzazione: Rifinisce il piano turno per turno
   * Cerca opportunità per spostare persone tra ruoli per migliorare la copertura
   */
  private refineSchedule(
    initialSchedule: ScheduleShift[],
    requirements: ShiftRequirement[],
    users: UserProfile[],
    transportLimits: { maxScooter: number },
    assignedStartTimes: Map<string, number>
  ): ScheduleShift[] {
    let schedule = [...initialSchedule]
    let improvementsMade = 0

    const turns = new Set<string>()
    schedule.forEach(shift => {
      turns.add(`${shift.dayOfWeek}_${shift.shiftType}`)
    })
    requirements.forEach(req => {
      turns.add(`${req.dayOfWeek}_${req.shiftType}`)
    })

    for (const turnKey of Array.from(turns)) {
      const [dayOfWeek, shiftType] = turnKey.split('_')
      const day = parseInt(dayOfWeek)
      const shift = shiftType as ShiftType

      console.log(`\n   🔍 ${this.getDayName(day)} ${shift}:`)

      let turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
      let turnShifts = schedule.filter(s => s.dayOfWeek === day && s.shiftType === shift)

      const gapDebug = Object.entries(turnGaps)
        .filter(([_, info]) => info.required > 0)
        .map(([role, info]) => `${role}:${info.assigned}/${info.required}`)
        .join(', ')
      console.log(`      📊 Gap turno: ${gapDebug || 'nessuno'}`)

      let overStaffed: Role[] = []
      let underStaffed: Role[] = []

      Object.entries(turnGaps).forEach(([role, info]) => {
        if (info.required > 0) {
          if (info.assigned > info.required) {
            overStaffed.push(role as Role)
            console.log(`         → ${role} SOVRA-COPERTO: ${info.assigned} > ${info.required}`)
          } else if (info.assigned < info.required) {
            underStaffed.push(role as Role)
            console.log(`         → ${role} SOTTO-COPERTO: ${info.assigned} < ${info.required}`)
          }
        }
      })

      if (overStaffed.length === 0 && underStaffed.length === 0) {
        console.log(`      ✅ Turno già ottimale`)
        continue
      }

      // STRATEGIA 0: Fill roles that still have ZERO people (min coverage).
      // May move from a HIGHER-priority role (e.g. FATTORINO → empty SALA) if that
      // role keeps at least 1 person. Do NOT move into a role that already has ≥1
      // just because it has a residual gap (that is seat 2+).
      underStaffed.sort(
        (a, b) => this.getRolePriority(b) - this.getRolePriority(a)
      )
      for (const toRole of [...underStaffed]) {
        turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
        if (turnGaps[toRole].gap <= 0) continue
        if (turnGaps[toRole].assigned > 0) continue // already has min coverage

        turnShifts = schedule.filter(s => s.dayOfWeek === day && s.shiftType === shift)
        const movable = turnShifts
          .map(s => ({ shift: s, user: users.find(u => u.id === s.userId) }))
          .filter(({ shift: s, user }) => {
            if (!user) return false
            if (!user.roles.includes(toRole)) return false
            if (s.role === toRole) return false
            // Never move Michele off SALA / Valentino off PIZZAIOLO / Giulia off SALA
            const fixedPref = this.VIP_ROLE_PREFERENCES[user.username]
            if (fixedPref && s.role === fixedPref) return false
            // Mario: only move toward his dynamic preferred role
            if (user.username === 'mario.dipietro') {
              const marioPref = this.getMarioPreferredRole(turnGaps, {
                users,
                schedule,
                dayOfWeek: day,
                shiftType: shift
              })
              if (toRole !== marioPref) return false
            }
            // Don't strip a role down to zero if it still requires staff
            const fromInfo = turnGaps[s.role]
            if (fromInfo && fromInfo.required > 0 && fromInfo.assigned <= 1) return false
            return true
          })
          // Prefer taking surplus from roles that already have the most people
          .sort(
            (a, b) =>
              (turnGaps[b.shift.role]?.assigned ?? 0) - (turnGaps[a.shift.role]?.assigned ?? 0)
          )

        for (const { shift: shiftToMove, user: userProfile } of movable) {
          turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
          if (turnGaps[toRole].gap <= 0 || turnGaps[toRole].assigned > 0) break
          if (!userProfile) continue

          let canSwap = true
          if (toRole === 'FATTORINO' && userProfile.primaryTransport === 'SCOOTER') {
            const scheduleWithoutCurrent = schedule.filter(s =>
              !(s.userId === shiftToMove.userId && s.dayOfWeek === day && s.shiftType === shift)
            )
            canSwap = this.checkScooterLimit(
              userProfile,
              scheduleWithoutCurrent,
              day,
              shift,
              transportLimits.maxScooter
            )
            if (!canSwap && userProfile.transports.some(t => t !== 'SCOOTER')) {
              canSwap = true
            }
          }
          if (!canSwap) continue

          const fromInfo = turnGaps[shiftToMove.role]
          if (fromInfo && fromInfo.required > 0 && fromInfo.assigned <= 1) continue

          const shiftIndex = schedule.findIndex(s =>
            s.userId === shiftToMove.userId &&
            s.dayOfWeek === day &&
            s.shiftType === shift &&
            s.role === shiftToMove.role
          )
          if (shiftIndex === -1) continue

          const oldRole = schedule[shiftIndex].role
          schedule[shiftIndex].role = toRole
          console.log(`      ⬆️ MIN-COVER: ${userProfile.username} ${oldRole} → ${toRole} (ruolo era vuoto)`)
          improvementsMade++
        }
      }

      // Recompute staffing after priority moves
      turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
      turnShifts = schedule.filter(s => s.dayOfWeek === day && s.shiftType === shift)
      overStaffed = []
      underStaffed = []
      Object.entries(turnGaps).forEach(([role, info]) => {
        if (info.required > 0) {
          if (info.assigned > info.required) overStaffed.push(role as Role)
          else if (info.assigned < info.required) underStaffed.push(role as Role)
        }
      })

      for (const fromRole of overStaffed) {
        for (const toRole of [...underStaffed]) {
          const shiftsInOverStaffed = turnShifts.filter(s => s.role === fromRole)

          for (const shiftToMove of shiftsInOverStaffed) {
            const userProfile = users.find(u => u.id === shiftToMove.userId)
            if (!userProfile) continue
            if (!userProfile.roles.includes(toRole)) continue

            const availability = userProfile.availabilities.find(av =>
              av.dayOfWeek === day && av.shiftType === shift
            )
            if (!availability?.isAvailable) continue

            let canSwap = true
            if (toRole === 'FATTORINO' && userProfile.primaryTransport === 'SCOOTER') {
              const scheduleWithoutCurrent = schedule.filter(s =>
                !(s.userId === shiftToMove.userId && s.dayOfWeek === day && s.shiftType === shift)
              )
              canSwap = this.checkScooterLimit(
                userProfile,
                scheduleWithoutCurrent,
                day,
                shift,
                transportLimits.maxScooter
              )

              if (!canSwap) {
                const hasAlternativeTransport = userProfile.transports.some(t => t !== 'SCOOTER')
                if (hasAlternativeTransport) {
                  canSwap = true
                  console.log(`      🚗 ${userProfile.username}: usa AUTO per swap (limite scooter raggiunto)`)
                }
              }
            }

            if (!canSwap) {
              console.log(`      ⛔ ${userProfile.username}: limite scooter raggiunto, no alternative`)
              continue
            }

            const fromGap = this.calculateTurnGaps(schedule, requirements, day, shift)[fromRole]
            if (fromGap.assigned <= fromGap.required) continue

            const shiftIndex = schedule.findIndex(s =>
              s.userId === shiftToMove.userId &&
              s.dayOfWeek === day &&
              s.shiftType === shift &&
              s.role === fromRole
            )

            if (shiftIndex !== -1) {
              const oldRole = schedule[shiftIndex].role
              schedule[shiftIndex].role = toRole
              console.log(`      🔄 SWAP: ${userProfile.username} ${oldRole} → ${toRole}`)
              improvementsMade++

              turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
              turnShifts = schedule.filter(s => s.dayOfWeek === day && s.shiftType === shift)
              if (turnGaps[toRole].assigned >= turnGaps[toRole].required) {
                break
              }
            }
          }
        }
      }

      turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
      underStaffed = []
      Object.entries(turnGaps).forEach(([role, info]) => {
        if (info.required > 0 && info.assigned < info.required) {
          underStaffed.push(role as Role)
        }
      })

      if (underStaffed.length > 0) {
        console.log(`\n      🔎 Tentativo di aggiungere persone ai ruoli mancanti...`)

        for (const toRole of underStaffed) {
          turnGaps = this.calculateTurnGaps(schedule, requirements, day, shift)
          const currentGap = turnGaps[toRole].gap
          if (currentGap <= 0) continue

          const assignedUserIds = new Set(
            schedule.filter(s => s.dayOfWeek === day && s.shiftType === shift).map(s => s.userId)
          )

          const availableUsers = users.filter(u => {
            if (!u.roles.includes(toRole)) return false
            const availability = u.availabilities.find(av =>
              av.dayOfWeek === day && av.shiftType === shift
            )
            if (!availability?.isAvailable) return false
            if (assignedUserIds.has(u.id)) return false
            return true
          })

          const sortedUsers = availableUsers.sort((a, b) => {
            if (toRole === 'FATTORINO') {
              const aFat = schedule.filter(s => s.userId === a.id && s.role === 'FATTORINO').length
              const bFat = schedule.filter(s => s.userId === b.id && s.role === 'FATTORINO').length
              if (aFat !== bFat) return aFat - bFat
            }
            const aShifts = schedule.filter(s => s.userId === a.id).length
            const bShifts = schedule.filter(s => s.userId === b.id).length
            return aShifts - bShifts
          })

          let added = 0
          for (const user of sortedUsers) {
            if (added >= currentGap) break

            if (toRole === 'FATTORINO' && user.primaryTransport === 'SCOOTER') {
              const canAdd = this.checkScooterLimit(
                user,
                schedule,
                day,
                shift,
                transportLimits.maxScooter
              )

              if (!canAdd) {
                const hasAlternativeTransport = user.transports.some(t => t !== 'SCOOTER')
                if (!hasAlternativeTransport) {
                  console.log(`         ⛔ ${user.username}: limite scooter raggiunto, no alternative`)
                  continue
                }
                console.log(`         🚗 ${user.username}: usa AUTO (limite scooter raggiunto)`)
              }
            }

            const startTime = this.getOptimalStartTime(
              shift,
              toRole,
              day,
              assignedStartTimes,
              user.username
            )

            const newShift: ScheduleShift = {
              userId: user.id,
              dayOfWeek: day,
              shiftType: shift,
              role: toRole,
              startTime,
              endTime: shift === 'PRANZO' ? '14:00' : '22:00',
              priority: 100,
              score: 100
            }

            schedule.push(newShift)
            assignedUserIds.add(user.id)
            const key = `${day}_${shift}_${toRole}_${startTime}`
            assignedStartTimes.set(key, (assignedStartTimes.get(key) || 0) + 1)
            improvementsMade++
            added++
            console.log(`      ➕ AGGIUNTO: ${user.username} → ${toRole}`)
          }

          if (added > 0) {
            console.log(`         ✅ Aggiunti ${added}/${currentGap} per ${toRole}`)
          } else if (currentGap > 0) {
            console.log(`         ⚠️  Impossibile coprire ${toRole} (gap: ${currentGap})`)
          }
        }
      }
    }

    if (improvementsMade > 0) {
      console.log(`\n   ✅ Post-ottimizzazione completata: ${improvementsMade} miglioramenti`)
    } else {
      console.log(`\n   ℹ️  Nessun miglioramento trovato, piano già ottimale`)
    }

    return schedule
  }

  /**
   * Assegnamento intelligente dei turni
   */
  private async intelligentAssignment(
    users: UserProfile[], 
    requirements: ShiftRequirement[], 
    existingShifts: ScheduleShift[],
    transportLimits: { maxScooter: number },
    mode: 'vip' | 'primary' | 'secondary' | 'flexible',
    roleScarcity: Record<Role, { demand: number; supply: number; scarcityScore: number }>
  ): Promise<ScheduleShift[]> {
    const schedule: ScheduleShift[] = [...existingShifts]
    const assignedStartTimes = new Map<string, number>()

    // Inizializza contatori orari
    existingShifts.forEach(shift => {
      const key = `${shift.dayOfWeek}_${shift.shiftType}_${shift.role}_${shift.startTime}`
      assignedStartTimes.set(key, (assignedStartTimes.get(key) || 0) + 1)
    })

    // Per ogni requisito
    for (const req of requirements) {
      const assignedCount = schedule.filter(s => 
        s.dayOfWeek === req.dayOfWeek && 
        s.shiftType === req.shiftType && 
        s.role === req.role
      ).length

      const needed = req.requiredStaff - assignedCount
      if (needed <= 0) continue

      console.log(`\n   📋 ${this.getDayName(req.dayOfWeek)} ${req.shiftType} ${req.role}: cerco ${needed} persone`)
      
      // Log gap iniziale turno
      const initialGaps = this.calculateTurnGaps(schedule, requirements, req.dayOfWeek, req.shiftType)
      const gapSummary0 = Object.entries(initialGaps)
        .filter(([_, info]) => info.required > 0)
        .map(([role, info]) => `${role}: ${info.assigned}/${info.required}`)
        .join(', ')
      if (gapSummary0) {
        console.log(`      📊 Gap turno: ${gapSummary0}`)
      }

      // Un posto alla volta: ricalcola gap e candidati così dopo il 1° PIZZAIOLO il 2° slot
      // vede cucina ancora vuota e depriorizza chi può fare anche CUCINA (evita 2+0)
      let assignedCount2 = 0
      while (assignedCount2 < needed) {
        const currentGaps = this.calculateTurnGaps(schedule, requirements, req.dayOfWeek, req.shiftType)
        const candidates = this.findCandidatesWithScore(
          users,
          req,
          schedule,
          mode,
          roleScarcity,
          transportLimits,
          currentGaps
        )

        const candidate = candidates.find(
          c =>
            !schedule.some(
              s =>
                s.userId === c.user.id &&
                s.dayOfWeek === req.dayOfWeek &&
                s.shiftType === req.shiftType
            )
        )

        if (!candidate) {
          if (assignedCount2 === 0) {
            console.log(`      ❌ Nessun candidato disponibile`)
          } else {
            console.log(`      ⚠️  Nessun altro candidato (${assignedCount2}/${needed})`)
          }
          break
        }

        if (assignedCount2 === 0) {
          console.log(`      ✅ ${candidates.length} candidati (ricalcolo a ogni posto)`)
          const show = Math.min(5, candidates.length)
          for (let idx = 0; idx < show; idx++) {
            const c = candidates[idx]
            console.log(`         ${idx + 1}. ${c.user.username} (score: ${c.score.toFixed(1)}) - ${c.reason}`)
          }
          if (candidates.length > 5) {
            console.log(`         ... altri ${candidates.length - 5} candidati`)
          }
        }

        const startTime = this.getOptimalStartTime(
          req.shiftType,
          req.role,
          req.dayOfWeek,
          assignedStartTimes,
          candidate.user.username
        )
        const { end } = this.getGlobalShiftTimes(req.shiftType)

        const newShift: ScheduleShift = {
          userId: candidate.user.id,
          dayOfWeek: req.dayOfWeek,
          shiftType: req.shiftType,
          role: req.role,
          startTime,
          endTime: end,
          priority: req.priority,
          score: candidate.score
        }

        schedule.push(newShift)
        assignedCount2++

        const key = `${req.dayOfWeek}_${req.shiftType}_${req.role}_${startTime}`
        assignedStartTimes.set(key, (assignedStartTimes.get(key) || 0) + 1)

        // Track remaining priority gaps for opportunity-cost scoring
        this.remainingPriorityGaps = this.remainingPriorityGaps
          .map(g => {
            if (
              g.dayOfWeek === req.dayOfWeek &&
              g.shiftType === req.shiftType &&
              g.role === req.role
            ) {
              return { ...g, requiredStaff: Math.max(0, g.requiredStaff - 1) }
            }
            return g
          })
          .filter(g => g.requiredStaff > 0)

        console.log(`      ✅ ${candidate.user.username} → ${startTime}-${end} (${candidate.reason})`)
      }

      if (assignedCount2 < needed) {
        console.log(`      ⚠️  Assegnati ${assignedCount2}/${needed}`)
      }
    }

    return schedule
  }

  /**
   * Calcola i gap attuali per un turno specifico (stesso giorno + shiftType)
   */
  private calculateTurnGaps(
    schedule: ScheduleShift[], 
    requirements: ShiftRequirement[], 
    dayOfWeek: number, 
    shiftType: ShiftType
  ): Record<Role, { required: number; assigned: number; gap: number }> {
    const gaps: Record<Role, { required: number; assigned: number; gap: number }> = {
      PIZZAIOLO: { required: 0, assigned: 0, gap: 0 },
      CUCINA: { required: 0, assigned: 0, gap: 0 },
      FATTORINO: { required: 0, assigned: 0, gap: 0 },
      SALA: { required: 0, assigned: 0, gap: 0 },
      ADMIN: { required: 0, assigned: 0, gap: 0 }
    }

    // Somma required per ruolo (supporta requisiti espansi P,C,P,C con requiredStaff 1)
    requirements.forEach(req => {
      if (req.dayOfWeek === dayOfWeek && req.shiftType === shiftType) {
        gaps[req.role].required += req.requiredStaff
      }
    })

    // Calcola assigned per ogni ruolo in questo turno
    schedule.forEach(shift => {
      if (shift.dayOfWeek === dayOfWeek && shift.shiftType === shiftType) {
        gaps[shift.role].assigned++
      }
    })

    // Calcola gap
    Object.keys(gaps).forEach(role => {
      const r = role as Role
      gaps[r].gap = Math.max(0, gaps[r].required - gaps[r].assigned)
    })

    return gaps
  }

  /**
   * Trova candidati con score ponderato
   * 
   * REGOLE FONDAMENTALI:
   * 1. Un dipendente DEVE essere disponibile per essere assegnato
   * 2. Un dipendente può lavorare sia PRANZO che CENA nello stesso giorno
   * 3. Un dipendente NON può fare 2 ruoli nello stesso turno (stesso giorno + stesso shiftType)
   * 4. I fattorini con scooter devono rispettare il limite scooter del turno
   */
  private findCandidatesWithScore(
    users: UserProfile[], 
    requirement: ShiftRequirement,
    currentSchedule: ScheduleShift[],
    mode: 'vip' | 'primary' | 'secondary' | 'flexible',
    roleScarcity: Record<Role, { demand: number; supply: number; scarcityScore: number }>,
    transportLimits: { maxScooter: number },
    turnGaps?: Record<Role, { required: number; assigned: number; gap: number }>
  ): CandidateScore[] {
    
    const candidates: CandidateScore[] = []

    for (const user of users) {
      // MODE VIP: Solo utenti prioritari (valentino, mario, alessio, michele, …)
      if (mode === 'vip') {
        if (!this.isPriorityUser(user.username)) continue
        
        // 🎯 VINCOLO VIP fisso (es. valentino → PIZZAIOLO) in fase VIP
        const preferredRole = this.VIP_ROLE_PREFERENCES[user.username]
        if (preferredRole && requirement.role !== preferredRole) continue
      }

      // VINCOLO 1: Deve avere il ruolo richiesto
      const hasRole = user.roles.includes(requirement.role)
      if (!hasRole) continue

      // VINCOLO 2 (mode-specific): Priorità al ruolo primario
      const isPrimaryRole = user.primaryRole === requirement.role
      
      // MODE PRIMARY: Solo utenti con questo come ruolo primario
      // Eccezione Mario: può prendere CUCINA in primary se la regola dinamica lo chiede
      if (mode === 'primary' && !isPrimaryRole) {
        const marioOverride =
          user.username === 'mario.dipietro' &&
          !!turnGaps &&
          this.getMarioPreferredRole(turnGaps, {
            users,
            schedule: currentSchedule,
            dayOfWeek: requirement.dayOfWeek,
            shiftType: requirement.shiftType
          }) === requirement.role
        if (!marioOverride) continue
      }
      
      // ⚠️ VINCOLO 3 FONDAMENTALE: Deve essere disponibile per questo turno
        const availability = user.availabilities.find(av => 
          av.dayOfWeek === requirement.dayOfWeek && 
          av.shiftType === requirement.shiftType
        )
      if (!availability?.isAvailable) continue

      // VINCOLO 4: Non può fare DUE RUOLI nello stesso turno
        const alreadyAssignedThisShift = currentSchedule.some(shift => 
          shift.userId === user.id && 
          shift.dayOfWeek === requirement.dayOfWeek && 
          shift.shiftType === requirement.shiftType
        )
      if (alreadyAssignedThisShift) continue

      // VINCOLO 4.5: 🛵 Limite scooter per fattorini
      let usesAlternativeTransport = false
      if (requirement.role === 'FATTORINO' && user.primaryTransport === 'SCOOTER') {
        const canAssignScooter = this.checkScooterLimit(
          user,
          currentSchedule,
          requirement.dayOfWeek,
          requirement.shiftType,
          transportLimits.maxScooter
        )
        
        if (!canAssignScooter) {
          const hasAlternativeTransport = user.transports.some(t => t !== 'SCOOTER')
          
          if (!hasAlternativeTransport) {
            continue
          }
          usesAlternativeTransport = true
        }
      }

      // VINCOLO 5 (mode-specific): Riposo tra turni consecutivi
      if (mode !== 'vip' && mode !== 'flexible') {
          if (requirement.shiftType === 'PRANZO') {
          const prevDay = (requirement.dayOfWeek - 1 + 7) % 7
            const workedPrevEvening = currentSchedule.some(shift => 
              shift.userId === user.id && 
            shift.dayOfWeek === prevDay && 
              shift.shiftType === 'CENA'
            )
          if (workedPrevEvening) continue
          }
          
          if (requirement.shiftType === 'CENA') {
          const nextDay = (requirement.dayOfWeek + 1) % 7
            const worksNextMorning = currentSchedule.some(shift => 
              shift.userId === user.id && 
            shift.dayOfWeek === nextDay && 
              shift.shiftType === 'PRANZO'
            )
          if (worksNextMorning) continue
          }
        }

      // Preferenze fisse (Michele→SALA, Valentino→PIZZAIOLO): non usarli altrove
      // finché il ruolo preferito ha ancora bisogno di gente su questo turno
      if (mode !== 'flexible' && turnGaps) {
        const fixedPref = this.VIP_ROLE_PREFERENCES[user.username]
        if (fixedPref && requirement.role !== fixedPref && user.roles.includes(fixedPref)) {
          const pref = turnGaps[fixedPref]
          if (pref && pref.required > 0 && pref.assigned < pref.required) {
            continue
          }
        }

        // Mario dinamico: cucina già a 2 → forno; cucina a 0/1 con gap → cucina
        if (user.username === 'mario.dipietro') {
          const marioPref = this.getMarioPreferredRole(turnGaps, {
            users,
            schedule: currentSchedule,
            dayOfWeek: requirement.dayOfWeek,
            shiftType: requirement.shiftType
          })
          if (
            requirement.role !== marioPref &&
            user.roles.includes(marioPref) &&
            turnGaps[marioPref] &&
            turnGaps[marioPref].gap > 0
          ) {
            continue
          }
        }
      }

      // Min-coverage first: don't steal the only (or scarcer) person who can open
      // an empty required role — even if that role has LOWER priority (e.g. SALA
      // vs FATTORINO). Goal: at least 1 person on every required role.
      if (mode !== 'flexible' && turnGaps) {
        const assignedIds = new Set(
          currentSchedule
            .filter(
              s =>
                s.dayOfWeek === requirement.dayOfWeek &&
                s.shiftType === requirement.shiftType
            )
            .map(s => s.userId)
        )
        const countFreeForRole = (role: Role) =>
          users.filter(u => {
            if (!u.roles.includes(role)) return false
            if (assignedIds.has(u.id)) return false
            const av = u.availabilities.find(
              a =>
                a.dayOfWeek === requirement.dayOfWeek &&
                a.shiftType === requirement.shiftType
            )
            return !!av?.isAvailable
          }).length

        const currentAssigned = turnGaps[requirement.role]?.assigned ?? 0
        const freeCurrent = countFreeForRole(requirement.role)

        const reservedForEmptyOther = user.roles.some(otherRole => {
          if (otherRole === requirement.role) return false
          // Don't override fixed/dynamic VIP prefs above
          if (this.VIP_ROLE_PREFERENCES[user.username]) return false
          if (user.username === 'mario.dipietro') return false
          const gap = turnGaps[otherRole]
          if (!gap || gap.required <= 0 || gap.assigned > 0) return false

          const freeOther = countFreeForRole(otherRole)

          // Current role already has min coverage → never take openers of empty roles
          if (currentAssigned >= 1) return true

          // Both need a first person: keep this user for the scarcer empty role
          if (freeOther < freeCurrent) return true
          if (freeOther === freeCurrent) {
            return this.getRolePriority(otherRole) > this.getRolePriority(requirement.role)
          }
          // Other role has more free people than current → current is scarcer, allow
          return false
        })
        if (reservedForEmptyOther) continue
      }
        
      // CALCOLO SCORE INTELLIGENTE
        let score = 100
      let reasonParts: string[] = []

      // ⭐ BONUS MASSIMO per utenti prioritari (valentino, mario, alessio, michele)
      if (this.isPriorityUser(user.username)) {
        score += 500
        reasonParts.push('🌟 PRIORITARIO')

        // 🎯 BONUS EXTRA per ruolo preferito fisso (valentino→PIZZAIOLO, michele/giulia→SALA)
        const preferredRole = this.VIP_ROLE_PREFERENCES[user.username]
        if (preferredRole && requirement.role === preferredRole) {
          score += 200
          reasonParts.push('🎯 RUOLO-PREFERITO')
        }

        // Sala ranking: Michele (0) > Giulia (1) > tutti gli altri
        if (requirement.role === 'SALA') {
          const rank = this.getSalaPriorityRank(user.username)
          if (rank < 100) {
            score += 250 - rank * 80
            reasonParts.push(rank === 0 ? 'sala#1 michele' : 'sala#2 giulia')
          } else {
            score -= 40
            reasonParts.push('sala-non-prioritaria')
          }
        }

        // Mario dinamico: bonus sul ruolo preferito in base a quante persone ci sono in cucina
        if (user.username === 'mario.dipietro' && turnGaps) {
          const marioPref = this.getMarioPreferredRole(turnGaps, {
            users,
            schedule: currentSchedule,
            dayOfWeek: requirement.dayOfWeek,
            shiftType: requirement.shiftType
          })
          if (requirement.role === marioPref) {
            score += 180
            reasonParts.push(this.marioPreferenceLabel(turnGaps, marioPref))
          } else if (user.roles.includes(marioPref)) {
            score -= 220
            reasonParts.push('mario→ruolo non preferito ora')
          }
        }

        // 🤝 COORDINAMENTO VIP: Valentino sempre forno; Mario segue regola cucina
        if (user.username === 'valentino.dipietro' || user.username === 'mario.dipietro') {
          const otherVip = user.username === 'valentino.dipietro' ? 'mario.dipietro' : 'valentino.dipietro'
          
          const turnShifts = currentSchedule.filter(s => 
            s.dayOfWeek === requirement.dayOfWeek &&
            s.shiftType === requirement.shiftType
          )

          for (const shift of turnShifts) {
            const shiftUser = users.find(u => u.id === shift.userId)
            if (shiftUser && shiftUser.username === otherVip) {
              const otherRole = shift.role
              
              if (user.username === 'valentino.dipietro') {
                if (requirement.role === 'PIZZAIOLO') {
                  score += 100
                  reasonParts.push('🤝 valentino→forno')
                } else if (requirement.role === 'CUCINA' && otherRole === 'PIZZAIOLO') {
                  score -= 80
                  reasonParts.push('⚠️ valentino non in cucina')
                }
              } else if (user.username === 'mario.dipietro' && turnGaps) {
                const marioPref = this.getMarioPreferredRole(turnGaps, {
                  users,
                  schedule: currentSchedule,
                  dayOfWeek: requirement.dayOfWeek,
                  shiftType: requirement.shiftType
                })
                if (requirement.role === marioPref && otherRole === 'PIZZAIOLO') {
                  score += 100
                  reasonParts.push('🤝 sync-con-valentino')
                }
              }
              break
            }
          }
        }
      }

      // 🎯 NUOVO: Bonus per scarsità del ruolo
      // Se il ruolo è scarso, è più prezioso assegnare persone che lo hanno
      const scarcity = roleScarcity[requirement.role].scarcityScore
      if (scarcity > 1.5) {
        // Ruolo CRITICO: forte bonus
        score += isPrimaryRole ? 100 : 60
        reasonParts.push(`🔴CRITICO(${scarcity.toFixed(1)})`)
      } else if (scarcity > 1.0) {
        // Ruolo SCARSO: medio bonus
        score += isPrimaryRole ? 60 : 35
        reasonParts.push(`🟡SCARSO(${scarcity.toFixed(1)})`)
        } else {
        // Ruolo OK: bonus standard
        score += isPrimaryRole ? 50 : 20
        reasonParts.push(isPrimaryRole ? 'primario' : 'secondario')
      }

      // 🧠 NUOVO: Bonus versatilità intelligente
      // Se una persona ha molti ruoli, può essere più preziosa per colmare gap diversi
      const versatilityCount = user.roles.length
      if (versatilityCount >= 3 && !isPrimaryRole) {
        // Persona versatile con ruolo secondario: bonus per flessibilità
        score += 15
        reasonParts.push(`versatile(${versatilityCount})`)
      }

      // 🎲 NUOVO: Bonus per gap critici nel turno
      if (turnGaps) {
        const totalGap = Object.values(turnGaps).reduce((sum, g) => sum + g.gap, 0)
        if (totalGap >= 3) {
          // Turno molto scoperto: aumenta priorità
          score += 20
          reasonParts.push(`gap-critico(${totalGap})`)
        }
      }

      // Conta turni già assegnati
      const userShiftsCount = currentSchedule.filter(s => s.userId === user.id).length
      const userFattorinoCount = currentSchedule.filter(
        s => s.userId === user.id && s.role === 'FATTORINO'
      ).length
        
      // Bonus per distribuzione equa (chi ha meno turni)
      if (userShiftsCount === 0) {
        score += 30
        reasonParts.push('primo turno')
      } else if (userShiftsCount <= 2) {
        score += 20
        reasonParts.push('pochi turni')
      } else if (userShiftsCount >= 5) {
        score -= 20
        reasonParts.push('molti turni')
      }

      // Penalità proporzionale al carico (VIP ancora leggeri, ma non immuni)
      if (this.isPriorityUser(user.username)) {
        score -= userShiftsCount * 2
      } else {
        score -= userShiftsCount * 3
      }

      // 🛵 Bilancio FATTORINI: non far sempre lavorare gli stessi
      if (requirement.role === 'FATTORINO') {
        const assignedIds = new Set(
          currentSchedule
            .filter(
              s =>
                s.dayOfWeek === requirement.dayOfWeek &&
                s.shiftType === requirement.shiftType
            )
            .map(s => s.userId)
        )
        const peerLoads = users
          .filter(u => {
            if (!u.roles.includes('FATTORINO')) return false
            if (assignedIds.has(u.id) && u.id !== user.id) return false
            const av = u.availabilities.find(
              a =>
                a.dayOfWeek === requirement.dayOfWeek &&
                a.shiftType === requirement.shiftType
            )
            return !!av?.isAvailable
          })
          .map(u =>
            currentSchedule.filter(s => s.userId === u.id && s.role === 'FATTORINO').length
          )
        const minPeerLoad = peerLoads.length > 0 ? Math.min(...peerLoads) : 0
        const overPeer = Math.max(0, userFattorinoCount - minPeerLoad)

        // Forte penalità assoluta + penalità se sei sopra i colleghi disponibili in questo turno
        score -= userFattorinoCount * 35
        if (overPeer > 0) {
          score -= overPeer * 55
          reasonParts.push(`bilancio-fat(+${overPeer})`)
        } else if (userFattorinoCount === 0) {
          score += 40
          reasonParts.push('fat-freschi')
        } else {
          reasonParts.push(`fat×${userFattorinoCount}`)
        }

        // Oltre il 1° posto: non prendere chi è già molto sopra i pari
        const fatAssigned = turnGaps?.FATTORINO?.assigned ?? 0
        if (fatAssigned >= 1 && overPeer >= 2) {
          score -= 80
          reasonParts.push('troppo-carico-vs-pari')
        }
      }
        
      // 🎯 OTTIMIZZAZIONE GLOBALE: Considera i gap di altri ruoli (anche VIP: bilancia forno/cucina)
      if (turnGaps) {
        const currentRoleGap = turnGaps[requirement.role]

        // Strong bonus: first person on this role (min coverage)
        if (currentRoleGap.required > 0 && currentRoleGap.assigned === 0) {
          score += 120
          reasonParts.push('1° sul ruolo')
        }
        
        // 🔴 PENALITÀ PESANTE: Se il ruolo è già coperto o sovra-coperto
        if (currentRoleGap.assigned >= currentRoleGap.required) {
          score -= 200
          reasonParts.push('ruolo già coperto')
        }

        // Penalize only if this person can open a still-EMPTY required role
        let canOpenEmptyOther = false
        user.roles.forEach(userRole => {
          if (userRole !== requirement.role && turnGaps[userRole]) {
            const other = turnGaps[userRole]
            if (other.required > 0 && other.assigned === 0) {
              canOpenEmptyOther = true
            }
          }
        })

        if (canOpenEmptyOther && currentRoleGap.assigned >= 1) {
          score -= 200
          reasonParts.push('apri prima ruolo vuoto')
        }
        
        // Bonus proporzionale al gap del ruolo richiesto
        score += currentRoleGap.gap * 30
        if (currentRoleGap.gap > 0) {
          reasonParts.push(`gap: ${currentRoleGap.gap}`)
        }
      }

      // Week-level opportunity cost: scarce people needed for higher-priority remaining gaps
      // Skip when we are placing the FIRST person on this role (min coverage wins).
      const placingFirstOnRole = !!turnGaps && turnGaps[requirement.role].assigned === 0
      const higherPriorityGaps = placingFirstOnRole
        ? []
        : this.remainingPriorityGaps.filter(g => {
        if (g.priority <= requirement.priority) return false
        if (g.dayOfWeek === requirement.dayOfWeek && g.shiftType === requirement.shiftType && g.role === requirement.role) {
          return false
        }
        return user.roles.includes(g.role) && user.availabilities.some(
          av => av.dayOfWeek === g.dayOfWeek && av.shiftType === g.shiftType && av.isAvailable
        )
      })
      if (higherPriorityGaps.length > 0) {
        const isOvenKitchen = higherPriorityGaps.some(
          g => (g.role === 'PIZZAIOLO' || g.role === 'CUCINA') && g.dayOfWeek >= 4
        )
        const penalty = isOvenKitchen ? 90 : 45
        score -= penalty
        reasonParts.push(isOvenKitchen ? 'riserva weekend forno/cucina' : 'utile gap prioritari')
      }

      // 🚗 Nota se usa mezzo alternativo (AUTO invece di SCOOTER)
      if (usesAlternativeTransport) {
        reasonParts.push('🚗 usa AUTO')
      }

      candidates.push({
        user,
        score,
        reason: reasonParts.join(', ')
      })
    }

    // Ordina per score decrescente; a parità bilancia i fattorini (meno turni fat prima)
    return candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (requirement.role === 'FATTORINO') {
        const aFat = currentSchedule.filter(s => s.userId === a.user.id && s.role === 'FATTORINO').length
        const bFat = currentSchedule.filter(s => s.userId === b.user.id && s.role === 'FATTORINO').length
        if (aFat !== bFat) return aFat - bFat
      }
      const aAll = currentSchedule.filter(s => s.userId === a.user.id).length
      const bAll = currentSchedule.filter(s => s.userId === b.user.id).length
      return aAll - bAll
    })
  }

  /**
   * Carica profili utenti con disponibilità filtrate per la settimana
   */
  private async loadUserProfiles(weekStart: Date): Promise<UserProfile[]> {
    const ws = ensureUtcMondayWeekStart(normalizeDate(weekStart))
    const lastDay = addWeekCalendarDays(ws, 6)
    const weekEnd = new Date(
      Date.UTC(
        lastDay.getUTCFullYear(),
        lastDay.getUTCMonth(),
        lastDay.getUTCDate(),
        23,
        59,
        59,
        999
      )
    )

    const users = await prisma.user.findMany({
      where: { isActive: true },
      include: {
        user_roles: true,
        user_transports: true,
        availabilities: {
          where: { weekStart }
        },
        absences: {
          where: {
            approved: true,
            AND: [
              { startDate: { lte: weekEnd } },
              { endDate: { gte: ws } }
            ]
          }
        }
      }
    })

    return users
      .filter(user => {
        // Se è un utente prioritario (VIP), includilo SEMPRE (anche se è ADMIN)
        if (this.isPriorityUser(user.username)) return true
        // Altrimenti, includilo solo se NON ha il ruolo ADMIN tra i suoi ruoli
        return !user.user_roles.some(ur => ur.role === 'ADMIN')
      })
      .filter(user => user.primaryRole !== null) // Exclude users without primary role
      .map(user => {
        // Filtra disponibilità escludendo giorni in assenza
        const absences = user.absences || []
        const filteredAvailabilities = user.availabilities.filter(av => {
          if (av.isAbsentWeek) return false
          if (!av.isAvailable) return false

          const dayKey = utcCalendarDateKey(addWeekCalendarDays(ws, av.dayOfWeek))
          const isAbsent = absences.some(absence => {
            const startKey = utcCalendarDateKey(normalizeDate(absence.startDate))
            const endKey = utcCalendarDateKey(normalizeDate(absence.endDate))
            return dayKey >= startKey && dayKey <= endKey
          })

          return !isAbsent
        })

        return {
          id: user.id,
          username: user.username,
          primaryRole: user.primaryRole as Role, // Safe because we filtered null above
          roles: user.user_roles.map(ur => ur.role),
          primaryTransport: user.primaryTransport,
          transports: user.user_transports.map(ut => ut.transport),
          availabilities: filteredAvailabilities
        }
      })
  }

  /**
   * Carica requisiti turni dal database
   */
  private async loadShiftRequirements(weekStart: Date): Promise<ShiftRequirement[]> {
    const shiftLimits = await prisma.shift_limits.findMany()

    const ws = ensureUtcMondayWeekStart(normalizeDate(weekStart))
    const lastDay = addWeekCalendarDays(ws, 6)
    const weekEnd = new Date(
      Date.UTC(
        lastDay.getUTCFullYear(),
        lastDay.getUTCMonth(),
        lastDay.getUTCDate(),
        23,
        59,
        59,
        999
      )
    )

    const holidays = await prisma.holidays.findMany({
      where: {
        date: {
          gte: ws,
          lte: weekEnd
        }
      }
    })
    
    console.log(`🎄 Giorni festivi trovati: ${holidays.length}`)
    holidays.forEach(h => {
      console.log(`   📅 ${h.date.toISOString().split('T')[0]} - ${h.closureType} ${h.description ? `(${h.description})` : ''}`)
    })
    
    // ✅ Helper per controllare se un turno è festivo
    const isShiftHoliday = (dayOfWeek: number, shiftType: ShiftType): boolean => {
      const shiftKey = utcCalendarDateKey(addWeekCalendarDays(ws, dayOfWeek))

      return holidays.some(h => {
        if (utcCalendarDateKey(normalizeDate(h.date)) !== shiftKey) return false

        if (h.closureType === 'FULL_DAY') return true
        if (h.closureType === 'PRANZO_ONLY' && shiftType === 'PRANZO') return true
        if (h.closureType === 'CENA_ONLY' && shiftType === 'CENA') return true
        
        return false
      })
    }
    
    // ✅ Filtra i requisiti escludendo i turni festivi
    const filteredRequirements = shiftLimits
      .filter(limit => {
        const isHoliday = isShiftHoliday(limit.dayOfWeek, limit.shiftType as ShiftType)
        if (isHoliday) {
          console.log(`   🚫 Turno escluso (festivo): ${['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'][limit.dayOfWeek]} ${limit.shiftType} (${limit.role})`)
        }
        return !isHoliday
      })
      .map(limit => ({
        dayOfWeek: limit.dayOfWeek,
        shiftType: limit.shiftType as ShiftType,
        role: limit.role as Role,
        requiredStaff: limit.requiredStaff,
        priority: this.getRolePriority(limit.role as Role) + 
                 this.getShiftPriority(limit.dayOfWeek, limit.shiftType as ShiftType)
      }))
    
    console.log(`📋 Requisiti dopo filtro festivi: ${filteredRequirements.length} (erano ${shiftLimits.length})`)
    
    return filteredRequirements
  }

  /**
   * Carica turni già esistenti per la settimana
   */
  private async loadExistingShifts(weekStart: Date): Promise<ScheduleShift[]> {
    const schedule = await prisma.schedules.findUnique({
      where: { weekStart },
      include: { shifts: true }
    })

    if (!schedule) return []

    return schedule.shifts.map(shift => ({
      userId: shift.userId,
      dayOfWeek: shift.dayOfWeek,
      shiftType: shift.shiftType,
      role: shift.role,
      startTime: shift.startTime,
      endTime: shift.endTime,
      priority: 0,
      score: 0
    }))
  }

  /**
   * Min-coverage first ordering per (giorno, turno):
   * seat 0 for every role (by role priority), then seat 1, then seat 2, ...
   * So we get 1 Pizzaiolo + 1 Cucina + 1 Fattorino + 1 Sala before any 2nd seat.
   */
  private orderRequirementsMinCoverageFirst(requirements: ShiftRequirement[]): ShiftRequirement[] {
    type TurnKey = string
    const byTurn = new Map<TurnKey, ShiftRequirement[]>()

    for (const req of requirements) {
      const key = `${req.dayOfWeek}|${req.shiftType}`
      if (!byTurn.has(key)) byTurn.set(key, [])
      byTurn.get(key)!.push(req)
    }

    // Preserve turn order from first appearance in prioritized list
    const turnOrder: TurnKey[] = []
    for (const req of requirements) {
      const key = `${req.dayOfWeek}|${req.shiftType}`
      if (!turnOrder.includes(key)) turnOrder.push(key)
    }

    const result: ShiftRequirement[] = []
    let seq = 0

    for (const key of turnOrder) {
      const turnReqs = byTurn.get(key) || []
      // Merge duplicate role rows
      const byRole = new Map<Role, ShiftRequirement>()
      for (const req of turnReqs) {
        const prev = byRole.get(req.role)
        if (!prev) {
          byRole.set(req.role, { ...req })
        } else {
          prev.requiredStaff += req.requiredStaff
          prev.priority = Math.max(prev.priority, req.priority)
        }
      }

      const roles = Array.from(byRole.values()).sort(
        (a, b) => this.getRolePriority(b.role) - this.getRolePriority(a.role)
      )
      const maxSeats = roles.reduce((m, r) => Math.max(m, r.requiredStaff), 0)

      for (let seat = 0; seat < maxSeats; seat++) {
        for (const req of roles) {
          if (seat >= req.requiredStaff) continue
          result.push({
            ...req,
            requiredStaff: 1,
            // tiny tie-break so earlier seats stay stable in logs
            priority: req.priority + seat * 0.01 + seq++ * 0.0001
          })
        }
      }
    }

    return result
  }

  /**
   * Per ogni (giorno, turno) espande PIZZAIOLO e CUCINA in sequenza alternata P,C,P,C,…
   * (legacy helper — prefer orderRequirementsMinCoverageFirst)
   */
  private interleavePizzaioloCucina(requirements: ShiftRequirement[]): ShiftRequirement[] {
    const result: ShiftRequirement[] = []
    const used = new Set<number>()

    for (let i = 0; i < requirements.length; i++) {
      if (used.has(i)) continue
      const a = requirements[i]

      if (a.role !== 'PIZZAIOLO' && a.role !== 'CUCINA') {
        result.push(a)
        continue
      }

      const partnerRole: Role = a.role === 'PIZZAIOLO' ? 'CUCINA' : 'PIZZAIOLO'
      const j = requirements.findIndex(
        (r, idx) =>
          idx !== i &&
          !used.has(idx) &&
          r.dayOfWeek === a.dayOfWeek &&
          r.shiftType === a.shiftType &&
          r.role === partnerRole
      )

      if (j === -1) {
        result.push(a)
        continue
      }

      const b = requirements[j]
      const pReq = a.role === 'PIZZAIOLO' ? a : b
      const cReq = a.role === 'CUCINA' ? a : b
      used.add(i)
      used.add(j)

      const rp = Math.max(0, pReq.requiredStaff)
      const rc = Math.max(0, cReq.requiredStaff)
      let np = 0
      let nc = 0
      let seq = 0
      while (np < rp || nc < rc) {
        if (np < rp) {
          result.push({
            ...pReq,
            requiredStaff: 1,
            priority: pReq.priority + seq++ * 0.001
          })
          np++
        }
        if (nc < rc) {
          result.push({
            ...cReq,
            requiredStaff: 1,
            priority: cReq.priority + seq++ * 0.001
          })
          nc++
        }
      }
    }

    return result
  }

  /**
   * Ordina requisiti per priorità
   */
  private prioritizeRequirements(requirements: ShiftRequirement[]): ShiftRequirement[] {
    return requirements.sort((a, b) => {
      // 1. Priorità configurata
      if (b.priority !== a.priority) return b.priority - a.priority
      
      // 2. Turni più grandi per primi
      if (b.requiredStaff !== a.requiredStaff) return b.requiredStaff - a.requiredStaff
      
      // 3. Weekend prima
      const aIsWeekend = a.dayOfWeek >= 4 ? 1 : 0
      const bIsWeekend = b.dayOfWeek >= 4 ? 1 : 0
      if (bIsWeekend !== aIsWeekend) return bIsWeekend - aIsWeekend
      
      // 4. Ordina per giorno
      return a.dayOfWeek - b.dayOfWeek
    })
  }

  /**
   * Trova gap tra turni assegnati e requisiti
   */
  private findGaps(schedule: ScheduleShift[], requirements: ShiftRequirement[]): ScheduleResult['statistics']['gaps'] {
    const gaps: ScheduleResult['statistics']['gaps'] = []
    
    requirements.forEach(req => {
      const assigned = schedule.filter(s => 
        s.dayOfWeek === req.dayOfWeek && 
        s.shiftType === req.shiftType && 
        s.role === req.role
      ).length

      const missing = Math.max(0, req.requiredStaff - assigned)
      if (missing > 0) {
        gaps.push({
          dayOfWeek: req.dayOfWeek,
          shiftType: req.shiftType,
          role: req.role,
          required: req.requiredStaff,
          assigned,
          missing
        })
      }
    })

    return gaps
  }

  /**
   * Converte gap in requisiti
   */
  private gapsToRequirements(gaps: ScheduleResult['statistics']['gaps'], originalRequirements: ShiftRequirement[]): ShiftRequirement[] {
    return gaps.map(gap => {
      const original = originalRequirements.find(r => 
        r.dayOfWeek === gap.dayOfWeek && 
        r.shiftType === gap.shiftType && 
        r.role === gap.role
      )
      
      return {
        dayOfWeek: gap.dayOfWeek,
        shiftType: gap.shiftType,
        role: gap.role,
        requiredStaff: gap.missing,
        priority: original?.priority || 1
      }
    })
  }

  /**
   * Calcola statistiche finali
   */
  private calculateStatistics(
    schedule: ScheduleShift[], 
    requirements: ShiftRequirement[], 
    users: UserProfile[]
  ): ScheduleResult['statistics'] {
    const rolesAssigned: Record<Role, number> = {
      PIZZAIOLO: 0,
      CUCINA: 0,
      FATTORINO: 0,
      SALA: 0,
      ADMIN: 0
    }
    const userWorkload: Record<string, number> = {}

    schedule.forEach(shift => {
      rolesAssigned[shift.role]++
      userWorkload[shift.userId] = (userWorkload[shift.userId] || 0) + 1
    })

    const gaps = this.findGaps(schedule, requirements)

    // Clamp coverage per requirement so overstaff cannot inflate quality > 100%
    let coveredUnits = 0
    let totalRequired = 0
    requirements.forEach(req => {
      totalRequired += req.requiredStaff
      const assigned = schedule.filter(s =>
        s.dayOfWeek === req.dayOfWeek &&
        s.shiftType === req.shiftType &&
        s.role === req.role
      ).length
      coveredUnits += Math.min(assigned, req.requiredStaff)
    })
    const coverageScore = totalRequired > 0 ? coveredUnits / totalRequired : 0

    return {
      totalShifts: schedule.length,
      rolesAssigned,
      userWorkload,
      gaps,
      quality: {
        coverageScore,
        overallScore: coverageScore
      }
    }
  }

  /**
   * Ottiene il nome del giorno
   */
  private getDayName(dayOfWeek: number): string {
    const days = ['Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato', 'Domenica']
    return days[dayOfWeek] || 'Unknown'
  }
}

/** @deprecated Prefer MaxCoverageAlgorithmImproved — kept for import compatibility */
export class MaxCoverageAlgorithm extends MaxCoverageAlgorithmImproved {}
