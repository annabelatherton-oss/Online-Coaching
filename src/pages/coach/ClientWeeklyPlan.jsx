import { useEffect, useState, useImperativeHandle, forwardRef } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import LoadingSpinner from '../../components/LoadingSpinner'
import { formatZoneBpm } from '../../lib/heartRateZones'

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const EQUIPMENT_OPTIONS = ['Barbell', 'Dumbbell', 'Cable', 'Machine', 'Smith Machine', 'Pec Deck', 'EZ Bar', 'Straight Bar', 'Kettlebell', 'Bodyweight', 'Band', 'Other']
const ZONE_OPTIONS = ['Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5']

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

function parseProgram(name) {
  const m = (name || '').match(/^(\d+)\s*Day\s*[–—\-]\s*Block\s*(\d+)/i)
  if (m) return { days: parseInt(m[1]), block: parseInt(m[2]) }
  return null
}

function stripDay(name) {
  if (!name) return ''
  for (const d of DAYS) {
    if (name === d) return ''
    if (name.startsWith(d + ' ') || name.startsWith(d + '—')) {
      return name.slice(d.length).replace(/^[\s–—\-]+/, '').trim()
    }
  }
  return name
}

// Handles "Monday", "Monday — Glutes and Hamstrings", etc.
// Returns { day, label } or null if no DAYS prefix found.
function parseDaySession(session, workouts) {
  for (const day of DAYS) {
    if (session.name === day || session.name.startsWith(day + ' ') || session.name.startsWith(day + '—')) {
      const rest = session.name.slice(day.length).replace(/^[\s–—\-]+/, '').trim()
      const wkt = workouts.find(w => w.id === session.workout_id)
      return { day, label: stripDay(wkt?.name) || rest || day }
    }
  }
  return null
}

// Strip day prefix from a session name to get the interchangeable label.
// "Monday — Glutes and Hamstrings" → "Glutes and Hamstrings"
// "Push" → "Push"
function sessionLabel(session, workouts) {
  const wkt = workouts.find(w => w.id === session.workout_id)
  if (wkt) return stripDay(wkt.name) || wkt.name
  for (const day of DAYS) {
    if (session.name === day) return day
    if (session.name.startsWith(day + ' ') || session.name.startsWith(day + '—')) {
      return session.name.slice(day.length).replace(/^[\s–—\-]+/, '').trim() || day
    }
  }
  return session.name
}

