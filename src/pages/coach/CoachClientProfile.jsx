import { useEffect, useRef, useState } from 'react'
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../contexts/AuthContext'
import LoadingSpinner from '../../components/LoadingSpinner'
import WeightChart from '../../components/WeightChart'
import { MACRO_SPLIT, calcMacrosFromSplit, splitPercentFromGrams, splitForGoal, normalizeGoalMacroSplits, calcBodyweightMacros, normalizeProteinPerKg } from '../../lib/macros'
import { normalizeMealSplit, redistributeMealSplit, MEAL_SPLIT_CATEGORIES } from '../../lib/calorieSplit'
import { generateTierIngredients, tierTargetsForCategory, calcTotals } from '../../lib/calorieTierScaling'
import { ALLERGENS, ALLERGEN_LABELS } from '../../lib/allergens'
import { DIETS, DIET_LABELS, mealQualifiesForDiets, ingredientQualifiesForDiets } from '../../lib/diets'
import { CALORIE_TIERS } from '../../lib/calorieTiers'
import { writeCalorieTarget } from '../../lib/calorieTarget'
import { computeLiftProgress } from '../../lib/liftProgress'
import { weekForDate } from '../../lib/planWeek'
import StrengthProgress from '../../components/StrengthProgress'
import LiftNameField from '../../components/LiftNameField'
import ClientWeeklyPlan from './ClientWeeklyPlan'
import { compressImage, useSignedUrls, useSignedProgressPhotosForCheckins } from '../../lib/progressPhotos'
import { getMealConflicts, findSafeMeal, findSafeAlternative } from '../../lib/mealSwaps'
import { macrosForQty } from '../../lib/ingredientMacros'
import { scrollSearchIntoView } from '../../lib/scrollSearchIntoView'
import { notifyClient } from '../../lib/pushNotifications'
import { ACTIVITY_LABELS, GOAL_LABELS, estimateMaintenanceCalories } from '../../lib/calorieSuggestion'
import CalorieSuggestionPanel from '../../components/CalorieSuggestionPanel'
import DislikePicker from '../../components/DislikePicker'
import SwapRulePicker from '../../components/SwapRulePicker'
import TargetDateBanner from '../../components/TargetDateBanner'
import { MacroTargetInfo, MacroBadge, MACRO_META, deviationColor, libraryUnit, formatSigned } from '../../components/MealPlanView'

const TABS = ['Overview', 'Meal Plan', 'Training', 'Daily Plan', 'Check-ins', 'Progress']

// ── Helpers shared by DailyPlanTab ───────────────────────────────────────────
const _PLAN_DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
const _PLAN_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']

function _planISO(date) {
  const y = date.getFullYear(), m = String(date.getMonth()+1).padStart(2,'0'), d = String(date.getDate()).padStart(2,'0')
  return `${y}-${m}-${d}`
}
function _planWeekStart(date) {
  const d = new Date(date); d.setHours(0,0,0,0)
  const day = d.getDay(); d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day)); return d
}
function _planAddDays(date, n) { const d = new Date(date); d.setDate(d.getDate()+n); return d }
function _planStripDay(name) {
  if (!name) return ''
  for (const d of _PLAN_DAYS) {
    if (name === d) return ''
    if (name.startsWith(d + ' ') || name.startsWith(d + '—') || name.startsWith(d + ' —'))
      return name.slice(d.length).replace(/^[\s–—\-]+/,'').trim()
  }
  return name
}
// Pulls a step count out of a cardio item's label (e.g. "15k steps" or "15,000 Steps" on an
// active rest day) so that day's step target can replace the standard one instead of showing
// alongside it as a separate, redundant task.
function _parseStepCount(label) {
  if (!label) return null
  const m = label.match(/(\d[\d,]*)\s*(k)?\s*steps/i)
  if (!m) return null
  const n = parseInt(m[1].replace(/,/g, ''), 10)
  if (isNaN(n)) return null
  return m[2] ? n * 1000 : n
}

function _buildCoachSystemTasks(client, schedItems) {
  const tasks = []
  if (client?.current_calories) tasks.push({ key:'calories', label:`Stay within ${client.current_calories.toLocaleString()} kcal` })
  if (client?.current_protein)  tasks.push({ key:'protein',  label:`Hit ${client.current_protein}g protein goal` })
  if (!client?.current_calories && !client?.current_protein) tasks.push({ key:'macros', label:'Hit your macros' })
  tasks.push({ key:'water', label:`Drink ${client?.water_target_litres ?? 2.5}L of water` })

  const cardioItems = (schedItems || []).filter(i => i.item_type === 'cardio')
  let daySteps = null
  let stepsCardioItemId = null
  for (const item of cardioItems) {
    const stepCount = _parseStepCount(item.custom_label || item.cardio_sessions?.name)
    if (stepCount) { daySteps = stepCount; stepsCardioItemId = item.id; break }
  }
  tasks.push({ key:'steps', label:`Hit ${Number(daySteps ?? client?.steps_target ?? 10000).toLocaleString()} steps` })

  tasks.push({ key:'sleep', label:`Get ${client?.sleep_target_hours ?? 8} hours of sleep` })
  ;(schedItems || []).filter(i => i.item_type === 'workout' || i.item_type === 'hiit').forEach((item, idx) => {
    const name = item.item_type === 'workout'
      ? (_planStripDay(item.workouts?.name) || item.custom_label || '')
      : (item.hiit_circuits?.name || item.custom_label || 'HIIT')
    tasks.push({ key: idx === 0 ? 'training' : `training_${idx}`, label: name ? `Complete ${name} session` : 'Complete your training session' })
  })
  cardioItems.filter(item => item.id !== stepsCardioItemId).forEach((item, idx) => {
    const label = item.custom_label ? `Complete ${item.custom_label}` : item.cardio_sessions?.name ? `Complete ${item.cardio_sessions.name}` : 'Complete your cardio'
    tasks.push({ key: idx === 0 ? 'cardio' : `cardio_${idx}`, label })
  })
  return tasks
}

// Compute the Monday of the week containing a given date
function _weekStartFor(dateStr) {
  const d = new Date(dateStr); d.setHours(0,0,0,0)
  const day = d.getDay(); d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day))
  return _planISO(d)
}
function _weekEndFor(weekStartISO) {
  const d = new Date(weekStartISO + 'T00:00:00'); d.setDate(d.getDate() + 6)
  return _planISO(d)
}

// Check-in window: opens Friday, runs a full 7 days through the following Thursday, then the
// next Friday opens straight into a new window — no closed day in between. Mirrors the
// client-side window in ClientCheckin.jsx.
function _lastFridayMidnight() {
  const now = new Date()
  const daysSince = (now.getDay() - 5 + 7) % 7
  const d = new Date(now)
  d.setDate(now.getDate() - daysSince)
  d.setHours(0, 0, 0, 0)
  return d
}
function _checkinStreak(checkins) {
  let cursor = _lastFridayMidnight()
  const hasCurrent = checkins.some(c => new Date(c.submitted_at || c.updated_at) >= cursor)
  if (!hasCurrent) cursor.setDate(cursor.getDate() - 7)
  let streak = 0
  while (streak < 520) {
    const windowStart = new Date(cursor)
    const windowEnd = new Date(cursor)
    windowEnd.setDate(windowEnd.getDate() + 7)
    const hit = checkins.some(c => {
      const t = new Date(c.submitted_at || c.updated_at)
      return t >= windowStart && t < windowEnd
    })
    if (!hit) break
    streak++
    cursor.setDate(cursor.getDate() - 7)
  }
  return streak
}

// Earliest and latest weight for a client, merging manual weight_entries with any weight logged
// on a check-in — the same "manual entry, else most recent/earliest check-in" sourcing the Weight
// tab itself uses, so the numbers never disagree between tabs.
async function fetchWeightSummary(clientId, startDate) {
  const [{ data: weightRows }, { data: checkinRows }] = await Promise.all([
    supabase.from('weight_entries').select('weight_kg, recorded_at').eq('client_id', clientId).order('recorded_at', { ascending: true }),
    supabase.from('client_checkins').select('weight_kg, week_number, submitted_at, updated_at').eq('client_id', clientId).not('weight_kg', 'is', null).order('updated_at', { ascending: true }),
  ])
  const fromEntries = (weightRows || []).map(r => ({ weight_kg: r.weight_kg, recorded_at: r.recorded_at }))
  const fromCheckins = (checkinRows || []).map(c => ({ weight_kg: c.weight_kg, recorded_at: (c.submitted_at || c.updated_at || '').split('T')[0] }))
  const all = [...fromEntries, ...fromCheckins].filter(w => w.recorded_at).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
    .map(w => ({ ...w, week: weekForDate(w.recorded_at, startDate) }))
  return { startWeight: all[0] || null, latestWeight: all[all.length - 1] || null }
}

// Start/current/change weight card — shared by the Overview tab and the Check-ins tab so both
// always show the same numbers.
function WeightSummaryCard({ startWeight, latestWeight }) {
  if (!latestWeight) return null
  const hasChange = startWeight && startWeight.recorded_at !== latestWeight.recorded_at
  const change = hasChange ? Math.round((parseFloat(latestWeight.weight_kg) - parseFloat(startWeight.weight_kg)) * 10) / 10 : null
  return (
    <div className="card grid grid-cols-3 gap-3 text-center">
      <div>
        <p className="text-xs text-gray-400 dark:text-gray-500 uppercase tracking-wider">Start</p>
        <p className="text-xl font-bold text-gray-900 dark:text-white tabular-nums">{startWeight?.weight_kg ?? '—'} <span className="text-xs font-normal text-gray-400">kg</span></p>
        <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">{startWeight?.week != null ? `Wk ${startWeight.week}` : ''}</p>
      </div>
      <div>
        <p className="text-xs text-gray-400 dark:text-gray-500 uppercase tracking-wider">Current</p>
        <p className="text-xl font-bold text-gray-900 dark:text-white tabular-nums">{latestWeight.weight_kg} <span className="text-xs font-normal text-gray-400">kg</span></p>
        <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">{latestWeight.week != null ? `Wk ${latestWeight.week}` : ''}</p>
      </div>
      <div>
        <p className="text-xs text-gray-400 dark:text-gray-500 uppercase tracking-wider">Change</p>
        {hasChange ? (
          <p className={`text-xl font-bold tabular-nums ${change < 0 ? 'text-green-500' : change > 0 ? 'text-red-400' : 'text-gray-900 dark:text-white'}`}>
            {change > 0 ? '+' : ''}{change} <span className="text-xs font-normal text-gray-400">kg</span>
          </p>
        ) : (
          <p className="text-xl font-bold text-gray-300 dark:text-gray-600">—</p>
        )}
      </div>
    </div>
  )
}

// This client's configured top lifts — the training block's own top_lifts, else the client-level
// override — same fallback the check-in form and Weight tab use, so "no lifts configured" reads
// the same everywhere rather than just looking like an empty section.
async function fetchConfiguredLiftNames(clientId, client) {
  const { data: trainingAsgn } = await supabase.from('client_training_assignments').select('program_id').eq('client_id', clientId).eq('active', true)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  let trainingLifts = []
  if (trainingAsgn?.program_id) {
    const { data: prog } = await supabase.from('training_programs').select('top_lifts').eq('id', trainingAsgn.program_id).maybeSingle()
    trainingLifts = (prog?.top_lifts || []).filter(l => l?.name)
  }
  const clientLifts = (client?.top_lifts || []).filter(l => l?.name)
  return (trainingLifts.length > 0 ? trainingLifts : clientLifts).map(l => l.name)
}

// ── DailyPlanTab ─────────────────────────────────────────────────────────────
function DailyPlanTab({ client }) {
  const todayD = new Date(); todayD.setHours(0,0,0,0)
  const [selectedDate, setSelectedDate] = useState(todayD)
  const [weekStart, setWeekStart] = useState(() => _planWeekStart(todayD))
  const [tasks, setTasks] = useState([])
  const [schedItems, setSchedItems] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => { loadForDate() }, [selectedDate])

  // History for the day-streak badge — fetched once, covering the last 60
  // days of schedule + tasks (completion counts only, same data already
  // shown in aggregate on the Check-ins tab's weekly task summary).
  const [streakScheduleByDay, setStreakScheduleByDay] = useState({})
  const [streakTasksByDate, setStreakTasksByDate] = useState({})
  useEffect(() => {
    async function loadHistory() {
      const cutoff = _planAddDays(todayD, -60)
      const [{ data: allSched }, { data: histTasks }] = await Promise.all([
        supabase.from('client_schedule_items')
          .select('id, item_type, custom_label, day_of_week, workouts(name), hiit_circuits(name), cardio_sessions(name)')
          .eq('client_id', client.id),
        supabase.from('client_daily_tasks')
          .select('task_date, task_type, task_key, completed')
          .eq('client_id', client.id)
          .gte('task_date', _planISO(cutoff)),
      ])
      const byDay = {}
      ;(allSched || []).forEach(item => { (byDay[item.day_of_week] ||= []).push(item) })
      setStreakScheduleByDay(byDay)
      const byDate = {}
      ;(histTasks || []).forEach(t => { (byDate[t.task_date] ||= []).push(t) })
      setStreakTasksByDate(byDate)
    }
    loadHistory()
  }, [client.id])

  async function loadForDate() {
    setLoading(true)
    const dateStr = _planISO(selectedDate)
    const dayName = _PLAN_DAYS[selectedDate.getDay()]
    const [{ data: taskData }, { data: sched }] = await Promise.all([
      supabase.rpc('get_client_tasks_for_coach', { p_client_id: client.id, p_task_date: dateStr }),
      supabase.from('client_schedule_items')
        .select('id, item_type, custom_label, workouts(name), hiit_circuits(name), cardio_sessions(name)')
        .eq('client_id', client.id).eq('day_of_week', dayName),
    ])
    setTasks(taskData || [])
    setSchedItems(sched || [])
    setLoading(false)
  }

  const systemTasks = _buildCoachSystemTasks(client, schedItems)
  const customRows  = (tasks || []).filter(t => t.task_type === 'custom')
  const systemRows  = (tasks || []).filter(t => t.task_type === 'system')

  const completedSystem = systemTasks.filter(t => systemRows.find(r => r.task_key === t.key)?.completed).length
  const completedCustom = customRows.filter(t => t.completed).length
  const totalCompleted  = completedSystem + completedCustom
  const totalTasks      = systemTasks.length + customRows.length

  const isSelectedToday = _planISO(selectedDate) === _planISO(todayD)
  const weekDates = Array.from({ length:7 }, (_, i) => _planAddDays(weekStart, i))
  const selectedLabel = selectedDate.toLocaleDateString('en-GB', { weekday:'long', day:'numeric', month:'long' })

  // Day streak — mirrors the client-facing calculation in ClientTodoList.jsx.
  const todayISO = _planISO(todayD)
  function dayCompletion(dateISO) {
    if (dateISO === todayISO && _planISO(selectedDate) === todayISO) {
      return { total: totalTasks, completed: totalCompleted }
    }
    const dayName = _PLAN_DAYS[new Date(dateISO + 'T00:00:00').getDay()]
    const daySystemTasks = _buildCoachSystemTasks(client, streakScheduleByDay[dayName] || [])
    const dayTasks = streakTasksByDate[dateISO] || []
    const dayCustomTasks = dayTasks.filter(t => t.task_type === 'custom')
    const completed =
      daySystemTasks.filter(t => dayTasks.find(r => r.task_type === 'system' && r.task_key === t.key)?.completed).length +
      dayCustomTasks.filter(t => t.completed).length
    return { total: daySystemTasks.length + dayCustomTasks.length, completed }
  }
  let dayStreak = 0
  {
    let cursor = new Date(todayD)
    while (dayStreak < 400) {
      const dateISO = _planISO(cursor)
      const { total, completed } = dayCompletion(dateISO)
      const complete = total > 0 && completed === total
      if (!complete) {
        if (dateISO === todayISO) { cursor = _planAddDays(cursor, -1); continue }
        break
      }
      dayStreak++
      cursor = _planAddDays(cursor, -1)
    }
  }

  function selectDate(date) {
    const d = new Date(date); d.setHours(0,0,0,0); setSelectedDate(d)
  }

  function TaskRow({ uid, completed, label, isPrivate, notes, isSystem }) {
    return (
      <div className={`rounded-xl border px-4 py-3 flex items-start gap-3 ${
        completed ? 'border-green-100 dark:border-green-900/40 bg-green-50/50 dark:bg-green-900/10'
          : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/40'
      }`}>
        {/* Completion dot */}
        <div className={`mt-0.5 w-5 h-5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
          completed ? 'border-green-500 bg-green-500' : 'border-gray-300 dark:border-gray-600'
        }`}>
          {completed && (
            <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7"/>
            </svg>
          )}
        </div>
        <div className="flex-1 min-w-0">
          {isPrivate ? (
            <div className="flex items-center gap-1.5">
              <svg className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/>
              </svg>
              <span className="text-sm text-gray-400 dark:text-gray-600 italic select-none" style={{ filter:'blur(3px)' }}>
                Private task
              </span>
            </div>
          ) : (
            <>
              <p className={`text-sm font-medium leading-snug ${completed ? 'line-through text-gray-400 dark:text-gray-600' : 'text-gray-800 dark:text-gray-100'}`}>
                {label}
              </p>
              {notes && (
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 italic leading-relaxed">"{notes}"</p>
              )}
            </>
          )}
        </div>
        {!isSystem && !isPrivate && (
          <span className="text-[10px] text-gray-400 dark:text-gray-600 uppercase tracking-wide flex-shrink-0 mt-0.5">custom</span>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-6 max-w-2xl">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {isSelectedToday ? 'Today — ' : ''}{selectedLabel}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {dayStreak > 1 && (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800">
              <span className="text-base leading-none">🔥</span>
              <span className="text-sm font-bold text-orange-700 dark:text-orange-400">{dayStreak} day streak</span>
            </div>
          )}
          {!isSelectedToday && (
            <button onClick={() => { selectDate(todayD); setWeekStart(_planWeekStart(todayD)) }}
              className="text-sm text-brand-500 hover:text-brand-700 dark:hover:text-brand-300 font-medium">
              Today
            </button>
          )}
        </div>
      </div>

      {/* Week strip */}
      <div className="card p-2">
        <div className="flex items-center gap-1">
          <button onClick={() => setWeekStart(w => _planAddDays(w,-7))}
            className="p-2 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7"/>
            </svg>
          </button>
          <div className="flex-1 grid grid-cols-7 gap-0.5">
            {weekDates.map((date, i) => {
              const isSel = _planISO(date) === _planISO(selectedDate)
              const isTod = _planISO(date) === _planISO(todayD)
              return (
                <button key={i} onClick={() => selectDate(date)}
                  className={`flex flex-col items-center py-2 rounded-xl transition-colors ${
                    isSel ? 'bg-brand-500 text-white'
                      : isTod ? 'bg-brand-50 dark:bg-brand-900/20 text-brand-600 dark:text-brand-400'
                      : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800'
                  }`}>
                  <span className={`text-[9px] uppercase tracking-wide font-semibold ${isSel ? 'text-white/70' : 'text-gray-400 dark:text-gray-500'}`}>
                    {_PLAN_SHORT[date.getDay()]}
                  </span>
                  <span className="text-sm font-bold leading-tight mt-0.5">{date.getDate()}</span>
                  {isTod && !isSel && <span className="w-1 h-1 rounded-full bg-brand-400 mt-0.5"/>}
                </button>
              )
            })}
          </div>
          <button onClick={() => setWeekStart(w => _planAddDays(w,7))}
            className="p-2 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7"/>
            </svg>
          </button>
        </div>
      </div>

      {loading ? <LoadingSpinner size="md" className="py-8"/> : (
        <div className="space-y-6">
          {/* Progress bar */}
          {totalTasks > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-gray-500 dark:text-gray-400 font-medium">{totalCompleted} of {totalTasks} complete</span>
                {totalCompleted === totalTasks && totalTasks > 0 && <span className="text-green-600 dark:text-green-400 font-semibold">All done!</span>}
              </div>
              <div className="h-1.5 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
                <div className="h-full rounded-full bg-green-400 dark:bg-green-500 transition-all duration-500"
                  style={{ width:`${totalTasks > 0 ? Math.round((totalCompleted/totalTasks)*100) : 0}%` }}/>
              </div>
            </div>
          )}

          {/* Daily habits */}
          <div className="space-y-2">
            <h2 className="text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">Daily habits</h2>
            {systemTasks.map(task => {
              const row = systemRows.find(r => r.task_key === task.key)
              return <TaskRow key={task.key} uid={task.key} completed={row?.completed||false} label={task.label} notes={row?.notes||''} isPrivate={false} isSystem/>
            })}
          </div>

          {/* Custom + private tasks */}
          {customRows.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">Client's tasks</h2>
              {customRows.map(task => (
                <TaskRow key={task.id} uid={task.id} completed={task.completed} label={task.label} notes={task.notes||''} isPrivate={task.is_private} isSystem={false}/>
              ))}
            </div>
          )}

          {tasks.length === 0 && (
            <p className="text-sm text-gray-400 dark:text-gray-600 text-center py-6">No tasks recorded for this day yet.</p>
          )}
        </div>
      )}
    </div>
  )
}

const CHECKIN_RATING_LABELS = {
  energy_level:     ['', 'Very low', 'Low', 'Moderate', 'High', 'Very high'],
  sleep_quality:    ['', 'Very poor', 'Poor', 'OK', 'Good', 'Excellent'],
  food_adherence:   ['', 'Off track', 'Mostly off', 'Moderate', 'Mostly on', 'On track'],
  gym_adherence:    ['', 'Off track', 'Mostly off', 'Moderate', 'Mostly on', 'On track'],
}

function checkinRatingColor(v) {
  if (!v) return 'text-gray-400'
  if (v >= 4) return 'text-green-600 dark:text-green-400'
  if (v >= 3) return 'text-yellow-500 dark:text-yellow-400'
  return 'text-red-500 dark:text-red-400'
}

function _fmtDate(iso) {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
}

// Pins this client's meal plan to whatever week it's on right now, for the duration of a pause —
// otherwise a client who isn't checking in would still see the plan group's current_week keep
// advancing without them while they're away, exactly the "still moving forward" problem a pause
// is meant to prevent. Leaves an existing deliberate override alone rather than clobbering it.
async function freezeClientWeek(clientId) {
  const { data: asgn } = await supabase.from('client_plan_assignments')
    .select('id, plan_group_id, week_override').eq('client_id', clientId).eq('active', true)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (!asgn || asgn.week_override != null) return
  const { data: pg } = asgn.plan_group_id
    ? await supabase.from('plan_groups').select('current_week').eq('id', asgn.plan_group_id).maybeSingle()
    : { data: null }
  await supabase.from('client_plan_assignments').update({ week_override: pg?.current_week ?? 1 }).eq('id', asgn.id)
}

// Releases the freeze once a pause ends, so the client resumes following the plan group's own
// current_week again — wherever that's moved on to while they were away, same as everyone else.
async function releaseClientWeek(clientId) {
  await supabase.from('client_plan_assignments').update({ week_override: null }).eq('client_id', clientId).eq('active', true)
}

