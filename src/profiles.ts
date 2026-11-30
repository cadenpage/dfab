import { allMeasurementKeys, isValidMeasurement, toMillimeters } from './draft.ts'
import type { Measurements, Unit } from './draft.ts'

export type Profile = { id: string; name: string; measurements: Measurements; estimates?: string[] }
export type ProfileState = { selectedId: string; unit: Unit; profiles: Profile[] }
export const STORAGE_KEY = 'dfab.profiles.v1'
export const LEGACY_STORAGE_KEY = 'selvedge.profiles.v1'
export const CADEN_ESTIMATES_KEY = 'dfab.caden-estimates.v1'
const initialState = (): ProfileState => ({ selectedId: 'caden', unit: 'in', profiles: [{ id: 'caden', name: 'Caden', measurements: {} }] })
export function addCadenEstimates(state: ProfileState, estimatesInches: Record<string, number>): ProfileState {
  return { ...state, profiles: state.profiles.map((profile) => {
    if (profile.id !== 'caden') return profile
    const measurements = { ...profile.measurements }
    const estimates = new Set(profile.estimates)
    const entries = allMeasurementKeys.flatMap((key) => {
      const mm = toMillimeters(estimatesInches[key], 'in')
      return isValidMeasurement(mm) ? [[key, mm] as const] : []
    })
    // Earlier versions stored this exact starter set without estimate labels.
    const previousStarterSet = entries.every(([key, mm]) => measurements[key] === mm)
    for (const [key, mm] of entries) {
      if (!isValidMeasurement(measurements[key]) || previousStarterSet) {
        measurements[key] = mm
        estimates.add(key)
      }
    }
    return { ...profile, measurements, estimates: [...estimates] }
  }) }
}

export function readProfileState(json: string | null, blankSlate = false): ProfileState {
  const fallback = (): ProfileState => blankSlate ? { selectedId: '', unit: 'in', profiles: [] } : initialState()
  if (!json) return fallback()
  try {
    const { selectedId, unit, profiles } = JSON.parse(json)
    if (!Array.isArray(profiles)) return fallback()
    const saved: Profile[] = []
    const ids = new Set(['example'])
    for (const profile of profiles) {
      if (!profile || typeof profile.id !== 'string' || !profile.id || ids.has(profile.id) ||
          typeof profile.name !== 'string' || !profile.name.trim() || !profile.measurements || typeof profile.measurements !== 'object') continue
      const measurements = Object.fromEntries(allMeasurementKeys.flatMap((key) => {
        const value = profile.measurements[key]
        return isValidMeasurement(value) ? [[key, value]] : []
      }))
      const estimates = Array.isArray(profile.estimates)
        ? allMeasurementKeys.filter((key) => Object.hasOwn(measurements, key) && profile.estimates.includes(key)) : []
      ids.add(profile.id)
      saved.push({ id: profile.id, name: profile.name.trim().slice(0, 60), measurements, ...(estimates.length ? { estimates } : {}) })
    }
    if (saved.length === 0) return fallback()
    return { selectedId: saved.some(({ id }) => id === selectedId) ? selectedId : saved[0].id, unit: unit === 'cm' ? 'cm' : 'in', profiles: saved }
  } catch {
    return fallback()
  }
}

export function missingMeasurements(profile: Profile, required: readonly string[]): string[] {
  return required.filter((key) => !isValidMeasurement(profile.measurements[key]))
}