// forwardRef so the parent (CoachClientProfile's Training tab) can trigger a re-populate from its
// own "assigned training block" summary card, instead of this component showing a second,
// separate box about the same assigned block — see onPopulateInfo below for how the parent gets
// the data it needs (programme name, session count, populating state) to render that button.
const ClientWeeklyPlan = forwardRef(function ClientWeeklyPlan({ clientId, coachId, assignment, onPopulateInfo }, ref) {
  const [items, setItems] = useState([])
  const [programs, setPrograms] = useState([])
  const [workouts, setWorkouts] = useState([])
  const [hiitCircuits, setHiitCircuits] = useState([])
  const [cardioSessions, setCardioSessions] = useState([])
  const [exerciseLibrary, setExerciseLibrary] = useState([])
  const [clientDob, setClientDob] = useState(null)
  const [dayPreferences, setDayPreferences] = useState({})
  const [loading, setLoading] = useState(true)
  const [populating, setPopulating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // Per-day add form state
  const [addingToDay, setAddingToDay] = useState(null)
  const [addType, setAddType] = useState('workout')
  const [addWorkoutSource, setAddWorkoutSource] = useState('block') // 'block' | 'library'
  const [addBlock, setAddBlock] = useState('')
  const [addDayVariant, setAddDayVariant] = useState('')
  const [addItemId, setAddItemId] = useState('')

  // Cardio add state
  const [addCardioDuration, setAddCardioDuration] = useState('')
  const [addCardioZone, setAddCardioZone] = useState('')

  // Rest day sub-type
  const [addRestSubtype, setAddRestSubtype] = useState('rest')

  // "Whenever works for them" cardio — day_of_week = 'Any', not part of the day grid above, so it
  // gets its own small add form rather than reusing addingToDay/addType (which are day-scoped).
  const [addingFlexCardio, setAddingFlexCardio] = useState(false)
  const [addFlexItemId, setAddFlexItemId] = useState('')
  const [addFlexDuration, setAddFlexDuration] = useState('')
  const [addFlexZone, setAddFlexZone] = useState('')
  const [addFlexTimesPerWeek, setAddFlexTimesPerWeek] = useState('1')

  // Workout exercise drill-down — expanding a day always shows a read-only view first;
  // editingItemId tracks which one (if any) has been switched into the editable form by an
  // explicit click, so opening a day to look at it never drops the coach straight into editing.
  const [expandedItemId, setExpandedItemId] = useState(null)
  const [editingItemId, setEditingItemId] = useState(null)
  const [exerciseDrafts, setExerciseDrafts] = useState({})   // workoutId → Exercise[]
  const [exerciseSaving, setExerciseSaving] = useState({})
  const [exerciseSaveError, setExerciseSaveError] = useState({})
  // day_of_week → { workout_id, exercises } from the assigned training block's own
  // session_exercises — days auto-populated from a training programme keep their real
  // exercises there, not in workout_exercises, even when a (possibly empty) workout_id
  // got copied across at assignment time.
  const [programExercisesByDay, setProgramExercisesByDay] = useState({})

  // Populate banner "use different block" expander
  const [showAltPopulate, setShowAltPopulate] = useState(false)
  const [altBlock, setAltBlock] = useState('')
  const [altDays, setAltDays] = useState('')

  // Drag-and-drop state
  const [dragItemId, setDragItemId] = useState(null)
  const [dragOverDay, setDragOverDay] = useState(null)

  async function load() {
    const [
      { data: schedItems, error: schedErr },
      { data: progs },
      { data: wkts },
      { data: hiits },
      { data: cardios },
      { data: exLib },
      { data: clientRow },
    ] = await Promise.all([
      supabase
        .from('client_schedule_items')
        .select('id, client_id, day_of_week, item_type, workout_id, hiit_circuit_id, cardio_session_id, custom_label, notes, duration_minutes, heart_rate_zone, times_per_week, order_index')
        .eq('client_id', clientId)
        .order('order_index'),
      supabase
        .from('training_programs')
        .select('id, name, training_sessions(id, name, workout_id)')
        .eq('coach_id', coachId)
        .order('name'),
      supabase.from('workouts').select('id, name').eq('coach_id', coachId).eq('is_archived', false).order('name'),
      supabase.from('hiit_circuits').select('id, name, circuit_type').eq('coach_id', coachId).eq('is_archived', false).order('name'),
      supabase.from('cardio_sessions').select('id, name, cardio_type, duration_minutes').eq('coach_id', coachId).eq('is_archived', false).order('name'),
      supabase.from('exercises').select('id, name').eq('coach_id', coachId).eq('is_archived', false).order('name'),
      supabase.from('clients').select('date_of_birth, day_preferences').eq('id', clientId).single(),
    ])
    if (schedErr?.code === '42P01' || schedErr?.message?.includes('does not exist')) {
      setError('migration_needed')
    } else if (schedErr) {
      setError(`select_failed:${schedErr.message}`)
    } else {
      setError('')
    }
    setItems(schedItems || [])
    setPrograms(progs || [])
    setWorkouts(wkts || [])
    setHiitCircuits(hiits || [])
    setCardioSessions(cardios || [])
    setExerciseLibrary(exLib || [])
    setClientDob(clientRow?.date_of_birth || null)
    setDayPreferences(clientRow?.day_preferences || {})

    if (assignment?.program_id) {
      const { data: progSessions } = await supabase
        .from('training_sessions')
        .select('name, workout_id, session_exercises(id, name, equipment, sets, reps, rpe, notes, order_index)')
        .eq('program_id', assignment.program_id)
        .eq('week_number', 1)
      const byDay = {}
      ;(progSessions || []).forEach(s => {
        const day = DAYS.find(d => s.name === d || s.name.startsWith(d + ' ') || s.name.startsWith(d + '—'))
        if (day) {
          byDay[day] = {
            name: s.name || null,
            workout_id: s.workout_id || null,
            exercises: (s.session_exercises || []).sort((a, b) => a.order_index - b.order_index),
          }
        }
      })
      setProgramExercisesByDay(byDay)
    } else {
      setProgramExercisesByDay({})
    }

    setLoading(false)
  }

  // Also re-run when the assigned programme itself changes — right after a
  // coach assigns a new training plan, the parent's `assignment` prop lands
  // a moment after this component mounts (its remount and the fresh
  // assignment resolve independently), so without this the exercises never
  // load for that day, even though the assignment succeeded.
  useEffect(() => { load() }, [clientId, assignment?.program_id])

  async function addItem(day, type, entityId) {
    setSaving(true)
    const existing = items.filter(i => i.day_of_week === day && i.item_type === type)
    const record = {
      client_id: clientId,
      coach_id: coachId,
      day_of_week: day,
      item_type: type,
      order_index: existing.length,
    }
    if (type === 'workout') record.workout_id = entityId
    if (type === 'hiit') record.hiit_circuit_id = entityId
    if (type === 'cardio') record.cardio_session_id = entityId
    await supabase.from('client_schedule_items').insert(record)
    setSaving(false)
    await load()
  }

  async function removeItem(id) {
    await supabase.from('client_schedule_items').delete().eq('id', id)
    await load()
  }

  async function removeItems(ids) {
    await supabase.from('client_schedule_items').delete().in('id', ids)
    await load()
  }

  async function moveItem(id, toDay) {
    await supabase.from('client_schedule_items').update({ day_of_week: toDay }).eq('id', id)
    await load()
  }

  // Clears the client's own note for a day once it's been acted on (the real training/rest/
  // cardio has been assigned) — leaves every other day's note untouched.
  async function clearDayPreference(day) {
    const next = { ...dayPreferences }
    delete next[day]
    setDayPreferences(next)
    await supabase.from('clients').update({ day_preferences: next }).eq('id', clientId)
  }

  async function addCardioItem(day, customLabel, cardioSessionId, durationMinutes, heartRateZone, timesPerWeek) {
    setSaving(true)
    const existing = items.filter(i => i.day_of_week === day && i.item_type === 'cardio')
    const record = {
      client_id: clientId,
      coach_id: coachId,
      day_of_week: day,
      item_type: 'cardio',
      order_index: existing.length,
    }
    if (cardioSessionId) record.cardio_session_id = cardioSessionId
    if (customLabel) record.custom_label = customLabel
    if (durationMinutes) record.duration_minutes = parseInt(durationMinutes)
    if (heartRateZone) record.heart_rate_zone = heartRateZone
    if (timesPerWeek) record.times_per_week = parseInt(timesPerWeek)
    await supabase.from('client_schedule_items').insert(record)
    setSaving(false)
    await load()
  }

  async function addRestItem(day, subtype) {
    setSaving(true)
    const existing = items.filter(i => i.day_of_week === day && i.item_type === 'rest')
    const record = {
      client_id: clientId,
      coach_id: coachId,
      day_of_week: day,
      item_type: 'rest',
      custom_label: subtype === 'active_rest' ? 'Active Rest Day' : 'Rest Day',
      order_index: existing.length,
    }
    await supabase.from('client_schedule_items').insert(record)
    setSaving(false)
    await load()
  }

  async function toggleExpand(item) {
    if (expandedItemId === item.id) {
      setExpandedItemId(null)
      setEditingItemId(null)
      return
    }
    setExpandedItemId(item.id)
    setEditingItemId(null)
    const progDay = programExercisesByDay[item.day_of_week]
    const fromProgram = progDay && progDay.workout_id === (item.workout_id || null)
    if (!fromProgram && item.workout_id && exerciseDrafts[item.workout_id] === undefined) {
      const { data } = await supabase
        .from('workout_exercises')
        .select('id, name, equipment, exercise_id, sets, reps, rpe, rest_seconds, notes, order_index')
        .eq('workout_id', item.workout_id)
        .order('order_index')
      setExerciseDrafts(prev => ({ ...prev, [item.workout_id]: data || [] }))
    }
  }

  function updateExercise(workoutId, idx, field, value) {
    setExerciseDrafts(prev => ({
      ...prev,
      [workoutId]: prev[workoutId].map((ex, i) => {
        if (i !== idx) return ex
        const updated = { ...ex, [field]: value }
        if (field === 'name') {
          const match = exerciseLibrary.find(l => l.name.toLowerCase() === value.toLowerCase())
          updated.exercise_id = match?.id || null
        }
        return updated
      }),
    }))
  }

  function addExercise(workoutId) {
    setExerciseDrafts(prev => ({
      ...prev,
      [workoutId]: [...(prev[workoutId] || []), { _key: Math.random().toString(36).slice(2), name: '', equipment: null, exercise_id: null, sets: null, reps: '', rpe: '', notes: '' }],
    }))
  }

  function removeExercise(workoutId, idx) {
    setExerciseDrafts(prev => ({
      ...prev,
      [workoutId]: prev[workoutId].filter((_, i) => i !== idx),
    }))
  }

  async function saveExercises(workoutId) {
    setExerciseSaving(prev => ({ ...prev, [workoutId]: true }))
    setExerciseSaveError(prev => ({ ...prev, [workoutId]: '' }))
    const draft = exerciseDrafts[workoutId] || []
    const { error: deleteErr } = await supabase.from('workout_exercises').delete().eq('workout_id', workoutId)
    let insertErr = null
    if (draft.length > 0) {
      const { error } = await supabase.from('workout_exercises').insert(
        draft.map((ex, i) => ({
          workout_id: workoutId,
          order_index: i,
          name: ex.name?.trim() || 'Exercise',
          equipment: ex.equipment || null,
          exercise_id: ex.exercise_id || null,
          sets: ex.sets ? parseInt(ex.sets) : null,
          reps: ex.reps?.trim() || null,
          rpe: ex.rpe?.trim() || null,
          rest_seconds: ex.rest_seconds || null,
          notes: ex.notes?.trim() || null,
        }))
      )
      insertErr = error
    }
    const err = deleteErr || insertErr
    if (err) {
      setExerciseSaveError(prev => ({ ...prev, [workoutId]: err.message || 'Save failed — nothing was changed.' }))
      setExerciseSaving(prev => ({ ...prev, [workoutId]: false }))
      return
    }
    // Re-fetch to get real IDs
    const { data } = await supabase
      .from('workout_exercises')
      .select('id, name, equipment, exercise_id, sets, reps, rpe, rest_seconds, notes, order_index')
      .eq('workout_id', workoutId)
      .order('order_index')
    setExerciseDrafts(prev => ({ ...prev, [workoutId]: data || [] }))
    setExerciseSaving(prev => ({ ...prev, [workoutId]: false }))
  }

  // Discards any unsaved edits by re-fetching the real, saved exercises — so backing out of
  // editing never leaves the read-only view showing changes that were never actually saved.
  async function cancelEditExercises(workoutId) {
    setEditingItemId(null)
    const { data } = await supabase
      .from('workout_exercises')
      .select('id, name, equipment, exercise_id, sets, reps, rpe, rest_seconds, notes, order_index')
      .eq('workout_id', workoutId)
      .order('order_index')
    setExerciseDrafts(prev => ({ ...prev, [workoutId]: data || [] }))
  }

  // A day linked to the assigned training block shows its exercises read-only, since they live in
  // that block's own session_exercises — shared by every client on the block, so editing them here
  // would change training for everyone on it, not just this client. This breaks that link for one
  // day only: it copies today's exercises into a brand-new workout (owned by the coach but never
  // referenced anywhere else) and points this one client's schedule item at it, which is exactly
  // the same "workout_id-linked, independently editable" shape the non-block days already use —
  // so it opens straight into the same editable form afterwards. Named the same as the block's own
  // session for that day (not flagged as a one-off custom copy), so it reads the same as any other
  // workout everywhere its name shows — the coach's own Workout Library included.
  async function customizeForClient(item, progDay) {
    const { data: newWorkout, error } = await supabase
      .from('workouts')
      .insert({ coach_id: coachId, name: progDay.name || item.custom_label || item.day_of_week })
      .select('id')
      .single()
    if (error || !newWorkout) return
    const rows = (progDay.exercises || []).map((ex, i) => {
      const match = exerciseLibrary.find(l => l.name.toLowerCase() === (ex.name || '').toLowerCase())
      return {
        workout_id: newWorkout.id,
        order_index: i,
        name: ex.name || 'Exercise',
        equipment: ex.equipment || null,
        exercise_id: match?.id || null,
        sets: ex.sets || null,
        reps: ex.reps || null,
        rpe: ex.rpe || null,
        notes: ex.notes || null,
      }
    })
    if (rows.length > 0) await supabase.from('workout_exercises').insert(rows)
    await supabase.from('client_schedule_items').update({ workout_id: newWorkout.id }).eq('id', item.id)
    await load()
    setExpandedItemId(item.id)
    setEditingItemId(item.id)
  }

  async function populateFromProgram(prog) {
    if (!prog) return
    setPopulating(true)
    setError('')

    await supabase.from('client_schedule_items')
      .delete().eq('client_id', clientId).in('item_type', ['workout', 'hiit'])

    // Use sessions from nested join; fall back to a direct query if empty
    let rawSessions = prog.training_sessions || []
    if (rawSessions.length === 0) {
      const { data: direct } = await supabase
        .from('training_sessions')
        .select('id, name, workout_id')
        .eq('program_id', prog.id)
      rawSessions = direct || []
    }

    const seenDays = new Set()
    const toInsert = []
    const restDays = []

    for (const s of rawSessions) {
      const parsed = parseDaySession(s, workouts)
      if (!parsed) continue
      const { day, label } = parsed
      if (seenDays.has(day)) continue
      seenDays.add(day)
      const kind = restKind(label)
      if (kind) {
        restDays.push(day)
        toInsert.push({
          client_id: clientId,
          coach_id: coachId,
          day_of_week: day,
          item_type: 'rest',
          custom_label: kind === 'active_rest' ? 'Active Rest Day' : 'Rest Day',
          order_index: 0,
        })
      } else {
        toInsert.push({
          client_id: clientId,
          coach_id: coachId,
          day_of_week: day,
          item_type: 'workout',
          workout_id: s.workout_id || null,
          custom_label: label,
          order_index: 0,
        })
      }
    }

    if (toInsert.length === 0) {
      setError('no_sessions')
      setPopulating(false)
      return
    }

    // Clear out any existing rest entries for days the block now marks as
    // rest/active rest, so re-populating doesn't stack duplicates.
    if (restDays.length > 0) {
      await supabase.from('client_schedule_items')
        .delete().eq('client_id', clientId).eq('item_type', 'rest').in('day_of_week', restDays)
    }

    const { error: insertErr } = await supabase.from('client_schedule_items').insert(toInsert)
    if (insertErr) {
      setError(insertErr.message?.includes('does not exist') || insertErr.code === '42P01'
        ? 'migration_needed'
        : `insert_failed:${insertErr.message}`)
      setPopulating(false)
      return
    }

    setPopulating(false)
    setShowAltPopulate(false)
    await load()
  }

  const hasAnySchedule = items.length > 0

  const assignedProgram = assignment
    ? programs.find(p => p.id === assignment.program_id)
    : null

  useImperativeHandle(ref, () => ({
    populate: () => { if (assignedProgram) populateFromProgram(assignedProgram) },
  }), [assignedProgram])

  // Reports what the parent's own "assigned training block" card needs to render its own
  // populate/re-populate button, so that lives in one place instead of a second box here.
  useEffect(() => {
    const matchedDays = (assignedProgram?.training_sessions || []).filter(s => parseDaySession(s, workouts)).length
    onPopulateInfo?.({ assignedProgram, hasAnySchedule, populating, matchedDays })
  }, [assignedProgram, hasAnySchedule, populating, workouts])

  if (loading) return <LoadingSpinner size="md" className="py-8" />

  // Populate banner — "use different block"
  const blockNums = [...new Set(programs.map(p => parseProgram(p.name)?.block).filter(Boolean))].sort()
  const altDayOptions = altBlock
    ? [...new Set(
        programs
          .filter(p => parseProgram(p.name)?.block === parseInt(altBlock))
          .map(p => parseProgram(p.name)?.days)
          .filter(Boolean)
      )].sort((a, b) => b - a)
    : []

  // Cascading add-workout selector data
  const addBlockOptions = [...new Set(
    programs.map(p => parseProgram(p.name)?.block).filter(Boolean)
  )].sort((a, b) => a - b)

  const addDayOptions = addBlock
    ? [...new Set(
        programs
          .filter(p => parseProgram(p.name)?.block === parseInt(addBlock))
          .map(p => parseProgram(p.name)?.days)
          .filter(Boolean)
      )].sort((a, b) => b - a)
    : []

  const addSessionOptions = (addBlock && addDayVariant)
    ? (() => {
        const prog = programs.find(p => {
          const parsed = parseProgram(p.name)
          return parsed?.block === parseInt(addBlock) && parsed?.days === parseInt(addDayVariant)
        })
        return (prog?.training_sessions || []).map(s => ({
          id: s.workout_id || s.id,
          workoutId: s.workout_id || null,
          label: sessionLabel(s, workouts),
        }))
      })()
    : []

  return (
    <div className="space-y-8">

      {error === 'migration_needed' && (
        <div className="rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/40 px-4 py-3">
          <p className="text-sm font-semibold text-red-700 dark:text-red-400">Database table missing</p>
          <p className="text-sm text-red-600 dark:text-red-500 mt-1">
            Run <code className="font-mono bg-red-100 dark:bg-red-900/40 px-1 rounded">supabase/client-schedule-migration.sql</code> in your Supabase SQL Editor, then refresh the page.
          </p>
        </div>
      )}

      {error === 'no_sessions' && (
        <div className="rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/40 px-4 py-3">
          <p className="text-sm text-amber-700 dark:text-amber-400">
            No sessions found in this programme. Open the <strong>Workouts</strong> library and make sure the block has sessions created.
          </p>
        </div>
      )}

      {error && !['migration_needed', 'no_sessions'].includes(error) && (
        <div className="rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/40 px-4 py-3">
          <p className="text-sm text-red-600 dark:text-red-400">{error.replace('insert_failed:', '')}</p>
        </div>
      )}

      {/* ── Weekly Training Schedule ── */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-semibold text-gray-900 dark:text-white">Weekly Schedule</h3>
        </div>

        {/* Populate/re-populate from the assigned programme is a button on the parent's own
            "assigned training block" card (see onPopulateInfo/ref above) rather than a second box
            here — this is only the escape hatch for populating from a DIFFERENT block instead. */}
        {programs.length > 0 && (
          <div className="mb-4">
            <button
              onClick={() => { setShowAltPopulate(v => !v); setAltBlock(''); setAltDays('') }}
              className="text-xs text-gray-400 hover:text-brand-500 dark:hover:text-brand-400 transition-colors"
            >
              {showAltPopulate ? '▲ Hide' : '▾ Populate from a different block'}
            </button>

            {showAltPopulate && (
              <div className="flex flex-wrap gap-3 items-end pt-2">
                <div>
                  <label className="label text-xs">Block</label>
                  <select className="input" value={altBlock} onChange={e => { setAltBlock(e.target.value); setAltDays('') }}>
                    <option value="">Select block…</option>
                    {blockNums.map(n => <option key={n} value={n}>Block {n}</option>)}
                  </select>
                </div>
                {altBlock && altDayOptions.length > 0 && (
                  <div>
                    <label className="label text-xs">Day variant</label>
                    <select className="input" value={altDays} onChange={e => setAltDays(e.target.value)}>
                      <option value="">Select…</option>
                      {altDayOptions.map(d => <option key={d} value={d}>{d} Day</option>)}
                    </select>
                  </div>
                )}
                <button
                  onClick={() => {
                    const prog = programs.find(p => {
                      const parsed = parseProgram(p.name)
                      return parsed && parsed.block === parseInt(altBlock) && parsed.days === parseInt(altDays)
                    })
                    if (prog) populateFromProgram(prog)
                  }}
                  disabled={!altBlock || !altDays || populating}
                  className="btn-primary"
                >
                  {populating ? 'Populating…' : 'Populate'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Day cards — vertical list with drag-and-drop */}
        <div className="space-y-2">
          {DAYS.map(day => {
            const dayItems = items.filter(i => i.day_of_week === day)
            const isEmpty = dayItems.length === 0
            const isAdding = addingToDay === day
            const isDragTarget = dragOverDay === day

            return (
              <div
                key={day}
                data-day-card={day}
                className={`rounded-2xl border transition-colors ${
                  isDragTarget
                    ? 'border-brand-400 dark:border-brand-500 bg-brand-50 dark:bg-brand-900/20 ring-2 ring-brand-200 dark:ring-brand-800'
                    : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/40'
                }`}
              >
                {/* Day header */}
                <div className="flex items-center justify-between px-4 py-3">
                  <div className="flex items-center gap-2.5">
                    <span className="text-sm font-bold w-24 text-gray-800 dark:text-gray-100">
                      {day}
                    </span>
                    {dayPreferences[day] === 'unavailable' && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30 pl-1.5 pr-1 py-0.5 rounded-full uppercase tracking-wide flex-shrink-0" title="This client marked themselves unavailable to train this day">
                        Can't train
                        <button
                          type="button"
                          onClick={e => { e.stopPropagation(); clearDayPreference(day) }}
                          className="normal-case font-normal text-red-400 hover:text-red-700 dark:hover:text-red-200 leading-none px-0.5"
                          title="Clear this note now that it's been actioned"
                        >×</button>
                      </span>
                    )}
                    {dayPreferences[day] && dayPreferences[day] !== 'unavailable' && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-purple-600 dark:text-purple-400 bg-purple-50 dark:bg-purple-900/30 pl-1.5 pr-1 py-0.5 rounded-full flex-shrink-0" title="This client noted this as taken by something else — plan around it">
                        {dayPreferences[day]}
                        <button
                          type="button"
                          onClick={e => { e.stopPropagation(); clearDayPreference(day) }}
                          className="font-normal text-purple-400 hover:text-purple-700 dark:hover:text-purple-200 leading-none px-0.5"
                          title="Clear this note now that it's been actioned"
                        >×</button>
                      </span>
                    )}
                    {isEmpty && !isAdding && !isDragTarget && (
                      <span className="text-xs text-gray-300 dark:text-gray-700 italic">Rest day</span>
                    )}
                    {isDragTarget && isEmpty && (
                      <span className="text-xs text-brand-400 italic">Drop here</span>
                    )}
                    {!isEmpty && (
                      <div className="flex gap-1.5 flex-wrap">
                        {dayItems.filter(i => i.item_type === 'workout').length > 0 && (
                          <span className="text-[10px] font-semibold text-brand-500 dark:text-brand-400 bg-brand-50 dark:bg-brand-900/30 px-1.5 py-0.5 rounded-full uppercase tracking-wide">
                            {dayItems.filter(i => i.item_type === 'workout').length} workout{dayItems.filter(i => i.item_type === 'workout').length > 1 ? 's' : ''}
                          </span>
                        )}
                        {dayItems.filter(i => i.item_type === 'hiit').length > 0 && (
                          <span className="text-[10px] font-semibold text-orange-500 dark:text-orange-400 bg-orange-50 dark:bg-orange-900/30 px-1.5 py-0.5 rounded-full uppercase tracking-wide">
                            HIIT
                          </span>
                        )}
                        {dayItems.filter(i => i.item_type === 'cardio').length > 0 && (
                          <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/30 px-1.5 py-0.5 rounded-full uppercase tracking-wide">
                            Cardio
                          </span>
                        )}
                        {dayItems.filter(i => i.item_type === 'rest').map(i => (
                          <span key={i.id} className="text-[10px] font-semibold text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700/60 px-1.5 py-0.5 rounded-full uppercase tracking-wide">
                            {i.custom_label || 'Rest'}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  {!isAdding && (
                    <button
                      onClick={() => {
                        setAddingToDay(day)
                        setAddType('workout')
                        setAddBlock('')
                        setAddDayVariant('')
                        setAddItemId('')
                        setAddCardioText('')
                        setAddRestSubtype('rest')
                      }}
                      className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-300 font-medium transition-colors"
                    >
                      + Add
                    </button>
                  )}
                </div>

                {/* Assigned items */}
                {dayItems.length > 0 && (
                  <div className="px-4 pb-3 space-y-2">
                    {(() => {
                      // An Active Rest day with cardio assigned reads as one event, not
                      // two — fold the cardio item into the rest item's own card
                      // (styled green) instead of rendering them as separate rows.
                      const cardioItem = dayItems.find(i => i.item_type === 'cardio')
                      const activeRestItem = dayItems.find(i => i.item_type === 'rest' && i.custom_label === 'Active Rest Day')
                      const mergeCardioId = (activeRestItem && cardioItem) ? cardioItem.id : null
                      const renderItems = mergeCardioId
                        ? dayItems.filter(i => i.id !== mergeCardioId).map(i => i.id === activeRestItem.id ? { ...i, _cardio: cardioItem } : i)
                        : dayItems
                      return renderItems
                    })().map(item => {
                      const isHiit = item.item_type === 'hiit'
                      const isCardio = item.item_type === 'cardio'
                      const isRest = item.item_type === 'rest'
                      const mergedCardio = item._cardio
                      const wktName = workouts.find(w => w.id === item.workout_id)?.name
                      const cs = cardioSessions.find(c => c.id === item.cardio_session_id)
                      const mergedCs = mergedCardio && cardioSessions.find(c => c.id === mergedCardio.cardio_session_id)
                      const label = mergedCardio
                        ? `${item.custom_label} — ${mergedCardio.custom_label || mergedCs?.name || 'Cardio'}`
                        : isHiit
                          ? (hiitCircuits.find(h => h.id === item.hiit_circuit_id)?.name || 'HIIT')
                          : isCardio
                            ? `${item.custom_label || cs?.name || 'Cardio'}${item.duration_minutes ? ` — ${item.duration_minutes} min` : ''}${item.heart_rate_zone ? ` · ${item.heart_rate_zone}${formatZoneBpm(clientDob, item.heart_rate_zone) ? ` (${formatZoneBpm(clientDob, item.heart_rate_zone)})` : ''}` : ''}`
                            : isRest
                              ? (item.custom_label || 'Rest Day')
                              : (stripDay(wktName) || wktName || item.custom_label || 'Workout')
                      const isDragging = dragItemId === item.id
                      const isExpanded = expandedItemId === item.id
                      const progDay = programExercisesByDay[item.day_of_week]
                      const fromProgram = progDay && progDay.workout_id === (item.workout_id || null)
                      const exercises = fromProgram ? progDay.exercises : (item.workout_id ? exerciseDrafts[item.workout_id] : null)

                      return (
                        <div key={item.id}>
                          <div
                            className={`flex items-center justify-between rounded-xl px-3 py-2.5 transition-opacity ${
                              isDragging ? 'opacity-40' : ''
                            } ${
                              mergedCardio
                                ? 'bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-100 dark:border-emerald-800/40'
                                : isHiit
                                  ? 'bg-orange-50 dark:bg-orange-900/20 border border-orange-100 dark:border-orange-800/40'
                                  : isCardio
                                    ? 'bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-100 dark:border-emerald-800/40'
                                    : isRest
                                      ? 'bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700'
                                      : 'bg-brand-50 dark:bg-brand-900/20 border border-brand-100 dark:border-brand-800/40'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 flex-1 min-w-0">
                              {/* Drag handle (workouts/HIIT only) — Pointer Events rather than the
                                  HTML5 Drag and Drop API, since that API never fires from a touch
                                  gesture at all (no iOS/Android support), which made this silently
                                  do nothing on a phone despite working fine with a mouse. Pointer
                                  Events unify mouse/touch/pen, so the same handlers drive both.
                                  touch-action: none stops the browser treating the drag as a page
                                  scroll. setPointerCapture keeps move/up events routed here even as
                                  the finger moves over other elements, so elementFromPoint below is
                                  the only thing needed to figure out which day it's currently over. */}
                              {!isCardio && !isRest && (
                                <svg
                                  className={`w-5 h-5 flex-shrink-0 cursor-grab active:cursor-grabbing ${isHiit ? 'text-orange-300' : 'text-brand-300'}`}
                                  style={{ touchAction: 'none' }}
                                  fill="currentColor" viewBox="0 0 20 20"
                                  onPointerDown={e => {
                                    e.preventDefault()
                                    e.currentTarget.setPointerCapture(e.pointerId)
                                    setDragItemId(item.id)
                                  }}
                                  onPointerMove={e => {
                                    if (dragItemId !== item.id) return
                                    const dayEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-day-card]')
                                    setDragOverDay(dayEl?.dataset.dayCard || null)
                                  }}
                                  onPointerUp={async e => {
                                    if (dragItemId !== item.id) return
                                    const dayEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-day-card]')
                                    const toDay = dayEl?.dataset.dayCard
                                    setDragOverDay(null)
                                    setDragItemId(null)
                                    if (toDay && toDay !== item.day_of_week) await moveItem(item.id, toDay)
                                  }}
                                  onPointerCancel={() => { setDragItemId(null); setDragOverDay(null) }}
                                >
                                  <path d="M7 2a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 2zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 8zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 14zm6-8a2 2 0 1 0-.001-4.001A2 2 0 0 0 13 6zm0 2a2 2 0 1 0 .001 4.001A2 2 0 0 0 13 8zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 13 14z"/>
                                </svg>
                              )}
                              {/* Cardio icon */}
                              {(isCardio || mergedCardio) && (
                                <svg className="w-3.5 h-3.5 flex-shrink-0 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" />
                                </svg>
                              )}
                              {/* Rest icon */}
                              {isRest && !mergedCardio && (
                                <svg className="w-3.5 h-3.5 flex-shrink-0 text-gray-400 dark:text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
                                </svg>
                              )}
                              {/* Clickable name for workouts */}
                              {!isCardio && !isHiit && !isRest ? (
                                <button
                                  className="text-left flex-1 min-w-0"
                                  onClick={() => toggleExpand(item)}
                                >
                                  <p className="text-sm font-semibold leading-tight text-brand-700 dark:text-brand-300 truncate">
                                    {label}
                                  </p>
                                  <p className="text-[11px] mt-0.5 text-brand-400/80">
                                    Workout {isExpanded ? '▲' : '▼'}
                                  </p>
                                </button>
                              ) : isRest ? (
                                <div className="flex-1 min-w-0">
                                  <p className={`text-sm font-semibold leading-tight truncate ${mergedCardio ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-600 dark:text-gray-300'}`}>
                                    {label}
                                  </p>
                                  {mergedCardio ? (
                                    <p className="text-[11px] mt-0.5 text-emerald-500/70">
                                      {mergedCardio.duration_minutes ? `${mergedCardio.duration_minutes} min` : 'Cardio'}
                                      {mergedCardio.heart_rate_zone ? ` · ${mergedCardio.heart_rate_zone}${formatZoneBpm(clientDob, mergedCardio.heart_rate_zone) ? ` (${formatZoneBpm(clientDob, mergedCardio.heart_rate_zone)})` : ''}` : ''}
                                    </p>
                                  ) : item.custom_label === 'Active Rest Day' && !items.some(i => i.day_of_week === item.day_of_week && i.item_type === 'cardio') && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setAddingToDay(item.day_of_week)
                                        setAddType('cardio')
                                        setAddBlock('')
                                        setAddDayVariant('')
                                        setAddItemId('')
                                        setAddCardioDuration('')
                                        setAddCardioZone('')
                                      }}
                                      className="text-[11px] font-medium text-amber-600 hover:text-amber-700 dark:text-amber-400 dark:hover:text-amber-300 mt-0.5"
                                    >
                                      Active rest — pick some cardio →
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <div className="flex-1 min-w-0">
                                  <p className={`text-sm font-semibold leading-tight truncate ${
                                    isHiit ? 'text-orange-700 dark:text-orange-300' : 'text-emerald-700 dark:text-emerald-300'
                                  }`}>
                                    {label}
                                  </p>
                                  <p className={`text-[11px] mt-0.5 ${isHiit ? 'text-orange-400/80' : 'text-emerald-500/70'}`}>
                                    {isHiit ? 'HIIT' : cs?.duration_minutes ? `${cs.duration_minutes} min` : 'Cardio'}
                                  </p>
                                </div>
                              )}
                            </div>
                            <button
                              onClick={() => mergedCardio ? removeItems([item.id, mergedCardio.id]) : removeItem(item.id)}
                              className="text-gray-300 hover:text-red-400 dark:text-gray-600 dark:hover:text-red-400 transition-colors p-1 flex-shrink-0"
                              title="Remove"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                              </svg>
                            </button>
                          </div>

                          {/* Exercise detail panel — editable */}
                          {isExpanded && !isCardio && !isHiit && !isRest && (
                            <div className="mt-1 ml-4 rounded-xl border border-brand-100 dark:border-brand-800/30 bg-brand-50/50 dark:bg-brand-900/10 px-3 py-3">
                              {fromProgram ? (
                                <div className="space-y-2">
                                  <p className="text-xs text-gray-400">
                                    From the assigned training block — <Link to={`/coach/training/${assignment.program_id}`} className="text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 underline">edit exercises there</Link> to change it for everyone on this block.
                                  </p>
                                  {exercises.length === 0 ? (
                                    <p className="text-xs text-gray-400">No exercises added on the block for this day yet.</p>
                                  ) : (
                                    <div className="space-y-1">
                                      {exercises.map(ex => (
                                        <div key={ex.id} className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                                          <span className="flex-1 font-medium truncate">{ex.name}</span>
                                          {ex.equipment && <span className="text-gray-400">{ex.equipment}</span>}
                                          <span className="w-10 text-center text-gray-400">{ex.sets ?? '—'}</span>
                                          <span className="w-14 text-center text-gray-400">{ex.reps || '—'}</span>
                                          <span className="w-10 text-center text-gray-400">{ex.rpe || '—'}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  <button
                                    onClick={() => customizeForClient(item, progDay)}
                                    className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 font-medium inline-flex items-center gap-1"
                                  >
                                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                    Customize just for this client
                                  </button>
                                </div>
                              ) : exercises === undefined ? (
                                <p className="text-xs text-gray-400">Loading…</p>
                              ) : exercises === null ? (
                                <p className="text-xs text-gray-400">
                                  This day comes from the assigned training block, not the Workout Library, so its exercises aren't editable here — use "Edit exercises" on the training block below, or view/log them on the client's Training page.
                                </p>
                              ) : editingItemId !== item.id ? (
                                <div className="space-y-2">
                                  {exercises.length === 0 ? (
                                    <p className="text-xs text-gray-400">No exercises added for this day yet.</p>
                                  ) : (
                                    <div className="space-y-1">
                                      {exercises.map(ex => (
                                        <div key={ex.id} className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                                          <span className="flex-1 font-medium truncate">{ex.name}</span>
                                          {ex.equipment && <span className="text-gray-400">{ex.equipment}</span>}
                                          <span className="w-10 text-center text-gray-400">{ex.sets ?? '—'}</span>
                                          <span className="w-14 text-center text-gray-400">{ex.reps || '—'}</span>
                                          <span className="w-10 text-center text-gray-400">{ex.rpe || '—'}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  <button
                                    onClick={() => setEditingItemId(item.id)}
                                    className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 font-medium inline-flex items-center gap-1"
                                  >
                                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                    Edit exercises for this client
                                  </button>
                                </div>
                              ) : (
                                <div className="space-y-2">
                                  {exercises.length > 0 && (
                                    <div className="flex gap-2 text-[10px] font-semibold text-gray-400 uppercase tracking-wide pb-1 border-b border-brand-100 dark:border-brand-800/30">
                                      <span className="flex-1">Exercise</span>
                                      <span className="w-20 text-center">Variation</span>
                                      <span className="w-12 text-center">Sets</span>
                                      <span className="w-16 text-center">Reps</span>
                                      <span className="w-12 text-center">RPE</span>
                                      <span className="w-5" />
                                    </div>
                                  )}
                                  {exercises.map((ex, idx) => (
                                    <div key={ex.id || ex._key || idx} className="flex flex-wrap gap-2 items-center">
                                      {/* Full width of its own line on a narrow phone — rather than
                                          squeezed down to a sliver by the fixed-width fields below,
                                          which made it effectively unusable — and shares the row
                                          normally once there's enough space (sm and up). */}
                                      <select
                                        className="w-full sm:flex-1 sm:w-auto min-w-0 input py-1 text-xs"
                                        value={ex.name || ''}
                                        onChange={e => updateExercise(item.workout_id, idx, 'name', e.target.value)}
                                      >
                                        <option value="">Select exercise…</option>
                                        {/* Keeps whatever's already set selectable even if it's not in the
                                            library (e.g. a one-off name typed before this was a dropdown) —
                                            otherwise picking it here would silently blank it out. */}
                                        {ex.name && !exerciseLibrary.some(l => l.name === ex.name) && (
                                          <option value={ex.name}>{ex.name}</option>
                                        )}
                                        {exerciseLibrary.map(l => <option key={l.id} value={l.name}>{l.name}</option>)}
                                      </select>
                                      <select
                                        className="input py-1 text-xs w-20"
                                        value={ex.equipment ?? ''}
                                        onChange={e => updateExercise(item.workout_id, idx, 'equipment', e.target.value || null)}
                                      >
                                        <option value="">Variation…</option>
                                        {EQUIPMENT_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                      </select>
                                      <input
                                        className="input py-1 text-xs w-12 text-center"
                                        type="number" onFocus={e => e.target.select()}
                                        min={1}
                                        placeholder="Sets"
                                        value={ex.sets ?? ''}
                                        onChange={e => updateExercise(item.workout_id, idx, 'sets', e.target.value ? parseInt(e.target.value) : null)}
                                      />
                                      <input
                                        className="input py-1 text-xs w-16 text-center"
                                        placeholder="Reps"
                                        value={ex.reps ?? ''}
                                        onChange={e => updateExercise(item.workout_id, idx, 'reps', e.target.value)}
                                      />
                                      <input
                                        className="input py-1 text-xs w-12 text-center"
                                        placeholder="RPE"
                                        value={ex.rpe ?? ''}
                                        onChange={e => updateExercise(item.workout_id, idx, 'rpe', e.target.value)}
                                      />
                                      <button
                                        onClick={() => removeExercise(item.workout_id, idx)}
                                        className="text-gray-300 hover:text-red-400 dark:text-gray-600 dark:hover:text-red-400 w-5 flex-shrink-0 text-base leading-none"
                                      >×</button>
                                    </div>
                                  ))}
                                  <div className="flex items-center justify-between pt-1">
                                    <button
                                      onClick={() => addExercise(item.workout_id)}
                                      className="text-xs text-brand-500 hover:text-brand-700 dark:hover:text-brand-400 font-medium inline-flex items-center gap-1"
                                    >
                                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                                      </svg>
                                      Add exercise
                                    </button>
                                    <div className="flex items-center gap-2">
                                      {exerciseSaveError[item.workout_id] && (
                                        <span className="text-xs text-red-500 max-w-[10rem] truncate" title={exerciseSaveError[item.workout_id]}>
                                          {exerciseSaveError[item.workout_id]}
                                        </span>
                                      )}
                                      <button
                                        onClick={() => cancelEditExercises(item.workout_id)}
                                        className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 font-medium"
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        onClick={() => saveExercises(item.workout_id)}
                                        disabled={exerciseSaving[item.workout_id]}
                                        className={`py-1 px-3 text-xs rounded-lg font-medium ${exerciseSaveError[item.workout_id] ? 'bg-red-500 hover:bg-red-600 text-white' : 'btn-primary'}`}
                                      >
                                        {exerciseSaving[item.workout_id] ? 'Saving…' : exerciseSaveError[item.workout_id] ? 'Retry' : 'Save'}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Inline add form */}
                {isAdding && (
                  <div className="px-4 pb-4 space-y-3 border-t border-gray-100 dark:border-gray-800 pt-3">
                    {/* Type toggle */}
                    <div className="flex gap-2">
                      {['workout', 'hiit', 'cardio', 'rest'].map(type => (
                        <button
                          key={type}
                          onClick={() => { setAddType(type); setAddWorkoutSource('block'); setAddBlock(''); setAddDayVariant(''); setAddItemId(''); setAddCardioText(''); setAddRestSubtype('rest') }}
                          className={`flex-1 text-sm py-1.5 rounded-lg font-medium capitalize transition-colors ${
                            addType === type
                              ? type === 'workout' ? 'bg-brand-500 text-white'
                                : type === 'hiit' ? 'bg-orange-500 text-white'
                                : type === 'cardio' ? 'bg-emerald-500 text-white'
                                : 'bg-gray-400 dark:bg-gray-500 text-white'
                              : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                        >
                          {type === 'hiit' ? 'HIIT' : type === 'rest' ? 'Rest' : type.charAt(0).toUpperCase() + type.slice(1)}
                        </button>
                      ))}
                    </div>

                    {addType === 'rest' && (
                      <div className="flex gap-2">
                        {['rest', 'active_rest'].map(sub => (
                          <button
                            key={sub}
                            onClick={() => setAddRestSubtype(sub)}
                            className={`flex-1 text-sm py-2 rounded-lg font-medium transition-colors border ${
                              addRestSubtype === sub
                                ? 'border-gray-400 dark:border-gray-500 bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-100'
                                : 'border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 hover:border-gray-300 dark:hover:border-gray-600'
                            }`}
                          >
                            {sub === 'active_rest' ? 'Active Rest Day' : 'Rest Day'}
                          </button>
                        ))}
                      </div>
                    )}

                    {addType === 'workout' && (
                      <div className="space-y-2">
                        <div className="flex gap-2">
                          {[{ v: 'block', label: 'From a training block' }, { v: 'library', label: 'From my workout library' }].map(({ v, label }) => (
                            <button
                              key={v}
                              type="button"
                              onClick={() => { setAddWorkoutSource(v); setAddBlock(''); setAddDayVariant(''); setAddItemId('') }}
                              className={`flex-1 text-xs py-1.5 rounded-lg font-medium transition-colors border ${
                                addWorkoutSource === v
                                  ? 'border-brand-400 bg-brand-50 dark:bg-brand-900/20 text-brand-700 dark:text-brand-400'
                                  : 'border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 hover:border-gray-300 dark:hover:border-gray-600'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>

                        {addWorkoutSource === 'block' ? (
                          <>
                            <select
                              className="input w-full"
                              value={addBlock}
                              onChange={e => { setAddBlock(e.target.value); setAddDayVariant(''); setAddItemId('') }}
                            >
                              <option value="">Select block…</option>
                              {addBlockOptions.map(n => <option key={n} value={n}>Block {n}</option>)}
                            </select>
                            {addBlock && (
                              <select
                                className="input w-full"
                                value={addDayVariant}
                                onChange={e => { setAddDayVariant(e.target.value); setAddItemId('') }}
                              >
                                <option value="">Select days…</option>
                                {addDayOptions.map(d => <option key={d} value={d}>{d} Day</option>)}
                              </select>
                            )}
                            {addDayVariant && (
                              <select
                                className="input w-full"
                                value={addItemId}
                                onChange={e => setAddItemId(e.target.value)}
                              >
                                <option value="">Select session…</option>
                                {addSessionOptions.map(s => (
                                  <option key={s.id} value={s.workoutId || ''} disabled={!s.workoutId}>{s.label}</option>
                                ))}
                              </select>
                            )}
                          </>
                        ) : (
                          <select
                            className="input w-full"
                            value={addItemId}
                            onChange={e => setAddItemId(e.target.value)}
                          >
                            <option value="">Select a workout…</option>
                            {workouts.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                          </select>
                        )}
                      </div>
                    )}

                    {addType === 'hiit' && (
                      <select className="input w-full" value={addItemId} onChange={e => setAddItemId(e.target.value)}>
                        <option value="">Select a HIIT circuit…</option>
                        {hiitCircuits.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
                      </select>
                    )}

                    {addType === 'cardio' && (
                      <div className="space-y-2">
                        <select
                          autoFocus
                          className="input w-full"
                          value={addItemId}
                          onChange={e => setAddItemId(e.target.value)}
                        >
                          <option value="">Select cardio session…</option>
                          {cardioSessions.map(c => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                        <input
                          type="number" onFocus={e => e.target.select()}
                          min={1}
                          className="input w-full"
                          placeholder="Duration (minutes)"
                          value={addCardioDuration}
                          onChange={e => setAddCardioDuration(e.target.value)}
                        />
                        <select
                          className="input w-full"
                          value={addCardioZone}
                          onChange={e => setAddCardioZone(e.target.value)}
                        >
                          <option value="">Heart rate zone (optional)…</option>
                          {ZONE_OPTIONS.map(z => <option key={z} value={z}>{z}</option>)}
                        </select>
                        {addCardioZone && (
                          formatZoneBpm(clientDob, addCardioZone)
                            ? <p className="text-xs text-emerald-600 dark:text-emerald-400">Target: {formatZoneBpm(clientDob, addCardioZone)}</p>
                            : <p className="text-xs text-gray-400">Add this client's date of birth to their profile to show a target heart rate.</p>
                        )}
                      </div>
                    )}

                    <div className="flex gap-2">
                      <button
                        onClick={async () => {
                          if (addType === 'rest') {
                            await addRestItem(day, addRestSubtype)
                          } else if (addType === 'cardio') {
                            if (!addItemId) return
                            await addCardioItem(day, null, addItemId, addCardioDuration || null, addCardioZone || null)
                          } else {
                            if (!addItemId) return
                            await addItem(day, addType, addItemId)
                          }
                          setAddingToDay(null)
                          setAddWorkoutSource('block')
                          setAddBlock('')
                          setAddDayVariant('')
                          setAddItemId('')
                          setAddCardioDuration('')
                          setAddCardioZone('')
                          setAddRestSubtype('rest')
                        }}
                        disabled={addType !== 'rest' && !addItemId || saving}
                        className="btn-primary text-sm"
                      >
                        Add to {day}
                      </button>
                      <button
                        onClick={() => { setAddingToDay(null); setAddWorkoutSource('block'); setAddBlock(''); setAddDayVariant(''); setAddItemId(''); setAddCardioDuration(''); setAddCardioZone(''); setAddRestSubtype('rest') }}
                        className="btn-secondary text-sm"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* ── Flexible cardio — "whenever works for them" ──────────────────────────
          Not tied to a specific day, so it lives outside the Mon–Sun grid above. Shows on every
          day of the client's to-do list; they tick it off once and it counts for the whole week
          (see ClientTodoList.jsx). */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-white">Flexible Cardio</h3>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Not tied to a day — shows every day, done once it counts for the whole week</p>
          </div>
          {!addingFlexCardio && (
            <button
              onClick={() => { setAddingFlexCardio(true); setAddFlexItemId(''); setAddFlexDuration(''); setAddFlexZone(''); setAddFlexTimesPerWeek('1') }}
              className="text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 font-medium"
            >
              + Add flexible cardio
            </button>
          )}
        </div>

        <div className="space-y-2">
          {items.filter(i => i.day_of_week === 'Any' && i.item_type === 'cardio').map(item => {
            const name = item.custom_label || cardioSessions.find(c => c.id === item.cardio_session_id)?.name || 'Cardio'
            const zoneBpm = item.heart_rate_zone ? formatZoneBpm(clientDob, item.heart_rate_zone) : null
            return (
              <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/40">
                <div>
                  <p className="text-sm font-medium text-gray-800 dark:text-gray-100">{name}</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">
                    {item.times_per_week > 1 ? `${item.times_per_week}x/week` : '1x/week'}
                    {item.duration_minutes ? ` · ${item.duration_minutes} min` : null}
                    {item.heart_rate_zone ? ` · ${item.heart_rate_zone}${zoneBpm ? ` (${zoneBpm})` : ''}` : null}
                  </p>
                </div>
                <button onClick={() => removeItem(item.id)} className="p-1 text-gray-300 hover:text-red-400 dark:text-gray-700 dark:hover:text-red-400 flex-shrink-0 transition-colors" title="Remove">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            )
          })}

          {addingFlexCardio && (
            <div className="p-4 space-y-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/40">
              <select autoFocus className="input w-full" value={addFlexItemId} onChange={e => setAddFlexItemId(e.target.value)}>
                <option value="">Select cardio session…</option>
                {cardioSessions.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <div>
                <label className="block text-xs text-gray-400 dark:text-gray-500 mb-1">Times per week</label>
                <input
                  type="number" onFocus={e => e.target.select()}
                  min={1}
                  className="input w-full"
                  placeholder="1"
                  value={addFlexTimesPerWeek}
                  onChange={e => setAddFlexTimesPerWeek(e.target.value)}
                />
              </div>
              <input
                type="number" onFocus={e => e.target.select()}
                min={1}
                className="input w-full"
                placeholder="Duration (minutes)"
                value={addFlexDuration}
                onChange={e => setAddFlexDuration(e.target.value)}
              />
              <select className="input w-full" value={addFlexZone} onChange={e => setAddFlexZone(e.target.value)}>
                <option value="">Heart rate zone (optional)…</option>
                {ZONE_OPTIONS.map(z => <option key={z} value={z}>{z}</option>)}
              </select>
              {addFlexZone && (
                formatZoneBpm(clientDob, addFlexZone)
                  ? <p className="text-xs text-emerald-600 dark:text-emerald-400">Target: {formatZoneBpm(clientDob, addFlexZone)}</p>
                  : <p className="text-xs text-gray-400">Add this client's date of birth to their profile to show a target heart rate.</p>
              )}
              <div className="flex gap-2">
                <button
                  onClick={async () => {
                    if (!addFlexItemId) return
                    await addCardioItem('Any', null, addFlexItemId, addFlexDuration || null, addFlexZone || null, addFlexTimesPerWeek || null)
                    setAddingFlexCardio(false)
                  }}
                  disabled={!addFlexItemId || saving}
                  className="btn-primary text-sm"
                >
                  Add
                </button>
                <button onClick={() => setAddingFlexCardio(false)} className="btn-secondary text-sm">Cancel</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
})

export default ClientWeeklyPlan