function ClientPauseCard({ clientId }) {
  const [pause, setPause] = useState(null)
  const [acting, setActing] = useState(false)
  const [showAddForm, setShowAddForm] = useState(false)
  const [addForm, setAddForm] = useState({ pause_start_date: '', first_checkin_date: '' })
  const [addError, setAddError] = useState('')

  async function load() {
    const { data } = await supabase.from('plan_pauses').select('*')
      .eq('client_id', clientId).in('status', ['pending', 'approved'])
      .order('status') // 'approved' < 'pending' alphabetically — pending first
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    setPause(data)
  }

  useEffect(() => { load() }, [clientId])

  async function act(newStatus) {
    setActing(true)
    await supabase.from('plan_pauses').update({ status: newStatus }).eq('id', pause.id)
    if (newStatus === 'approved') await freezeClientWeek(clientId)
    else if (newStatus === 'completed' || newStatus === 'rejected') await releaseClientWeek(clientId)
    await load()
    setActing(false)
  }

  async function addPause(e) {
    e.preventDefault()
    if (!addForm.pause_start_date || !addForm.first_checkin_date) return
    setActing(true); setAddError('')
    const start = new Date(addForm.pause_start_date + 'T00:00:00')
    const firstCheckin = new Date(addForm.first_checkin_date + 'T00:00:00')
    const weeksPaused = Math.max(0, Math.round((firstCheckin - start) / (7 * 24 * 60 * 60 * 1000)))
    const { error } = await supabase.from('plan_pauses').insert({
      client_id: clientId,
      status: 'approved',
      pause_start_date: addForm.pause_start_date,
      return_date: addForm.first_checkin_date,
      first_checkin_date: addForm.first_checkin_date,
      weeks_paused: weeksPaused,
    })
    if (error) { setAddError('Could not add pause.'); setActing(false); return }
    await freezeClientWeek(clientId)
    setShowAddForm(false)
    setAddForm({ pause_start_date: '', first_checkin_date: '' })
    await load()
    setActing(false)
  }

  if (!pause) {
    return showAddForm ? (
      <form onSubmit={addPause} className="card space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-gray-900 dark:text-white">Add a holiday pause</h3>
          <button type="button" onClick={() => setShowAddForm(false)} className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">Cancel</button>
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-500">
          Pins their plan to this week until they're back, so it doesn't keep moving on without them while they're away.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label text-xs">Pause starts</label>
            <input className="input" type="date" required value={addForm.pause_start_date} onChange={e => setAddForm(f => ({ ...f, pause_start_date: e.target.value }))} />
          </div>
          <div>
            <label className="label text-xs">First check-in back</label>
            <input className="input" type="date" required value={addForm.first_checkin_date} onChange={e => setAddForm(f => ({ ...f, first_checkin_date: e.target.value }))} />
          </div>
        </div>
        {addError && <p className="text-xs text-red-500">{addError}</p>}
        <button type="submit" disabled={acting} className="btn-primary py-1.5 px-3 text-xs">{acting ? 'Adding…' : 'Add pause'}</button>
      </form>
    ) : (
      <button type="button" onClick={() => setShowAddForm(true)} className="text-xs text-gray-400 hover:text-brand-500 dark:hover:text-brand-400 font-medium">
        🌴 Add a holiday pause for this client
      </button>
    )
  }

  const isPending = pause.status === 'pending'

  return (
    <div className={`card space-y-3 ${isPending
      ? 'border-blue-300 dark:border-blue-700 bg-blue-50 dark:bg-blue-900/10'
      : 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10'}`}>
      <div className="flex items-center gap-2">
        <span className="text-lg">🌴</span>
        <h3 className={`font-semibold ${isPending ? 'text-blue-900 dark:text-blue-200' : 'text-amber-900 dark:text-amber-200'}`}>
          {isPending ? 'Holiday Pause Requested' : 'Holiday Pause Active'}
        </h3>
        <span className={`text-xs ml-auto ${isPending ? 'text-blue-600 dark:text-blue-400' : 'text-amber-600 dark:text-amber-400'}`}>
          Submitted {_fmtDate(pause.created_at.split('T')[0])}
        </span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
        {pause.pause_start_date && (
          <div>
            <p className="text-xs text-gray-500 dark:text-gray-400">Pause starts</p>
            <p className="font-medium text-gray-900 dark:text-white">{_fmtDate(pause.pause_start_date)}</p>
          </div>
        )}
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">Return date</p>
          <p className="font-medium text-gray-900 dark:text-white">{_fmtDate(pause.return_date)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">First check-in</p>
          <p className="font-medium text-gray-900 dark:text-white">
            {pause.weeks_paused > 0 ? _fmtDate(pause.first_checkin_date) : 'Same week'}
          </p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">Weeks paused</p>
          <p className="font-medium text-gray-900 dark:text-white">
            {pause.weeks_paused > 0 ? pause.weeks_paused : 'Short break'}
          </p>
        </div>
      </div>
      <div className="flex gap-2">
        {isPending ? (
          <>
            <button type="button" onClick={() => act('approved')} disabled={acting} className="btn-primary py-1.5 px-3 text-xs">
              Approve
            </button>
            <button type="button" onClick={() => act('rejected')} disabled={acting} className="btn-secondary py-1.5 px-3 text-xs">
              Decline
            </button>
          </>
        ) : (
          <button type="button" onClick={() => act('completed')} disabled={acting} className="btn-secondary py-1.5 px-3 text-xs">
            Mark completed
          </button>
        )}
      </div>
    </div>
  )
}

function StatusBadge({ client }) {
  const now = new Date()
  const exp = client.access_expires_at ? new Date(client.access_expires_at) : null
  const expired = exp && exp < now
  if (client.is_archived)
    return <span className="badge bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400">Archived</span>
  if (client.is_paused)
    return <span className="badge bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400">Paused</span>
  if (expired)
    return <span className="badge bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400">Expired</span>
  if (client.is_active)
    return <span className="badge bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400">Active</span>
  return <span className="badge bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400">Inactive</span>
}

function OverviewTab({ client, onSaved }) {
  const { profile } = useAuth()
  const goalSplits = normalizeGoalMacroSplits(profile?.goal_macro_splits)
  const [form, setForm] = useState({
    goal: client.goal || '',
    current_calories: client.current_calories || '',
    current_protein: client.current_protein || '',
    current_carbs: client.current_carbs || '',
    current_fat: client.current_fat || '',
    steps_target: client.steps_target ?? 10000,
    water_target_litres: client.water_target_litres ?? 2.5,
    sleep_target_hours: client.sleep_target_hours ?? 8,
    start_date: client.start_date ? client.start_date.split('T')[0] : '',
    access_weeks: client.access_weeks || 12,
    is_paused: client.is_paused || false,
    collect_measurements: client.collect_measurements || false,
    allergies: client.allergies || [],
    dietary_requirements: client.dietary_requirements || [],
    dislikes: client.dislikes || [],
    // Personal info
    phone: client.phone || '',
    date_of_birth: client.date_of_birth || '',
    height_cm: client.height_cm || '',
    sex: client.sex || 'female',
    activity_level: client.activity_level || '',
    goal_type: client.goal_type || '',
    target_date: client.target_date ? client.target_date.split('T')[0] : '',
    target_event_name: client.target_event_name || '',
    // Intake form answers
    intake_motivators: client.intake_form?.motivators || '',
    intake_barriers: client.intake_form?.barriers || '',
    intake_health_history: client.intake_form?.health_history || '',
    intake_plan_interest: client.intake_form?.plan_interest || '',
    intake_current_diet: client.intake_form?.current_diet || '',
    intake_current_training: client.intake_form?.current_training || '',
    intake_training_days: client.intake_form?.training_days || '',
    intake_cardio_preferences: client.intake_form?.cardio_preferences || '',
    intake_food_preferences: client.intake_form?.food_preferences || '',
    intake_meal_preference: client.intake_form?.meal_preference || '',
    intake_other_info: client.intake_form?.other_info || '',
  })
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  // The carbs/protein/fat split (% of calories) driving the gram fields below.
  const [split, setSplit] = useState(splitPercentFromGrams(
    { protein_g: client.current_protein, carbs_g: client.current_carbs, fat_g: client.current_fat },
    client.current_calories
  ))
  // Calories here is the same number the Meal Plan tab calls calorie_target (client_plan_
  // assignments) — this fetches that assignment's id so saveNutritionTargets can keep both in sync.
  const [planAssignmentId, setPlanAssignmentId] = useState(null)
  useEffect(() => {
    let cancelled = false
    supabase.from('client_plan_assignments').select('id').eq('client_id', client.id).eq('active', true)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
      .then(({ data }) => { if (!cancelled) setPlanAssignmentId(data?.id || null) })
    return () => { cancelled = true }
  }, [client.id])

  // The Weight tab is where a coach logs/reviews the full history — this just surfaces the
  // latest and earliest figures here too, since they're useful context while looking at
  // everything else on Overview without having to switch tabs.
  const [latestWeight, setLatestWeight] = useState(null)
  const [startWeight, setStartWeight] = useState(null)
  useEffect(() => {
    let cancelled = false
    fetchWeightSummary(client.id, client.start_date).then(({ startWeight, latestWeight }) => {
      if (cancelled) return
      setStartWeight(startWeight)
      setLatestWeight(latestWeight)
    })
    return () => { cancelled = true }
  }, [client.id, client.start_date])

  function set(field, value) { setForm(f => ({ ...f, [field]: value })) }

  // Writes straight to the client row and flashes a small "Saved" confirmation — every field on
  // this tab autosaves this way (on change for checkboxes/selects/dates, on blur for free-typed
  // text/numbers) instead of batching edits behind a single "Save Changes" button, since losing
  // an edit made right before switching tabs (nothing here persisted until that click) was a
  // recurring complaint.
  async function saveField(payload) {
    const { error: err } = await supabase.from('clients').update(payload).eq('id', client.id)
    if (err) { setError(err.message); return }
    setError('')
    setSaved(true); setTimeout(() => setSaved(false), 1500)
    onSaved()
  }

  // Mirrors onto the active plan assignment too, so the Meal Plan tab (and shopping list,
  // everyday meals, etc — everything sized off client_plan_assignments.calorie_target) picks up
  // a calorie change made from here without the coach having to also go set it there.
  async function saveNutritionTargets(calories, protein, carbs, fat) {
    const payload = {
      current_calories: calories ? parseInt(calories) : null,
      current_protein: protein ? parseInt(protein) : null,
      current_carbs: carbs ? parseInt(carbs) : null,
      current_fat: fat ? parseInt(fat) : null,
    }
    await saveField(payload)
    // saveField already shows its own "Saved" on success — but that's only the `clients` row.
    // This mirror write's own result was previously never checked, so a failure here (or simply
    // no active assignment yet to mirror onto) looked identical to a fully-successful save even
    // though the Meal Plan tab — sized off client_plan_assignments.calorie_target, not this row —
    // would then silently keep showing the old target.
    if (planAssignmentId) {
      const { error: mirrorErr } = await supabase.from('client_plan_assignments').update({ calorie_target: payload.current_calories }).eq('id', planAssignmentId)
      if (mirrorErr) setError(`Saved, but the Meal Plan tab's target couldn't be updated: ${mirrorErr.message}`)
    } else {
      setError("Saved, but couldn't find an active plan assignment to update the Meal Plan tab's target — assign a plan first if this client doesn't have one yet.")
    }
  }

  function saveIntakeForm() {
    saveField({
      intake_form: {
        motivators: form.intake_motivators || null,
        barriers: form.intake_barriers || null,
        health_history: form.intake_health_history || null,
        plan_interest: form.intake_plan_interest || null,
        current_diet: form.intake_current_diet || null,
        current_training: form.intake_current_training || null,
        training_days: form.intake_training_days || null,
        cardio_preferences: form.intake_cardio_preferences || null,
        food_preferences: form.intake_food_preferences || null,
        meal_preference: form.intake_meal_preference || null,
        other_info: form.intake_other_info || null,
      },
    })
  }

  // Snaps to the nearest 100 kcal on blur (not while typing) so it lines up with a meal-plan
  // calorie tier (1500/1600/.../2500) once it's mirrored into client_plan_assignments below, then
  // saves — this is the one point every path that changes calories/macros (typing, applying a
  // suggestion, changing the split) funnels through before it's persisted.
  function snapCalories() {
    if (!form.current_calories) return
    const snapped = Math.round(parseFloat(form.current_calories) / 100) * 100
    if (snapped === parseFloat(form.current_calories)) {
      saveNutritionTargets(form.current_calories, form.current_protein, form.current_carbs, form.current_fat)
      return
    }
    const grams = calcMacrosFromSplit(snapped, split)
    setForm(f => ({ ...f, current_calories: snapped, current_protein: String(grams.protein_g), current_carbs: String(grams.carbs_g), current_fat: String(grams.fat_g) }))
    saveNutritionTargets(snapped, grams.protein_g, grams.carbs_g, grams.fat_g)
  }

  // Auto-fills Current Nutrition Targets from the client's stats (height, age, sex, activity
  // level) and latest weight the moment there's enough info to do so and nothing's been entered
  // yet — a coach can still override it, that just won't be touched again once a number is there.
  useEffect(() => {
    if (form.current_calories) return
    if (!client.height_cm || !client.date_of_birth || !client.activity_level) return
    let cancelled = false
    async function autofill() {
      const [{ data: weightRows }, { data: checkinRows }] = await Promise.all([
        supabase.from('weight_entries').select('weight_kg, recorded_at').eq('client_id', client.id).order('recorded_at', { ascending: false }).limit(1),
        supabase.from('client_checkins').select('weight_kg, submitted_at, updated_at').eq('client_id', client.id).not('weight_kg', 'is', null).order('week_number', { ascending: false }).limit(1),
      ])
      if (cancelled) return
      const latestWeight = weightRows?.[0]?.weight_kg ?? checkinRows?.[0]?.weight_kg ?? null
      const maintenance = latestWeight ? estimateMaintenanceCalories(client, latestWeight) : null
      if (!maintenance) return
      // Rounded down to the nearest 100 (not to the nearest, and not snapped to a calorie tier) —
      // maintenance is an upper bound on what keeps weight stable, so rounding up would overshoot it.
      const suggested = Math.floor(maintenance / 100) * 100
      const preset = splitForGoal(form.goal_type, goalSplits)
      setSplit(preset)
      applySplit(suggested, preset)
    }
    autofill()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Returns the { current_calories, current_protein, current_carbs, current_fat } this split
  // produces, so a caller that needs to save immediately (a button/select, not free typing) has
  // the just-computed values in hand rather than reading `form` before the state update lands.
  function applySplit(calories, splitPct) {
    const grams = calcMacrosFromSplit(calories, splitPct)
    const next = {
      current_calories: calories,
      current_protein: calories ? String(grams.protein_g) : '',
      current_carbs: calories ? String(grams.carbs_g) : '',
      current_fat: calories ? String(grams.fat_g) : '',
    }
    setForm(f => ({ ...f, ...next }))
    return next
  }

  // Typing a calorie value only updates local state — it saves on blur (snapCalories), not on
  // every keystroke.
  function setCalories(value) {
    applySplit(value, split)
  }

  // Same for the split %s — local state while typing, saved on blur.
  function setSplitPct(field, value) {
    const pct = value === '' ? '' : Number(value)
    const nextSplit = { ...split, [field]: pct }
    setSplit(nextSplit)
    applySplit(form.current_calories, { carbs: nextSplit.carbs || 0, protein: nextSplit.protein || 0, fat: nextSplit.fat || 0 })
  }

  // A button click, not typing — saves immediately.
  function resetToStandardSplit() {
    const preset = splitForGoal(form.goal_type, goalSplits)
    setSplit(preset)
    const next = applySplit(form.current_calories, preset)
    saveNutritionTargets(next.current_calories, next.current_protein, next.current_carbs, next.current_fat)
  }

  // Changing the goal phase auto-applies its default split — a coach can still edit the
  // %s afterwards for this client, that edit just won't be overwritten again until the
  // phase changes (or they click "Use default split") once more.
  //
  // This also saves goal_type (and the recomputed split, if there's already a calorie number)
  // straight to the client row rather than waiting for the coach to hit a "Save Changes" button —
  // a phase change is commonly the ONLY thing being changed here, right before jumping to another
  // tab, and losing it on tab-switch was exactly the "keeps disappearing" bug.
  function handleGoalTypeChange(value) {
    set('goal_type', value)
    const preset = splitForGoal(value, goalSplits)
    setSplit(preset)
    const next = applySplit(form.current_calories, preset)
    saveField({ goal_type: value || null })
    if (form.current_calories) saveNutritionTargets(next.current_calories, next.current_protein, next.current_carbs, next.current_fat)
  }

  const splitTotal = (Number(split.carbs) || 0) + (Number(split.protein) || 0) + (Number(split.fat) || 0)

  const expiry = client.access_expires_at
    ? new Date(client.access_expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    : '—'

  return (
    <div className="space-y-6 max-w-2xl">
    <TargetDateBanner targetDate={client.target_date} targetEventName={client.target_event_name} />
    <ClientPauseCard clientId={client.id} />
    {/* Every field on this tab saves itself the moment it changes — no separate Save button. */}
    <div className="flex items-center justify-end h-4">
      {saved && <span className="text-sm text-green-600 dark:text-green-400 font-medium">Saved</span>}
    </div>
    {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800"><p className="text-sm text-red-700 dark:text-red-400">{error}</p></div>}
    <WeightSummaryCard startWeight={startWeight} latestWeight={latestWeight} />
    <div className="space-y-6">

      {/* Personal Info — from intake form */}
      <div className="card space-y-4">
        <h3 className="font-semibold text-gray-900 dark:text-white">Personal Information</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Phone number</label>
            <input className="input" type="tel" value={form.phone} onChange={e => set('phone', e.target.value)} onBlur={() => saveField({ phone: form.phone || null })} placeholder="e.g. 07700 900 000" />
          </div>
          <div>
            <label className="label">Date of birth</label>
            <input className="input" type="date" value={form.date_of_birth} onChange={e => { set('date_of_birth', e.target.value); saveField({ date_of_birth: e.target.value || null }) }} />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Height (cm)</label>
            <input className="input" type="number" onFocus={e => e.target.select()} step="0.1" min="0" value={form.height_cm} onChange={e => set('height_cm', e.target.value)} onBlur={() => saveField({ height_cm: form.height_cm ? parseFloat(form.height_cm) : null })} placeholder="e.g. 165" />
          </div>
          <div>
            <label className="label">Sex</label>
            <select className="input" value={form.sex} onChange={e => { set('sex', e.target.value); saveField({ sex: e.target.value || null }) }}>
              <option value="">—</option>
              <option value="female">Female</option>
              <option value="male">Male</option>
            </select>
          </div>
        </div>
        <div>
          <label className="label">Activity level</label>
          <select className="input" value={form.activity_level} onChange={e => { set('activity_level', e.target.value); saveField({ activity_level: e.target.value || null }) }}>
            <option value="">—</option>
            {Object.entries(ACTIVITY_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Used with height, DOB and sex to estimate a calorie target on the Meal Plan tab.</p>
        </div>
      </div>

      <div className="card space-y-4">
        <h3 className="font-semibold text-gray-900 dark:text-white">Programme Details</h3>
        <div>
          <label className="label">Goal</label>
          <textarea className="input resize-none" rows={3} value={form.goal} onChange={e => set('goal', e.target.value)} onBlur={() => saveField({ goal: form.goal })} placeholder="e.g. Lose 10kg, build lean muscle" />
        </div>
        <div>
          <label className="label">Current phase</label>
          <select className="input" value={form.goal_type} onChange={e => handleGoalTypeChange(e.target.value)}>
            <option value="">—</option>
            {Object.entries(GOAL_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Drives the calorie-target suggestion on the Meal Plan tab, and sets the default macro split below.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Target date</label>
            <input className="input" type="date" value={form.target_date} onChange={e => { set('target_date', e.target.value); saveField({ target_date: e.target.value || null }) }} />
          </div>
          <div>
            <label className="label">Target event</label>
            <input className="input" type="text" value={form.target_event_name} onChange={e => set('target_event_name', e.target.value)} onBlur={() => saveField({ target_event_name: form.target_event_name || null })} placeholder="e.g. Wedding, holiday" />
          </div>
        </div>
        {form.target_date && (
          <p className="text-xs text-gray-400 dark:text-gray-500 -mt-2">Highlighted on the client's Check-in and Progress pages, and shown on your dashboard as it gets closer.</p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Start date</label>
            <input className="input" type="date" value={form.start_date} onChange={e => { set('start_date', e.target.value); saveField({ start_date: e.target.value }) }} />
          </div>
          <div>
            <label className="label">Access (weeks)</label>
            <div className="flex flex-wrap gap-2 items-center">
              <input className="input flex-1 min-w-[70px]" type="number" onFocus={e => e.target.select()} min={1} max={520} value={form.access_weeks} onChange={e => set('access_weeks', e.target.value)} onBlur={() => saveField({ access_weeks: parseInt(form.access_weeks) })} />
              <button
                type="button"
                className="btn-secondary whitespace-nowrap text-sm py-2 px-3 flex-shrink-0"
                onClick={() => {
                  const next = String(parseInt(form.access_weeks || 0) + 12)
                  set('access_weeks', next)
                  saveField({ access_weeks: parseInt(next) })
                }}
              >
                + 12 weeks
              </button>
            </div>
          </div>
        </div>
        <div className="text-sm text-gray-500 dark:text-gray-400">
          Access expires: <span className="font-medium text-gray-700 dark:text-gray-200">{expiry}</span>
        </div>
        <div className="flex items-center gap-2">
          <input id="is_paused" type="checkbox" checked={form.is_paused} onChange={e => { set('is_paused', e.target.checked); saveField({ is_paused: e.target.checked }) }} className="w-4 h-4 rounded text-brand-500 focus:ring-brand-500" />
          <label htmlFor="is_paused" className="text-sm text-gray-700 dark:text-gray-300">Pause client access</label>
        </div>
        <div className="flex items-center gap-2">
          <input id="collect_measurements" type="checkbox" checked={form.collect_measurements} onChange={e => { set('collect_measurements', e.target.checked); saveField({ collect_measurements: e.target.checked }) }} className="w-4 h-4 rounded text-brand-500 focus:ring-brand-500" />
          <label htmlFor="collect_measurements" className="text-sm text-gray-700 dark:text-gray-300">Collect measurements in check-ins (waist, hips)</label>
        </div>
      </div>

      <div className="card space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 className="font-semibold text-gray-900 dark:text-white">Current Nutrition Targets</h3>
          <button
            type="button"
            onClick={resetToStandardSplit}
            className="text-xs text-brand-600 dark:text-brand-400 hover:underline text-left"
          >
            {form.goal_type
              ? `Use ${GOAL_LABELS[form.goal_type].toLowerCase()} default (${splitForGoal(form.goal_type, goalSplits).carbs}/${splitForGoal(form.goal_type, goalSplits).protein}/${splitForGoal(form.goal_type, goalSplits).fat})`
              : 'Use standard split (40/35/25)'}
          </button>
        </div>
        <div>
          <label className="label">Calories (kcal/day)</label>
          <input className="input" type="number" onFocus={e => e.target.select()} onBlur={snapCalories} min={0} value={form.current_calories} onChange={e => setCalories(e.target.value)} placeholder="e.g. 1800" />
          {!form.current_calories && (
            <div className="mt-1.5">
              <CalorieSuggestionPanel client={client} currentTarget={null} onApply={v => { const next = applySplit(String(v), split); saveNutritionTargets(next.current_calories, next.current_protein, next.current_carbs, next.current_fat) }} compact />
            </div>
          )}
        </div>
        <div>
          <label className="label !mb-0">Macro split (% of calories)</label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-1">
            <div>
              <label className="label">Carbs %</label>
              <input className="input" type="number" onFocus={e => e.target.select()} min={0} max={100} value={split.carbs} onChange={e => setSplitPct('carbs', e.target.value)} onBlur={() => saveNutritionTargets(form.current_calories, form.current_protein, form.current_carbs, form.current_fat)} />
              <p className="text-xs text-gray-400 mt-1">{form.current_carbs || 0}g</p>
            </div>
            <div>
              <label className="label">Protein %</label>
              <input className="input" type="number" onFocus={e => e.target.select()} min={0} max={100} value={split.protein} onChange={e => setSplitPct('protein', e.target.value)} onBlur={() => saveNutritionTargets(form.current_calories, form.current_protein, form.current_carbs, form.current_fat)} />
              <p className="text-xs text-gray-400 mt-1">{form.current_protein || 0}g</p>
            </div>
            <div>
              <label className="label">Fat %</label>
              <input className="input" type="number" onFocus={e => e.target.select()} min={0} max={100} value={split.fat} onChange={e => setSplitPct('fat', e.target.value)} onBlur={() => saveNutritionTargets(form.current_calories, form.current_protein, form.current_carbs, form.current_fat)} />
              <p className="text-xs text-gray-400 mt-1">{form.current_fat || 0}g</p>
            </div>
          </div>
          {splitTotal !== 100 && (
            <p className="text-xs text-amber-500 mt-2">Split totals {splitTotal}% — adjust so the three add up to 100%.</p>
          )}
        </div>
      </div>

      <div className="card space-y-4">
        <div>
          <h3 className="font-semibold text-gray-900 dark:text-white">Daily Habit Targets</h3>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Only habits you fill in here appear on the client's Daily Plan. Leave blank to exclude.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="label">Steps goal</label>
            <input className="input" type="number" onFocus={e => e.target.select()} min={0} step={500} value={form.steps_target}
              onChange={e => set('steps_target', e.target.value)} onBlur={() => saveField({ steps_target: form.steps_target !== '' ? parseInt(form.steps_target) : 10000 })} placeholder="e.g. 10000" />
            <p className="text-xs text-gray-400 mt-1">steps/day</p>
          </div>
          <div>
            <label className="label">Water goal</label>
            <input className="input" type="number" onFocus={e => e.target.select()} min={0} step={0.5} value={form.water_target_litres}
              onChange={e => set('water_target_litres', e.target.value)} onBlur={() => saveField({ water_target_litres: form.water_target_litres !== '' ? parseFloat(form.water_target_litres) : 2.5 })} placeholder="e.g. 2.5" />
            <p className="text-xs text-gray-400 mt-1">litres/day</p>
          </div>
          <div>
            <label className="label">Sleep goal</label>
            <input className="input" type="number" onFocus={e => e.target.select()} min={0} step={0.5} value={form.sleep_target_hours}
              onChange={e => set('sleep_target_hours', e.target.value)} onBlur={() => saveField({ sleep_target_hours: form.sleep_target_hours !== '' ? parseFloat(form.sleep_target_hours) : 8 })} placeholder="e.g. 8" />
            <p className="text-xs text-gray-400 mt-1">hours/night</p>
          </div>
        </div>
      </div>

      <div className="card space-y-4">
        <div>
          <h3 className="font-semibold text-gray-900 dark:text-white">Food Restrictions</h3>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
            Meals containing these ingredients will be flagged on the plan and can be auto-swapped.
          </p>
        </div>
        <div>
          <label className="label">Allergies</label>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-y-2 gap-x-4">
            {ALLERGENS.map(a => (
              <label key={a} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.allergies.includes(a)}
                  onChange={e => {
                    const next = e.target.checked ? [...form.allergies, a] : form.allergies.filter(x => x !== a)
                    set('allergies', next)
                    saveField({ allergies: next })
                  }}
                  className="w-4 h-4 rounded accent-red-500 flex-shrink-0"
                />
                <span className="text-sm text-gray-700 dark:text-gray-300">{ALLERGEN_LABELS[a]}</span>
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="label">Dietary requirements</label>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-y-2 gap-x-4">
            {DIETS.map(d => (
              <label key={d} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.dietary_requirements.includes(d)}
                  onChange={e => {
                    const next = e.target.checked ? [...form.dietary_requirements, d] : form.dietary_requirements.filter(x => x !== d)
                    set('dietary_requirements', next)
                    saveField({ dietary_requirements: next })
                  }}
                  className="w-4 h-4 rounded accent-brand-500 flex-shrink-0"
                />
                <span className="text-sm text-gray-700 dark:text-gray-300">{DIET_LABELS[d]}</span>
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="label">Dislikes / Intolerances</label>
          <DislikePicker coachId={client.coach_id} value={form.dislikes} onChange={v => { set('dislikes', v); saveField({ dislikes: v }) }} />
        </div>
      </div>

      {/* Intake Form Answers */}
      <div className="card space-y-4">
        <div>
          <h3 className="font-semibold text-gray-900 dark:text-white">Intake Form Answers</h3>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Populated automatically from the client's onboarding form. Editable by you and the client.</p>
        </div>
        {[
          { key: 'intake_barriers', label: 'Barriers to achieving goals' },
          { key: 'intake_health_history', label: 'Health history / concerns' },
          { key: 'intake_plan_interest', label: 'Interested in (training / diet / both)' },
          { key: 'intake_current_diet', label: 'Current diet' },
          { key: 'intake_current_training', label: 'Current training routine' },
          { key: 'intake_training_days', label: 'Days per week able to train' },
          { key: 'intake_cardio_preferences', label: 'Cardio preferences' },
          { key: 'intake_food_preferences', label: 'Food preferences' },
          { key: 'intake_meal_preference', label: 'Meal preference (specific meals / macros)' },
          { key: 'intake_other_info', label: 'Other information' },
          { key: 'intake_motivators', label: 'Main motivators' },
        ].map(({ key, label }) => (
          <div key={key}>
            <label className="label">{label}</label>
            <textarea
              className="input resize-none"
              rows={2}
              value={form[key]}
              onChange={e => set(key, e.target.value)}
              onBlur={saveIntakeForm}
              placeholder="—"
            />
          </div>
        ))}
      </div>
    </div>
    </div>
  )
}

function WeightTab({ clientId, client }) {
  const [entries, setEntries] = useState([])
  const [liftProgress, setLiftProgress] = useState([])
  const [liftEntries, setLiftEntries] = useState([])
  const [configuredLiftNames, setConfiguredLiftNames] = useState([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState({ date: new Date().toISOString().split('T')[0], weight_kg: '', week_number: '' })
  const [saving, setSaving] = useState(false)
  const [showLiftForm, setShowLiftForm] = useState(false)
  const [liftForm, setLiftForm] = useState({ date: new Date().toISOString().split('T')[0], lift_name: '', weight_kg: '', reps: '' })
  const [liftSaving, setLiftSaving] = useState(false)

  async function load() {
    const [{ data: weightData }, { data: checkinData }, { data: trainingAsgn }, { data: liftData }] = await Promise.all([
      supabase.from('weight_entries').select('*').eq('client_id', clientId).order('recorded_at', { ascending: false }),
      supabase.from('client_checkins').select('week_number, weight_kg, submitted_at, updated_at, lift_results').eq('client_id', clientId),
      // Same "training block's own top lifts, else the client-level override" fallback the
      // check-in form itself uses — so this can tell "nothing configured" apart from "configured
      // but no check-in submitted yet", instead of both looking like an empty section.
      supabase.from('client_training_assignments').select('program_id').eq('client_id', clientId).eq('active', true)
        .order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('lift_entries').select('*').eq('client_id', clientId).order('recorded_at', { ascending: false }),
    ])
    const manual = weightData || []
    const manualDates = new Set(manual.map(e => e.recorded_at))
    // Matched by week_number, not just date — a check-in's own mirrored row keeps its original
    // date when the check-in is later edited, but this synthesized fallback below recomputes its
    // date from updated_at every load, so after an edit the two would drift apart and the date-only
    // check below would stop catching it, showing the same week's weight twice.
    const manualWeekNumbers = new Set(manual.filter(e => e.week_number != null).map(e => e.week_number))
    const withWeight = (checkinData || []).filter(c => c.weight_kg != null)
    // Add check-in weights only for weeks not already covered by a manual entry (recent check-ins
    // are synced automatically so they'd already be in weight_entries)
    const fromCheckins = withWeight
      .map(c => ({ id: null, weight_kg: c.weight_kg, recorded_at: (c.submitted_at || c.updated_at || '').split('T')[0], week_number: c.week_number, source: 'checkin' }))
      .filter(c => c.recorded_at && !manualDates.has(c.recorded_at) && !manualWeekNumbers.has(c.week_number))
    // Ordered by week number, not raw date — a backfilled/late entry can have a recorded_at that
    // doesn't line up with its week (e.g. several historical weeks entered on the same day), which
    // made date-only sorting show weeks out of sequence. Highest/current week at the top, week 0 at
    // the bottom; anything with no computable week (client.start_date missing) sinks to the bottom,
    // ordered by date among themselves since there's nothing else to rank them by.
    const combined = [...manual, ...fromCheckins]
      .map(e => ({ ...e, week: e.week_number ?? weekForDate(e.recorded_at, client.start_date) }))
      .sort((a, b) => {
        if (a.week != null && b.week != null) return b.week - a.week
        if (a.week != null) return -1
        if (b.week != null) return 1
        return b.recorded_at.localeCompare(a.recorded_at)
      })
    setEntries(combined)
    setLiftEntries(liftData || [])
    setLiftProgress(computeLiftProgress(checkinData || [], liftData || [], client.start_date))

    let trainingLifts = []
    if (trainingAsgn?.program_id) {
      const { data: prog } = await supabase.from('training_programs').select('top_lifts').eq('id', trainingAsgn.program_id).maybeSingle()
      trainingLifts = (prog?.top_lifts || []).filter(l => l?.name)
    }
    const clientLifts = (client?.top_lifts || []).filter(l => l?.name)
    setConfiguredLiftNames((trainingLifts.length > 0 ? trainingLifts : clientLifts).map(l => l.name))
    setLoading(false)
  }
  useEffect(() => { load() }, [clientId])

  async function addEntry(e) {
    e.preventDefault(); setSaving(true)
    const { error } = await supabase.from('weight_entries').insert({
      client_id: clientId, weight_kg: parseFloat(form.weight_kg), recorded_at: form.date,
      week_number: form.week_number ? parseInt(form.week_number) : null,
    })
    setSaving(false)
    if (error) { window.alert(`Could not save: ${error.message}`); return }
    setShowForm(false); setForm({ date: new Date().toISOString().split('T')[0], weight_kg: '', week_number: '' }); load()
  }
  async function deleteEntry(id) { await supabase.from('weight_entries').delete().eq('id', id); load() }

  async function addLiftEntry(e) {
    e.preventDefault(); setLiftSaving(true)
    const { error } = await supabase.from('lift_entries').insert({
      client_id: clientId, lift_name: liftForm.lift_name.trim(),
      weight_kg: parseFloat(liftForm.weight_kg), reps: parseInt(liftForm.reps), recorded_at: liftForm.date,
    })
    setLiftSaving(false)
    if (error) { window.alert(`Could not save: ${error.message}`); return }
    setShowLiftForm(false)
    setLiftForm({ date: new Date().toISOString().split('T')[0], lift_name: '', weight_kg: '', reps: '' })
    load()
  }
  async function deleteLiftEntry(id) { await supabase.from('lift_entries').delete().eq('id', id); load() }

  if (loading) return <LoadingSpinner size="lg" className="py-12" />

  // Every lift name this client has ever had logged against them (check-ins or manual entries)
  // plus whatever's currently configured to be requested — the full pool a new entry can link to.
  const knownLiftNames = Array.from(new Set([...configuredLiftNames, ...liftProgress.map(l => l.name)]))

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="card"><h3 className="font-semibold text-gray-900 dark:text-white mb-4">Weight Trend</h3><WeightChart data={entries} /></div>
      <StrengthProgress liftProgress={liftProgress} configuredLiftNames={configuredLiftNames} />

      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-gray-900 dark:text-white">Lift Entries</h3>
        <button onClick={() => setShowLiftForm(v => !v)} className="btn-secondary py-1.5 px-3 text-xs">{showLiftForm ? 'Cancel' : 'Add Lift Entry'}</button>
      </div>
      {showLiftForm && (
        <form onSubmit={addLiftEntry} noValidate className="card flex flex-col sm:flex-row gap-3 items-end flex-wrap">
          <div className="flex-1 min-w-[140px]"><label className="label">Date</label><input className="input" type="date" required value={liftForm.date} onChange={e => setLiftForm(f => ({ ...f, date: e.target.value }))} /></div>
          <div className="flex-1 min-w-[140px]">
            <label className="label">Lift</label>
            <LiftNameField
              value={liftForm.lift_name}
              onChange={v => setLiftForm(f => ({ ...f, lift_name: v }))}
              knownLiftNames={knownLiftNames}
            />
          </div>
          <div className="w-28"><label className="label">Weight (kg)</label><input className="input" type="number" onFocus={e => e.target.select()} step="0.5" min="0" required value={liftForm.weight_kg} onChange={e => setLiftForm(f => ({ ...f, weight_kg: e.target.value }))} placeholder="e.g. 80" /></div>
          <div className="w-24"><label className="label">Reps</label><input className="input" type="number" onFocus={e => e.target.select()} step="1" min="1" required value={liftForm.reps} onChange={e => setLiftForm(f => ({ ...f, reps: e.target.value }))} placeholder="e.g. 5" /></div>
          <button type="submit" disabled={liftSaving} className="btn-primary whitespace-nowrap">{liftSaving ? 'Saving…' : 'Add'}</button>
        </form>
      )}
      {liftEntries.length > 0 && (
        <div className="card p-0 overflow-hidden">
          <table className="w-full text-sm">
            <thead><tr className="border-b border-gray-200 dark:border-gray-800">{['Date','Lift','Weight × Reps',''].map(h => <th key={h} className={`${h === '' ? 'text-right' : 'text-left'} px-4 py-3 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider`}>{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {liftEntries.map(e => (
                <tr key={e.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                  <td className="px-4 py-3 text-gray-500 dark:text-gray-400">{e.recorded_at}</td>
                  <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{e.lift_name}</td>
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{e.weight_kg} kg × {e.reps}</td>
                  <td className="px-4 py-3 text-right"><button onClick={() => deleteLiftEntry(e.id)} className="text-xs text-red-500 hover:text-red-700">Delete</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-gray-900 dark:text-white">Entries</h3>
        <button onClick={() => setShowForm(v => !v)} className="btn-secondary py-1.5 px-3 text-xs">{showForm ? 'Cancel' : 'Add Entry'}</button>
      </div>
      {showForm && (
        <form onSubmit={addEntry} noValidate className="card flex flex-col sm:flex-row gap-3 items-end flex-wrap">
          <div className="flex-1 min-w-[120px]"><label className="label">Date</label><input className="input" type="date" required value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} /></div>
          <div className="flex-1 min-w-[120px]"><label className="label">Weight (kg)</label><input className="input" type="number" onFocus={e => e.target.select()} step="0.1" min="0" required value={form.weight_kg} onChange={e => setForm(f => ({ ...f, weight_kg: e.target.value }))} placeholder="e.g. 72.5" /></div>
          <div className="w-28"><label className="label">Week # (optional)</label><input className="input" type="number" onFocus={e => e.target.select()} step="1" min="0" value={form.week_number} onChange={e => setForm(f => ({ ...f, week_number: e.target.value }))} placeholder="auto" /></div>
          <button type="submit" disabled={saving} className="btn-primary whitespace-nowrap">{saving ? 'Saving…' : 'Add'}</button>
        </form>
      )}
      {entries.length === 0 ? (
        <div className="card text-center py-10"><p className="text-gray-400 dark:text-gray-500 text-sm">No weight entries yet.</p></div>
      ) : (
        <div className="card p-0 overflow-hidden">
          <table className="w-full text-sm">
            <thead><tr className="border-b border-gray-200 dark:border-gray-800">{['Week','Weight',''].map(h => <th key={h} className={`${h === '' ? 'text-right' : 'text-left'} px-4 py-3 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider`}>{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {entries.map((e, i) => (
                <tr key={e.id ?? `ci-${i}`} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                  <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{e.week != null ? `Week ${e.week}` : 'Pre-plan'}</td>
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{e.weight_kg} kg</td>
                  <td className="px-4 py-3 text-right">
                    {e.source === 'checkin'
                      ? <span className="text-xs text-gray-400 dark:text-gray-500">Check-in</span>
                      : <button onClick={() => deleteEntry(e.id)} className="text-xs text-red-500 hover:text-red-700">Delete</button>
                    }
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function MeasurementsTab({ clientId, collectMeasurements, startDate }) {
  const [entries, setEntries] = useState([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState({ date: new Date().toISOString().split('T')[0], chest_cm: '', waist_cm: '', hips_cm: '', thighs_cm: '', arms_cm: '' })
  const [saving, setSaving] = useState(false)

  async function load() {
    const [{ data }, { data: checkinData }] = await Promise.all([
      supabase.from('measurements').select('*').eq('client_id', clientId).order('recorded_at', { ascending: false }),
      collectMeasurements
        ? supabase.from('client_checkins').select('waist_cm, hips_cm, week_number, submitted_at, updated_at').eq('client_id', clientId)
        : Promise.resolve({ data: [] }),
    ])
    const manual = data || []
    // Same "manual entry, else the check-in's own logged measurement" merge as the Weight tab —
    // a check-in only ever logs waist/hips (not chest/thighs/arms), so this only ever fills in
    // those two, and only for clients who have measurement collection turned on at all.
    const manualDates = new Set(manual.map(e => e.recorded_at))
    const fromCheckins = (checkinData || [])
      .filter(c => c.waist_cm != null || c.hips_cm != null)
      .map(c => ({
        id: null, source: 'checkin',
        recorded_at: (c.submitted_at || c.updated_at || '').split('T')[0],
        waist_cm: c.waist_cm, hips_cm: c.hips_cm, chest_cm: null, thighs_cm: null, arms_cm: null,
      }))
      .filter(c => c.recorded_at && !manualDates.has(c.recorded_at))
    // Ordered by week number, not raw date — see the Weight tab's load() for why.
    const combined = [...manual, ...fromCheckins]
      .map(e => ({ ...e, week: weekForDate(e.recorded_at, startDate) }))
      .sort((a, b) => {
        if (a.week != null && b.week != null) return b.week - a.week
        if (a.week != null) return -1
        if (b.week != null) return 1
        return b.recorded_at.localeCompare(a.recorded_at)
      })
    setEntries(combined)
    setLoading(false)
  }
  useEffect(() => { load() }, [clientId, collectMeasurements, startDate])

  async function addEntry(e) {
    e.preventDefault(); setSaving(true)
    const { error } = await supabase.from('measurements').insert({ client_id: clientId, recorded_at: form.date, chest_cm: form.chest_cm ? parseFloat(form.chest_cm) : null, waist_cm: form.waist_cm ? parseFloat(form.waist_cm) : null, hips_cm: form.hips_cm ? parseFloat(form.hips_cm) : null, thighs_cm: form.thighs_cm ? parseFloat(form.thighs_cm) : null, arms_cm: form.arms_cm ? parseFloat(form.arms_cm) : null })
    setSaving(false)
    if (error) { window.alert(`Could not save: ${error.message}`); return }
    setShowForm(false); setForm({ date: new Date().toISOString().split('T')[0], chest_cm: '', waist_cm: '', hips_cm: '', thighs_cm: '', arms_cm: '' }); load()
  }
  async function deleteEntry(id) { await supabase.from('measurements').delete().eq('id', id); load() }
  function weekLabel(e) { return e.week != null ? `Week ${e.week}` : 'Pre-plan' }
  function fmtVal(v) { return v != null ? `${v} cm` : '—' }
  if (loading) return <LoadingSpinner size="lg" className="py-12" />
  const latest = entries[0]

  return (
    <div className="space-y-6">
      {latest && (
        <div className="card">
          <h3 className="font-semibold text-gray-900 dark:text-white mb-4">Latest — {weekLabel(latest)}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
            {[['Chest', latest.chest_cm],['Waist', latest.waist_cm],['Hips', latest.hips_cm],['Thighs', latest.thighs_cm],['Arms', latest.arms_cm]].map(([label, value]) => (
              <div key={label} className="text-center">
                <p className="text-xs text-gray-500 uppercase tracking-wider mb-1">{label}</p>
                <p className="text-lg font-semibold text-gray-900 dark:text-white">{fmtVal(value)}</p>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-gray-900 dark:text-white">History</h3>
        <button onClick={() => setShowForm(v => !v)} className="btn-secondary py-1.5 px-3 text-xs">{showForm ? 'Cancel' : 'Add Measurements'}</button>
      </div>
      {showForm && (
        <form onSubmit={addEntry} noValidate className="card space-y-4">
          <div><label className="label">Date</label><input className="input" type="date" required value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} /></div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {[['chest_cm','Chest (cm)'],['waist_cm','Waist (cm)'],['hips_cm','Hips (cm)'],['thighs_cm','Thighs (cm)'],['arms_cm','Arms (cm)']].map(([key, label]) => (
              <div key={key}><label className="label">{label}</label><input className="input" type="number" onFocus={e => e.target.select()} step="0.1" min="0" value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} placeholder="—" /></div>
            ))}
          </div>
          <div className="flex gap-3">
            <button type="button" onClick={() => setShowForm(false)} className="btn-secondary">Cancel</button>
            <button type="submit" disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
      )}
      {entries.length === 0 ? (
        <div className="card text-center py-10"><p className="text-gray-400 text-sm">No measurements yet.</p></div>
      ) : (
        <div className="card p-0 overflow-x-auto">
          <table className="w-full text-sm whitespace-nowrap">
            <thead><tr className="border-b border-gray-200 dark:border-gray-800">{['Week','Chest','Waist','Hips','Thighs','Arms',''].map(h => <th key={h} className="text-left px-4 py-3 text-xs font-medium text-gray-500 uppercase tracking-wider">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {entries.map((e, i) => (
                <tr key={e.id ?? `ci-${i}`} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                  <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{weekLabel(e)}</td>
                  {['chest_cm','waist_cm','hips_cm','thighs_cm','arms_cm'].map(k => <td key={k} className="px-4 py-3 text-gray-600 dark:text-gray-400">{fmtVal(e[k])}</td>)}
                  <td className="px-4 py-3 text-right">
                    {e.source === 'checkin'
                      ? <span className="text-xs text-gray-400 dark:text-gray-500">Check-in</span>
                      : <button onClick={() => deleteEntry(e.id)} className="text-xs text-red-500 hover:text-red-700">Delete</button>
                    }
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function PhotosTab({ clientId, startDate }) {
  const [uploaded, setUploaded] = useState([])
  const [checkinPhotos, setCheckinPhotos] = useState([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const [lightbox, setLightbox] = useState(null)
  const [uploadMeta, setUploadMeta] = useState({ date: new Date().toISOString().split('T')[0], week_number: '' })
  const fileRef = useRef()

  // Photos come from two places: ones the coach uploads manually here (the
  // `progress_photos` table), and the front/back/left/right shots a client
  // attaches to their own check-ins (`client_checkins.progress_photos`).
  // Both live in the same storage bucket, so they're merged into one gallery
  // rather than leaving check-in photos invisible on this tab. A manual upload's week
  // is whatever the coach typed in (week_number), falling back to the calendar week its
  // date falls in — same "explicit beats computed" pattern as weight_entries.week_number.
  const photos = [...uploaded, ...checkinPhotos]
    .sort((a, b) => (b.week ?? -1) - (a.week ?? -1) || new Date(b.recorded_at) - new Date(a.recorded_at))
  const urlMap = useSignedUrls(photos.map(p => p.photo_url))

  async function load() {
    const [{ data: uploads }, { data: checkins }] = await Promise.all([
      supabase.from('progress_photos').select('*').eq('client_id', clientId).order('recorded_at', { ascending: false }),
      supabase.from('client_checkins').select('id, week_number, submitted_at, updated_at, progress_photos').eq('client_id', clientId),
    ])
    setUploaded((uploads || []).map(p => ({ ...p, source: 'upload', week: p.week_number ?? weekForDate(p.recorded_at, startDate) })))
    const flattened = []
    ;(checkins || []).forEach(ci => {
      CHECKIN_PHOTO_ANGLES.forEach(({ key, label }) => {
        const path = ci.progress_photos?.[key]
        if (path) {
          flattened.push({
            id: `checkin-${ci.id}-${key}`,
            photo_url: path,
            recorded_at: ci.updated_at || ci.submitted_at,
            week: ci.week_number,
            angleLabel: label,
            source: 'checkin',
          })
        }
      })
    })
    setCheckinPhotos(flattened)
    setLoading(false)
  }
  useEffect(() => { load() }, [clientId, startDate])

  async function handleUpload(e) {
    const files = Array.from(e.target.files)
    if (!files.length) return
    setUploading(true); setStorageError(false)
    const recordedAt = uploadMeta.date || new Date().toISOString().split('T')[0]
    const weekNumber = uploadMeta.week_number ? parseInt(uploadMeta.week_number) : null
    for (const file of files) {
      const compressed = await compressImage(file)
      const path = `${clientId}/${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`
      const { error: uploadErr } = await supabase.storage.from('progress-photos').upload(path, compressed, { contentType: 'image/jpeg' })
      if (uploadErr) { setStorageError(true); setUploading(false); return }
      await supabase.from('progress_photos').insert({ client_id: clientId, photo_url: path, recorded_at: recordedAt, week_number: weekNumber })
    }
    setUploading(false); if (fileRef.current) fileRef.current.value = ''; load()
  }

  async function deletePhoto(photo) {
    await supabase.storage.from('progress-photos').remove([photo.photo_url])
    await supabase.from('progress_photos').delete().eq('id', photo.id)
    if (lightbox?.id === photo.id) setLightbox(null)
    load()
  }

  function fmtDate(d) { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) }
  if (loading) return <LoadingSpinner size="lg" className="py-12" />

  return (
    <div className="space-y-6">
      {storageError && <div className="p-4 rounded-lg bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800"><p className="text-sm text-yellow-800 dark:text-yellow-300">Photo storage not configured yet.</p></div>}
      <div className="card flex flex-col sm:flex-row gap-3 items-end flex-wrap">
        <div className="flex-1 min-w-[140px]">
          <label className="label">Date</label>
          <input className="input" type="date" value={uploadMeta.date} onChange={e => setUploadMeta(m => ({ ...m, date: e.target.value }))} />
        </div>
        <div className="w-28">
          <label className="label">Week # (optional)</label>
          <input className="input" type="number" onFocus={e => e.target.select()} step="1" min="0" value={uploadMeta.week_number} onChange={e => setUploadMeta(m => ({ ...m, week_number: e.target.value }))} placeholder="auto" />
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={uploading} className="btn-primary whitespace-nowrap">{uploading ? 'Uploading…' : 'Upload Photos'}</button>
        <input ref={fileRef} type="file" accept="image/*" multiple className="hidden" onChange={handleUpload} />
      </div>
      <p className="text-xs text-gray-400 -mt-3">JPG, PNG, HEIC, WebP · set the date and week above before choosing files — it applies to the whole batch</p>
      {photos.length === 0 ? (
        <div className="card text-center py-10"><p className="text-gray-400 text-sm">No photos yet.</p></div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          {photos.map(photo => (
            <div key={photo.id} className="group relative rounded-xl overflow-hidden bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700">
              <img src={urlMap[photo.photo_url]} alt="" className="w-full aspect-square object-cover cursor-pointer hover:opacity-90 transition-opacity" onClick={() => setLightbox(photo)} />
              <div className="p-2">
                <p className="text-xs font-medium text-gray-700 dark:text-gray-300">{photo.week != null ? `Week ${photo.week}` : 'Pre-plan'}</p>
                <p className="text-xs text-gray-400 truncate">{fmtDate(photo.recorded_at)}{photo.angleLabel ? ` · ${photo.angleLabel}` : ''}</p>
              </div>
              {photo.source === 'upload' && (
                <button onClick={() => deletePhoto(photo)} className="absolute top-2 right-2 p-1 rounded-full bg-black/60 text-white opacity-0 group-hover:opacity-100 transition-opacity">
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {lightbox && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={() => setLightbox(null)}>
          <div className="relative max-w-4xl max-h-full" onClick={e => e.stopPropagation()}>
            <img src={urlMap[lightbox.photo_url]} alt="" className="max-w-full max-h-[85vh] object-contain rounded-xl" />
            <button onClick={() => setLightbox(null)} className="absolute top-2 right-2 p-1.5 rounded-full bg-black/60 text-white hover:bg-black/80">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// How long a client has spent on each calorie target, newest first — built from
// client_calorie_history, which logs a row every time writeCalorieTarget() actually changes the
// number (see src/lib/calorieTarget.js), regardless of which screen made the change (Overview,
// Meal Plan tab, or a check-in response, which is the main way it usually happens). Each period
// runs from its own changed_at up to the NEXT row's changed_at — or to today, for whichever target
// is currently active.
function CalorieHistoryTab({ clientId }) {
  const [rows, setRows] = useState(null)

  useEffect(() => {
    supabase.from('client_calorie_history')
      .select('calorie_target, changed_at')
      .eq('client_id', clientId)
      .order('changed_at', { ascending: true })
      .then(({ data }) => setRows(data || []))
  }, [clientId])

  if (rows === null) return <LoadingSpinner size="sm" className="py-6" />
  if (rows.length === 0) {
    return <div className="card text-center py-8"><p className="text-gray-400 dark:text-gray-500 text-sm">No calorie changes logged yet — this fills in the first time their target is set or changed.</p></div>
  }

  function fmtDate(d) { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) }
  function fmtDuration(days) {
    if (days < 7) return `${days} day${days === 1 ? '' : 's'}`
    const weeks = Math.round(days / 7)
    return `${weeks} week${weeks === 1 ? '' : 's'}`
  }

  const periods = rows.map((r, i) => {
    const start = new Date(r.changed_at)
    const end = i + 1 < rows.length ? new Date(rows[i + 1].changed_at) : new Date()
    const days = Math.max(1, Math.round((end - start) / 86400000))
    return { calorie_target: r.calorie_target, start, end, days, ongoing: i + 1 === rows.length }
  }).reverse()

  return (
    <div className="card p-0 overflow-hidden">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200 dark:border-gray-800">
            {['Calories', 'From', 'To', 'Duration'].map(h => (
              <th key={h} className="text-left px-4 py-3 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
          {periods.map((p, i) => (
            <tr key={i} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
              <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{p.calorie_target != null ? `${p.calorie_target} kcal` : '—'}</td>
              <td className="px-4 py-3 text-gray-500 dark:text-gray-400">{fmtDate(p.start)}</td>
              <td className="px-4 py-3 text-gray-500 dark:text-gray-400">{p.ongoing ? 'Now' : fmtDate(p.end)}</td>
              <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{fmtDuration(p.days)}{p.ongoing ? ' so far' : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ProgressTab({ clientId, client }) {
  return (
    <div className="space-y-10">
      <div>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Photos</h2>
        <PhotosTab clientId={clientId} startDate={client.start_date} />
      </div>
      <div>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Weight</h2>
        <WeightTab clientId={clientId} client={client} />
      </div>
      <div>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Calories</h2>
        <CalorieHistoryTab clientId={clientId} />
      </div>
      <div>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Measurements</h2>
        <MeasurementsTab clientId={clientId} collectMeasurements={client.collect_measurements} startDate={client.start_date} />
      </div>
    </div>
  )
}

// ─── Meal Plan helpers ────────────────────────────────────────────────────────

const MEAL_SLOTS = [
  { key: 'breakfast1', label: 'Breakfast A', cat: 'breakfast' },
  { key: 'breakfast2', label: 'Breakfast B', cat: 'breakfast' },
  { key: 'lunch1',     label: 'Lunch A',     cat: 'lunch' },
  { key: 'lunch2',     label: 'Lunch B',     cat: 'lunch' },
  { key: 'dinner1',    label: 'Dinner A',    cat: 'dinner' },
  { key: 'dinner2',    label: 'Dinner B',    cat: 'dinner' },
]

// The client's "everyday meals" section only ever uses the *1 slot keys (no A/B options — it's
// one fixed choice per meal type). All 5 slots behave identically — the client can pick any of
// them directly (no coach approval needed), and the coach can pick, edit ingredients for, or
// change any of them too. Same order the main plan shows its 5 meal categories in (Breakfast,
// Lunch, Pre-workout, Dinner, Evening Snack).
const EVERYDAY_SLOT_ORDER = ['breakfast1', 'lunch1', 'preworkout', 'dinner1', 'evening_snack']
const EVERYDAY_LABELS = { breakfast1: 'Breakfast', lunch1: 'Lunch', dinner1: 'Dinner', preworkout: 'Pre-workout', evening_snack: 'Evening snack' }
const EVERYDAY_CAT = { breakfast1: 'breakfast', lunch1: 'lunch', dinner1: 'dinner', preworkout: 'pre_workout', evening_snack: 'evening_snack' }

// ─── Food restriction helpers ──────────────────────────────────────────────────
// getMealConflicts/findSafeMeal/findSafeAlternative now live in src/lib/mealSwaps.js
// so the client's own meal plan and the coach's delivery panel can use the same
// conflict-detection logic instead of only this editor knowing about it.

// The client eats one option per category per day, not both — these are the two
// interchangeable combinations the daily totals are built from.
const OPTION_1_KEYS = ['breakfast1', 'lunch1', 'dinner1']
const OPTION_2_KEYS = ['breakfast2', 'lunch2', 'dinner2']
const SLOT_CATEGORY = { ...Object.fromEntries(MEAL_SLOTS.map(s => [s.key, s.cat])), preworkout: 'pre_workout', evening_snack: 'evening_snack' }
// Every slot key that belongs to a given category — breakfast/lunch/dinner each have an A/B pair,
// pre-workout/evening-snack are single slots. Used to remove/restore a whole category at once and
// to know which currently-assigned meals need auto-resizing when another category is removed.
const CATEGORY_SLOT_KEYS = {
  breakfast: ['breakfast1', 'breakfast2'],
  lunch: ['lunch1', 'lunch2'],
  dinner: ['dinner1', 'dinner2'],
  pre_workout: ['preworkout'],
  evening_snack: ['evening_snack'],
}
// Which option (1 or 2) each rotating slot belongs to — lets Auto mode size each option's
// breakfast/lunch/dinner independently, since the two options can be entirely different meals.
const SLOT_OPTION = { breakfast1: 1, breakfast2: 2, lunch1: 1, lunch2: 2, dinner1: 1, dinner2: 2 }

// The day's actual calories should stay within this band of the client's assigned calorie tier —
// each meal's tier version is already generated to hit its own sub-target within this same band, but
// swapping in a different meal or editing ingredients per-client can push the day total out of it.
const UNDER_TARGET_TOLERANCE = 50
const OVER_TARGET_TOLERANCE = 20

function round1(n) {
  return Math.round(n * 10) / 10
}

// Snap a gram amount to the ingredient library's serving step / minimum amount
function snapToConstraints(amount, libIng) {
  let val = parseFloat(amount)
  if (isNaN(val) || val <= 0) return val
  const step = libIng?.serving_step
  const min = libIng?.min_amount
  if (step && step > 0) {
    val = Math.round(val / step) * step
    val = Math.round(val * 10000) / 10000
  }
  if (min != null && val > 0 && val < min) val = min
  return val
}

// Per-client override shape for a single meal slot: { qty: {id: grams}, removed: [id], added: [row] }.
// Older saved data was a flat { id: grams } map — normalize that into the same shape.
function normalizeOverrides(raw) {
  if (!raw) return { qty: {}, removed: [], added: [] }
  if (raw.qty || raw.removed || raw.added) {
    return { qty: raw.qty || {}, removed: raw.removed || [], added: raw.added || [] }
  }
  return { qty: { ...raw }, removed: [], added: [] }
}

function hasAnyOverride(raw) {
  const { qty, removed, added } = normalizeOverrides(raw)
  return Object.keys(qty).length > 0 || removed.length > 0 || added.length > 0
}

// Apply per-client gram overrides, removals and additions to a meal's ingredient list.
// Quantity overrides rescale that ingredient's macros proportionally.
function applyIngredientOverrides(ingredients, overridesForSlot) {
  const { qty, removed, added } = normalizeOverrides(overridesForSlot)
  const visible = removed.length ? ingredients.filter(ing => ing.is_static || !removed.includes(ing.id)) : ingredients
  const withQty = visible.map(ing => {
    if (ing.is_static) return ing
    const override = qty[ing.id]
    if (override == null) return ing
    const origQty = parseFloat(ing.quantity_g) || 0
    const ratio = origQty > 0 ? override / origQty : 1
    return {
      ...ing,
      quantity_g: override,
      calories:  round1((parseFloat(ing.calories)  || 0) * ratio),
      protein_g: round1((parseFloat(ing.protein_g) || 0) * ratio),
      carbs_g:   round1((parseFloat(ing.carbs_g)   || 0) * ratio),
      fat_g:     round1((parseFloat(ing.fat_g)     || 0) * ratio),
    }
  })
  if (!added.length) return withQty
  return [...withQty, ...added.map(a => ({ ...a, _isAdded: true }))]
}

function sumIngredientMacros(ingredients) {
  return ingredients.reduce(
    (acc, ing) => ({
      cal:  acc.cal  + (parseFloat(ing.calories)  || 0),
      prot: acc.prot + (parseFloat(ing.protein_g) || 0),
      carb: acc.carb + (parseFloat(ing.carbs_g)   || 0),
      fat:  acc.fat  + (parseFloat(ing.fat_g)     || 0),
    }),
    { cal: 0, prot: 0, carb: 0, fat: 0 }
  )
}

// Whether this meal actually has a saved calorie-tier version for the given tier — if not,
// mealMacros() silently falls back to the base portion, so callers use this to warn the coach why a
// meal's calories didn't change when the client's tier did.
function tierVersionExists(mealId, mealMap, tier) {
  if (!mealId || !tier || !mealMap[mealId]) return true
  return (mealMap[mealId].meal_tier_versions || []).some(v => v.calorie_tier === tier)
}

// Get macros for a meal at a given calorie tier, falling back to base ingredients.
// overridesForSlot holds this client's gram tweaks / removed / added ingredients for the slot.
// templateOverridesForSlot (optional) is the plan group's own per-week/tier override, set from the
// 50-week schedule editor — applied FIRST, underneath this client's own override, so a client-week
// tweak always wins but still starts from whatever the schedule looks like for everyone this week.
// Always sums the actual ingredient rows rather than trusting a meal_tier_versions row's own
// cached calories/protein_g/carbs_g/fat_g columns — those can drift out of sync with its
// meal_tier_ingredients, which silently showed a meal as 0 kcal despite real ingredients underneath.
function mealMacros(mealId, mealMap, tier, overridesForSlot, templateOverridesForSlot) {
  if (!mealId || !mealMap[mealId]) return { cal: 0, prot: 0, carb: 0, fat: 0 }
  let base = mealMap[mealId].meal_ingredients || []
  if (tier) {
    const v = (mealMap[mealId].meal_tier_versions || []).find(v => v.calorie_tier === tier)
    if (v) base = v.meal_tier_ingredients || []
  }
  const templated = applyIngredientOverrides(base, templateOverridesForSlot)
  return sumIngredientMacros(applyIngredientOverrides(templated, overridesForSlot))
}

// The actual ingredient list currently shown for this slot (tier version if one exists, with the
// schedule's own per-week template override applied, then this client's overrides on top) — used
// as the base when saving a per-meal standard swap, and as the source for "Apply to weekly schedule".
function getResolvedIngredients(mealId, mealMap, tier, overridesForSlot, templateOverridesForSlot) {
  if (!mealId || !mealMap[mealId]) return []
  const meal = mealMap[mealId]
  const tierVersion = tier ? (meal.meal_tier_versions || []).find(v => v.calorie_tier === tier) : null
  const base = tierVersion ? (tierVersion.meal_tier_ingredients || []) : (meal.meal_ingredients || [])
  const templated = applyIngredientOverrides(base, templateOverridesForSlot)
  return applyIngredientOverrides(templated, overridesForSlot)
}

// Factory for the add/remove/quantity-change handlers shared by rotating slots and static meals —
// `key` is the slot key (rotating) or static field name, scoped within whichever overrides state is passed in.
function makeOverrideHandlers(setOverrides, setDirty) {
  return {
    // Dragging/typing an ingredient's quantity down to 0 removes it outright instead of leaving a
    // "0g / 0 kcal" row sitting in the list — a zeroed ingredient isn't part of the meal any more.
    changeQty(key, ingredientId, value) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        const num = value === null || value === '' ? null : parseFloat(value)
        if (value !== null && value !== '' && isNaN(num)) return prev

        // A manually-added ingredient isn't in the qty override map at all — applyIngredientOverrides
        // always shows an added row's OWN stored quantity_g/macros, never consulting qty[] for it, so
        // writing a change there silently did nothing: the ingredient would visibly stay at whatever
        // amount it was first added at no matter what got typed afterwards. Update the added row
        // itself instead, rescaling its macros the same way the client's own everyday-meals editor
        // already does.
        const addedIdx = current.added.findIndex(a => a.id === ingredientId)
        if (addedIdx !== -1) {
          if (num == null) return prev
          if (num <= 0) return { ...prev, [key]: { ...current, added: current.added.filter((_, i) => i !== addedIdx) } }
          const a = current.added[addedIdx]
          const origQty = parseFloat(a.quantity_g) || 0
          const ratio = origQty > 0 ? num / origQty : 1
          const added = [...current.added]
          added[addedIdx] = {
            ...a,
            quantity_g: num,
            calories:  round1((parseFloat(a.calories)  || 0) * ratio),
            protein_g: round1((parseFloat(a.protein_g) || 0) * ratio),
            carbs_g:   round1((parseFloat(a.carbs_g)   || 0) * ratio),
            fat_g:     round1((parseFloat(a.fat_g)     || 0) * ratio),
          }
          return { ...prev, [key]: { ...current, added } }
        }

        if (num != null && num <= 0) {
          const qty = { ...current.qty }
          delete qty[ingredientId]
          if (current.removed.includes(ingredientId)) return { ...prev, [key]: { ...current, qty } }
          return { ...prev, [key]: { ...current, qty, removed: [...current.removed, ingredientId] } }
        }

        const qty = { ...current.qty }
        if (num == null) delete qty[ingredientId]
        else qty[ingredientId] = num
        return { ...prev, [key]: { ...current, qty } }
      })
      setDirty(true)
    },
    remove(key, ingredientId) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        if (current.removed.includes(ingredientId)) return prev
        const qty = { ...current.qty }
        delete qty[ingredientId]
        return { ...prev, [key]: { ...current, qty, removed: [...current.removed, ingredientId] } }
      })
      setDirty(true)
    },
    restore(key, ingredientId) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        return { ...prev, [key]: { ...current, removed: current.removed.filter(id => id !== ingredientId) } }
      })
      setDirty(true)
    },
    add(key, newIngredient) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        return { ...prev, [key]: { ...current, added: [...current.added, newIngredient] } }
      })
      setDirty(true)
    },
    removeAdded(key, addedId) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        return { ...prev, [key]: { ...current, added: current.added.filter(a => a.id !== addedId) } }
      })
      setDirty(true)
    },
    revertAll(key) {
      setOverrides(prev => {
        if (!prev[key]) return prev
        const { [key]: _omit, ...rest } = prev
        return rest
      })
      setDirty(true)
    },
    // Swaps an ingredient out for its registered alternative (e.g. Bagel -> Bagel Thin, set in the
    // Ingredients Library), at the same gram quantity it currently has — removes the original (or
    // drops it from `added` if it was itself an ingredient added just for this client) and adds the
    // alternative in its place, scaled from the library's own per-serving macros the same way
    // manually adding an ingredient already does.
    swap(key, ing, altLibIng) {
      setOverrides(prev => {
        const current = normalizeOverrides(prev[key])
        const quantity_g = parseFloat(ing.quantity_g) || parseFloat(altLibIng.serving_size) || 100
        const servingSize = parseFloat(altLibIng.serving_size) || 100
        const ratio = servingSize > 0 ? quantity_g / servingSize : 1
        const newIng = {
          id: `added-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: altLibIng.name,
          quantity_g,
          unit: altLibIng.serving_unit || 'g',
          calories:  round1((altLibIng.calories_per_serving || 0) * ratio),
          protein_g: round1((altLibIng.protein_per_serving  || 0) * ratio),
          carbs_g:   round1((altLibIng.carbs_per_serving    || 0) * ratio),
          fat_g:     round1((altLibIng.fat_per_serving      || 0) * ratio),
          ingredient_id: altLibIng.id,
        }
        if (ing._isAdded) {
          return { ...prev, [key]: { ...current, added: [...current.added.filter(a => a.id !== ing.id), newIng] } }
        }
        const qty = { ...current.qty }
        delete qty[ing.id]
        return { ...prev, [key]: { ...current, qty, added: [...current.added, newIng],
          removed: current.removed.includes(ing.id) ? current.removed : [...current.removed, ing.id] } }
      })
      setDirty(true)
    },
  }
}

function addMacros(a, b) {
  return { cal: a.cal + b.cal, prot: a.prot + b.prot, carb: a.carb + b.carb, fat: a.fat + b.fat }
}

function sumMealSlots(keys, editedSlots, mealMap, tier, ingredientOverrides, templateOverrides = {}) {
  return keys.reduce(
    (acc, key) => addMacros(acc, mealMacros(editedSlots[key], mealMap, tier, ingredientOverrides[key], templateOverrides[key])),
    { cal: 0, prot: 0, carb: 0, fat: 0 }
  )
}

// Ingredient list for a calorie-tier version or base meal. Gram quantities are editable per-client,
// and ingredients can be removed or added just for this client — none of it touches the shared
// master meal/tier-version data. Quantity overrides rescale that ingredient's macros proportionally;
// added ingredients are pulled from the coach's ingredient library so their macros are accurate.
function TierIngredientList({ mealId, mealMap, tier, overrides, templateOverridesForSlot, library, libraryById, ingredientSwapsMap, dietaryRequirements, onQtyChange, onRemove, onRestore, onAdd, onRemoveAdded, onSwap, onRevertAll, onToggleStatic, onStaticQtyChange, onApplyToSchedule, canApplyToSchedule, applyingToSchedule }) {
  const [addingOpen, setAddingOpen] = useState(false)
  const [addSearch, setAddSearch] = useState('')
  const [addSelected, setAddSelected] = useState(null)
  const [addQty, setAddQty] = useState('')
  const [staticDrafts, setStaticDrafts] = useState({})
  const [qtyDrafts, setQtyDrafts] = useState({})
  const [showAllIngredients, setShowAllIngredients] = useState(false)

  const meal = mealMap[mealId]
  if (!meal) return null

  let baseIngredients = []

  if (tier) {
    const v = (meal.meal_tier_versions || []).find(v => v.calorie_tier === tier)
    baseIngredients = v ? (v.meal_tier_ingredients || []) : (meal.meal_ingredients || [])
  } else {
    baseIngredients = meal.meal_ingredients || []
  }

  const { qty: overrideQty, removed, added: clientAdded } = normalizeOverrides(overrides)
  // The schedule's own per-week/tier override applies first (whatever every other client on this
  // tier this week already sees), then this client's own edits on top — same layering as the
  // macros shown on the card above.
  const templated = applyIngredientOverrides(baseIngredients, templateOverridesForSlot)
  const ingredients = applyIngredientOverrides(templated, overrides)

  // The Meal Library's own standard recipe amount for each ingredient — always the plain (non-tier)
  // recipe, regardless of which calorie tier is being viewed here — shown as a quiet grey reference
  // next to the box so an edit (or a dramatic auto-scale, e.g. flour dropping while milk doubles for
  // the same recipe) is visible at a glance instead of only showing up once the finished meal no
  // longer works. Matched by library ingredient (or by name for a freeform one with no
  // ingredient_id), since a calorie tier's own ingredient rows are separate records whose ids never
  // match the standard recipe's rows directly.
  const baseRecipeQty = {}
  for (const bi of (meal.meal_ingredients || [])) {
    baseRecipeQty[bi.ingredient_id || (bi.name || '').toLowerCase()] = bi.quantity_g
  }

  function handleBlur(ing) {
    const libIng = ing.ingredient_id ? libraryById[ing.ingredient_id] : null
    if (!libIng) return
    const snapped = snapToConstraints(ing.quantity_g, libIng)
    if (!isNaN(snapped) && snapped !== parseFloat(ing.quantity_g)) onQtyChange(ing.id, snapped)
  }

  function resetAddForm() {
    setAddingOpen(false); setAddSearch(''); setAddSelected(null); setAddQty('')
  }

  function confirmAdd() {
    if (!addSelected) return
    const qty = parseFloat(addQty)
    if (isNaN(qty) || qty <= 0) return
    onAdd({
      id: `added-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: addSelected.name,
      quantity_g: qty,
      unit: addSelected.serving_unit || 'g',
      ...macrosForQty(addSelected, qty),
      ingredient_id: addSelected.id,
    })
    resetAddForm()
  }

  const clientDiets = dietaryRequirements || []
  const searchMatches = addSearch
    ? library.filter(l => l.name.toLowerCase().includes(addSearch.toLowerCase()))
    : []
  const filteredLibrary = (clientDiets.length === 0 || showAllIngredients
    ? searchMatches
    : searchMatches.filter(l => ingredientQualifiesForDiets(l, clientDiets))
  ).slice(0, 8)

  const overridden = hasAnyOverride(overrides)

  return (
    <div className="space-y-1 pt-1">
      {overridden && (
        <div className="flex items-center justify-end gap-3 mb-1.5">
          {onApplyToSchedule && (
            <button
              type="button"
              onClick={onApplyToSchedule}
              disabled={!canApplyToSchedule || applyingToSchedule}
              className="text-xs font-semibold text-brand-600 dark:text-brand-400 hover:text-brand-800 dark:hover:text-brand-300 underline disabled:opacity-50 disabled:no-underline flex-shrink-0"
              title={canApplyToSchedule
                ? "Make these ingredients this week's standard for this meal, at this calorie tier — every other client on it this week picks it up too"
                : "This calorie tier hasn't been set up yet in the 50-week schedule editor — open it and select this tier first"}
            >
              {applyingToSchedule ? 'Applying…' : 'Apply to weekly schedule…'}
            </button>
          )}
          <button
            type="button"
            onClick={onRevertAll}
            className="text-xs text-gray-400 hover:text-red-500 inline-flex items-center gap-1 flex-shrink-0"
            title="Undo all changes for this client's version of this meal"
          >
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a4 4 0 010 8H8m-5-8l4-4m-4 4l4 4" />
            </svg>
            Revert to original
          </button>
        </div>
      )}

      {/* Meal total and the target/actual comparison are already shown just above, in the card's
          always-visible section — not repeated here to avoid showing the same numbers twice. */}

      {ingredients.length > 0 && (
        <>
          <div className="hidden sm:flex items-center gap-2 text-xs text-gray-400 uppercase tracking-wide font-medium pb-1">
            <span className="flex-1">Ingredient</span>
            <span className="w-24 text-right">Qty</span>
            <span className="w-16 text-right">kcal</span>
            <span className={`w-10 text-right ${MACRO_META.carb.text}`}>C</span>
            <span className={`w-10 text-right ${MACRO_META.prot.text}`}>P</span>
            <span className={`w-10 text-right ${MACRO_META.fat.text}`}>F</span>
            <span className="w-4" />
          </div>
          {ingredients.map((ing, i) => {
            const libIng = ing.ingredient_id ? libraryById[ing.ingredient_id] : null
            const overridden = !ing._isAdded && overrideQty[ing.id] != null
            const isStatic = ing.is_static && !ing._isAdded
            const unit = (ing.unit && ing.unit !== 'g') ? ing.unit : (libraryUnit(ing, libraryById) || 'g')
            const recipeQty = !ing._isAdded ? baseRecipeQty[ing.ingredient_id || (ing.name || '').toLowerCase()] : null
            return (
              <div key={ing.id || i} className="flex flex-wrap items-center gap-x-1.5 sm:gap-x-2 gap-y-1.5 text-xs">
                {onToggleStatic && !ing._isAdded && (
                  <button
                    type="button"
                    onClick={() => onToggleStatic(ing)}
                    title={isStatic ? 'Static — click to unlock for all clients' : 'Click to lock this ingredient for all clients'}
                    className={`flex-shrink-0 transition-colors ${isStatic ? 'text-amber-400 hover:text-amber-600' : 'text-gray-200 dark:text-gray-700 hover:text-gray-400'}`}
                  >
                    {isStatic ? (
                      <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                        <path fillRule="evenodd" d="M12 1.5a5.25 5.25 0 00-5.25 5.25v3a3 3 0 00-3 3v6.75a3 3 0 003 3h10.5a3 3 0 003-3v-6.75a3 3 0 00-3-3v-3A5.25 5.25 0 0012 1.5zm3.75 8.25v-3a3.75 3.75 0 10-7.5 0v3h7.5z" clipRule="evenodd" />
                      </svg>
                    ) : (
                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 11V7a4 4 0 018 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z" />
                      </svg>
                    )}
                  </button>
                )}
                {(!onToggleStatic || ing._isAdded) && isStatic && (
                  <span className="flex-shrink-0 text-amber-400" title="Static ingredient — cannot be edited for this meal">
                    <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                      <path fillRule="evenodd" d="M12 1.5a5.25 5.25 0 00-5.25 5.25v3a3 3 0 00-3 3v6.75a3 3 0 003 3h10.5a3 3 0 003-3v-6.75a3 3 0 00-3-3v-3A5.25 5.25 0 0012 1.5zm3.75 8.25v-3a3.75 3.75 0 10-7.5 0v3h7.5z" clipRule="evenodd" />
                    </svg>
                  </span>
                )}
                <span className={`basis-full sm:basis-0 sm:flex-1 min-w-0 break-words ${ing._isAdded ? 'text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-400'}`}>{ing.name}</span>
                <div className="flex flex-col items-end w-20 sm:w-24 flex-shrink-0">
                  <div className="flex items-center gap-1">
                    <input
                      type="number" onFocus={e => e.target.select()}
                      min={libIng?.min_amount ?? 0}
                      step={libIng?.serving_step ?? 1}
                      className={`w-12 sm:w-16 text-right text-xs py-0.5 px-1 rounded border tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-400 ${
                        isStatic
                          ? 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/10 text-amber-700 dark:text-amber-400'
                          : overridden
                          ? 'border-orange-300 text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-900/10'
                          : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-600 dark:text-gray-400'
                      }`}
                      value={isStatic ? (staticDrafts[ing.id] ?? ing.quantity_g) : (qtyDrafts[ing.id] ?? ing.quantity_g)}
                      onChange={e => {
                        if (isStatic) { setStaticDrafts(d => ({ ...d, [ing.id]: e.target.value })); return }
                        const raw = e.target.value
                        setQtyDrafts(d => ({ ...d, [ing.id]: raw }))
                        // "", "0" and "0." are all still-ambiguous prefixes of a positive decimal being
                        // typed (e.g. "0.5") — committing those immediately would delete the ingredient
                        // (qty <= 0 removes it) before the rest of the number can be typed. Only commit
                        // while typing once it's unambiguously positive; 0/empty only commits on blur.
                        const parsed = parseFloat(raw)
                        if (!isNaN(parsed) && parsed > 0) onQtyChange(ing.id, parsed)
                      }}
                      onBlur={() => {
                        if (isStatic) {
                          const draft = staticDrafts[ing.id]
                          if (draft != null && draft !== String(ing.quantity_g)) onStaticQtyChange?.(ing, parseFloat(draft) || 0)
                          setStaticDrafts(d => { const n = { ...d }; delete n[ing.id]; return n })
                        } else {
                          const draft = qtyDrafts[ing.id]
                          if (draft != null) {
                            const parsed = parseFloat(draft)
                            onQtyChange(ing.id, isNaN(parsed) ? 0 : parsed)
                            setQtyDrafts(d => { const n = { ...d }; delete n[ing.id]; return n })
                          }
                          handleBlur(ing)
                        }
                      }}
                    />
                    <span className="text-gray-400 dark:text-gray-500 flex-shrink-0">{unit}</span>
                  </div>
                  {recipeQty != null && (
                    <span className="text-[10px] text-gray-400 dark:text-gray-600 mt-0.5" title="Meal Library's standard recipe amount">
                      recipe: {round1(recipeQty)}{unit}
                    </span>
                  )}
                </div>
                <span className="tabular-nums w-12 sm:w-16 text-right text-gray-500 dark:text-gray-400">{Math.round(parseFloat(ing.calories) || 0)}<span className="hidden sm:inline"> kcal</span></span>
                <span className={`tabular-nums w-8 sm:w-10 text-right ${MACRO_META.carb.text}`}>{Math.round(parseFloat(ing.carbs_g) || 0)}g</span>
                <span className={`tabular-nums w-8 sm:w-10 text-right ${MACRO_META.prot.text}`}>{Math.round(parseFloat(ing.protein_g) || 0)}g</span>
                <span className={`tabular-nums w-8 sm:w-10 text-right ${MACRO_META.fat.text}`}>{Math.round(parseFloat(ing.fat_g) || 0)}g</span>
                {isStatic ? (
                  <span className="w-4 flex-shrink-0" />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      // ing._isAdded also covers an ingredient the SCHEDULE (template layer) added,
                      // not just one this client's own override added — those look identical once
                      // resolved. Only treat it as "my own added row" when it's actually in this
                      // client's own added list; anything else removes the normal way, which
                      // correctly drops it by id regardless of which layer it came from.
                      const isOwnAdded = ing._isAdded && clientAdded.some(a => a.id === ing.id)
                      isOwnAdded ? onRemoveAdded(ing.id) : onRemove(ing.id)
                    }}
                    className="w-4 text-center text-gray-300 hover:text-red-400 flex-shrink-0"
                    title={ing._isAdded ? 'Remove this ingredient' : 'Remove for this client'}
                  >
                    ×
                  </button>
                )}
                {onSwap && !isStatic && ingredientSwapsMap && ing.ingredient_id && (ingredientSwapsMap[ing.ingredient_id] || [])[0] && (() => {
                  const alt = ingredientSwapsMap[ing.ingredient_id][0]
                  const altLibIng = libraryById[alt.id]
                  if (!altLibIng) return null
                  return (
                    <button
                      type="button"
                      onClick={() => onSwap(ing, altLibIng)}
                      className="basis-full text-left text-[11px] font-medium text-brand-500 hover:text-brand-700 dark:hover:text-brand-400"
                    >
                      Swap to {alt.name}
                    </button>
                  )
                })()}
              </div>
            )
          })}
        </>
      )}

      {ingredients.length === 0 && <p className="text-xs text-gray-400 italic">No ingredients recorded</p>}

      {removed.length > 0 && (
        <div className="pt-1.5 space-y-1">
          {removed.map(id => {
            const orig = baseIngredients.find(i => i.id === id)
            if (!orig) return null
            return (
              <div key={id} className="flex items-center gap-2 text-xs text-gray-400">
                <span className="flex-1 truncate line-through">{orig.name}</span>
                <button type="button" onClick={() => onRestore(id)} className="text-brand-500 hover:text-brand-700 font-medium flex-shrink-0">Restore</button>
              </div>
            )
          })}
        </div>
      )}

      {!addingOpen ? (
        <button type="button" onClick={() => setAddingOpen(true)} className="mt-1 text-xs text-brand-500 hover:text-brand-700 font-medium inline-flex items-center gap-1">
          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
          Add ingredient
        </button>
      ) : (
        <div className="mt-1 p-2 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 space-y-2">
          <div className="relative">
            <input
              autoFocus
              className="input py-1 text-xs"
              placeholder="Search your ingredient library…"
              value={addSearch}
              onChange={e => { setAddSearch(e.target.value); setAddSelected(null) }}
              onFocus={scrollSearchIntoView}
            />
            {addSearch && !addSelected && (
              <div className="absolute z-20 left-0 top-full mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg w-full max-h-40 overflow-y-auto">
                {filteredLibrary.map(l => (
                  <button key={l.id} type="button" onClick={() => { setAddSelected(l); setAddSearch(l.name) }} className="w-full text-left px-2 py-1.5 text-xs hover:bg-pink-50 dark:hover:bg-pink-900/20 flex items-center justify-between gap-2">
                    <span className="truncate">{l.name}</span>
                    <span className="text-gray-400 flex-shrink-0">{l.calories_per_serving} kcal/{l.serving_size}{l.serving_unit}</span>
                  </button>
                ))}
                {filteredLibrary.length === 0 && (
                  <p className="px-2 py-1.5 text-xs text-gray-400 italic">
                    {clientDiets.length > 0 && !showAllIngredients && searchMatches.length > 0
                      ? "No matches follow this client's dietary requirements"
                      : 'No matches in your ingredient library'}
                  </p>
                )}
              </div>
            )}
          </div>
          {clientDiets.length > 0 && (
            <label className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 cursor-pointer">
              <input type="checkbox" checked={showAllIngredients} onChange={e => setShowAllIngredients(e.target.checked)} className="w-3.5 h-3.5 rounded accent-brand-500" />
              Show ingredients that don't follow this client's dietary requirements
            </label>
          )}
          {addSelected ? (
            <div className="flex items-center gap-2">
              <input
                type="number" onFocus={e => e.target.select()}
                className="input py-1 text-xs w-20"
                placeholder="grams"
                min={addSelected.min_amount ?? 0}
                step={addSelected.serving_step ?? 1}
                value={addQty}
                onChange={e => setAddQty(e.target.value)}
              />
              <span className="text-xs text-gray-400">{addSelected.serving_unit}</span>
              <button type="button" onClick={confirmAdd} disabled={!addQty} className="btn-primary py-1 px-2 text-xs">Add</button>
              <button type="button" onClick={resetAddForm} className="text-xs text-gray-400 hover:text-gray-700">Cancel</button>
            </div>
          ) : (
            <button type="button" onClick={resetAddForm} className="text-xs text-gray-400 hover:text-gray-700">Cancel</button>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Meal Plan Tab ────────────────────────────────────────────────────────────

const MEAL_HISTORY_CATEGORY_ORDER = ['breakfast', 'lunch', 'dinner', 'pre_workout', 'evening_snack', 'snack']
const MEAL_HISTORY_CATEGORY_LABELS = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', pre_workout: 'Pre-Workout', evening_snack: 'Evening Snack', snack: 'Snack' }

// How many times this client has actually had each meal in their diet, counting only plans that
// were actually delivered (weekly_deliveries.delivered_slots — a frozen snapshot taken at the
// moment a plan went out) — never a draft edit made before it was sent. Meals never delivered show
// as "Not yet had" rather than being left out, so a coach can see gaps in variety at a glance.
function MealHistoryPanel({ clientId, dietaryRequirements, mealsByCategory }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [counts, setCounts] = useState(null)

  useEffect(() => {
    if (!open || counts !== null) return
    setLoading(true)
    supabase.from('weekly_deliveries').select('delivered_slots').eq('client_id', clientId).not('delivered_slots', 'is', null)
      .then(({ data }) => {
        const c = {}
        for (const row of (data || [])) {
          for (const mealId of Object.values(row.delivered_slots || {})) {
            if (mealId) c[mealId] = (c[mealId] || 0) + 1
          }
        }
        setCounts(c)
        setLoading(false)
      })
  }, [open, clientId, counts])

  const categoriesPresent = MEAL_HISTORY_CATEGORY_ORDER.filter(cat =>
    (mealsByCategory[cat] || []).some(m => mealQualifiesForDiets(m, dietaryRequirements))
  )

  return (
    <div className="card p-0 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
      >
        <span className="font-semibold text-gray-900 dark:text-white text-sm">Meal history</span>
        <svg className={`w-4 h-4 text-gray-400 transition-transform flex-shrink-0 ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open && (
        <div className="p-4 border-t border-gray-100 dark:border-gray-800 space-y-4">
          {loading || counts === null ? (
            <LoadingSpinner size="sm" />
          ) : (
            <>
              <p className="text-xs text-gray-400 dark:text-gray-500">
                Counts only plans actually sent to this client — an edit made before it went out doesn't count as an instance.
              </p>
              {categoriesPresent.length === 0 && (
                <p className="text-sm text-gray-500 dark:text-gray-400">No meals in this client's diet yet.</p>
              )}
              {categoriesPresent.map(cat => (
                <div key={cat}>
                  <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1.5">{MEAL_HISTORY_CATEGORY_LABELS[cat] || cat}</p>
                  <div className="space-y-1">
                    {(mealsByCategory[cat] || [])
                      .filter(m => mealQualifiesForDiets(m, dietaryRequirements))
                      .sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0) || a.name.localeCompare(b.name))
                      .map(m => (
                        <div key={m.id} className="flex items-center justify-between gap-3 py-1">
                          <span className="text-sm text-gray-700 dark:text-gray-300 truncate">{m.name}</span>
                          {counts[m.id] ? (
                            <span className="text-xs font-medium text-brand-600 dark:text-brand-400 flex-shrink-0">{counts[m.id]}×</span>
                          ) : (
                            <span className="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0">Not yet had</span>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function MealPlanTab({ client, coachId, mealSplit, goalMacroSplits, proteinPerKg, onCalorieTargetChanged, onDirtyChange }) {
  const [clientWeightKg, setClientWeightKg] = useState(null)
  const [planGroups, setPlanGroups] = useState([])
  const [assignment, setAssignment] = useState(null)
  const [planGroup, setPlanGroup] = useState(null)
  const [editedSlots, setEditedSlots] = useState({})
  const [templateSlots, setTemplateSlots] = useState({})
  const [slotsDirty, setSlotsDirty] = useState(false)
  const [savingSlots, setSavingSlots] = useState(false)
  const [slotsError, setSlotsError] = useState('')
  const [repeating, setRepeating] = useState(false)
  const [notifying, setNotifying] = useState(null) // 'plan' | 'everyday' | null
  const [notifyResult, setNotifyResult] = useState({})
  const [mealsByCategory, setMealsByCategory] = useState({})
  const [mealMap, setMealMap] = useState({})
  const [library, setLibrary] = useState([])
  const [ingredientSwapsMap, setIngredientSwapsMap] = useState({})
  const [ingredientOverrides, setIngredientOverrides] = useState({})
  // The plan group's own per-week/tier override for the currently-loaded week (set from the
  // 50-week schedule editor) — read-only here, applied underneath ingredientOverrides above.
  const [templateOverrides, setTemplateOverrides] = useState({})
  // id of the weekly_templates row backing the currently-loaded week+tier — "Apply to weekly
  // schedule" writes its result to this row's template_meal_slots.
  const [activeTemplateId, setActiveTemplateId] = useState(null)
  const [applyingToSchedule, setApplyingToSchedule] = useState(null) // slotKey currently being applied, or null
  // Shared with the check-in delivery screen (client_plan_assignments.removed_meal_slots) — removing
  // a meal here or there is the same permanent, client-wide state either way, not a per-week toggle.
  const [removedSlots, setRemovedSlots] = useState([])
  const removedCategories = Object.keys(CATEGORY_SLOT_KEYS).filter(cat => CATEGORY_SLOT_KEYS[cat].every(k => removedSlots.includes(k)))
  const [weekNeedsReview, setWeekNeedsReview] = useState(false)
  const [expandedSlots, setExpandedSlots] = useState(new Set())
  const [comparingSlots, setComparingSlots] = useState(new Set())
  const [openSwapRule, setOpenSwapRule] = useState(null) // { slotKey, dislike, removeId, quantity_g }
  const [swapRuleSaved, setSwapRuleSaved] = useState('')
  const [staticEdits, setStaticEdits] = useState({ preworkout_meal_id: null, evening_snack_meal_id: null })
  const [staticFlags, setStaticFlags] = useState({ preworkout_static: false, evening_snack_static: false })
  const [staticDirty, setStaticDirty] = useState(false)
  const [savingStatic, setSavingStatic] = useState(false)
  const [staticError, setStaticError] = useState('')
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState({ plan_group_id: '', calorie_target: CALORIE_TIERS.includes(client.current_calories) ? client.current_calories : '', starting_week: '' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [showOverride, setShowOverride] = useState(false)
  const [overrideWeek, setOverrideWeek] = useState('')
  const [pastAssignments, setPastAssignments] = useState([])
  const [mealSwapAcks, setMealSwapAcks] = useState([])
  const [everydayReviews, setEverydayReviews] = useState([])
  const [editingCalorie, setEditingCalorie] = useState(false)
  const [calorieDraft, setCalorieDraft] = useState('')
  const [savingCalorie, setSavingCalorie] = useState(false)
  const [everydayRows, setEverydayRows] = useState({})
  const [everydayOverrides, setEverydayOverrides] = useState({})
  const [everydayDirty, setEverydayDirty] = useState(false)
  const [savingEveryday, setSavingEveryday] = useState(false)
  const [expandedEveryday, setExpandedEveryday] = useState(new Set())
  const [changingEveryday, setChangingEveryday] = useState(new Set())

  // Unsaved edits here live only in this tab's own state (editedSlots/staticFlags/everydayOverrides)
  // until the coach hits one of the explicit Save buttons below. Switching tabs unmounts this
  // component and would silently discard them, so the parent needs to know whenever any of them
  // go dirty in order to warn before letting that switch happen.
  useEffect(() => {
    onDirtyChange?.(slotsDirty || staticDirty || everydayDirty)
  }, [slotsDirty, staticDirty, everydayDirty])

  useEffect(() => {
    return () => onDirtyChange?.(false)
  }, [])

  async function loadEverydayMeals() {
    const { data } = await supabase.from('client_everyday_meals').select('*').eq('client_id', client.id)
    const byType = {}
    ;(data || []).forEach(r => { byType[r.slot_type] = r })
    setEverydayRows(byType)
    const ov = {}
    Object.entries(byType).forEach(([k, r]) => {
      if (r.ingredient_overrides && Object.keys(r.ingredient_overrides).length) ov[k] = r.ingredient_overrides
    })
    setEverydayOverrides(ov)
    setEverydayDirty(false)
  }

  const everydayHandlers = makeOverrideHandlers(setEverydayOverrides, setEverydayDirty)

  function toggleExpandedEveryday(key) {
    setExpandedEveryday(prev => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })
  }

  function toggleChangingEveryday(key) {
    setChangingEveryday(prev => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })
  }

  async function saveEverydayOverrides() {
    setSavingEveryday(true)
    for (const slotKey of Object.keys(everydayRows)) {
      const row = everydayRows[slotKey]
      await supabase.from('client_everyday_meals').update({ ingredient_overrides: everydayOverrides[slotKey] || {}, updated_at: new Date().toISOString() }).eq('id', row.id)
    }
    setSavingEveryday(false)
    await loadEverydayMeals()
  }

  // Lets the coach set (or change) a client's everyday breakfast/lunch/dinner directly, regardless
  // of what the client themselves currently has picked — same table the client's own picker
  // writes to, so this simply overrides it. Ingredient overrides are cleared since they were keyed
  // to the old meal's ingredients and wouldn't make sense against a different meal.
  async function changeEverydayMeal(slotKey, mealId) {
    await supabase.from('client_everyday_meals').upsert(
      { client_id: client.id, slot_type: slotKey, meal_id: mealId || null, requested_meal_id: null, needs_coach_review: false, ingredient_overrides: {}, updated_at: new Date().toISOString() },
      { onConflict: 'client_id,slot_type' }
    )
    await loadEverydayMeals()
  }

  async function loadMealSwapAcks() {
    const [{ data: acks }, { data: everydayRows }] = await Promise.all([
      supabase
        .from('client_meal_swap_acks')
        .select('id, meal_id, dislike_name, resolution, meals(name)')
        .eq('client_id', client.id)
        .eq('acknowledged', false)
        .order('created_at', { ascending: false }),
      supabase
        .from('client_everyday_meals')
        .select('id, slot_type, meal:meal_id(name)')
        .eq('client_id', client.id)
        .eq('needs_coach_review', true),
    ])
    setMealSwapAcks(acks || [])
    setEverydayReviews(everydayRows || [])
  }

  async function acknowledgeMealSwap(id) {
    await supabase.from('client_meal_swap_acks').update({ acknowledged: true }).eq('id', id)
    setMealSwapAcks(prev => prev.filter(r => r.id !== id))
  }

  async function acknowledgeEverydayReview(id) {
    await supabase.from('client_everyday_meals').update({ needs_coach_review: false }).eq('id', id)
    setEverydayReviews(prev => prev.filter(r => r.id !== id))
  }

  async function loadWeekSlots(asgn, weekNum, planGroupId, cycle = 1) {
    // If a coach has forked this client's exact calorie target into its own version of the plan
    // (see PlanGroupEditor), it takes priority over the standard template for this week.
    const tier = CALORIE_TIERS.includes(asgn.calorie_target) ? asgn.calorie_target : null
    const [{ data: tierTmpl }, { data: stdTmpl }, { data: cwm }] = await Promise.all([
      tier
        ? supabase.from('weekly_templates').select('id, template_meal_slots(slot_type, meal_id, ingredient_overrides)').eq('plan_group_id', planGroupId).eq('week_number', weekNum).eq('calorie_tier', tier).maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from('weekly_templates').select('id, template_meal_slots(slot_type, meal_id, ingredient_overrides)').eq('plan_group_id', planGroupId).eq('week_number', weekNum).is('calorie_tier', null).maybeSingle(),
      supabase.from('client_week_meals').select('slots, ingredient_overrides, needs_coach_review, cycle').eq('assignment_id', asgn.id).eq('week_number', weekNum).maybeSingle(),
    ])
    // A row from a previous lap of the schedule is stale the moment its week_number comes back
    // around (see plan-week-cycle-migration.sql) — ignoring it here is what stops it from
    // silently overriding the current, possibly since-edited shared template.
    const cwmFresh = cwm && (cwm.cycle ?? 1) === cycle ? cwm : null
    const tmpl = tierTmpl || stdTmpl
    const tSlots = {}
    const tOverrides = {}
    for (const s of (tmpl?.template_meal_slots || [])) {
      tSlots[s.slot_type] = s.meal_id
      if (s.ingredient_overrides) tOverrides[s.slot_type] = s.ingredient_overrides
    }
    setTemplateOverrides(tOverrides)
    // "Apply to weekly schedule" must never write into a scope broader than the client's own tier
    // (or the Standard template, for a no-tier client) — so unlike tSlots/tOverrides above, this
    // does NOT fall back to the Standard template when this tier hasn't been forked yet in
    // PlanGroupEditor. If that tier has no template row of its own, the action is simply
    // unavailable until a coach opens that tier's tab there at least once.
    setActiveTemplateId((tier ? tierTmpl : stdTmpl)?.id ?? null)
    // Static meals override the template default so the pinned meal auto-fills each week
    if (asgn.preworkout_static && asgn.preworkout_meal_id) tSlots.preworkout = asgn.preworkout_meal_id
    if (asgn.evening_snack_static && asgn.evening_snack_meal_id) tSlots.evening_snack = asgn.evening_snack_meal_id
    setTemplateSlots(tSlots)
    setEditedSlots({ ...tSlots, ...(cwmFresh?.slots || {}) })
    setIngredientOverrides(cwmFresh?.ingredient_overrides || {})
    setRemovedSlots(asgn.removed_meal_slots || [])
    setWeekNeedsReview(!!cwmFresh?.needs_coach_review)
    setSlotsDirty(false)
  }

  // A client's starting calorie target should always be at maintenance, not a cut/bulk target,
  // so this deliberately ignores goal_type — used both before any plan is assigned and to
  // self-heal an assignment that somehow ended up with no calorie target at all.
  async function estimateStartingCalorieTarget() {
    const [{ data: weightRows }, { data: checkinRows }] = await Promise.all([
      supabase.from('weight_entries').select('weight_kg, recorded_at').eq('client_id', client.id).order('recorded_at', { ascending: false }).limit(1),
      supabase.from('client_checkins').select('weight_kg, submitted_at, updated_at').eq('client_id', client.id).not('weight_kg', 'is', null).order('week_number', { ascending: false }).limit(1),
    ])
    const latestWeight = weightRows?.[0]?.weight_kg ?? checkinRows?.[0]?.weight_kg ?? null
    const maintenance = latestWeight ? estimateMaintenanceCalories(client, latestWeight) : null
    if (!maintenance) return null
    return CALORIE_TIERS.reduce((best, t) => Math.abs(t - maintenance) < Math.abs(best - maintenance) ? t : best, CALORIE_TIERS[0])
  }

  async function load() {
    const [{ data: groups }, { data: asgnData }, { data: past }, { data: mealsData }, { data: libData }, { data: weightRows }, { data: checkinRows }, { data: swapRows }] = await Promise.all([
      supabase.from('plan_groups').select('*').eq('coach_id', coachId).order('created_at', { ascending: false }),
      supabase.from('client_plan_assignments').select('*').eq('client_id', client.id).eq('active', true).order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('client_plan_assignments').select('*').eq('client_id', client.id).eq('active', false).order('created_at', { ascending: false }),
      supabase.from('meals').select(`
        id, name, category, photo_url, photo_position, diet_tags, standard_eligible,
        meal_ingredients(id, name, quantity_g, calories, protein_g, carbs_g, fat_g, ingredient_id, is_static, scaling_type, alternative_ingredient_ids),
        meal_tier_versions(id, calorie_tier, calories, protein_g, carbs_g, fat_g,
          meal_tier_ingredients(id, name, quantity_g, unit, calories, protein_g, carbs_g, fat_g, scaling_type, ingredient_id, is_static))
      `).eq('coach_id', coachId).order('name'),
      supabase.from('ingredients').select('*').eq('coach_id', coachId),
      supabase.from('weight_entries').select('weight_kg, recorded_at').eq('client_id', client.id).order('recorded_at', { ascending: false }).limit(1),
      supabase.from('client_checkins').select('weight_kg').eq('client_id', client.id).not('weight_kg', 'is', null).order('week_number', { ascending: false }).limit(1),
      supabase.from('ingredient_swaps').select('ingredient_id, alternative_ingredient_id').eq('coach_id', coachId),
    ])

    let asgn = asgnData
    const allGroups = groups || []
    setPlanGroups(allGroups)
    setPastAssignments(past || [])
    setLibrary(libData || [])
    setClientWeightKg(weightRows?.[0]?.weight_kg ?? checkinRows?.[0]?.weight_kg ?? null)

    // Ingredients the coach has registered as directly interchangeable (e.g. Bagel <-> Bagel
    // Thin) — symmetric, so each row covers both directions already (see IngredientsLibrary.jsx).
    const swapsMap = {}
    const libById = Object.fromEntries((libData || []).map(l => [l.id, l]))
    for (const row of (swapRows || [])) {
      ;(swapsMap[row.ingredient_id] ||= []).push({ id: row.alternative_ingredient_id, name: libById[row.alternative_ingredient_id]?.name || '' })
    }
    setIngredientSwapsMap(swapsMap)

    const map = {}, byCat = {}
    for (const m of (mealsData || [])) {
      if (m.photo_url) m.photo_url = supabase.storage.from('meal-photos').getPublicUrl(m.photo_url).data.publicUrl
      map[m.id] = m
      ;(byCat[m.category] = byCat[m.category] || []).push(m)
    }
    setMealMap(map)
    setMealsByCategory(byCat)

    if (asgn) {
      // A plan can end up assigned with no calorie target (e.g. assigned without typing a
      // number) and would otherwise sit at "No calorie target set" forever, since the
      // suggestion panel only ever showed once the coach clicked Edit. Self-heal it here so a
      // sensible starting number is always in place.
      if (!asgn.calorie_target) {
        const suggested = await estimateStartingCalorieTarget()
        if (suggested) {
          await writeCalorieTarget({ clientId: client.id, assignmentId: asgn.id, value: suggested })
          asgn = { ...asgn, calorie_target: suggested }
          onCalorieTargetChanged?.()
        }
      }
      setAssignment(asgn)
      const pg = allGroups.find(g => g.id === asgn.plan_group_id) || null
      setPlanGroup(pg)
      setOverrideWeek(asgn.week_override ?? '')
      setStaticEdits({
        preworkout_meal_id: asgn.preworkout_meal_id || null,
        evening_snack_meal_id: asgn.evening_snack_meal_id || null,
      })
      setStaticFlags({
        preworkout_static: !!asgn.preworkout_static,
        evening_snack_static: !!asgn.evening_snack_static,
      })
      if (pg) await loadWeekSlots(asgn, asgn.week_override ?? pg.current_week, pg.id, pg.cycle ?? 1)
    } else {
      setAssignment(null)
      const suggested = await estimateStartingCalorieTarget()
      if (suggested) setForm(f => f.calorie_target === '' ? { ...f, calorie_target: suggested } : f)
    }
    setLoading(false)
  }

  const libraryById = Object.fromEntries(library.map(l => [l.id, l]))

  const slotHandlers = makeOverrideHandlers(setIngredientOverrides, setSlotsDirty)

  const clientAllergies = client.allergies || []
  const clientDislikes  = (client.dislikes || []).filter(Boolean)
  // Same "no dietary requirement means the Standard-eligible checkbox governs" fallback used by
  // every other meal picker in this file — an auto-suggested "safe" swap for an allergy/dislike
  // conflict should never bypass it.
  const dietsForAutoSwap = (client.dietary_requirements || []).length > 0 ? client.dietary_requirements : ['']

  function autoSwapMeal(slotKey, category) {
    const currentId = editedSlots[slotKey] || null
    const safe = findSafeMeal(category, currentId, clientAllergies, clientDislikes, mealMap, mealsByCategory, tier, m => mealQualifiesForDiets(m, dietsForAutoSwap))
    if (!safe) return
    setEditedSlots(prev => ({ ...prev, [slotKey]: safe.id }))
    setIngredientOverrides(prev => { const n = { ...prev }; delete n[slotKey]; return n })
    setSlotsDirty(true)
  }

  function removeDislikedIngredient(slotKey, removeId) {
    slotHandlers.remove(slotKey, removeId)
  }

  // Re-sizes one slot's currently-assigned meal to a brand new calorie/macro sub-target — used
  // when a category is removed or restored so every OTHER meal automatically grows or shrinks to
  // cover the change, landing the coach on a sensible starting point before they go in and make
  // their own edits (which this doesn't disturb: any ingredient this client already had removed or
  // added for this slot stays removed/added, only quantities are recomputed).
  function autoAdjustSlotForNewTarget(slotKey, cat, newMealSplit) {
    const mealId = editedSlots[slotKey]
    if (!mealId || !mealMap[mealId] || !assignment?.calorie_target) return
    const meal = mealMap[mealId]
    const tierVersion = tier ? (meal.meal_tier_versions || []).find(v => v.calorie_tier === tier) : null
    const rawBase = tierVersion ? (tierVersion.meal_tier_ingredients || []) : (meal.meal_ingredients || [])
    const existingOverride = ingredientOverrides[slotKey]
    const resolved = applyIngredientOverrides(rawBase, existingOverride)
    const scalable = resolved.filter(ing => !ing._isAdded)
    if (scalable.length === 0) return
    const target = tierTargetsForCategory(assignment.calorie_target, cat, newMealSplit, calcTotals(scalable))
    const generated = generateTierIngredients(scalable, library, target)
    const { qty: prevQty, removed, added } = normalizeOverrides(existingOverride)
    const newQty = { ...prevQty }
    scalable.forEach((ing, i) => { newQty[ing.id] = generated[i].quantity_g })
    setIngredientOverrides(prev => ({ ...prev, [slotKey]: { qty: newQty, removed, added } }))
  }

  // Removing a meal category doesn't just hide it — the calories/macros it would have carried get
  // folded into whatever's left (see redistributeMealSplit), and every remaining category's
  // currently-assigned meal(s) are immediately resized to their new, bigger share so the day still
  // adds up to the same total — the coach can then go in and hand-edit any of them from there.
  // Restoring a category runs the same resize back down to the normal split.
  function toggleCategoryRemoved(cat) {
    const isRemoving = !removedCategories.includes(cat)
    const catSlotKeys = CATEGORY_SLOT_KEYS[cat]
    const nextRemovedSlots = isRemoving
      ? [...new Set([...removedSlots, ...catSlotKeys])]
      : removedSlots.filter(k => !catSlotKeys.includes(k))
    const nextRemovedCats = isRemoving ? [...removedCategories, cat] : removedCategories.filter(c => c !== cat)
    const newMealSplit = redistributeMealSplit(mealSplit, nextRemovedCats)
    for (const otherCat of MEAL_SPLIT_CATEGORIES) {
      if (otherCat === cat || nextRemovedCats.includes(otherCat)) continue
      for (const slotKey of CATEGORY_SLOT_KEYS[otherCat]) autoAdjustSlotForNewTarget(slotKey, otherCat, newMealSplit)
    }
    setRemovedSlots(nextRemovedSlots)
    setSlotsDirty(true)
  }

  function swapIngredient(slotKey, removeId, originalQty, libIng) {
    const newIng = {
      id: `added-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: libIng.name,
      quantity_g: originalQty,
      unit: libIng.serving_unit || 'g',
      ingredient_id: libIng.id,
      ...macrosForQty(libIng, originalQty),
    }
    slotHandlers.remove(slotKey, removeId)
    slotHandlers.add(slotKey, newIng)
  }

  async function updateStaticIngredientQty(mealId, ing, newQty) {
    const meal = mealMap[mealId]
    if (!meal) return
    const baseIng = meal.meal_ingredients.find(b =>
      (ing.ingredient_id && b.ingredient_id === ing.ingredient_id) || b.name === ing.name
    )
    if (!baseIng) return
    const libIng = ing.ingredient_id ? libraryById[ing.ingredient_id] : null
    const factor = libIng && libIng.serving_size > 0 ? newQty / libIng.serving_size : newQty > 0 ? newQty / (parseFloat(baseIng.quantity_g) || 1) : 0
    const macros = libIng ? {
      calories:  Math.round(factor * libIng.calories_per_serving * 10) / 10,
      protein_g: Math.round(factor * libIng.protein_per_serving  * 10) / 10,
      carbs_g:   Math.round(factor * libIng.carbs_per_serving    * 10) / 10,
      fat_g:     Math.round(factor * libIng.fat_per_serving      * 10) / 10,
    } : {}
    await supabase.from('meal_ingredients').update({ quantity_g: newQty, ...macros }).eq('id', baseIng.id)
    const tierVersionIds = (meal.meal_tier_versions || []).map(v => v.id)
    if (tierVersionIds.length > 0) {
      const q = supabase.from('meal_tier_ingredients').update({ quantity_g: newQty, ...macros }).in('tier_version_id', tierVersionIds)
      ing.ingredient_id ? await q.eq('ingredient_id', ing.ingredient_id) : await q.eq('name', ing.name)
    }
    setMealMap(prev => {
      const m = { ...prev[mealId] }
      m.meal_ingredients = m.meal_ingredients.map(b =>
        b.id === baseIng.id ? { ...b, quantity_g: newQty, ...macros } : b
      )
      m.meal_tier_versions = (m.meal_tier_versions || []).map(v => ({
        ...v,
        meal_tier_ingredients: (v.meal_tier_ingredients || []).map(ti =>
          (ing.ingredient_id ? ti.ingredient_id === ing.ingredient_id : ti.name === ing.name)
            ? { ...ti, quantity_g: newQty, ...macros }
            : ti
        ),
      }))
      return { ...prev, [mealId]: m }
    })
  }

  async function toggleIngredientStatic(mealId, ing) {
    const meal = mealMap[mealId]
    if (!meal || ing._isAdded) return
    const newVal = !ing.is_static
    const baseIng = meal.meal_ingredients.find(b =>
      (ing.ingredient_id && b.ingredient_id === ing.ingredient_id) || b.name === ing.name
    )
    if (!baseIng) return

    // Locking freezes whatever amount is currently showing — including any not-yet-saved edit —
    // as the new static value. A static ingredient bypasses the override layer entirely from this
    // point on, so without carrying the current amount over, it would snap back to the base
    // recipe's own (pre-edit) amount the instant it locked.
    let qtyFields = {}
    if (newVal) {
      const newQty = parseFloat(ing.quantity_g) || 0
      const libIng = ing.ingredient_id ? libraryById[ing.ingredient_id] : null
      const factor = libIng && libIng.serving_size > 0 ? newQty / libIng.serving_size : newQty > 0 ? newQty / (parseFloat(baseIng.quantity_g) || 1) : 0
      const macros = libIng ? {
        calories:  Math.round(factor * libIng.calories_per_serving * 10) / 10,
        protein_g: Math.round(factor * libIng.protein_per_serving  * 10) / 10,
        carbs_g:   Math.round(factor * libIng.carbs_per_serving    * 10) / 10,
        fat_g:     Math.round(factor * libIng.fat_per_serving      * 10) / 10,
      } : {
        calories:  parseFloat(ing.calories)  || 0,
        protein_g: parseFloat(ing.protein_g) || 0,
        carbs_g:   parseFloat(ing.carbs_g)   || 0,
        fat_g:     parseFloat(ing.fat_g)     || 0,
      }
      qtyFields = { quantity_g: newQty, ...macros }
    }

    await supabase.from('meal_ingredients').update({ is_static: newVal, ...qtyFields }).eq('id', baseIng.id)
    const tierVersionIds = (meal.meal_tier_versions || []).map(v => v.id)
    if (tierVersionIds.length > 0) {
      const q = supabase.from('meal_tier_ingredients').update({ is_static: newVal, ...qtyFields }).in('tier_version_id', tierVersionIds)
      ing.ingredient_id ? await q.eq('ingredient_id', ing.ingredient_id) : await q.eq('name', ing.name)
    }
    setMealMap(prev => {
      const m = { ...prev[mealId] }
      m.meal_ingredients = m.meal_ingredients.map(b => b.id === baseIng.id ? { ...b, is_static: newVal, ...qtyFields } : b)
      m.meal_tier_versions = (m.meal_tier_versions || []).map(v => ({
        ...v,
        meal_tier_ingredients: (v.meal_tier_ingredients || []).map(ti =>
          (ing.ingredient_id ? ti.ingredient_id === ing.ingredient_id : ti.name === ing.name)
            ? { ...ti, is_static: newVal, ...qtyFields }
            : ti
        ),
      }))
      return { ...prev, [mealId]: m }
    })
  }

  useEffect(() => { load(); loadMealSwapAcks(); loadEverydayMeals() }, [client.id])

  const globalWeek = planGroup?.current_week ?? null
  const effectiveWeek = assignment?.week_override ?? globalWeek
  const isOverridden = assignment?.week_override != null

  // The single calorie tier this client is assigned to — every meal's macros below are read from
  // that meal's tier version, which was already generated to hit its own sub-target within the
  // -50/+20 kcal band, so there's no per-client sizing to compute here.
  const tier = assignment && CALORIE_TIERS.includes(assignment.calorie_target) ? assignment.calorie_target : null

  // Pre-workout/evening-snack default to whatever the plan template has set for this tier — a
  // coach only needs staticEdits/staticFlags when a specific client needs something different
  // (e.g. an allergy or dislike), via the "Make static" button below.
  // A category the coach has removed for this client (see toggleCategoryRemoved) is dropped from
  // every day total below — it's not eaten, so it shouldn't count toward "what's already covered".
  const effectivePreworkoutId = removedCategories.includes('pre_workout') ? null : (editedSlots.preworkout || null)
  const effectiveSnackId = removedCategories.includes('evening_snack') ? null : (editedSlots.evening_snack || null)
  const preworkoutTotal = mealMacros(effectivePreworkoutId, mealMap, tier, ingredientOverrides.preworkout, templateOverrides.preworkout)
  const snackTotal = mealMacros(effectiveSnackId, mealMap, tier, ingredientOverrides.evening_snack, templateOverrides.evening_snack)

  // Daily macro totals — one of each option (not both) plus the static meals. Each option is
  // compared against the calorie target independently, since the two can be different meals.
  const activeOption1Keys = OPTION_1_KEYS.filter(k => !removedCategories.includes(SLOT_CATEGORY[k]))
  const activeOption2Keys = OPTION_2_KEYS.filter(k => !removedCategories.includes(SLOT_CATEGORY[k]))
  const option1Subtotal = sumMealSlots(activeOption1Keys, editedSlots, mealMap, tier, ingredientOverrides, templateOverrides)
  const option2Subtotal = sumMealSlots(activeOption2Keys, editedSlots, mealMap, tier, ingredientOverrides, templateOverrides)
  const option1Total = addMacros(addMacros(option1Subtotal, preworkoutTotal), snackTotal)
  const option2Total = addMacros(addMacros(option2Subtotal, preworkoutTotal), snackTotal)

  // Full day's macro targets (not just calories) — protein from this client's own logged
  // bodyweight, carbs/fat from the same goal-phase split used everywhere else (Overview tab,
  // client's own check-ins), so "remaining" below means the same thing it does anywhere else.
  const dailyMacroTargets = assignment?.calorie_target
    ? { cal: assignment.calorie_target, ...calcBodyweightMacros(assignment.calorie_target, clientWeightKg, proteinPerKg, client.goal_type, goalMacroSplits) }
    : null

  function remainingFor(total) {
    if (!dailyMacroTargets) return null
    return {
      cal:  Math.round(dailyMacroTargets.cal      - total.cal),
      prot: Math.round(dailyMacroTargets.protein_g - total.prot),
      carb: Math.round(dailyMacroTargets.carbs_g   - total.carb),
      fat:  Math.round(dailyMacroTargets.fat_g      - total.fat),
    }
  }

  // What this slot's own macros would need to be for the WHOLE DAY to land exactly on target,
  // holding every other meal in Option 1 as it actually is right now — not a fixed % of the day
  // handed to this meal's category regardless of what's happening elsewhere. A meal-split % is an
  // even-handed guess with no visibility into the rest of the day; this is the actual number that
  // closes the gap, whether that's because other meals left extra room or already used more than
  // their share.
  function slotTarget(mealActual) {
    if (!dailyMacroTargets || !mealActual) return null
    return {
      cal:  dailyMacroTargets.cal        - (option1Total.cal  - mealActual.cal),
      prot: dailyMacroTargets.protein_g  - (option1Total.prot - mealActual.prot),
      carb: dailyMacroTargets.carbs_g    - (option1Total.carb - mealActual.carb),
      fat:  dailyMacroTargets.fat_g      - (option1Total.fat  - mealActual.fat),
    }
  }

  // All 5 everyday slots behave identically now — a slot has whatever meal the client (or coach)
  // last set in client_everyday_meals, or nothing at all, same as breakfast/lunch/dinner. No more
  // falling back to the main plan's current meal for pre-workout/evening-snack now that they're no
  // longer request-only.
  function effectiveEverydayMeal(slotKey) {
    const row = everydayRows[slotKey]
    if (row?.meal_id) return { mealId: row.meal_id, overrides: everydayOverrides[slotKey], tier: null }
    return { mealId: null, overrides: null, tier: null }
  }

  // Everyday meals' full day total (every one currently set, added together) and what's left
  // against the client's real target — the SAME two figures on every meal's card, since the point
  // is "how much room is there in the whole day" to freely allocate across meals, not a running
  // total that changes depending on which order the cards happen to be listed in.
  const everydayDailyTotal = EVERYDAY_SLOT_ORDER
    .map(effectiveEverydayMeal)
    .filter(e => e.mealId)
    .reduce((acc, e) => {
      const m = mealMacros(e.mealId, mealMap, e.tier, e.overrides)
      return { cal: acc.cal + m.cal, prot: acc.prot + m.prot, carb: acc.carb + m.carb, fat: acc.fat + m.fat }
    }, { cal: 0, prot: 0, carb: 0, fat: 0 })
  const everydayRemaining = remainingFor(everydayDailyTotal)

  // One everyday-meal row — its name/toggle is the click target to expand the ingredient editor;
  // the corner arrow instead reveals a picker to change which meal this slot is (independent of
  // whichever the client themselves picked). Shared by the direct slots and any approved
  // pre-workout/evening-snack request, since both end up in the same "meal_id is set" shape.
  function renderEverydaySlot(slotKey) {
    const row = everydayRows[slotKey]
    const effective = effectiveEverydayMeal(slotKey)
    const isExpanded = expandedEveryday.has(slotKey)
    const isChanging = changingEveryday.has(slotKey)
    // Never offer a meal built for a diet this client doesn't have (e.g. a vegetarian-only dish
    // to a client with no dietary requirement) — same rule the main plan's own picker already
    // applies. The currently-assigned meal stays selectable even if it doesn't comply, so an
    // existing pick never just disappears from the dropdown out from under the coach.
    const clientDiets = client.dietary_requirements || []
    const dietsToCheck = clientDiets.length > 0 ? clientDiets : ['']
    const rawSlotOptions = mealsByCategory[EVERYDAY_CAT[slotKey]] || []
    const dietFilteredOptions = rawSlotOptions.filter(m => mealQualifiesForDiets(m, dietsToCheck))
    const currentEverydayMeal = row?.meal_id ? mealMap[row.meal_id] : null
    const slotOptions = (currentEverydayMeal && !dietFilteredOptions.some(m => m.id === currentEverydayMeal.id))
      ? [currentEverydayMeal, ...dietFilteredOptions]
      : dietFilteredOptions
    const macros = effective.mealId ? mealMacros(effective.mealId, mealMap, effective.tier, effective.overrides) : null
    const remaining = everydayRemaining
    return (
      <div key={slotKey} className="rounded-lg border border-gray-100 dark:border-gray-800 overflow-hidden">
        <div className="w-full flex items-center gap-2 px-3 py-2">
          <button
            type="button"
            onClick={() => { if (row?.meal_id) toggleExpandedEveryday(slotKey) }}
            className={`flex-1 min-w-0 text-left text-sm text-gray-800 dark:text-gray-200 truncate ${effective.mealId ? 'hover:text-brand-600 dark:hover:text-brand-400 cursor-pointer' : 'cursor-default'}`}
          >
            <span className="text-xs text-gray-400 dark:text-gray-500 uppercase tracking-wide mr-2">{EVERYDAY_LABELS[slotKey]}</span>
            {effective.mealId ? (mealMap[effective.mealId]?.name || 'Unknown meal') : 'Not chosen yet'}
          </button>
          <button
            type="button"
            onClick={() => toggleChangingEveryday(slotKey)}
            className="flex-shrink-0 text-gray-300 dark:text-gray-600 hover:text-brand-500 dark:hover:text-brand-400"
            title="Change meal"
          >
            <svg className={`w-3.5 h-3.5 transition-transform ${isChanging ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </div>
        {(macros || remaining) && (
          <div className="px-3 pb-2 space-y-1">
            {macros && macros.cal > 0 && (
              <div className="flex items-center gap-2 text-xs font-semibold text-gray-700 dark:text-gray-300">
                <span className="flex-1">This meal</span>
                <span className="tabular-nums w-16 text-right">{Math.round(macros.cal)} kcal</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.carb.text}`}>{Math.round(macros.carb)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.prot.text}`}>{Math.round(macros.prot)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.fat.text}`}>{Math.round(macros.fat)}g</span>
              </div>
            )}
            {remaining && (
              <div className="flex items-center gap-2 text-xs text-gray-400 dark:text-gray-500">
                <span className="flex-1">Remaining for the day</span>
                <span className="tabular-nums w-16 text-right">{formatSigned(remaining.cal)} kcal</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.carb.text}`}>{formatSigned(remaining.carb)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.prot.text}`}>{formatSigned(remaining.prot)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.fat.text}`}>{formatSigned(remaining.fat)}g</span>
              </div>
            )}
          </div>
        )}
        {isChanging && (
          <div className="px-3 pb-2.5">
            <select
              className="input text-xs py-1"
              value={row?.meal_id || ''}
              onChange={e => { changeEverydayMeal(slotKey, e.target.value); toggleChangingEveryday(slotKey) }}
            >
              <option value="">Not chosen yet</option>
              {slotOptions.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>
        )}
        {isExpanded && row?.meal_id && (
          <div className="px-3 pb-3 bg-gray-50/40 dark:bg-gray-800/20">
            <TierIngredientList
              mealId={row.meal_id}
              mealMap={mealMap}
              tier={null}
              overrides={everydayOverrides[slotKey]}
              library={library}
              libraryById={libraryById}
              ingredientSwapsMap={ingredientSwapsMap}
              dietaryRequirements={client.dietary_requirements}
              onQtyChange={(ingId, val) => everydayHandlers.changeQty(slotKey, ingId, val)}
              onRemove={ingId => everydayHandlers.remove(slotKey, ingId)}
              onRestore={ingId => everydayHandlers.restore(slotKey, ingId)}
              onAdd={newIng => everydayHandlers.add(slotKey, newIng)}
              onRemoveAdded={addedId => everydayHandlers.removeAdded(slotKey, addedId)}
              onSwap={(ing, altLibIng) => everydayHandlers.swap(slotKey, ing, altLibIng)}
              onRevertAll={() => everydayHandlers.revertAll(slotKey)}
            />
          </div>
        )}
      </div>
    )
  }

  // Suggestion: if an option's day total falls outside the -50/+20 kcal band, suggest a fix. Every
  // meal is already sized to hit its own calorie-tier sub-target, so the gap (if any) can only be
  // closed by swapping a meal or editing ingredients for this client.
  function getTargetSuggestion(dayTotal, label) {
    if (!assignment?.calorie_target) return null
    const gap = assignment.calorie_target - dayTotal.cal
    if (gap <= UNDER_TARGET_TOLERANCE && gap >= -OVER_TARGET_TOLERANCE) return null

    if (gap > UNDER_TARGET_TOLERANCE) {
      return { text: `Swap a meal or edit ingredients`, detail: `${label} still ~${Math.round(gap)} kcal under target — swap in a bigger meal, add to a meal's ingredients, or regenerate this meal's calorie-tier version in the Meal Library` }
    }
    return { text: `Swap a meal or edit ingredients`, detail: `${label} still ~${Math.round(Math.abs(gap))} kcal over target — swap in a smaller meal, trim a meal's ingredients, or regenerate this meal's calorie-tier version in the Meal Library` }
  }
  const suggestion1 = getTargetSuggestion(option1Total, 'Option 1')
  const suggestion2 = option2Subtotal.cal > 0 ? getTargetSuggestion(option2Total, 'Option 2') : null

  function targetStatus(total) {
    if (!assignment?.calorie_target) return null
    if (total.cal > assignment.calorie_target + OVER_TARGET_TOLERANCE) {
      return <p className="text-sm font-medium text-orange-500">{Math.round(total.cal - assignment.calorie_target)} kcal over target (max {OVER_TARGET_TOLERANCE})</p>
    }
    if (total.cal < assignment.calorie_target - UNDER_TARGET_TOLERANCE) {
      return <p className="text-sm font-medium text-blue-500">{Math.round(assignment.calorie_target - total.cal)} kcal under target (max {UNDER_TARGET_TOLERANCE})</p>
    }
    return null
  }

  // Full remaining-for-the-day breakdown (not just calories) — negative means over on that macro.
  function renderRemaining(total) {
    const rem = remainingFor(total)
    if (!rem) return null
    return (
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Remaining: <span className={rem.cal < 0 ? 'text-orange-500 font-medium' : 'text-gray-700 dark:text-gray-300 font-medium'}>{formatSigned(rem.cal)} kcal</span>
        {' · '}<span className={rem.carb < 0 ? 'text-orange-500' : ''}>{formatSigned(rem.carb)}g C</span>
        {' · '}<span className={rem.prot < 0 ? 'text-orange-500' : ''}>{formatSigned(rem.prot)}g P</span>
        {' · '}<span className={rem.fat < 0 ? 'text-orange-500' : ''}>{formatSigned(rem.fat)}g F</span>
      </p>
    )
  }

  function toggleSlot(key) {
    setExpandedSlots(prev => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })
  }

  function toggleCompare(key) {
    setComparingSlots(prev => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })
  }

  function dayTotalViolations() {
    return [
      option1Subtotal.cal > 0 ? suggestion1 : null,
      option2Subtotal.cal > 0 ? suggestion2 : null,
    ].filter(Boolean)
  }

  // Promotes this ONE client's current ingredient edits for one slot into the shared 50-week
  // schedule, for this exact week + calorie tier only (never the meal's global recipe) — so every
  // other client on that same tier this week picks it up too. Only available when this client's
  // slot is showing the SAME meal the template has (a swapped-in meal has nothing to promote back
  // to) and this tier already has its own forked template row in the schedule editor.
  async function applyEditToSchedule(slotKey) {
    if (!activeTemplateId) return
    const mealId = editedSlots[slotKey]
    if (!mealId) return
    const tierLabel = tier != null ? `${tier} kcal` : 'Standard'
    if (!window.confirm(`Make these ingredients the ${tierLabel} standard for this meal, for week ${effectiveWeek}? Every other client on this tier this week will pick it up too.`)) return

    setApplyingToSchedule(slotKey)
    try {
      const effective = getResolvedIngredients(mealId, mealMap, tier, ingredientOverrides[slotKey], templateOverrides[slotKey])
      // An ingredient removed via either override layer just doesn't appear in `effective` at
      // all — there's nothing there to loop over and notice it's gone. Comparing against the
      // meal's own base/tier rows is the only way to know which ones were dropped, so that the
      // written override's `removed` list actually carries that forward instead of defaulting to
      // empty and silently letting every removed ingredient reappear once this becomes the standard.
      const meal = mealMap[mealId]
      const baseRows = tier != null
        ? (meal?.meal_tier_versions?.find(v => v.calorie_tier === tier)?.meal_tier_ingredients || [])
        : (meal?.meal_ingredients || [])
      const effectiveIds = new Set(effective.filter(ing => !ing._isAdded).map(ing => ing.id))
      const nextOverride = {
        qty: {},
        removed: baseRows.filter(row => !row.is_static && !effectiveIds.has(row.id)).map(row => row.id),
        added: [],
      }
      for (const ing of effective) {
        if (ing._isAdded) nextOverride.added.push({ ...ing })
        else nextOverride.qty[ing.id] = ing.quantity_g
      }
      const cleaned = hasAnyOverride(nextOverride) ? nextOverride : null
      const { error } = await supabase.from('template_meal_slots')
        .update({ ingredient_overrides: cleaned })
        .eq('template_id', activeTemplateId).eq('slot_type', slotKey)
      if (error) throw error

      setTemplateOverrides(prev => {
        const next = { ...prev }
        if (cleaned) next[slotKey] = cleaned
        else delete next[slotKey]
        return next
      })
      // This client's own override is now redundant — it matches what was just pushed to the
      // schedule — so clear it rather than leaving a stale layer sitting on top. Local only, same
      // as any other edit here; the coach still hits Save to persist it to client_week_meals.
      slotHandlers.revertAll(slotKey)
    } catch (err) {
      setSlotsError(err.message || 'Failed to apply to the weekly schedule')
    } finally {
      setApplyingToSchedule(null)
    }
  }

  async function handleSaveSlots() {
    if (!assignment || effectiveWeek == null) return
    const violations = dayTotalViolations()
    if (violations.length > 0) {
      setSlotsError(`${violations.map(v => v.detail).join(' ')} Fix this before saving.`)
      return
    }
    setSlotsError('')
    setSavingSlots(true)
    await Promise.all([
      // The coach saving IS the review — whatever they end up changing, this clears the "client
      // swapped a meal, go check it" flag their own save set (see ClientMealPlan.jsx handleSave).
      supabase.from('client_week_meals').upsert(
        { client_id: client.id, coach_id: coachId, assignment_id: assignment.id, week_number: effectiveWeek, slots: editedSlots, ingredient_overrides: ingredientOverrides, needs_coach_review: false, cycle: planGroup?.cycle ?? 1 },
        { onConflict: 'assignment_id,week_number' }
      ),
      // removed_meal_slots lives on the assignment, not the week — a removed meal (e.g. no evening
      // snack) is a standing client preference shared with the check-in delivery screen, not
      // something that resets each time the week rolls over.
      supabase.from('client_plan_assignments').update({ removed_meal_slots: removedSlots }).eq('id', assignment.id),
    ])
    setSavingSlots(false); setSlotsDirty(false)
    setWeekNeedsReview(false)
  }

  async function handleSaveStaticMeals() {
    if (!assignment) return
    const violations = dayTotalViolations()
    if (violations.length > 0) {
      setStaticError(`${violations.map(v => v.detail).join(' ')} Fix this before saving.`)
      return
    }
    setStaticError('')
    setSavingStatic(true)
    await supabase.from('client_plan_assignments').update({
      preworkout_meal_id: staticEdits.preworkout_meal_id || null,
      evening_snack_meal_id: staticEdits.evening_snack_meal_id || null,
      preworkout_static: staticFlags.preworkout_static,
      evening_snack_static: staticFlags.evening_snack_static,
    }).eq('id', assignment.id)
    setSavingStatic(false); setStaticDirty(false)
  }

  function makeStatic(key, flagKey, templateMealId) {
    setStaticEdits(prev => ({ ...prev, [key]: templateMealId || null }))
    setStaticFlags(prev => ({ ...prev, [flagKey]: true }))
    setStaticDirty(true)
  }

  function useTemplateDefault(key, flagKey) {
    setStaticFlags(prev => ({ ...prev, [flagKey]: false }))
    setStaticDirty(true)
  }

  const NOTIFY_MESSAGES = {
    plan: { title: 'Meal plan updated', body: 'Your coach just updated your meal plan — tap to see what changed.' },
    everyday: { title: 'Everyday meals updated', body: 'Your coach just updated your everyday meals — tap to check it out.' },
  }

  async function handleNotifyClient(kind) {
    setNotifying(kind)
    setNotifyResult(prev => ({ ...prev, [kind]: '' }))
    const result = await notifyClient({ clientId: client.id, ...NOTIFY_MESSAGES[kind], url: '/client/meals' })
    // Surfaces the actual reason (e.g. "Not authenticated", a missing-VAPID-secret message)
    // rather than a generic "try again" — that generic message is what made an earlier real
    // bug here (a CORS misconfiguration) impossible to diagnose from the UI alone.
    const message = result.sent
      ? 'Notified ✓'
      : result.reason === 'not_subscribed'
      ? "Client hasn't turned on notifications"
      : `Could not send${result.error || result.reason ? `: ${result.error || result.reason}` : ' — try again'}`
    setNotifyResult(prev => ({ ...prev, [kind]: message }))
    setNotifying(null)
    setTimeout(() => setNotifyResult(prev => ({ ...prev, [kind]: '' })), 4000)
  }

  async function handleRepeatLastWeek() {
    if (!assignment || effectiveWeek == null) return
    setRepeating(true)
    const prevWeek = effectiveWeek > 1 ? effectiveWeek - 1 : 20
    const [{ data: prevTmpl }, { data: prevCwm }] = await Promise.all([
      supabase.from('weekly_templates').select('template_meal_slots(slot_type, meal_id)').eq('plan_group_id', assignment.plan_group_id).eq('week_number', prevWeek).maybeSingle(),
      supabase.from('client_week_meals').select('slots').eq('assignment_id', assignment.id).eq('week_number', prevWeek).maybeSingle(),
    ])
    const prevTSlots = {}
    for (const s of (prevTmpl?.template_meal_slots || [])) prevTSlots[s.slot_type] = s.meal_id
    setEditedSlots({ ...prevTSlots, ...(prevCwm?.slots || {}) })
    setSlotsDirty(true); setRepeating(false)
  }

  async function handleAssign(e) {
    e.preventDefault(); setSaving(true); setError('')
    await supabase.from('client_plan_assignments').update({ active: false, ended_at: new Date().toISOString() }).eq('client_id', client.id).eq('active', true)
    const group = planGroups.find(g => g.id === form.plan_group_id)
    const { data: newAssignment, error: err } = await supabase.from('client_plan_assignments').insert({
      client_id: client.id, coach_id: coachId,
      plan_group_id: form.plan_group_id,
      plan_group_name: group?.name || '20 Week Plan',
      calorie_target: form.calorie_target ? parseInt(form.calorie_target) : null,
      start_date: new Date().toISOString().split('T')[0],
      week_override: form.starting_week ? parseInt(form.starting_week) : null,
    }).select('id').single()
    if (err) { setSaving(false); setError(err.message); return }

    if (form.calorie_target) {
      await supabase.from('clients').update({ current_calories: parseInt(form.calorie_target) }).eq('id', client.id)
    }

    // Auto-apply default static meals configured on the plan group
    if (newAssignment && (group?.default_preworkout_meal_id || group?.default_evening_snack_meal_id)) {
      const defaults = {}
      if (group.default_preworkout_meal_id) {
        defaults.preworkout_meal_id = group.default_preworkout_meal_id
        defaults.preworkout_static = true
      }
      if (group.default_evening_snack_meal_id) {
        defaults.evening_snack_meal_id = group.default_evening_snack_meal_id
        defaults.evening_snack_static = true
      }
      await supabase.from('client_plan_assignments').update(defaults).eq('id', newAssignment.id)
    }

    // Plans assigned directly (not through a check-in response) still land on the client's Meal
    // Plan page immediately — logging them here means the Check-ins tab's history is complete,
    // including the very first plan a client ever gets, before they've submitted any check-in.
    if (newAssignment && form.plan_group_id) {
      const templateWeek = form.starting_week ? parseInt(form.starting_week) : (group?.current_week || 1)
      const parsedTier = form.calorie_target && CALORIE_TIERS.includes(parseInt(form.calorie_target)) ? parseInt(form.calorie_target) : null
      let tmplQuery = supabase.from('weekly_templates').select('template_meal_slots(slot_type, meal_id)')
        .eq('plan_group_id', form.plan_group_id).eq('week_number', templateWeek)
      tmplQuery = parsedTier != null ? tmplQuery.eq('calorie_tier', parsedTier) : tmplQuery.is('calorie_tier', null)
      const [{ data: tmpl }, { count: pastCheckins }] = await Promise.all([
        tmplQuery.maybeSingle(),
        supabase.from('client_checkins').select('id', { count: 'exact', head: true }).eq('client_id', client.id).gt('week_number', 0),
      ])
      const deliveredSlots = {}
      for (const s of (tmpl?.template_meal_slots || [])) deliveredSlots[s.slot_type] = s.meal_id
      await supabase.from('weekly_deliveries').insert({
        client_id: client.id,
        coach_id: coachId,
        checkin_id: null,
        personal_week: (pastCheckins || 0) + 1,
        template_week: templateWeek,
        calorie_target: form.calorie_target ? parseInt(form.calorie_target) : null,
        delivered_slots: Object.keys(deliveredSlots).length > 0 ? deliveredSlots : null,
      })
    }

    setSaving(false); setShowForm(false); load()
    if (form.calorie_target) onCalorieTargetChanged?.()
  }

  async function handleSaveOverride(e) {
    e.preventDefault()
    await supabase.from('client_plan_assignments').update({ week_override: overrideWeek !== '' ? parseInt(overrideWeek) : null }).eq('id', assignment.id)
    setShowOverride(false); load()
  }

  async function handleClearOverride() {
    await supabase.from('client_plan_assignments').update({ week_override: null }).eq('id', assignment.id)
    setOverrideWeek(''); load()
  }

  async function handleRemove() {
    if (!confirm('Remove this meal plan assignment?')) return
    await supabase.from('client_plan_assignments').update({ active: false, ended_at: new Date().toISOString() }).eq('client_id', client.id).eq('active', true)
    load()
  }

  // A direct, minimal update — unlike the "Change" flow above (which ends this
  // assignment and starts a fresh one), this only touches calorie_target so the
  // client's week_override, static meals and this week's saved swaps aren't reset.
  async function saveCalorieTarget() {
    const value = calorieDraft ? parseInt(calorieDraft) : null
    setSavingCalorie(true)
    await writeCalorieTarget({ clientId: client.id, assignmentId: assignment.id, value })
    setAssignment(prev => prev ? { ...prev, calorie_target: value } : prev)
    setSavingCalorie(false)
    setEditingCalorie(false)
    onCalorieTargetChanged?.()
  }

  // Shared card renderer for every meal slot (breakfast/lunch/dinner rotations and the two
  // static slots) so they all render the same way, in the same grid/block. staticFlagKey is
  // only set for preworkout/evening_snack — that's what turns on the "Make static" button and
  // (matching prior behaviour) skips allergen/dislike conflict checking, which never covered
  // those two slots.
  // Wraps a category's meal card(s) with a header offering to remove/restore the whole category —
  // when removed, the cards are hidden entirely (there's nothing to pick since the client isn't
  // eating this meal) and a short note explains where its share went.
  // bannerKeys (optional) = [slotAKey, slotBKey] — when given, shows the same "A → Target" /
  // "B → A" banner the check-in uses above a category's meal cards, and lays those cards out
  // side by side (grid) instead of stacked, matching the check-in's layout exactly.
  function renderCategoryGroup(cat, label, cardsJSX, bannerKeys = null) {
    const isRemoved = removedCategories.includes(cat)
    let banner = null
    if (bannerKeys) {
      const [keyA, keyB] = bannerKeys
      const idA = editedSlots[keyA] || ''
      const idB = editedSlots[keyB] || ''
      const macrosA = idA ? mealMacros(idA, mealMap, tier, ingredientOverrides[keyA], templateOverrides[keyA]) : null
      const macrosB = idB ? mealMacros(idB, mealMap, tier, ingredientOverrides[keyB], templateOverrides[keyB]) : null
      const targetA = macrosA ? slotTarget(macrosA) : null
      const aTargetDiff = (macrosA && targetA && targetA.cal > 0) ? {
        cal:  Math.round(targetA.cal  - macrosA.cal),
        carb: Math.round(targetA.carb - macrosA.carb),
        prot: Math.round(targetA.prot - macrosA.prot),
        fat:  Math.round(targetA.fat  - macrosA.fat),
      } : null
      const abDiff = (macrosA && macrosB) ? {
        cal:  Math.round(macrosA.cal  - macrosB.cal),
        carb: Math.round(macrosA.carb - macrosB.carb),
        prot: Math.round(macrosA.prot - macrosB.prot),
        fat:  Math.round(macrosA.fat  - macrosB.fat),
      } : null
      if (aTargetDiff || abDiff) {
        banner = (
          <div className="text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-800/50 rounded-lg px-2.5 py-1.5 mb-2 space-y-1">
            {aTargetDiff && (
              <p>
                {aTargetDiff.cal === 0 && aTargetDiff.carb === 0 && aTargetDiff.prot === 0 && aTargetDiff.fat === 0 ? (
                  <span className="text-green-600 dark:text-green-400 font-medium">A on target for the day</span>
                ) : (
                  <>
                    <span className="font-medium text-gray-600 dark:text-gray-300">A → Target:</span>{' '}
                    {formatSigned(aTargetDiff.cal)} kcal · {formatSigned(aTargetDiff.carb)}g C · {formatSigned(aTargetDiff.prot)}g P · {formatSigned(aTargetDiff.fat)}g F
                  </>
                )}
              </p>
            )}
            {abDiff && (
              <p>
                {abDiff.cal === 0 && abDiff.carb === 0 && abDiff.prot === 0 && abDiff.fat === 0 ? (
                  <span className="text-green-600 dark:text-green-400 font-medium">B matches A</span>
                ) : (
                  <>
                    <span className="font-medium text-gray-600 dark:text-gray-300">B → A:</span>{' '}
                    {formatSigned(abDiff.cal)} kcal · {formatSigned(abDiff.carb)}g C · {formatSigned(abDiff.prot)}g P · {formatSigned(abDiff.fat)}g F
                  </>
                )}
              </p>
            )}
          </div>
        )
      }
    }
    return (
      <div className="space-y-3 pt-4 first:pt-0 border-t-2 border-gray-100 dark:border-gray-800 first:border-t-0">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold text-gray-400 dark:text-gray-500 uppercase tracking-wider">{label}</h4>
          <button
            type="button"
            onClick={() => toggleCategoryRemoved(cat)}
            className={`text-xs font-medium ${isRemoved ? 'text-brand-500 hover:text-brand-700 dark:hover:text-brand-400' : 'text-gray-400 hover:text-red-500'}`}
          >
            {isRemoved ? 'Add back' : 'Remove this meal'}
          </button>
        </div>
        {isRemoved ? (
          <p className="text-xs text-gray-400 dark:text-gray-500 italic px-1">
            Removed from this client's day — the other meals were automatically sized up to cover it.
          </p>
        ) : (
          <>
            {banner}
            {/* Side-by-side only once there's genuinely enough width for each card's ingredient
                table to lay out on one line per row (it uses viewport-relative breakpoints
                internally, so it doesn't know it's been squeezed into half a narrower column) —
                below that it stacks full-width, which reads far better than two cramped, wrapped
                columns. */}
            <div className={bannerKeys ? 'grid grid-cols-1 2xl:grid-cols-2 gap-3' : ''}>{cardsJSX}</div>
          </>
        )}
      </div>
    )
  }

  function renderSlotCard(slotKey, label, cat, staticFlagKey = null, staticEditKey = null) {
    const currentId = editedSlots[slotKey] || ''
    const meal = currentId ? mealMap[currentId] : null
    const isExpanded = expandedSlots.has(slotKey)
    const overridesForSlot = ingredientOverrides[slotKey]
    const templateOverridesForSlot = templateOverrides[slotKey]
    const macros = mealMacros(currentId, mealMap, tier, overridesForSlot, templateOverridesForSlot)
    // Option A only ever needs to hit the day's category target; Option B only ever needs to
    // match Option A — never the other way round, and never both at once.
    const isOptionB = OPTION_2_KEYS.includes(slotKey)
    const slotTgt = isOptionB ? null : slotTarget(macros)
    const siblingKey = isOptionB ? OPTION_1_KEYS[OPTION_2_KEYS.indexOf(slotKey)] : null
    const siblingId = siblingKey ? (editedSlots[siblingKey] || '') : ''
    const siblingSlotMacros = siblingKey ? mealMacros(siblingId, mealMap, tier, ingredientOverrides[siblingKey], templateOverrides[siblingKey]) : null
    const siblingSlotLabel = siblingKey ? (MEAL_SLOTS.find(s => s.key === siblingKey)?.label || 'other option') : 'other option'
    const isComparing = comparingSlots.has(slotKey)
    const options = mealsByCategory[cat] || []
    const isOverridden = templateSlots[slotKey] !== undefined && (editedSlots[slotKey] || null) !== (templateSlots[slotKey] || null)
    const hasIngredientEdits = hasAnyOverride(overridesForSlot)
    const missingTierVersion = currentId && tier && !tierVersionExists(currentId, mealMap, tier)
    const isStaticSlot = !!staticFlagKey
    const isStatic = isStaticSlot && staticFlags[staticFlagKey]
    const conflicts = isStaticSlot ? null : getMealConflicts(mealMap[currentId], tier, clientAllergies, clientDislikes)
    const hasConflicts = !!conflicts && (conflicts.allergens.length > 0 || conflicts.dislikes.length > 0)
    const canSwap = hasConflicts && !!findSafeMeal(cat, currentId, clientAllergies, clientDislikes, mealMap, mealsByCategory, tier, m => mealQualifiesForDiets(m, dietsForAutoSwap))

    // Meals this client can't be given, based on their dietary requirements — never offered in
    // the picker, since a diet requirement (unlike an allergy/dislike) isn't optional. A client
    // with no dietary requirements is checked against Standard instead (''), which excludes only
    // meals marked "not Standard-eligible" in the Meal Editor (built around a substitute like
    // Quorn/tofu). A coach who wants a specific off-diet meal available adds it to the Standard
    // template instead of overriding it here.
    const clientDiets = client.dietary_requirements || []
    const dietsToCheck = clientDiets.length > 0 ? clientDiets : ['']
    const dietFiltered = options.filter(m => mealQualifiesForDiets(m, dietsToCheck))
    // The already-assigned meal stays pickable (and shows first) even if it doesn't comply —
    // e.g. it was set via the Standard template override — but every OTHER option offered here
    // is diet-compliant, so a coach can't accidentally swap onto a non-compliant meal.
    const compareOptions = (meal && !dietFiltered.some(m => m.id === currentId)) ? [meal, ...dietFiltered] : dietFiltered
    const currentMealViolatesDiet = meal && !mealQualifiesForDiets(meal, dietsToCheck)

    return (
      <div
        key={slotKey}
        className={`flex flex-col sm:flex-row sm:items-start rounded-2xl border border-gray-100 dark:border-gray-800 overflow-hidden bg-white dark:bg-gray-900 ${currentId ? 'cursor-pointer hover:bg-gray-50/70 dark:hover:bg-gray-800/40 transition-colors' : ''}`}
        onClick={currentId ? () => toggleSlot(slotKey) : undefined}
      >
        <div className="relative w-full sm:w-40 aspect-[16/9] sm:aspect-square bg-gray-100 dark:bg-gray-800 flex-shrink-0">
          {meal?.photo_url ? (
            <img src={meal.photo_url} alt={meal.name} className="w-full h-full object-cover" style={{ objectPosition: meal.photo_position || '50% 50%' }} />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <svg className="w-8 h-8 text-gray-300 dark:text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
            </div>
          )}
          <span className="absolute top-2 left-2 text-xs font-semibold bg-white/90 dark:bg-gray-900/90 text-gray-700 dark:text-gray-200 px-2 py-0.5 rounded-full backdrop-blur-sm shadow-sm">
            {label}
          </span>
          {isOverridden && (
            <span className="absolute top-2 right-2 text-xs font-semibold bg-brand-500 text-white px-2 py-0.5 rounded-full shadow-sm">Custom</span>
          )}
        </div>

        <div className="p-3 space-y-2 flex-1 min-w-0">
          <p className={`w-full text-sm font-medium truncate ${currentId ? 'text-gray-900 dark:text-white' : 'text-gray-400 dark:text-gray-500 italic'}`}>
            {meal?.name || '— None —'}
          </p>

          <div className="flex flex-wrap items-center gap-1.5">
            {currentMealViolatesDiet && (
              <span className="text-xs font-medium text-red-500">
                ⚠ Not {dietsToCheck.filter(d => meal && !mealQualifiesForDiets(meal, [d])).map(d => d ? DIET_LABELS[d] : 'Standard-eligible').join('/')}
              </span>
            )}
            {conflicts?.allergens.length > 0 && (
              <span className="text-xs font-medium text-red-500" title={conflicts.allergens.map(c => `${ALLERGEN_LABELS[c.allergen]}: ${c.ingredientName}`).join(', ')}>⚠ Allergen</span>
            )}
            {conflicts?.dislikes.length > 0 && conflicts.allergens.length === 0 && (
              <span className="text-xs font-medium text-amber-500" title={conflicts.dislikes.map(d => d.ingredientName).join(', ')}>⚠ Disliked</span>
            )}
            {hasIngredientEdits && <span className="text-xs text-blue-500" title="Ingredient quantities adjusted for this client">Adjusted</span>}
            {missingTierVersion && <span className="text-xs text-amber-500" title={`This meal has no saved ${tier} kcal version — showing its base portion instead. Generate it in the Meal Library to fix this.`}>No {tier} kcal version</span>}
            {currentId && macros.cal > 0 && (() => {
              // Option B (the "2" slots) is coloured against its Option A sibling, not the generic
              // category/day target — a client eats whichever one on a given day, so what matters
              // for B is staying close to A, same as everywhere else this comparison is made.
              const isOption2 = OPTION_2_KEYS.includes(slotKey)
              const colourTarget = isOption2 && siblingSlotMacros?.cal > 0 ? siblingSlotMacros : slotTgt
              return (
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs ml-auto" title={isOption2 && siblingSlotMacros?.cal > 0 ? "Coloured by how closely this meal matches its Option A sibling — yellow within 10%, orange 11-20%, red beyond that" : "Coloured by how closely this meal matches its target — yellow within 10%, orange 11-20%, red beyond that"}>
                  <span className={`font-semibold tabular-nums ${deviationColor(macros.cal, colourTarget?.cal)}`}>{Math.round(macros.cal)} kcal</span>
                  <span className={`flex items-center gap-0.5 tabular-nums ${deviationColor(macros.carb, colourTarget?.carb)}`}><MacroBadge type="carb" />{Math.round(macros.carb)}g</span>
                  <span className={`flex items-center gap-0.5 tabular-nums ${deviationColor(macros.prot, colourTarget?.prot)}`}><MacroBadge type="prot" />{Math.round(macros.prot)}g</span>
                  <span className={`flex items-center gap-0.5 tabular-nums ${deviationColor(macros.fat, colourTarget?.fat)}`}><MacroBadge type="fat" />{Math.round(macros.fat)}g</span>
                </span>
              )
            })()}
          </div>

          {currentId && macros.cal > 0 && (
            <MacroTargetInfo macros={macros} target={slotTgt} siblingMacros={siblingSlotMacros} siblingLabel={siblingSlotLabel} />
          )}

          {isStaticSlot && currentId && (
            <button
              onClick={e => { e.stopPropagation(); isStatic ? useTemplateDefault(staticEditKey, staticFlagKey) : makeStatic(staticEditKey, staticFlagKey, currentId) }}
              className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 font-medium"
              title={isStatic ? 'Stop pinning — revert to the plan template each week' : 'Pin this meal so it carries forward every week automatically'}
            >
              {isStatic ? 'Use template default' : 'Make static'}
            </button>
          )}

          {hasConflicts && (
            <div
              className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/10 border border-red-100 dark:border-red-900/20 space-y-1.5"
              onClick={e => e.stopPropagation()}
            >
              {conflicts.allergens.map(c => {
                const safeAlt = findSafeAlternative(c, clientAllergies, clientDislikes, library)
                return (
                  <div key={c.allergen + c.ingredientName} className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs text-red-600 dark:text-red-400 flex-1">
                      <span className="font-medium">{ALLERGEN_LABELS[c.allergen]}</span> — {c.ingredientName}
                    </span>
                    {safeAlt && (
                      <button
                        onClick={() => swapIngredient(slotKey, c.removeId, c.quantity_g, safeAlt)}
                        className="text-xs bg-red-500 hover:bg-red-600 text-white px-2 py-0.5 rounded transition-colors"
                      >
                        Swap for {safeAlt.name}
                      </button>
                    )}
                    {canSwap && (
                      <button
                        onClick={() => autoSwapMeal(slotKey, cat)}
                        className="text-xs border border-red-400 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/20 px-2 py-0.5 rounded transition-colors"
                      >
                        Swap meal
                      </button>
                    )}
                  </div>
                )
              })}
              {conflicts.dislikes.map(d => {
                const safeAlt = findSafeAlternative(d, clientAllergies, clientDislikes, library)
                const ruleOpen = openSwapRule && openSwapRule.slotKey === slotKey && openSwapRule.dislike === d.dislike
                return (
                  <div key={d.dislike + d.ingredientName}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs text-amber-600 dark:text-amber-400 flex-1">
                        <span className="font-medium">Disliked</span> — {d.ingredientName}
                      </span>
                      {safeAlt && (
                        <button
                          onClick={() => swapIngredient(slotKey, d.removeId, d.quantity_g, safeAlt)}
                          className="text-xs bg-amber-500 hover:bg-amber-600 text-white px-2 py-0.5 rounded transition-colors"
                        >
                          Swap for {safeAlt.name}
                        </button>
                      )}
                      <button
                        onClick={() => removeDislikedIngredient(slotKey, d.removeId)}
                        className="text-xs border border-amber-400 text-amber-600 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-900/20 px-2 py-0.5 rounded transition-colors"
                      >
                        Remove
                      </button>
                      {canSwap && (
                        <button
                          onClick={() => autoSwapMeal(slotKey, cat)}
                          className="text-xs text-amber-700 dark:text-amber-300 hover:underline"
                        >
                          Swap meal
                        </button>
                      )}
                      <button
                        onClick={() => setOpenSwapRule(ruleOpen ? null : { slotKey, dislike: d.dislike, removeId: d.removeId, quantity_g: d.quantity_g })}
                        className="text-xs text-amber-700 dark:text-amber-300 hover:underline"
                      >
                        {ruleOpen ? 'Cancel' : 'Set up a swap rule…'}
                      </button>
                    </div>
                    {ruleOpen && (
                      <SwapRulePicker
                        clientId={client.id}
                        dislikeName={d.dislike}
                        mealId={currentId}
                        mealName={mealMap[currentId]?.name || 'this meal'}
                        removeId={d.removeId}
                        originalQty={d.quantity_g}
                        ingredients={getResolvedIngredients(currentId, mealMap, tier, overridesForSlot, templateOverridesForSlot)}
                        library={library}
                        onClose={() => setOpenSwapRule(null)}
                        onSaved={() => {
                          setOpenSwapRule(null)
                          setSwapRuleSaved('Saved — this will auto-apply on the client\'s meal plan from now on.')
                          setTimeout(() => setSwapRuleSaved(''), 4000)
                        }}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <div className="flex items-center gap-3">
            {currentId && (
              <button
                onClick={e => { e.stopPropagation(); toggleSlot(slotKey) }}
                className="text-xs text-gray-400 hover:text-brand-500 dark:hover:text-brand-400 flex items-center gap-1"
              >
                <svg className={`w-3 h-3 transition-transform ${isExpanded ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
                {isExpanded ? 'Hide ingredients' : 'Edit ingredients'}
              </button>
            )}
            {compareOptions.length > 1 && (
              <button
                onClick={e => { e.stopPropagation(); toggleCompare(slotKey) }}
                className="text-xs text-gray-400 hover:text-brand-500 dark:hover:text-brand-400 flex items-center gap-1"
              >
                <svg className={`w-3 h-3 transition-transform ${isComparing ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
                {isComparing ? 'Hide other options' : `Compare ${compareOptions.length - 1} other option${compareOptions.length - 1 === 1 ? '' : 's'}`}
              </button>
            )}
          </div>

          {isComparing && (
            <div
              className="rounded-lg border border-gray-100 dark:border-gray-800 divide-y divide-gray-100 dark:divide-gray-800 overflow-hidden"
              onClick={e => e.stopPropagation()}
            >
              {compareOptions.map(m => {
                const m_macros = mealMacros(m.id, mealMap, tier, m.id === currentId ? overridesForSlot : null, m.id === currentId ? templateOverridesForSlot : null)
                const isCurrent = m.id === currentId
                return (
                  <button
                    type="button"
                    key={m.id}
                    disabled={isCurrent}
                    onClick={() => { setEditedSlots(prev => ({ ...prev, [slotKey]: m.id })); setSlotsDirty(true) }}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-left ${
                      isCurrent ? 'bg-brand-50 dark:bg-brand-900/10 cursor-default' : 'hover:bg-gray-50 dark:hover:bg-gray-800/50'
                    }`}
                  >
                    <span className={`truncate ${isCurrent ? 'font-semibold text-brand-700 dark:text-brand-400' : 'text-gray-600 dark:text-gray-300'}`}>
                      {isCurrent && '✓ '}{m.name}
                    </span>
                    <span className="text-gray-400 dark:text-gray-500 tabular-nums flex-shrink-0">
                      {Math.round(m_macros.cal)} kcal · {Math.round(m_macros.carb)}C · {Math.round(m_macros.prot)}P · {Math.round(m_macros.fat)}F
                    </span>
                  </button>
                )
              })}
              <p className="px-2.5 py-1.5 text-[11px] text-gray-400 bg-gray-50 dark:bg-gray-800/50">
                Tap an option to switch this meal to it — every option here is scaled to the same calorie tier, so any of them are safe to swap in for each other.
              </p>
            </div>
          )}

          {isExpanded && currentId && (
            <div onClick={e => e.stopPropagation()}>
              <TierIngredientList
                mealId={currentId}
                mealMap={mealMap}
                tier={tier}
                overrides={overridesForSlot}
                templateOverridesForSlot={templateOverridesForSlot}
                library={library}
                libraryById={libraryById}
                ingredientSwapsMap={ingredientSwapsMap}
                dietaryRequirements={client.dietary_requirements}
                onQtyChange={(ingId, val) => slotHandlers.changeQty(slotKey, ingId, val)}
                onRemove={ingId => slotHandlers.remove(slotKey, ingId)}
                onRestore={ingId => slotHandlers.restore(slotKey, ingId)}
                onAdd={newIng => slotHandlers.add(slotKey, newIng)}
                onRemoveAdded={addedId => slotHandlers.removeAdded(slotKey, addedId)}
                onSwap={(ing, altLibIng) => slotHandlers.swap(slotKey, ing, altLibIng)}
                onRevertAll={() => slotHandlers.revertAll(slotKey)}
                onToggleStatic={ing => toggleIngredientStatic(currentId, ing)}
                onStaticQtyChange={(ing, qty) => updateStaticIngredientQty(currentId, ing, qty)}
                onApplyToSchedule={() => applyEditToSchedule(slotKey)}
                canApplyToSchedule={!!activeTemplateId && !isOverridden}
                applyingToSchedule={applyingToSchedule === slotKey}
              />
            </div>
          )}
        </div>
      </div>
    )
  }

  if (loading) return <LoadingSpinner size="lg" className="py-12" />

  return (
    <div className="space-y-5 max-w-4xl">

      <MealHistoryPanel clientId={client.id} dietaryRequirements={client.dietary_requirements || []} mealsByCategory={mealsByCategory} />

      {(mealSwapAcks.length > 0 || everydayReviews.length > 0 || weekNeedsReview) && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10 px-4 py-3 space-y-2">
          {weekNeedsReview && (
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-amber-800 dark:text-amber-300">
                Client swapped a meal for week {effectiveWeek} — check the quantities below still fit their targets.
              </p>
              <button
                onClick={async () => {
                  setWeekNeedsReview(false)
                  if (assignment && effectiveWeek != null) {
                    await supabase.from('client_week_meals').update({ needs_coach_review: false }).eq('assignment_id', assignment.id).eq('week_number', effectiveWeek)
                  }
                }}
                className="text-xs font-medium text-amber-700 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-200 whitespace-nowrap flex-shrink-0"
              >
                Got it
              </button>
            </div>
          )}
          {mealSwapAcks.map(row => (
            <div key={row.id} className="flex items-center justify-between gap-3">
              <p className="text-sm text-amber-800 dark:text-amber-300">
                {row.resolution === 'needs_review'
                  ? <><span className="font-medium">{row.meals?.name || 'A meal'}</span> needs a swap rule for "{row.dislike_name}" — no fix defined yet</>
                  : <><span className="font-medium">{row.meals?.name || 'A meal'}</span> was auto-swapped for "{row.dislike_name}" — check the macros still work</>}
              </p>
              <button
                onClick={() => acknowledgeMealSwap(row.id)}
                className="text-xs font-medium text-amber-700 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-200 whitespace-nowrap flex-shrink-0"
              >
                Got it
              </button>
            </div>
          ))}
          {everydayReviews.map(row => (
            <div key={row.id} className="flex items-center justify-between gap-3">
              <p className="text-sm text-amber-800 dark:text-amber-300">
                Client changed their everyday <span className="font-medium">{EVERYDAY_LABELS[row.slot_type] || 'meal'}</span> to <span className="font-medium">{row.meal?.name || 'a meal'}</span> — check it still fits their daily macros
              </p>
              <button
                onClick={() => acknowledgeEverydayReview(row.id)}
                className="text-xs font-medium text-amber-700 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-200 whitespace-nowrap flex-shrink-0"
              >
                Got it
              </button>
            </div>
          ))}
        </div>
      )}

      {!assignment && !showForm && (
        <div className="card text-center py-12">
          <p className="text-gray-400 dark:text-gray-500 text-sm mb-4">No meal plan assigned yet.</p>
          {planGroups.length === 0
            ? <p className="text-xs text-gray-400">Generate a 20-week plan from the Templates page first.</p>
            : <button onClick={() => setShowForm(true)} className="btn-primary">Assign Meal Plan</button>}
        </div>
      )}

      {assignment && !planGroup && !showForm && (
        <div className="card text-center py-12">
          <p className="text-gray-500 dark:text-gray-400 text-sm mb-1">
            This client was assigned to "{assignment.plan_group_name || 'a plan'}", but that plan no longer exists
          </p>
          <p className="text-xs text-gray-400 mb-4">It was probably deleted from the Templates page. Assign a different plan to fix this.</p>
          <div className="flex items-center justify-center gap-3">
            <button onClick={() => setShowForm(true)} className="btn-primary">Assign a Plan</button>
            <button onClick={handleRemove} className="btn-secondary">Clear assignment</button>
          </div>
        </div>
      )}

      {showForm && (
        <form onSubmit={handleAssign} className="card space-y-4">
          <h3 className="font-semibold text-gray-900 dark:text-white">{assignment ? 'Change Meal Plan' : 'Assign Meal Plan'}</h3>
          <div>
            <label className="label">Plan</label>
            <select className="input" required value={form.plan_group_id}
              onChange={e => setForm(f => ({ ...f, plan_group_id: e.target.value }))}>
              <option value="">Select a plan…</option>
              {planGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Calorie target (kcal/day)</label>
              <select className="input" value={form.calorie_target} onChange={e => setForm(f => ({ ...f, calorie_target: e.target.value }))}>
                <option value="">Select a tier…</option>
                {CALORIE_TIERS.map(t => <option key={t} value={t}>{t} kcal</option>)}
              </select>
              {!assignment && form.calorie_target && (
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Estimated maintenance for week 1 — adjust from here based on their weigh-ins.</p>
              )}
            </div>
            <div>
              <label className="label">Starting week</label>
              <select className="input" value={form.starting_week} onChange={e => setForm(f => ({ ...f, starting_week: e.target.value }))}>
                <option value="">Follow plan's current week</option>
                {Array.from({ length: 20 }, (_, i) => <option key={i + 1} value={i + 1}>Week {i + 1}</option>)}
              </select>
            </div>
          </div>
          {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={saving || !form.plan_group_id} className="btn-primary">{saving ? 'Saving…' : assignment ? 'Update' : 'Assign Plan'}</button>
            <button type="button" onClick={() => setShowForm(false)} className="btn-secondary">Cancel</button>
          </div>
        </form>
      )}

      {assignment && planGroup && (
        <>
          {/* Plan header */}
          <div className="card space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-semibold text-gray-900 dark:text-white">{assignment.plan_group_name || planGroup.name}</h3>
                {!editingCalorie && (
                  <div className="mt-0.5 space-y-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm text-gray-500 dark:text-gray-400">{assignment.calorie_target ? `${assignment.calorie_target} kcal / day` : 'No calorie target set'}</p>
                      <button onClick={() => { setCalorieDraft(assignment.calorie_target || ''); setEditingCalorie(true) }} className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 font-medium">Edit</button>
                    </div>
                    {!assignment.calorie_target && (
                      <CalorieSuggestionPanel client={client} currentTarget={null} compact />
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-3 flex-shrink-0">
                <button onClick={() => { setForm({ plan_group_id: assignment.plan_group_id, calorie_target: assignment.calorie_target || '', starting_week: '' }); setShowForm(true); setShowOverride(false) }} className="text-xs text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 font-medium">Change plan</button>
                <button onClick={handleRemove} className="text-xs text-red-400 hover:text-red-600 font-medium">Remove</button>
              </div>
            </div>

            {editingCalorie && (
              <div className="space-y-2 p-3 rounded-xl bg-gray-50 dark:bg-gray-800/40">
                <div className="flex items-center gap-2">
                  <input
                    type="number" onFocus={e => e.target.select()} min="0" step="25" autoFocus
                    className="input py-1.5 w-32"
                    value={calorieDraft}
                    onChange={e => setCalorieDraft(e.target.value)}
                    placeholder="e.g. 1800"
                  />
                  <span className="text-sm text-gray-400">kcal/day</span>
                  <button onClick={saveCalorieTarget} disabled={savingCalorie} className="btn-primary py-1.5 px-3 text-xs">{savingCalorie ? 'Saving…' : 'Save'}</button>
                  <button onClick={() => setEditingCalorie(false)} className="text-xs text-gray-400 hover:text-gray-700 dark:hover:text-gray-300">Cancel</button>
                </div>
                <CalorieSuggestionPanel
                  client={client}
                  currentTarget={assignment.calorie_target}
                  onApply={v => setCalorieDraft(String(v))}
                />
              </div>
            )}

            <div className="flex items-center gap-5 py-3 px-4 rounded-xl bg-pink-50/60 dark:bg-pink-900/10">
              <div className="text-center">
                <p className="text-4xl font-bold text-brand-600 dark:text-brand-400">{effectiveWeek ?? '—'}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 uppercase tracking-wide">Week</p>
              </div>
              <div className="flex-1 min-w-0 space-y-1">
                {isOverridden ? (
                  <>
                    <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Week {assignment.week_override} <span className="text-xs font-normal text-orange-500">(individual override)</span></p>
                    <p className="text-xs text-gray-400">Plan is on Week {globalWeek}</p>
                    <button onClick={handleClearOverride} className="text-xs text-brand-500 hover:text-brand-700 font-medium">Clear &rarr; follow plan (Week {globalWeek})</button>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Following plan — same week as all clients</p>
                    <button onClick={() => { setOverrideWeek(globalWeek ?? 1); setShowOverride(true) }} className="text-xs text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 font-medium">Put on a different week</button>
                  </>
                )}
              </div>
            </div>

            {showOverride && (
              <form onSubmit={handleSaveOverride} className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-orange-50 dark:bg-orange-900/10 border border-orange-100 dark:border-orange-900/20">
                <span className="text-sm text-gray-700 dark:text-gray-300 whitespace-nowrap">Put on week:</span>
                <select className="input py-1" value={overrideWeek} onChange={e => setOverrideWeek(e.target.value)}>
                  {Array.from({ length: 20 }, (_, i) => <option key={i + 1} value={i + 1}>Week {i + 1}</option>)}
                </select>
                <button type="submit" className="btn-primary py-1.5 px-3 text-sm">Save</button>
                <button type="button" onClick={() => setShowOverride(false)} className="text-sm text-gray-400 hover:text-gray-700">Cancel</button>
              </form>
            )}
          </div>

          {/* All meals — one block, shown as photo cards */}
          <div className="card space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                  Week {effectiveWeek} meals
                </h3>
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Follows the master plan — change any meal for this client only</p>
              </div>
              <div className="flex items-center gap-2 flex-wrap justify-end">
                {notifyResult.plan && <span className="text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap">{notifyResult.plan}</span>}
                <button onClick={() => handleNotifyClient('plan')} disabled={notifying === 'plan'} className="btn-secondary text-xs py-1.5 px-3 whitespace-nowrap">
                  {notifying === 'plan' ? 'Notifying…' : 'Notify client of changes'}
                </button>
                <button onClick={handleRepeatLastWeek} disabled={repeating || effectiveWeek == null} className="btn-secondary text-xs py-1.5 px-3 whitespace-nowrap">
                  {repeating ? 'Loading…' : `← Repeat Week ${effectiveWeek != null && effectiveWeek > 1 ? effectiveWeek - 1 : 20}`}
                </button>
              </div>
            </div>

            {swapRuleSaved && (
              <div className="px-3 py-2 rounded-lg bg-green-50 dark:bg-green-900/10 border border-green-100 dark:border-green-900/20">
                <p className="text-xs font-medium text-green-700 dark:text-green-400">{swapRuleSaved}</p>
              </div>
            )}

            <div className="space-y-5">
              {renderCategoryGroup('breakfast', 'Breakfast', MEAL_SLOTS.slice(0, 2).map(slot => renderSlotCard(slot.key, slot.label, slot.cat)), ['breakfast1', 'breakfast2'])}
              {renderCategoryGroup('lunch', 'Lunch', MEAL_SLOTS.slice(2, 4).map(slot => renderSlotCard(slot.key, slot.label, slot.cat)), ['lunch1', 'lunch2'])}
              {renderCategoryGroup('pre_workout', 'Pre-workout', renderSlotCard('preworkout', 'Pre-workout', 'pre_workout', 'preworkout_static', 'preworkout_meal_id'))}
              {renderCategoryGroup('dinner', 'Dinner', MEAL_SLOTS.slice(4).map(slot => renderSlotCard(slot.key, slot.label, slot.cat)), ['dinner1', 'dinner2'])}
              {renderCategoryGroup('evening_snack', 'Evening Snack', renderSlotCard('evening_snack', 'Evening snack', 'evening_snack', 'evening_snack_static', 'evening_snack_meal_id'))}
            </div>

            {slotsDirty && (
              <div className="pt-2 border-t border-gray-100 dark:border-gray-800 space-y-2">
                {slotsError && (
                  <p className="text-sm font-medium text-red-500">{slotsError}</p>
                )}
                <div className="flex items-center gap-3">
                  <button onClick={handleSaveSlots} disabled={savingSlots} className="btn-primary py-1.5 px-4 text-sm">{savingSlots ? 'Saving…' : 'Save meal changes'}</button>
                  <button onClick={() => { setEditedSlots({ ...templateSlots }); setIngredientOverrides({}); setRemovedSlots(assignment?.removed_meal_slots || []); setSlotsDirty(false); setSlotsError('') }} className="text-sm text-gray-400 hover:text-gray-700">Reset to template</button>
                </div>
              </div>
            )}

            {staticDirty && (
              <div className="pt-2 border-t border-gray-100 dark:border-gray-800 space-y-2">
                {staticError && <p className="text-sm font-medium text-red-500">{staticError}</p>}
                <div className="flex items-center gap-3">
                  <button onClick={handleSaveStaticMeals} disabled={savingStatic} className="btn-primary py-1.5 px-4 text-sm">{savingStatic ? 'Saving…' : 'Save static meals'}</button>
                  <button onClick={() => { setStaticFlags({ preworkout_static: !!assignment?.preworkout_static, evening_snack_static: !!assignment?.evening_snack_static }); setStaticDirty(false); setStaticError('') }} className="text-sm text-gray-400 hover:text-gray-700">Cancel</button>
                </div>
              </div>
            )}
          </div>

          {/* Daily totals */}
          {(option1Total.cal > 0 || option2Total.cal > 0 || assignment?.calorie_target) && (
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                  Daily total <span className="font-normal text-gray-400">(Option 1)</span>
                </span>
                <div className="text-right">
                  <p className="text-xl font-bold text-gray-900 dark:text-white">{Math.round(option1Total.cal)} kcal</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">{Math.round(option1Total.carb)}g C &middot; {Math.round(option1Total.prot)}g P &middot; {Math.round(option1Total.fat)}g F</p>
                </div>
              </div>
              {targetStatus(option1Total)}
              {renderRemaining(option1Total)}

              {option2Subtotal.cal > 0 && (
                <>
                  <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-gray-800">
                    <span className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                      Daily total <span className="font-normal text-gray-400">(Option 2)</span>
                    </span>
                    <div className="text-right">
                      <p className="text-xl font-bold text-gray-900 dark:text-white">{Math.round(option2Total.cal)} kcal</p>
                      <p className="text-xs text-gray-400 dark:text-gray-500">{Math.round(option2Total.carb)}g C &middot; {Math.round(option2Total.prot)}g P &middot; {Math.round(option2Total.fat)}g F</p>
                    </div>
                  </div>
                  {targetStatus(option2Total)}
                  {renderRemaining(option2Total)}
                </>
              )}

              {assignment?.calorie_target && (
                <div className="flex items-center justify-between text-sm pt-2 border-t border-gray-100 dark:border-gray-800">
                  <span className="text-gray-500 dark:text-gray-400">Target</span>
                  <span className="font-medium text-gray-900 dark:text-white">
                    {assignment.calorie_target} kcal
                    {client.current_carbs ? ` · ${client.current_carbs}g C` : ''}
                    {client.current_protein ? ` · ${client.current_protein}g P` : ''}
                    {client.current_fat ? ` · ${client.current_fat}g F` : ''}
                  </span>
                </div>
              )}

              {suggestion1 && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/15 border border-amber-100 dark:border-amber-900/30">
                  <p className="text-xs font-semibold text-amber-700 dark:text-amber-400 mb-1">Suggestion (Option 1)</p>
                  <p className="text-sm text-amber-800 dark:text-amber-300">{suggestion1.text}</p>
                  <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">{suggestion1.detail}</p>
                </div>
              )}
              {suggestion2 && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/15 border border-amber-100 dark:border-amber-900/30">
                  <p className="text-xs font-semibold text-amber-700 dark:text-amber-400 mb-1">Suggestion (Option 2)</p>
                  <p className="text-sm text-amber-800 dark:text-amber-300">{suggestion2.text}</p>
                  <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">{suggestion2.detail}</p>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* Everyday meals — the coach can set any of the 5 slots directly at any time (same "Change
          meal" picker used throughout), and the client can pick any of them directly too — nothing
          here needs coach approval before it takes effect. */}
      <div className="card space-y-3">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-semibold text-gray-900 dark:text-white">Everyday Meals</h3>
            <div className="flex flex-col items-end gap-1 flex-shrink-0">
              <button onClick={() => handleNotifyClient('everyday')} disabled={notifying === 'everyday'} className="btn-secondary text-xs py-1.5 px-3 whitespace-nowrap">
                {notifying === 'everyday' ? 'Notifying…' : 'Notify client of changes'}
              </button>
              {notifyResult.everyday && <span className="text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap">{notifyResult.everyday}</span>}
            </div>
          </div>

          <div className="space-y-2">
            {EVERYDAY_SLOT_ORDER.map(slotKey => renderEverydaySlot(slotKey))}
          </div>

          {everydayDailyTotal.cal > 0 && (
            <div className="pt-2 border-t border-gray-100 dark:border-gray-800 space-y-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-gray-700 dark:text-gray-300">
                <span className="flex-1">Daily total</span>
                <span className="tabular-nums w-16 text-right">{Math.round(everydayDailyTotal.cal)} kcal</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.carb.text}`}>{Math.round(everydayDailyTotal.carb)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.prot.text}`}>{Math.round(everydayDailyTotal.prot)}g</span>
                <span className={`tabular-nums w-10 text-right ${MACRO_META.fat.text}`}>{Math.round(everydayDailyTotal.fat)}g</span>
              </div>
              {dailyMacroTargets && (
                <div className="flex items-center gap-2 text-xs text-gray-400 dark:text-gray-500">
                  <span className="flex-1">Target</span>
                  <span className="tabular-nums w-16 text-right">{Math.round(dailyMacroTargets.cal)} kcal</span>
                  <span className={`tabular-nums w-10 text-right ${MACRO_META.carb.text}`}>{Math.round(dailyMacroTargets.carbs_g)}g</span>
                  <span className={`tabular-nums w-10 text-right ${MACRO_META.prot.text}`}>{Math.round(dailyMacroTargets.protein_g)}g</span>
                  <span className={`tabular-nums w-10 text-right ${MACRO_META.fat.text}`}>{Math.round(dailyMacroTargets.fat_g)}g</span>
                </div>
              )}
              {dailyMacroTargets && (() => {
                const color = deviationColor(everydayDailyTotal.cal, dailyMacroTargets.cal)
                return (
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <span className={`flex-1 ${color}`}>Remaining to target</span>
                    <span className={`tabular-nums w-16 text-right ${color}`}>{formatSigned(everydayRemaining.cal)} kcal</span>
                    <span className={`tabular-nums w-10 text-right ${MACRO_META.carb.text}`}>{formatSigned(everydayRemaining.carb)}g</span>
                    <span className={`tabular-nums w-10 text-right ${MACRO_META.prot.text}`}>{formatSigned(everydayRemaining.prot)}g</span>
                    <span className={`tabular-nums w-10 text-right ${MACRO_META.fat.text}`}>{formatSigned(everydayRemaining.fat)}g</span>
                  </div>
                )
              })()}
            </div>
          )}

          {everydayDirty && (
            <div className="flex items-center gap-3 pt-1 border-t border-gray-100 dark:border-gray-800">
              <button onClick={saveEverydayOverrides} disabled={savingEveryday} className="btn-primary py-1.5 px-3 text-xs">
                {savingEveryday ? 'Saving…' : 'Save quantity changes'}
              </button>
            </div>
          )}
      </div>

      {/* Plan history */}
      {pastAssignments.length > 0 && (
        <div className="card space-y-3">
          <h3 className="font-semibold text-gray-900 dark:text-white text-sm">Plan History</h3>
          <div className="divide-y divide-gray-100 dark:divide-gray-800">
            {pastAssignments.map(p => {
              const start = p.start_date
                ? new Date(p.start_date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
                : p.created_at
                  ? new Date(p.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
                  : '—'
              const end = p.ended_at
                ? new Date(p.ended_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
                : 'Removed'
              return (
                <div key={p.id} className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate">
                      {p.plan_group_name || 'Unnamed plan'}
                    </p>
                    <p className="text-xs text-gray-400 mt-0.5">{start} → {end}</p>
                  </div>
                  {p.calorie_target && (
                    <span className="text-xs text-gray-400 flex-shrink-0">{p.calorie_target} kcal</span>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

const TRAINING_BLOCKS = [
  { key: 'Block 1', label: 'Block 1' },
  { key: 'Block 2', label: 'Block 2' },
  { key: 'Block 3', label: 'Block 3' },
]
const TRAINING_DAY_ORDER = ['5 Day', '4 Day', '3 Day']

function getProgBlock(name) {
  for (const b of TRAINING_BLOCKS) { if (name?.includes(b.key)) return b.key }
  return null
}
function getProgDays(name) {
  for (const d of TRAINING_DAY_ORDER) { if (name?.startsWith(d)) return d }
  return null
}

const WEEK_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

// If a training block's day label is literally "Rest" or "Active Rest",
// that day should land on the client's schedule as a rest day (not a
// workout with zero exercises) — this tells the two apart and, for active
// rest specifically, flags that cardio still needs picking for that day.
function restKind(label) {
  const l = (label || '').trim().toLowerCase()
  if (l === 'active rest' || l === 'active rest day') return 'active_rest'
  if (l === 'rest' || l === 'rest day') return 'rest'
  return null
}

function TrainingTab({ client, coachId, onSaved }) {
  const [programs, setPrograms] = useState([])
  const [assignment, setAssignment] = useState(null)
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  // The assign/change form lives at the top of the page, but "Change" is clicked from the
  // current-programme card further down — without this, clicking it looked like nothing
  // happened, since the form appeared off-screen above the fold.
  const assignFormRef = useRef(null)
  useEffect(() => {
    if (showForm) assignFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [showForm])
  const [form, setForm] = useState({ block: '', days: '' })
  const [saving, setSaving] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [liftOptions, setLiftOptions] = useState([])
  const [topLiftOverride, setTopLiftOverride] = useState([
    client.top_lifts?.[0]?.name || '',
    client.top_lifts?.[1]?.name || '',
    client.top_lifts?.[2]?.name || '',
  ])
  const [savingLifts, setSavingLifts] = useState(false)
  // Bridges the "assigned training block" summary card below to ClientWeeklyPlan's own
  // populate/re-populate logic, so there's one box for the assigned block instead of two.
  const weeklyPlanRef = useRef(null)
  const [populateInfo, setPopulateInfo] = useState(null)

  async function load() {
    const [{ data: progs }, { data: asgn }] = await Promise.all([
      supabase.from('training_programs').select('*').eq('coach_id', coachId).order('name'),
      supabase.from('client_training_assignments')
        .select('*, training_programs(name, weeks_total, top_lifts)')
        .eq('client_id', client.id)
        .eq('active', true)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])
    setPrograms(progs || [])
    setAssignment(asgn || null)

    // Exercises from the shared training block, plus any this client has of their own via
    // "Customize just for this client" (a day broken off into its own workout, living in
    // workout_exercises rather than the block's own session_exercises) — without this second
    // source, a lift the coach only just added through that per-client customization could never
    // be picked here at all.
    const [{ data: exSessions }, { data: customItems }] = await Promise.all([
      asgn?.program_id
        ? supabase.from('training_sessions').select('session_exercises(name)').eq('program_id', asgn.program_id)
        : Promise.resolve({ data: [] }),
      supabase.from('client_schedule_items').select('workout_id').eq('client_id', client.id).eq('item_type', 'workout').not('workout_id', 'is', null),
    ])
    const customWorkoutIds = [...new Set((customItems || []).map(i => i.workout_id).filter(Boolean))]
    const { data: customExercises } = customWorkoutIds.length > 0
      ? await supabase.from('workout_exercises').select('name').in('workout_id', customWorkoutIds)
      : { data: [] }
    setLiftOptions([...new Set([
      ...(exSessions || []).flatMap(s => (s.session_exercises || []).map(e => e.name)),
      ...(customExercises || []).map(e => e.name),
    ].filter(Boolean))].sort())

    setLoading(false)
  }

  useEffect(() => { load() }, [client.id])

  const hasSavedOverride = (client.top_lifts || []).some(l => l?.name)
  const blockTopLifts = (assignment?.training_programs?.top_lifts || []).filter(l => l?.name).map(l => l.name)
  const blockDefaults = [blockTopLifts[0] || '', blockTopLifts[1] || '', blockTopLifts[2] || '']
  // True whenever the fields currently differ from the block's own lifts —
  // whether that's a saved override or just an unsaved edit in progress.
  const hasLocalOverride = blockTopLifts.length > 0 && topLiftOverride.some((v, i) => v !== blockDefaults[i])

  // Keep the fields showing something meaningful even without an override:
  // the client's saved override if there is one, otherwise the block's own
  // defaults — so the coach always sees what will actually be used.
  useEffect(() => {
    if (loading) return
    setTopLiftOverride(hasSavedOverride
      ? [client.top_lifts?.[0]?.name || '', client.top_lifts?.[1]?.name || '', client.top_lifts?.[2]?.name || '']
      : blockDefaults
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, hasSavedOverride, JSON.stringify(client.top_lifts), JSON.stringify(blockTopLifts)])

  async function saveTopLifts() {
    setSavingLifts(true)
    await supabase.from('clients').update({
      top_lifts: topLiftOverride.filter(n => n.trim()).map(name => ({ name: name.trim() })),
    }).eq('id', client.id)
    setSavingLifts(false)
    onSaved?.()
  }

  async function revertTopLifts() {
    setTopLiftOverride(blockDefaults)
    if (!hasSavedOverride) return
    setSavingLifts(true)
    await supabase.from('clients').update({ top_lifts: [] }).eq('id', client.id)
    setSavingLifts(false)
    onSaved?.()
  }

  const selectedProgram = programs.find(p =>
    p.name?.startsWith(form.days) && p.name?.includes(form.block)
  )
  const availableDays = TRAINING_DAY_ORDER.filter(d =>
    programs.some(p => p.name?.startsWith(d) && p.name?.includes(form.block))
  )

  async function handleAssign(e) {
    e.preventDefault()
    if (!selectedProgram) return
    setSaving(true)
    await supabase.from('client_training_assignments').update({ active: false }).eq('client_id', client.id)
    const today = new Date().toISOString().split('T')[0]
    await supabase.from('client_training_assignments').insert({
      client_id: client.id,
      coach_id: coachId,
      program_id: selectedProgram.id,
      program_name: selectedProgram.name,
      active: true,
      start_date: today,
    })

    // Auto-populate client's weekly schedule from the assigned program.
    // Only replaces 'workout' type items — cardio, HIIT, and rest entries are preserved.
    await supabase.from('client_schedule_items')
      .delete().eq('client_id', client.id).eq('item_type', 'workout')
    const { data: sessions } = await supabase
      .from('training_sessions').select('id, name, workout_id')
      .eq('program_id', selectedProgram.id).eq('week_number', 1)
    const seenDays = new Set()
    const toInsert = []
    const restDays = []
    for (const s of (sessions || [])) {
      const day = WEEK_DAYS.find(d => s.name === d || s.name.startsWith(d + ' ') || s.name.startsWith(d + '—') || s.name.startsWith(d + ' —'))
      if (!day || seenDays.has(day)) continue
      seenDays.add(day)
      const label = s.name === day ? day : s.name.slice(day.length).replace(/^[\s–—\-]+/, '').trim() || day
      const kind = restKind(label)
      if (kind) {
        restDays.push(day)
        toInsert.push({ client_id: client.id, coach_id: coachId, day_of_week: day, item_type: 'rest', custom_label: kind === 'active_rest' ? 'Active Rest Day' : 'Rest Day', order_index: 0 })
      } else {
        toInsert.push({ client_id: client.id, coach_id: coachId, day_of_week: day, item_type: 'workout', workout_id: s.workout_id || null, custom_label: label, order_index: 0 })
      }
    }
    if (restDays.length > 0) {
      await supabase.from('client_schedule_items')
        .delete().eq('client_id', client.id).eq('item_type', 'rest').in('day_of_week', restDays)
    }
    if (toInsert.length > 0) await supabase.from('client_schedule_items').insert(toInsert)

    setSaving(false)
    setShowForm(false)
    setReloadKey(k => k + 1)
    load()
  }

  async function handleRemove() {
    if (!confirm('Remove training assignment?')) return
    await supabase.from('client_training_assignments').update({ active: false }).eq('client_id', client.id)
    load()
  }


  if (loading) return <LoadingSpinner size="lg" className="py-12" />

  const prog = assignment?.training_programs

  return (
    <div className="space-y-5 max-w-2xl">
      {!assignment && !showForm && (
        <div className="card text-center py-12">
          <p className="text-gray-400 dark:text-gray-500 text-sm mb-4">No training programme assigned.</p>
          {programs.length === 0
            ? <p className="text-xs text-gray-400">Create a training programme from the Training page first.</p>
            : <button onClick={() => setShowForm(true)} className="btn-primary">Assign Programme</button>}
        </div>
      )}

      {showForm && (
        <form ref={assignFormRef} onSubmit={handleAssign} className="card space-y-4">
          <h3 className="font-semibold text-gray-900 dark:text-white">{assignment ? 'Change Programme' : 'Assign Training Programme'}</h3>
          <div>
            <label className="label">Block</label>
            <select className="input" required value={form.block} onChange={e => setForm(f => ({ ...f, block: e.target.value, days: '' }))}>
              <option value="">Select a block…</option>
              {TRAINING_BLOCKS.filter(b => programs.some(p => p.name?.includes(b.key))).map(b => (
                <option key={b.key} value={b.key}>{b.label}</option>
              ))}
            </select>
          </div>
          {form.block && (
            <div>
              <label className="label">Training days per week</label>
              <select className="input" required value={form.days} onChange={e => setForm(f => ({ ...f, days: e.target.value }))}>
                <option value="">Select training days…</option>
                {availableDays.map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          )}
          <div className="flex gap-3">
            <button type="submit" disabled={saving || !selectedProgram} className="btn-primary">{saving ? 'Saving…' : 'Assign'}</button>
            <button type="button" onClick={() => setShowForm(false)} className="btn-secondary">Cancel</button>
          </div>
        </form>
      )}

      {assignment && prog && (
        <div className="card space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div className="min-w-0">
              <h3 className="font-semibold text-gray-900 dark:text-white truncate">{assignment.program_name || prog.name}</h3>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1">
                <p className="text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">{prog.weeks_total ?? 12}-week block · Started</p>
                <input
                  type="date"
                  defaultValue={assignment.start_date || assignment.created_at.split('T')[0]}
                  className="text-sm text-gray-500 dark:text-gray-400 bg-transparent border-b border-gray-300 dark:border-gray-600 focus:outline-none focus:border-brand-500 cursor-pointer"
                  onChange={async e => {
                    const val = e.target.value
                    if (!val) return
                    await supabase.from('client_training_assignments').update({ start_date: val }).eq('id', assignment.id)
                    setAssignment(prev => ({ ...prev, start_date: val }))
                  }}
                />
              </div>
            </div>
            <div className="flex items-center flex-wrap gap-x-3 gap-y-1.5 flex-shrink-0">
              {populateInfo?.assignedProgram && (
                <button
                  onClick={() => weeklyPlanRef.current?.populate()}
                  disabled={populateInfo.populating}
                  className="text-xs text-brand-500 hover:text-brand-700 font-medium whitespace-nowrap disabled:opacity-50"
                >
                  {populateInfo.populating ? 'Populating…' : populateInfo.hasAnySchedule ? 'Re-populate schedule' : 'Populate schedule'}
                </button>
              )}
              <Link to={`/coach/training/${assignment.program_id}`} className="text-xs text-brand-500 hover:text-brand-700 font-medium whitespace-nowrap">Edit exercises</Link>
              <button onClick={() => { setForm({ block: getProgBlock(assignment.program_name) || '', days: getProgDays(assignment.program_name) || '' }); setShowForm(true) }} className="text-xs text-brand-500 hover:text-brand-700 font-medium whitespace-nowrap">Change</button>
              <button onClick={handleRemove} className="text-xs text-red-400 hover:text-red-600 font-medium whitespace-nowrap">Remove</button>
            </div>
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500 -mt-2">
            If more than one block shares this name, use "Edit exercises" here rather than the Training list — it always opens the exact block assigned to this client.
            {populateInfo?.assignedProgram && ` This block has ${(populateInfo.assignedProgram.training_sessions || []).length} sessions · ${populateInfo.matchedDays} days matched.`}
          </p>

          {(() => {
            const blockTotal = prog.weeks_total ?? 12
            const blockStart = assignment.start_date || assignment.created_at.split('T')[0]
            const weeksElapsed = Math.floor((Date.now() - new Date(blockStart).getTime()) / (7 * 24 * 60 * 60 * 1000))
            if (weeksElapsed < blockTotal) return null
            return (
              <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10 px-4 py-3">
                <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">Block complete — time to change</p>
                <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">This client has completed the {blockTotal}-week block. Assign a new programme when ready.</p>
              </div>
            )
          })()}
        </div>
      )}

      <ClientWeeklyPlan ref={weeklyPlanRef} key={reloadKey} clientId={client.id} coachId={coachId} assignment={assignment} onPopulateInfo={setPopulateInfo} />

      <div className="card space-y-4">
        <div>
          <h3 className="font-semibold text-gray-900 dark:text-white">Top 3 Lifts</h3>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Client will log weight and reps for these in their weekly check-in.</p>
        </div>

        {!assignment ? (
          <p className="text-xs text-gray-400 dark:text-gray-500">
            No training block assigned yet — set lifts for this client below, or assign a training block further down that has them configured.
          </p>
        ) : blockTopLifts.length > 0 ? (
          topLiftOverride.some(n => !n) && (
            <div className="rounded-lg bg-brand-50 dark:bg-brand-900/20 border border-brand-100 dark:border-brand-800/40 px-3 py-2.5">
              <p className="text-xs text-brand-700 dark:text-brand-300">
                Pulled automatically from the assigned training block: <span className="font-medium">{blockTopLifts.join(', ')}</span>.
                {hasSavedOverride ? ' Overridden below for this client.' : ' Shown below — change any of them if you want something different for this client.'}
              </p>
            </div>
          )
        ) : (
          <div className="rounded-lg bg-amber-50 dark:bg-amber-900/10 border border-amber-200 dark:border-amber-800/40 px-3 py-2.5 space-y-1.5">
            <p className="text-xs text-amber-700 dark:text-amber-400">
              This client is assigned to <span className="font-medium">{assignment.program_name || prog?.name}</span>, and that exact block has no top lifts saved on it — set them just for this client below, or fix it at the source:
            </p>
            <Link to={`/coach/training/${assignment.program_id}`} className="text-xs font-medium text-brand-600 dark:text-brand-400 hover:underline">
              Open "{assignment.program_name || prog?.name}" to set its top lifts →
            </Link>
          </div>
        )}
        {[0, 1, 2].map(i => {
          // The currently-set lift stays selectable even if it's not among this block's exercise
          // names (e.g. it was set before the exercise was renamed/removed, or came from a
          // free-typed override) — otherwise the <select> just shows blank, since a value with no
          // matching <option> silently deselects rather than falling back to the saved name.
          const current = topLiftOverride[i]
          const liftSelectOptions = current && !liftOptions.includes(current) ? [current, ...liftOptions] : liftOptions
          return (
          <div key={i}>
            <label className="label">Lift {i + 1} {blockTopLifts.length > 0 && <span className="text-gray-400 font-normal">(override)</span>}</label>
            {liftOptions.length > 0 ? (
              <select
                className="input"
                value={topLiftOverride[i]}
                onChange={e => setTopLiftOverride(prev => prev.map((v, j) => j === i ? e.target.value : v))}
              >
                <option value="">— Select exercise —</option>
                {liftSelectOptions.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            ) : (
              <input
                className="input"
                type="text"
                value={topLiftOverride[i]}
                onChange={e => setTopLiftOverride(prev => prev.map((v, j) => j === i ? e.target.value : v))}
                placeholder={['e.g. Squat', 'e.g. Bench Press', 'e.g. Deadlift'][i]}
              />
            )}
          </div>
          )
        })}
        <div className="flex items-center gap-3">
          <button type="button" onClick={saveTopLifts} disabled={savingLifts} className="btn-primary py-1.5 px-4 text-sm">
            {savingLifts ? 'Saving…' : 'Save'}
          </button>
          {hasLocalOverride && (
            <button
              type="button"
              onClick={revertTopLifts}
              disabled={savingLifts}
              className="text-xs text-brand-600 dark:text-brand-400 hover:underline"
            >
              Revert to the training block's original lifts
            </button>
          )}
        </div>
      </div>

    </div>
  )
}

const CHECKIN_PHOTO_ANGLES = [
  { key: 'front', label: 'Front' },
  { key: 'back',  label: 'Back' },
  { key: 'left',  label: 'Left side' },
  { key: 'right', label: 'Right side' },
]

function CheckinsTab({ clientId, collectMeasurements, client }) {
  const [checkins, setCheckins] = useState([])
  const [loading, setLoading] = useState(true)
  const [lightbox, setLightbox] = useState(null)
  // Lets a swipe started anywhere on the Progress History row (including over the pinned
  // columns, which aren't themselves a scroll container) drag the scrollable columns alongside
  // it — without this, only a touch that happened to land exactly on that narrow scrollable
  // sliver did anything, which on a phone is easy to miss entirely depending on how many extra
  // columns a given client has.
  const historyScrollRef = useRef(null)
  const historyTouchRef = useRef(null)
  function handleHistoryTouchStart(e) {
    historyTouchRef.current = { x: e.touches[0].clientX, scrollLeft: historyScrollRef.current?.scrollLeft || 0 }
  }
  function handleHistoryTouchMove(e) {
    if (!historyTouchRef.current || !historyScrollRef.current) return
    const dx = e.touches[0].clientX - historyTouchRef.current.x
    historyScrollRef.current.scrollLeft = historyTouchRef.current.scrollLeft - dx
  }
  // Plans sent directly (assigned/changed outside a check-in response) — e.g. the very first plan
  // a client ever gets, before they've submitted any check-in. These carry no check-in data, just
  // the fact that a plan went out, so they're listed separately rather than in the cards below.
  const [directDeliveries, setDirectDeliveries] = useState([])
  useEffect(() => {
    supabase.from('weekly_deliveries').select('*').eq('client_id', clientId).is('checkin_id', null)
      .order('delivered_at', { ascending: false })
      .then(({ data }) => setDirectDeliveries(data || []))
  }, [clientId])
  // Map of weekStartISO → { ticked, total, tasksWithNotes }
  const [weekSummaries, setWeekSummaries] = useState({})
  const photoUrlsByCheckin = useSignedProgressPhotosForCheckins(checkins)

  // Same start/current weight numbers shown on Overview, plus which lifts are actually
  // configured for this client — both used by the summary card and the history table below.
  const [startWeight, setStartWeight] = useState(null)
  const [latestWeight, setLatestWeight] = useState(null)
  const [configuredLiftNames, setConfiguredLiftNames] = useState([])
  useEffect(() => {
    let cancelled = false
    fetchWeightSummary(clientId, client.start_date).then(({ startWeight, latestWeight }) => {
      if (cancelled) return
      setStartWeight(startWeight)
      setLatestWeight(latestWeight)
    })
    fetchConfiguredLiftNames(clientId, client).then(names => { if (!cancelled) setConfiguredLiftNames(names) })
    return () => { cancelled = true }
  }, [clientId, client.start_date])

  // Client-initiated changes (currently just training-availability edits — see
  // DayAvailabilityRows) attach to whichever check-in comes next after they happened, so nothing
  // gets missed even if the coach didn't act on the push notification right away.
  const [activityLog, setActivityLog] = useState([])
  useEffect(() => {
    supabase.from('client_activity_log').select('*').eq('client_id', clientId).order('created_at', { ascending: true })
      .then(({ data }) => setActivityLog(data || []))
  }, [clientId])

  useEffect(() => {
    async function load() {
      const { data } = await supabase
        .from('client_checkins')
        .select('*')
        .eq('client_id', clientId)
        .order('week_number', { ascending: false })
      setCheckins(data || [])
      setLoading(false)

      // Fetch task data for all check-in weeks in one query
      if (data && data.length > 0) {
        const dates = data.map(c => c.submitted_at || c.updated_at).filter(Boolean)
        if (dates.length === 0) return
        const weekStarts = [...new Set(dates.map(d => _weekStartFor(d)))]
        const allDates = weekStarts.flatMap(ws => {
          const we = _weekEndFor(ws)
          return [ws, we]
        })
        const earliest = allDates.reduce((a, b) => a < b ? a : b)
        const latest   = allDates.reduce((a, b) => a > b ? a : b)

        const { data: taskRows } = await supabase
          .from('client_daily_tasks')
          .select('task_date, completed, notes, task_type, task_key, label, is_private')
          .eq('client_id', clientId)
          .gte('task_date', earliest)
          .lte('task_date', latest)

        if (!taskRows) return
        const summaries = {}
        weekStarts.forEach(ws => {
          const we = _weekEndFor(ws)
          const rows = taskRows.filter(r => r.task_date >= ws && r.task_date <= we)
          summaries[ws] = {
            ticked: rows.filter(r => r.completed).length,
            total:  rows.length,
            tasksWithNotes: rows.filter(r => r.notes?.trim()),
          }
        })
        setWeekSummaries(summaries)
      }
    }
    load()
  }, [clientId])

  const [struggleTracking, setStruggleTracking] = useState([])
  useEffect(() => {
    supabase.from('client_struggle_tracking').select('*')
      .eq('client_id', clientId).order('created_at', { ascending: true })
      .then(({ data }) => setStruggleTracking(data || []))
  }, [clientId])

  // What the client's calorie target actually was on a given date — every real change is logged
  // to client_calorie_history (see src/lib/calorieTarget.js), so "what were they on in week N" is
  // just the most recent logged change on or before that week's own date, not today's live target.
  const [calorieHistory, setCalorieHistory] = useState([])
  useEffect(() => {
    supabase.from('client_calorie_history').select('calorie_target, changed_at').eq('client_id', clientId)
      .order('changed_at', { ascending: true }).then(({ data }) => setCalorieHistory(data || []))
  }, [clientId])
  function calorieTargetAt(dateStr) {
    if (!dateStr || calorieHistory.length === 0) return null
    const d = new Date(dateStr)
    let result = null
    for (const row of calorieHistory) {
      if (new Date(row.changed_at) <= d) result = row.calorie_target
      else break
    }
    return result
  }

  async function acknowledgeResolvedStruggle(id) {
    await supabase.from('client_struggle_tracking').update({ coach_seen_resolved: true }).eq('id', id)
    setStruggleTracking(prev => prev.map(s => s.id === id ? { ...s, coach_seen_resolved: true } : s))
  }

  // Lets the coach reply directly against an ongoing struggle (persists on the tracking row
  // itself, so it stays visible every week it's still open — not tied to any one check-in's
  // response) and resolve it from their own side, same as the client's own "I'm ok with this
  // now" — whichever of them acts first closes it out for both.
  const [struggleCommentDrafts, setStruggleCommentDrafts] = useState({}) // row.id -> draft text
  async function saveStruggleCoachComment(row, text) {
    const trimmed = text.trim()
    if (trimmed === (row.coach_comment || '')) return
    await supabase.from('client_struggle_tracking').update({ coach_comment: trimmed || null, coach_commented_at: new Date().toISOString() }).eq('id', row.id)
    setStruggleTracking(prev => prev.map(s => s.id === row.id ? { ...s, coach_comment: trimmed || null } : s))
  }
  // Typing a reply only saved on blur, which depends on the coach clicking/tapping somewhere else
  // first — navigating away any other way (back button, switching tabs, closing the tab) could
  // skip that and silently lose what they'd typed. Auto-saves a moment after they stop typing too,
  // so it's already written well before they'd normally leave; onBlur stays as an immediate save
  // for the common case, and is a harmless no-op here once the debounced save already landed.
  const struggleSaveTimers = useRef({})
  function handleStruggleCommentChange(row, text) {
    setStruggleCommentDrafts(d => ({ ...d, [row.id]: text }))
    clearTimeout(struggleSaveTimers.current[row.id])
    struggleSaveTimers.current[row.id] = setTimeout(() => saveStruggleCoachComment(row, text), 800)
  }
  async function resolveStruggleAsCoach(row) {
    await supabase.from('client_struggle_tracking').update({ status: 'resolved', resolved_at: new Date().toISOString() }).eq('id', row.id)
    setStruggleTracking(prev => prev.map(s => s.id === row.id ? { ...s, status: 'resolved' } : s))
  }

  const openStruggleRows = struggleTracking.filter(s => s.status === 'open')
  const unseenResolvedStruggles = struggleTracking.filter(s => s.status === 'resolved' && !s.coach_seen_resolved)

  // checkins is newest-first; ascending order for a chronological comment trail. A week_number=0
  // row (the one-off starting check-in some clients submit before their real Week 1) maps to 0
  // itself rather than joining the 1-based sequence, so it doesn't push every real week's own
  // number up by one.
  const ascCheckins = [...checkins].reverse()
  const checkinPersonalWeekMap = {}
  let checkinPersonalCounter = 0
  ascCheckins.forEach(c => {
    if (c.week_number > 0) { checkinPersonalCounter++; checkinPersonalWeekMap[c.id] = checkinPersonalCounter }
    else checkinPersonalWeekMap[c.id] = 0
  })

  function struggleHistory(label) {
    return ascCheckins
      .filter(c => c.struggle_comments?.[label])
      .map(c => ({ week: checkinPersonalWeekMap[c.id], comment: c.struggle_comments[label] }))
  }

  // checkins[0] = most recent, checkins[last] = oldest
  function prevCheckin(i) { return checkins[i + 1] || null }

  // Calendar-based — weeks elapsed since client.start_date — same convention CoachCheckins.jsx and
  // ClientCheckin.jsx already use for every other "Week N" label in the app. A check-in's own
  // stored week_number only counts submissions actually made, so a client who misses a week (or
  // has one backfilled) ends up with every later check-in mislabeled if that raw value is shown
  // directly — this is what made Tukta's week-5 check-in display as "Week 1".
  function personalWeek(c) {
    if (!c) return null
    if (c.week_number === 0) return 0
    return (client.start_date && weekForDate(c.submitted_at || c.updated_at, client.start_date)) || c.week_number
  }

  // Activity-log entries that happened after the previous check-in and up to (inclusive of) this
  // one — i.e. "what the client changed since last time". p === null (the very first check-in)
  // means everything logged before this check-in's date.
  function logsForCheckin(c, p) {
    const upper = c.updated_at || c.submitted_at
    const lower = p ? (p.updated_at || p.submitted_at) : null
    if (!upper) return []
    return activityLog.filter(a => a.created_at <= upper && (!lower || a.created_at > lower))
  }

  function weightDelta(c, p) {
    if (c.weight_kg == null || p?.weight_kg == null) return null
    return Math.round((parseFloat(c.weight_kg) - parseFloat(p.weight_kg)) * 10) / 10
  }

  // Case/whitespace-insensitive — the same real-world lift can end up typed slightly differently
  // week to week (client-level "top lifts" override vs. the training program's own top_lifts
  // aren't always typed identically), which otherwise hid a genuinely-logged previous week's
  // weight just because the casing drifted, making the delta silently disappear.
  function liftDelta(lift, p) {
    const key = (lift?.name || '').trim().toLowerCase()
    const prev = p?.lift_results?.find(l => l?.name && (l.name || '').trim().toLowerCase() === key)
    if (!prev || lift?.weight_kg == null || prev?.weight_kg == null) return null
    return {
      kg: Math.round((parseFloat(lift.weight_kg) - parseFloat(prev.weight_kg)) * 10) / 10,
      reps: (parseInt(lift.reps) || 0) - (parseInt(prev.reps) || 0),
    }
  }

  // Generic week-on-week delta for any numeric check-in field.
  function metricDelta(cur, prev, decimals = 1) {
    if (cur == null || prev == null) return null
    const mult = Math.pow(10, decimals)
    return Math.round((parseFloat(cur) - parseFloat(prev)) * mult) / mult
  }

  // Small inline "+2 / -3 (no change)" tag, coloured green/red depending on
  // whether a higher or lower number is the desirable direction for that
  // particular metric (e.g. weight down is good, energy up is good).
  function DeltaTag({ delta, unit = '', higherIsBetter = false, className = '' }) {
    if (delta === null) return null
    if (delta === 0) return <span className={`text-[10px] font-medium text-gray-400 dark:text-gray-500 ${className}`}>(no change)</span>
    const good = higherIsBetter ? delta > 0 : delta < 0
    return (
      <span className={`text-[10px] font-semibold ${good ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'} ${className}`}>
        {delta > 0 ? `↑ +${delta}` : `↓ ${delta}`}{unit}
      </span>
    )
  }

  if (loading) return <LoadingSpinner size="lg" className="py-12" />

  if (checkins.length === 0) {
    return (
      <div className="card text-center py-10">
        <p className="text-gray-400 dark:text-gray-500 text-sm">No check-ins submitted yet.</p>
        <p className="text-xs text-gray-400 dark:text-gray-600 mt-1">Check-ins appear here once the client submits their weekly form.</p>
      </div>
    )
  }

  // Photo comparison: newest, previous, first (all distinct)
  const withPhotos = checkins.filter(c => c.progress_photos && Object.values(c.progress_photos).some(Boolean))
  const newestP = withPhotos[0]
  const prevP = withPhotos[1]
  const firstP = withPhotos[withPhotos.length - 1]
  const compAngles = ['front', 'back', 'left', 'right'].filter(a => newestP?.progress_photos?.[a])
  const showComparison = newestP && firstP && newestP.id !== firstP.id && compAngles.length > 0

  // Ascending for the history table
  const ascending = [...checkins].reverse()
  // checkins is most-recent-first, so the oldest (first-ever) one is the last element.
  const first = checkins[checkins.length - 1] || null

  // Flags a rating that's been yellow (3/5) or red (1-2/5) for more than 2
  // weeks running, counting back from the most recent check-in. checkins
  // is already most-recent-first; a missing value is skipped (doesn't
  // break or extend the streak), a rating of 4+ ends it.
  const RATING_FIELDS = [
    { key: 'energy_level', label: 'Energy' },
    { key: 'sleep_quality', label: 'Sleep quality' },
    { key: 'food_adherence', label: 'Food adherence' },
    { key: 'gym_adherence', label: 'Gym adherence' },
  ]
  const concerns = RATING_FIELDS.map(f => {
    let streak = 0
    for (const c of checkins) {
      const v = c[f.key]
      if (v == null) continue
      if (v < 4) streak++
      else break
    }
    return { ...f, streak }
  }).filter(f => f.streak > 2)

  const checkinStreakCount = _checkinStreak(checkins)

  return (
    <div className="space-y-6 max-w-3xl">
      {checkinStreakCount > 1 && (
        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800">
          <span className="text-base leading-none">🔥</span>
          <span className="text-sm font-bold text-orange-700 dark:text-orange-400">{checkinStreakCount} week check-in streak</span>
        </div>
      )}

      <WeightSummaryCard startWeight={startWeight} latestWeight={latestWeight} />

      {lightbox && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={() => setLightbox(null)}>
          <div className="relative max-w-lg w-full" onClick={e => e.stopPropagation()}>
            <img src={lightbox} alt="" className="w-full max-h-[85vh] object-contain rounded-xl" />
            <button onClick={() => setLightbox(null)} className="absolute top-2 right-2 p-1.5 rounded-full bg-black/60 text-white hover:bg-black/80">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
      )}

      {/* ── Needs-attention banner: yellow/red rating for 3+ weeks running ── */}
      {concerns.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800/50 bg-amber-50 dark:bg-amber-900/20 p-4">
          <div className="flex items-start gap-2.5">
            <svg className="w-5 h-5 text-amber-500 dark:text-amber-400 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
            <div>
              <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">Needs attention</p>
              <ul className="mt-1 space-y-0.5 text-sm text-amber-700 dark:text-amber-400">
                {concerns.map(f => (
                  <li key={f.key}>{f.label} has been 3/5 or below for {f.streak} weeks in a row.</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* ── Resolved struggles the coach hasn't acknowledged yet ── */}
      {unseenResolvedStruggles.length > 0 && (
        <div className="rounded-xl border border-green-300 dark:border-green-700 bg-green-50 dark:bg-green-900/10 px-4 py-3 space-y-2">
          {unseenResolvedStruggles.map(row => (
            <div key={row.id} className="flex items-center justify-between gap-3">
              <p className="text-sm text-green-800 dark:text-green-300">They say they're now ok with "{row.label}"</p>
              <button
                onClick={() => acknowledgeResolvedStruggle(row.id)}
                className="text-xs font-medium text-green-700 dark:text-green-400 hover:text-green-900 dark:hover:text-green-200 whitespace-nowrap flex-shrink-0"
              >
                Got it
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ── Ongoing (unresolved) struggles with their week-by-week comments ── */}
      {openStruggleRows.length > 0 && (
        <div className="card space-y-3">
          <h3 className="font-semibold text-gray-900 dark:text-white">Ongoing issues</h3>
          {openStruggleRows.map(row => {
            const history = struggleHistory(row.label)
            const firstWeekCheckin = ascCheckins.find(c => c.id === row.first_checkin_id)
            const sinceWeek = firstWeekCheckin ? checkinPersonalWeekMap[firstWeekCheckin.id] : null
            return (
              <div key={row.id} className="rounded-lg p-3 bg-amber-50 dark:bg-amber-900/10 border border-amber-200 dark:border-amber-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium text-gray-900 dark:text-white">{row.label}</p>
                  {sinceWeek && <span className="text-xs text-gray-400 whitespace-nowrap">Since Wk {sinceWeek}</span>}
                </div>
                {history.length > 0 ? (
                  <div className="space-y-0.5">
                    {history.map((h, i) => (
                      <p key={i} className="text-xs text-gray-600 dark:text-gray-300"><span className="font-medium text-gray-400">Wk {h.week}:</span> {h.comment}</p>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-gray-400 italic">No update yet</p>
                )}
                <div className="pt-1 border-t border-amber-100 dark:border-amber-900/40 space-y-1.5">
                  <textarea
                    rows={2}
                    value={struggleCommentDrafts[row.id] ?? row.coach_comment ?? ''}
                    onChange={e => handleStruggleCommentChange(row, e.target.value)}
                    onBlur={e => saveStruggleCoachComment(row, e.target.value)}
                    placeholder="Reply to this…"
                    className="input w-full text-xs py-1.5 resize-none"
                  />
                  <div className="flex justify-end">
                    <button
                      onClick={() => resolveStruggleAsCoach(row)}
                      className="text-xs font-medium text-green-600 dark:text-green-400 hover:text-green-700 dark:hover:text-green-300"
                    >
                      Mark resolved
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* ── Weight / progress history table ── */}
      <div className="card overflow-hidden">
        <h3 className="font-semibold text-gray-900 dark:text-white mb-4">Progress History</h3>
        <div className="flex items-start" onTouchStart={handleHistoryTouchStart} onTouchMove={handleHistoryTouchMove}>
          {/* Core columns — week, date, weight (with its change inline), calories — always
              visible, never scrolls. */}
          <table className="text-sm flex-shrink-0">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-800">
                {['Week', 'Date', 'Weight', 'Calories'].map(h => (
                  <th key={h} className="text-left pb-2.5 pr-4 text-xs text-gray-400 uppercase tracking-wider font-medium whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50 dark:divide-gray-800/50">
              {ascending.map((c, i) => {
                const p = ascending[i - 1] || null
                const delta = weightDelta(c, p)
                const date = c.submitted_at || c.updated_at
                const cal = calorieTargetAt(date)
                return (
                  <tr key={c.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/30 transition-colors">
                    <td className="py-2.5 pr-4 font-semibold text-gray-900 dark:text-white whitespace-nowrap">Wk {personalWeek(c)}</td>
                    <td className="py-2.5 pr-4 text-xs text-gray-400 whitespace-nowrap">{date ? new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}</td>
                    <td className="py-2.5 pr-4 whitespace-nowrap">
                      <span className="font-semibold text-gray-900 dark:text-white tabular-nums">{c.weight_kg != null ? `${c.weight_kg} kg` : '—'}</span>
                      {delta !== null && <DeltaTag delta={delta} unit=" kg" className="block" />}
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-gray-500 dark:text-gray-400 tabular-nums whitespace-nowrap">{cal != null ? `${cal} kcal` : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          {/* Everything else — scrolls independently so it never pushes the core columns above
              out of view. */}
          <div ref={historyScrollRef} className="overflow-x-auto flex-1 min-w-0">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800">
                  {[...(collectMeasurements ? ['Waist', 'Hips'] : []), 'Energy', 'Sleep', 'Food', 'Gym', ...configuredLiftNames].map(h => (
                    <th key={h} className="text-left pb-2.5 pr-4 text-xs text-gray-400 uppercase tracking-wider font-medium whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50 dark:divide-gray-800/50">
                {ascending.map((c, i) => {
                  const p = ascending[i - 1] || null
                  const waistD = metricDelta(c.waist_cm, p?.waist_cm)
                  const hipsD = metricDelta(c.hips_cm, p?.hips_cm)
                  const energyD = metricDelta(c.energy_level, p?.energy_level, 0)
                  const sleepD = metricDelta(c.sleep_quality, p?.sleep_quality, 0)
                  const foodD = metricDelta(c.food_adherence, p?.food_adherence, 0)
                  const gymD = metricDelta(c.gym_adherence, p?.gym_adherence, 0)
                  return (
                    <tr key={c.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/30 transition-colors">
                      {collectMeasurements && (
                        <>
                          <td className="py-2.5 pr-4 whitespace-nowrap">
                            <span className="font-semibold text-gray-900 dark:text-white tabular-nums">{c.waist_cm != null ? `${c.waist_cm} cm` : '—'}</span>
                            {waistD !== null && <DeltaTag delta={waistD} unit=" cm" className="block" />}
                          </td>
                          <td className="py-2.5 pr-4 whitespace-nowrap">
                            <span className="font-semibold text-gray-900 dark:text-white tabular-nums">{c.hips_cm != null ? `${c.hips_cm} cm` : '—'}</span>
                            {hipsD !== null && <DeltaTag delta={hipsD} unit=" cm" className="block" />}
                          </td>
                        </>
                      )}
                      <td className="py-2.5 pr-4 whitespace-nowrap">
                        {c.energy_level != null
                          ? <span className={`font-semibold text-xs ${checkinRatingColor(c.energy_level)}`}>{c.energy_level}/5</span>
                          : <span className="text-gray-300 dark:text-gray-700">—</span>}
                        {energyD !== null && <DeltaTag delta={energyD} higherIsBetter className="block" />}
                      </td>
                      <td className="py-2.5 pr-4 whitespace-nowrap">
                        {c.sleep_quality != null
                          ? <span className={`font-semibold text-xs ${checkinRatingColor(c.sleep_quality)}`}>{c.sleep_quality}/5</span>
                          : <span className="text-gray-300 dark:text-gray-700">—</span>}
                        {sleepD !== null && <DeltaTag delta={sleepD} higherIsBetter className="block" />}
                      </td>
                      <td className="py-2.5 pr-4 whitespace-nowrap">
                        {c.food_adherence != null
                          ? <span className={`font-semibold text-xs ${checkinRatingColor(c.food_adherence)}`}>{c.food_adherence}/5</span>
                          : <span className="text-gray-300 dark:text-gray-700">—</span>}
                        {foodD !== null && <DeltaTag delta={foodD} higherIsBetter className="block" />}
                      </td>
                      <td className={`py-2.5 whitespace-nowrap ${configuredLiftNames.length > 0 ? 'pr-4' : ''}`}>
                        {c.gym_adherence != null
                          ? <span className={`font-semibold text-xs ${checkinRatingColor(c.gym_adherence)}`}>{c.gym_adherence}/5</span>
                          : <span className="text-gray-300 dark:text-gray-700">—</span>}
                        {gymD !== null && <DeltaTag delta={gymD} higherIsBetter className="block" />}
                      </td>
                      {configuredLiftNames.map((liftName, li) => {
                        const liftKey = (liftName || '').trim().toLowerCase()
                        const lift = c.lift_results?.find(l => l?.name && (l.name || '').trim().toLowerCase() === liftKey)
                        const prevLift = p?.lift_results?.find(l => l?.name && (l.name || '').trim().toLowerCase() === liftKey)
                        const liftD = lift?.weight_kg != null && prevLift?.weight_kg != null
                          ? Math.round((parseFloat(lift.weight_kg) - parseFloat(prevLift.weight_kg)) * 10) / 10
                          : null
                        return (
                          <td key={liftName} className={`py-2.5 whitespace-nowrap ${li < configuredLiftNames.length - 1 ? 'pr-4' : ''}`}>
                            {lift?.weight_kg != null ? (
                              <span className="font-semibold text-gray-900 dark:text-white tabular-nums">
                                {lift.weight_kg} kg{lift.reps ? <span className="text-xs font-normal text-gray-500 dark:text-gray-400 ml-1">×{lift.reps}</span> : null}
                              </span>
                            ) : <span className="text-gray-300 dark:text-gray-700">—</span>}
                            {liftD !== null && <DeltaTag delta={liftD} unit=" kg" className="block" />}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* ── Photo comparison: first vs current per angle ── */}
      {showComparison && (
        <div className="card space-y-5">
          <div>
            <h3 className="font-semibold text-gray-900 dark:text-white">Photo Comparison</h3>
            <p className="text-xs text-gray-400 mt-0.5">Week {personalWeek(firstP)} → Week {personalWeek(newestP)}</p>
          </div>
          {compAngles.map(angle => {
            const firstUrl = photoUrlsByCheckin[firstP.id]?.[angle]
            const nowUrl = photoUrlsByCheckin[newestP.id]?.[angle]
            return (
              <div key={angle}>
                <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wide mb-2 capitalize">{angle}</p>
                <div className="grid grid-cols-2 gap-3">
                  {[
                    { label: `First · Wk ${personalWeek(firstP)}`, url: firstUrl },
                    { label: `Now · Wk ${personalWeek(newestP)}`, url: nowUrl },
                  ].map(col => (
                    <div key={col.label} className="space-y-1">
                      {col.url ? (
                        <button
                          onClick={() => setLightbox(col.url)}
                          className="w-full aspect-[3/4] rounded-xl overflow-hidden bg-gray-100 dark:bg-gray-800 hover:opacity-90 transition-opacity block"
                        >
                          <img src={col.url} alt={col.label} className="w-full h-full object-cover" />
                        </button>
                      ) : (
                        <div className="w-full aspect-[3/4] rounded-xl bg-gray-100 dark:bg-gray-800 border-2 border-dashed border-gray-200 dark:border-gray-700 flex items-center justify-center">
                          <svg className="w-6 h-6 text-gray-300 dark:text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
                          </svg>
                        </div>
                      )}
                      <p className="text-xs text-center text-gray-400 dark:text-gray-500">{col.label}</p>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* ── Individual check-in cards ── */}
      {checkins.map((c, i) => {
        // p is always the one check-in immediately before c (prevCheckin(i) = checkins[i+1]) —
        // never a more distant week — so "vs last week" is always a genuine week-on-week delta.
        const p = prevCheckin(i)
        const wDelta = weightDelta(c, p)
        const wDeltaStart = (first && first.id !== c.id) ? weightDelta(c, first) : null
        const changesSince = logsForCheckin(c, p)
        return (
          <div key={c.id} className="card space-y-4">
            {/* Header + weight delta */}
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <h3 className="font-semibold text-gray-900 dark:text-white">Week {personalWeek(c)}</h3>
              </div>
              <div className="flex items-center gap-1.5">
                {wDelta !== null && (
                  <span className={`text-xs font-semibold px-2.5 py-1 rounded-full whitespace-nowrap ${
                    wDelta < 0 ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                    : wDelta > 0 ? 'bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400'
                    : 'bg-gray-100 text-gray-500 dark:bg-gray-800'
                  }`}>
                    {wDelta > 0 ? '↑ +' : wDelta < 0 ? '↓ ' : ''}{wDelta} kg this wk
                  </span>
                )}
                {wDeltaStart !== null && (
                  <span className={`text-xs font-semibold px-2.5 py-1 rounded-full whitespace-nowrap ${
                    wDeltaStart < 0 ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                    : wDeltaStart > 0 ? 'bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400'
                    : 'bg-gray-100 text-gray-500 dark:bg-gray-800'
                  }`}>
                    {wDeltaStart > 0 ? '↑ +' : wDeltaStart < 0 ? '↓ ' : ''}{wDeltaStart} kg since start
                  </span>
                )}
              </div>
            </div>

            {changesSince.length > 0 && (
              <div className="rounded-xl bg-purple-50 dark:bg-purple-900/10 border border-purple-100 dark:border-purple-800/40 px-3 py-2.5 space-y-1">
                <p className="text-[10px] font-semibold text-purple-500 dark:text-purple-400 uppercase tracking-wider">Client updates since last check-in</p>
                {changesSince.map(a => (
                  <p key={a.id} className="text-xs text-purple-800 dark:text-purple-300">{a.message}</p>
                ))}
              </div>
            )}

            {/* Metrics */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {c.weight_kg != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Weight</p>
                  <p className="text-lg font-semibold text-gray-900 dark:text-white">{c.weight_kg} <span className="text-sm font-normal text-gray-500">kg</span></p>
                  <DeltaTag delta={wDelta} unit=" kg" className="block mt-0.5" />
                  {p?.weight_kg != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.weight_kg} kg</p>}
                  {wDeltaStart !== null && (
                    <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">
                      {wDeltaStart > 0 ? '↑ +' : wDeltaStart < 0 ? '↓ ' : ''}{wDeltaStart} kg since start
                    </p>
                  )}
                </div>
              )}
              {collectMeasurements && c.waist_cm != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Waist</p>
                  <p className="text-lg font-semibold text-gray-900 dark:text-white">{c.waist_cm} <span className="text-sm font-normal text-gray-500">cm</span></p>
                  <DeltaTag delta={metricDelta(c.waist_cm, p?.waist_cm)} unit=" cm" className="block mt-0.5" />
                  {p?.waist_cm != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.waist_cm} cm</p>}
                </div>
              )}
              {collectMeasurements && c.hips_cm != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Hips</p>
                  <p className="text-lg font-semibold text-gray-900 dark:text-white">{c.hips_cm} <span className="text-sm font-normal text-gray-500">cm</span></p>
                  <DeltaTag delta={metricDelta(c.hips_cm, p?.hips_cm)} unit=" cm" className="block mt-0.5" />
                  {p?.hips_cm != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.hips_cm} cm</p>}
                </div>
              )}
              {c.energy_level != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Energy</p>
                  <p className="text-base font-semibold text-gray-900 dark:text-white">{c.energy_level}<span className="text-xs font-normal text-gray-400">/5</span> <span className="text-xs font-normal text-gray-500 dark:text-gray-400">{CHECKIN_RATING_LABELS.energy_level[c.energy_level]}</span></p>
                  <DeltaTag delta={metricDelta(c.energy_level, p?.energy_level, 0)} higherIsBetter className="block mt-0.5" />
                  {p?.energy_level != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.energy_level}/5</p>}
                </div>
              )}
              {c.sleep_quality != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Sleep</p>
                  <p className="text-base font-semibold text-gray-900 dark:text-white">{c.sleep_quality}<span className="text-xs font-normal text-gray-400">/5</span> <span className="text-xs font-normal text-gray-500 dark:text-gray-400">{CHECKIN_RATING_LABELS.sleep_quality[c.sleep_quality]}</span></p>
                  <DeltaTag delta={metricDelta(c.sleep_quality, p?.sleep_quality, 0)} higherIsBetter className="block mt-0.5" />
                  {p?.sleep_quality != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.sleep_quality}/5</p>}
                </div>
              )}
              {c.food_adherence != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Food adherence</p>
                  <p className="text-base font-semibold text-gray-900 dark:text-white">{c.food_adherence}<span className="text-xs font-normal text-gray-400">/5</span> <span className="text-xs font-normal text-gray-500 dark:text-gray-400">{CHECKIN_RATING_LABELS.food_adherence[c.food_adherence]}</span></p>
                  <DeltaTag delta={metricDelta(c.food_adherence, p?.food_adherence, 0)} higherIsBetter className="block mt-0.5" />
                  {p?.food_adherence != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.food_adherence}/5</p>}
                </div>
              )}
              {c.gym_adherence != null && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Gym adherence</p>
                  <p className="text-base font-semibold text-gray-900 dark:text-white">{c.gym_adherence}<span className="text-xs font-normal text-gray-400">/5</span> <span className="text-xs font-normal text-gray-500 dark:text-gray-400">{CHECKIN_RATING_LABELS.gym_adherence[c.gym_adherence]}</span></p>
                  <DeltaTag delta={metricDelta(c.gym_adherence, p?.gym_adherence, 0)} higherIsBetter className="block mt-0.5" />
                  {p?.gym_adherence != null && <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5">Last week: {p.gym_adherence}/5</p>}
                </div>
              )}
            </div>

            {/* Lifts with week-on-week deltas */}
            {c.lift_results?.filter(l => l?.name).length > 0 && (
              <div>
                <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-2">Lifts</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {c.lift_results.filter(l => l?.name).map((lift, li) => {
                    const d = liftDelta(lift, p)
                    const dStart = (first && first.id !== c.id) ? liftDelta(lift, first) : null
                    return (
                      <div key={li} className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800">
                        <p className="text-xs text-gray-500 dark:text-gray-400 mb-1 truncate">{lift.name}</p>
                        <p className="text-sm font-semibold text-gray-900 dark:text-white">
                          {lift.weight_kg ? `${lift.weight_kg} kg` : '—'}
                          {lift.reps ? <span className="text-xs font-normal text-gray-500 dark:text-gray-400 ml-1">× {lift.reps}</span> : null}
                        </p>
                        {d !== null && (
                          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                            {d.kg !== 0 && (
                              <span className={`text-xs font-semibold ${d.kg > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                                {d.kg > 0 ? '↑ +' : '↓ '}{d.kg} kg
                              </span>
                            )}
                            {d.reps !== 0 && (
                              <span className={`text-xs font-semibold ${d.reps > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                                {d.reps > 0 ? '↑ +' : '↓ '}{d.reps} reps
                              </span>
                            )}
                            {d.kg === 0 && d.reps === 0 && (
                              <span className="text-xs text-gray-400">same</span>
                            )}
                            <span className="text-[10px] text-gray-400">this wk</span>
                          </div>
                        )}
                        {dStart !== null && (dStart.kg !== 0 || dStart.reps !== 0) && (
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            {dStart.kg !== 0 && (
                              <span className={`text-xs font-semibold ${dStart.kg > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                                {dStart.kg > 0 ? '↑ +' : '↓ '}{dStart.kg} kg
                              </span>
                            )}
                            {dStart.reps !== 0 && (
                              <span className={`text-xs font-semibold ${dStart.reps > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                                {dStart.reps > 0 ? '↑ +' : '↓ '}{dStart.reps} reps
                              </span>
                            )}
                            <span className="text-[10px] text-gray-400">since start</span>
                          </div>
                        )}
                        {lift.skip_reason && (
                          <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">Didn't do this: {lift.skip_reason}</p>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Photos */}
            {c.progress_photos && Object.values(c.progress_photos).some(Boolean) && (
              <div>
                <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-2">Photos</p>
                <div className="grid grid-cols-4 gap-2">
                  {CHECKIN_PHOTO_ANGLES.map(angle => {
                    if (!c.progress_photos[angle.key]) return null
                    const url = photoUrlsByCheckin[c.id]?.[angle.key]
                    return (
                      <div key={angle.key} className="flex flex-col gap-1">
                        <button
                          onClick={() => url && setLightbox(url)}
                          className="aspect-[3/4] rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-800 hover:opacity-90 transition-opacity"
                        >
                          {url && <img src={url} alt={angle.label} className="w-full h-full object-cover" />}
                        </button>
                        <p className="text-xs text-center text-gray-400 dark:text-gray-500">{angle.label}</p>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {((c.struggles || []).length > 0 || c.struggles_other) && (
              <div>
                <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1.5">Struggling with</p>
                {(c.struggles || []).length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-1.5">
                    {c.struggles.map(s => (
                      <span key={s} className="px-2.5 py-1 rounded-full text-xs font-medium bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800">{s}</span>
                    ))}
                  </div>
                )}
                {c.struggles_other && <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-line leading-relaxed">{c.struggles_other}</p>}
                {c.struggle_comments && Object.entries(c.struggle_comments).filter(([, v]) => v).map(([label, comment]) => (
                  <p key={label} className="text-xs text-gray-500 dark:text-gray-400 mt-0.5"><span className="font-medium">{label}:</span> {comment}</p>
                ))}
              </div>
            )}

            {c.notes && (
              <div>
                <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1.5">Notes</p>
                <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-line leading-relaxed">{c.notes}</p>
              </div>
            )}

            {/* ── Weekly task summary ── */}
            {(() => {
              const ws = _weekStartFor(c.submitted_at || c.updated_at)
              const summary = weekSummaries[ws]
              if (!summary) return null
              const pct = summary.total > 0 ? Math.round((summary.ticked / summary.total) * 100) : 0
              return (
                <div>
                  <p className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-2">Daily Plan — Week Summary</p>
                  <div className="rounded-xl bg-gray-50 dark:bg-gray-800/60 border border-gray-100 dark:border-gray-700 px-4 py-3 space-y-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-gray-600 dark:text-gray-300 font-medium">{summary.ticked} of {summary.total} tasks ticked off</span>
                        <span className={`font-semibold ${pct >= 80 ? 'text-green-600 dark:text-green-400' : pct >= 50 ? 'text-amber-600 dark:text-amber-400' : 'text-red-500 dark:text-red-400'}`}>{pct}%</span>
                      </div>
                      <div className="h-1.5 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                        <div className={`h-full rounded-full transition-all ${pct >= 80 ? 'bg-green-400 dark:bg-green-500' : pct >= 50 ? 'bg-amber-400 dark:bg-amber-500' : 'bg-red-400 dark:bg-red-500'}`}
                          style={{ width:`${pct}%` }}/>
                      </div>
                    </div>
                    {summary.tasksWithNotes.length > 0 && (
                      <div className="space-y-1.5 pt-1 border-t border-gray-200 dark:border-gray-700">
                        <p className="text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">Comments</p>
                        {summary.tasksWithNotes.map((t, i) => (
                          <div key={i} className="flex items-start gap-2">
                            <span className={`mt-0.5 w-1.5 h-1.5 rounded-full flex-shrink-0 ${t.completed ? 'bg-green-400' : 'bg-gray-300 dark:bg-gray-600'}`}/>
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-gray-600 dark:text-gray-300 leading-snug">
                                {t.task_type === 'system'
                                  ? (t.task_key?.replace(/_\d+$/, '') || t.task_key)
                                  : (t.label || 'Task')}
                                <span className="ml-1.5 text-[10px] text-gray-400 dark:text-gray-600 font-normal">
                                  {new Date(t.task_date + 'T12:00:00').toLocaleDateString('en-GB', { weekday:'short', day:'numeric', month:'short' })}
                                </span>
                              </p>
                              <p className="text-xs text-gray-500 dark:text-gray-400 italic mt-0.5">"{t.notes}"</p>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )
            })()}

            {c.coach_response && (
              <div className="bg-brand-50 dark:bg-brand-900/20 rounded-xl p-3">
                <p className="text-xs font-semibold text-brand-700 dark:text-brand-400 mb-1">Your response</p>
                <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{c.coach_response}</p>
              </div>
            )}
          </div>
        )
      })}

      {/* ── Plans sent directly (no check-in involved) — e.g. the very first plan ── */}
      {directDeliveries.map(d => (
        <div key={d.id} className="card space-y-1.5 border-dashed">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <h3 className="font-semibold text-gray-900 dark:text-white">Week {d.personal_week} plan sent</h3>
            <span className="text-xs text-gray-400 dark:text-gray-500">
              {new Date(d.delivered_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Sent directly by you — not in response to a check-in{d.calorie_target ? ` · ${d.calorie_target} kcal target` : ''}
          </p>
          {d.coach_notes && <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{d.coach_notes}</p>}
        </div>
      ))}
    </div>
  )
}

export default function CoachClientProfile() {
  const { clientId } = useParams()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { profile } = useAuth()
  const [client, setClient] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [activeTab, setActiveTab] = useState(() => {
    const tab = searchParams.get('tab')
    return tab && TABS.includes(tab) ? tab : 'Overview'
  })
  const [showPasswordReset, setShowPasswordReset] = useState(false)
  const [newPassword, setNewPassword] = useState('')
  const [passwordSaving, setPasswordSaving] = useState(false)
  const [passwordError, setPasswordError] = useState('')
  const [passwordSet, setPasswordSet] = useState('')
  const [resendingInvite, setResendingInvite] = useState(false)
  const [resendError, setResendError] = useState('')
  const [resendSent, setResendSent] = useState(false)
  const [mealPlanDirty, setMealPlanDirty] = useState(false)

  function handleTabClick(tab) {
    if (tab !== activeTab && activeTab === 'Meal Plan' && mealPlanDirty) {
      if (!window.confirm("You have unsaved meal changes that haven't been saved yet. Leave this tab without saving them?")) return
      setMealPlanDirty(false)
    }
    setActiveTab(tab)
  }

  async function loadClient() {
    const { data, error: err } = await supabase.from('clients').select(`
      id, coach_id, profile_id, goal, current_calories, current_protein,
      current_carbs, current_fat, steps_target, water_target_litres, sleep_target_hours,
      start_date, access_weeks, access_expires_at,
      is_active, is_paused, is_archived, created_at, tags, collect_measurements, top_lifts,
      allergies, dietary_requirements, dislikes, phone, date_of_birth, height_cm, sex, activity_level, goal_type, target_date, target_event_name, intake_form,
      profiles!clients_profile_id_fkey(full_name, email)
    `).eq('id', clientId).eq('coach_id', profile.id).single()
    if (err || !data) setError('Client not found or you do not have access.')
    else setClient(data)
    setLoading(false)
  }

  useEffect(() => { loadClient() }, [clientId])

  async function toggleArchive() {
    await supabase.from('clients').update({ is_archived: !client.is_archived }).eq('id', client.id)
    loadClient()
  }

  function generatePassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
    let out = ''
    for (let i = 0; i < 10; i++) out += chars[Math.floor(Math.random() * chars.length)]
    return out
  }

  function openPasswordReset() {
    setNewPassword(generatePassword())
    setPasswordError('')
    setPasswordSet('')
    setResendError('')
    setResendSent(false)
    setShowPasswordReset(true)
  }

  // Sets the client's password directly instead of relying on Supabase's own signup/magic-link
  // email — the default email sending Supabase provides with no custom SMTP configured is rate
  // limited and can silently fail to arrive, which is what leaves a client with no way in at all.
  // This bypasses that entirely: the coach shares the new password with the client themselves.
  async function handleResetPassword() {
    if (newPassword.length < 6) { setPasswordError('Password must be at least 6 characters.'); return }
    setPasswordSaving(true)
    setPasswordError('')
    const { data, error } = await supabase.functions.invoke('set-client-password', {
      body: { clientId: client.id, newPassword },
    })
    setPasswordSaving(false)
    if (error || data?.error) {
      setPasswordError(data?.error || error.message || 'Could not set password — try again.')
      return
    }
    setPasswordSet(newPassword)
  }

  // Resends Supabase's own password/account-setup email — the same one a client gets the first
  // time, for when they never clicked (or lost) that original link. Goes through the project's
  // default Supabase email sending, same as the original invite — if that's not reliably arriving
  // (no custom SMTP configured is a common cause, see handleResetPassword above), "Reset password"
  // is the guaranteed-to-work fallback: share the password directly instead of waiting on an email.
  async function handleResendInvite() {
    if (!client.profiles?.email) return
    setResendingInvite(true)
    setResendError('')
    setResendSent(false)
    const { error } = await supabase.auth.resetPasswordForEmail(client.profiles.email, {
      redirectTo: `${window.location.origin}/set-password`,
    })
    setResendingInvite(false)
    if (error) { setResendError(error.message || 'Could not send the email — try again.'); return }
    setResendSent(true)
  }

  if (loading) return <LoadingSpinner size="lg" className="py-20" />
  if (error) return (
    <div className="p-6">
      <div className="p-4 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
        <p className="text-sm text-red-700 dark:text-red-400">{error}</p>
      </div>
    </div>
  )

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center gap-4">
        <button onClick={() => navigate(-1)} className="inline-flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors flex-shrink-0">
          <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          Back to Clients
        </button>
        <div className="flex items-center gap-3 sm:ml-2 min-w-0 flex-1">
          <div className="w-10 h-10 rounded-full bg-brand-100 dark:bg-brand-900/30 flex items-center justify-center flex-shrink-0">
            <span className="font-semibold text-brand-700 dark:text-brand-400 text-sm">{client.profiles?.full_name?.charAt(0)?.toUpperCase() || '?'}</span>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-gray-900 dark:text-white">{client.profiles?.full_name || '—'}</h1>
              <StatusBadge client={client} />
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-400">{client.profiles?.email}</p>
          </div>
        </div>
        <button
          onClick={openPasswordReset}
          className="btn-secondary py-1.5 px-3 text-xs flex-shrink-0"
          title="Set this client's password directly — useful if they never received their login email"
        >
          Reset password
        </button>
        <button
          onClick={toggleArchive}
          className="btn-secondary py-1.5 px-3 text-xs flex-shrink-0"
          title={client.is_archived ? 'Bring this client back onto your dashboard' : "Hide this client from your dashboard — their data stays intact"}
        >
          {client.is_archived ? 'Unarchive client' : 'Archive client'}
        </button>
      </div>

      {showPasswordReset && (
        <div className="card space-y-3 border-brand-200 dark:border-brand-800">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-gray-900 dark:text-white">Reset {client.profiles?.full_name || 'client'}'s password</h3>
            <button onClick={() => setShowPasswordReset(false)} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
          {passwordSet ? (
            <div className="space-y-2">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                Password set. Share it with {client.profiles?.full_name || 'your client'} directly (text, WhatsApp, in person) —
                they can sign in with their email and this password right away, no email link needed.
              </p>
              <p className="font-mono text-lg font-semibold bg-gray-50 dark:bg-gray-800 rounded-lg px-3 py-2 text-gray-900 dark:text-white select-all">{passwordSet}</p>
              <button onClick={() => setShowPasswordReset(false)} className="btn-secondary py-1.5 px-3 text-xs">Done</button>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Sets their password immediately — doesn't rely on the sign-up or login-link email arriving, which can be
                unreliable. Their email address stays the same.
              </p>
              <div className="flex items-center gap-2">
                <input
                  className="input font-mono"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  placeholder="New password"
                />
                <button type="button" onClick={() => setNewPassword(generatePassword())} className="btn-secondary py-2 px-3 text-xs whitespace-nowrap">
                  Generate
                </button>
              </div>
              {passwordError && <p className="text-sm text-red-600 dark:text-red-400">{passwordError}</p>}
              <div className="flex items-center gap-3">
                <button onClick={handleResetPassword} disabled={passwordSaving} className="btn-primary py-1.5 px-4 text-sm">
                  {passwordSaving ? 'Setting…' : 'Set password'}
                </button>
                <button onClick={() => setShowPasswordReset(false)} className="text-sm text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">Cancel</button>
              </div>

              <div className="pt-3 border-t border-gray-100 dark:border-gray-800 space-y-2">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Or resend their original sign-in email so they can set their own password — worth trying if they just
                  didn't click the first one. If it still doesn't arrive, "Set password" above always works instead.
                </p>
                {resendSent ? (
                  <p className="text-sm text-green-600 dark:text-green-400">Email sent to {client.profiles?.email}.</p>
                ) : (
                  <button onClick={handleResendInvite} disabled={resendingInvite} className="btn-secondary py-1.5 px-4 text-sm">
                    {resendingInvite ? 'Sending…' : 'Resend sign-in email'}
                  </button>
                )}
                {resendError && <p className="text-sm text-red-600 dark:text-red-400">{resendError}</p>}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex overflow-x-auto border-b border-gray-200 dark:border-gray-800 -mx-1 px-1">
        {TABS.map(tab => (
          <button key={tab} onClick={() => handleTabClick(tab)} className={`px-4 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${activeTab === tab ? 'border-brand-500 text-brand-600 dark:text-brand-400' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'}`}>
            {tab}
          </button>
        ))}
      </div>

      <div>
        {activeTab === 'Overview'    && <OverviewTab client={client} onSaved={loadClient} />}
        {activeTab === 'Meal Plan'  && <MealPlanTab client={client} coachId={profile.id} mealSplit={normalizeMealSplit(profile.meal_split)} goalMacroSplits={normalizeGoalMacroSplits(profile.goal_macro_splits)} proteinPerKg={normalizeProteinPerKg(profile.protein_g_per_kg)} onCalorieTargetChanged={loadClient} onDirtyChange={setMealPlanDirty} />}
        {activeTab === 'Training'   && <TrainingTab client={client} coachId={profile.id} onSaved={loadClient} />}
        {activeTab === 'Daily Plan' && <DailyPlanTab client={client} />}
        {activeTab === 'Check-ins'  && <CheckinsTab clientId={client.id} collectMeasurements={client.collect_measurements} client={client} />}
        {activeTab === 'Progress'   && <ProgressTab clientId={client.id} client={client} />}
      </div>
    </div>
  )
}
