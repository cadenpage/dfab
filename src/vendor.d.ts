declare module '@freesewing/shale' {
  import type { PathOp, Point } from './geometry.ts'
  type DraftPath = { ops: PathOp[]; asPathstring(): string }
  type DraftPart = {
    hidden: boolean
    paths: Record<string, DraftPath | undefined>
    snippets: Record<string, { def: string; anchor: Point }>
  }
  type Cutlist = Record<string, {
    cutOnFold?: [Point, Point]
    materials: { fabric: [{ cut: number; identical: boolean; onFold: boolean }] }
  }>
  export class Shale {
    constructor(settings?: {
      measurements: Record<string, number>
      sa: number
      expand: boolean
      options: Record<string, number | string | boolean>
    })
    getConfig(): { measurements: string[]; options: Record<string, { pct: number; min: number; max: number }> }
    draft(): this
    render(): string
    parts: [Record<string, DraftPart>]
    setStores: [{ get(name: 'cutlist'): Cutlist }]
    getLogs(): { pattern: { error: string[] }; sets: { error: string[] }[] }
  }
}

declare module '@freesewing/models' {
  export const cisMaleAdult38: Record<string, number>
}

declare module '@freesewing/albert' {
  import { Shale } from '@freesewing/shale'
  export const Albert: typeof Shale
}

declare module '@jscad/stl-serializer' {
  import type { Geom3 } from '@jscad/modeling/src/geometries/types'
  const serializer: { serialize(options: { binary: true }, geometry: Geom3): ArrayBuffer[] }
  export default serializer
}
