import { memo, useEffect, useRef } from 'react'

// Each eye is [center x, center y, angle, length, bend]; the carton
// follows with [vertical offset, tilt, height].
type Eye = readonly [number, number, number, number, number]
const pose = (left: Eye, right: Eye, y = 0, tilt = 0, height = 1) =>
  [...left, ...right, y, tilt, height] as const
type Pose = ReturnType<typeof pose>

const welcome = pose([101, 79, 90, 20, 0], [114, 75, 90, 20, 0])
const blinkHalf = pose([101, 79, 90, 5, 0], [114, 75, 90, 5, 0], 0.45)
const blink = pose([101, 79, 168, 11, 0], [114, 75, 168, 11, 0], 1.6, 1.2, 0.98)
const thinking = pose([102, 73, 90, 11, 0], [115, 69, 90, 11, 0], -0.6, -1.5)
const glance = pose([105, 70, 83, 10, 0], [118, 66, 87, 9, 0], -0.9, -2.3)
const working = pose([100, 78, 90, 21, 0], [113, 74, 90, 21, 0], -0.7)
const workLeft = pose([100, 77, 86, 22, 0], [113, 77, 86, 14, 0], -1.2, -1.25)
const workRight = pose([101, 81, 94, 14, 0], [114, 73, 94, 22, 0], 0.5, 1.1)
const waiting = pose([102, 79, -13, 7, 0], [116, 75, -13, 7, 0])
const peek = pose([104, 78, 79, 9, 0], [118, 74, 79, 9, 0], -0.8, 1.05)
const warning = pose([102, 76, 65, 13, 0], [115, 72, 108, 13, 0], -0.3, -0.7)
const alert = pose([102, 75, 80, 19, 0], [115, 71, 100, 19, 0], -3.2, -2, 1.025)
const error = pose([102, 80, -13, 9, 5], [116, 76, -13, 9, 5], 1, -1.6, 0.989)
const droop = pose([102, 83, -13, 10, 7], [116, 79, -13, 10, 7], 1.9, -3.1, 0.975)
const rest = pose([102, 81, -14, 7, 1], [116, 77, -14, 7, 1], 0.4)
const breath = pose([102, 80, -14, 9, 1.4], [116, 76, -14, 9, 1.4], -1.4, 0.6, 1.055)

type Keyframe = readonly [time: number, pose: Pose]
const loops = {
  welcome: [[0, welcome], [0.38, welcome], [0.47, blinkHalf], [0.59, blink], [0.85, blink], [0.97, blinkHalf], [1.12, welcome], [3.4, welcome]],
  thinking: [[0, thinking], [0.22, glance], [1.10, glance], [1.68, thinking], [2.4, thinking]],
  working: [[0, working], [0.28, workLeft], [0.70, workRight], [1.14, workLeft], [1.56, working], [1.85, working]],
  waiting: [[0, waiting], [0.82, waiting], [1.17, peek], [1.51, peek], [1.88, waiting], [3.2, waiting]],
  warning: [[0, warning], [0.17, alert], [0.65, alert], [0.98, warning], [2.9, warning]],
  error: [[0, error], [0.41, droop], [1.16, droop], [1.75, error], [3.1, error]],
  rest: [[0, rest], [1.7, breath], [3.4, rest]],
} satisfies Record<string, readonly Keyframe[]>

export type ClerkBoxMood = 'idle' | keyof typeof loops

const idleWelcomeDuration = 6.8
const idleRestDuration = 6.8

function activeLoop(mood: ClerkBoxMood, age: number): [readonly Keyframe[], number] {
  if (mood !== 'idle') return [loops[mood], age]
  const time = age % (idleWelcomeDuration + idleRestDuration)
  return time < idleWelcomeDuration
    ? [loops.welcome, time]
    : [loops.rest, time - idleWelcomeDuration]
}

function sample(keys: readonly Keyframe[], age: number, target: number[]) {
  const time = age % keys[keys.length - 1][0]
  let i = 1
  while (time >= keys[i][0]) i++
  const [start, from] = keys[i - 1]
  const [end, to] = keys[i]
  const fraction = (time - start) / (end - start)
  const eased = fraction * fraction * (3 - 2 * fraction)
  for (let j = 0; j < target.length; j++) target[j] = from[j] + (to[j] - from[j]) * eased
}

function eyePath(values: readonly number[], i: number) {
  const x = values[i]
  const y = values[i + 1]
  const angle = values[i + 2] * Math.PI / 180
  const radius = values[i + 3] / 2
  const bend = values[i + 4]
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return `M${(x - cos * radius).toFixed(2)} ${(y - sin * radius).toFixed(2)} Q${(x - sin * bend).toFixed(2)} ${(y + cos * bend).toFixed(2)} ${(x + cos * radius).toFixed(2)} ${(y + sin * radius).toFixed(2)}`
}

function cartonPose(values: readonly number[]) {
  return `translate(0 ${values[10].toFixed(2)}) rotate(${values[11].toFixed(2)} 88 115) translate(88 115) scale(1 ${values[12].toFixed(4)}) translate(-88 -115)`
}

/** Decorative by default; nearby conversation UI already describes the run state. */
const ClerkBoxMascot = memo(function ClerkBoxMascot({ mood = 'idle', className }: {
  mood?: ClerkBoxMood
  className?: string
}) {
  const svg = useRef<SVGSVGElement>(null)
  const carton = useRef<SVGGElement>(null)
  const leftEye = useRef<SVGPathElement>(null)
  const rightEye = useRef<SVGPathElement>(null)
  const initialPose = useRef(loops[mood === 'idle' ? 'welcome' : mood][0][1])
  const updateMood = useRef<(next: ClerkBoxMood) => void>(() => undefined)

  useEffect(() => {
    if (!svg.current || !carton.current || !leftEye.current || !rightEye.current) return
    const root = svg.current
    const parts = [leftEye.current, rightEye.current, carton.current] as const
    const attributes = ['d', 'd', 'transform'] as const
    const painted = ['', '', '']
    const position = [...initialPose.current] as number[]
    const target = position.slice()
    const velocity = Array<number>(position.length).fill(0)
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
    let current: ClerkBoxMood = 'idle'
    let age = 0
    let last: number | null = null
    let frame: number | null = null
    let visible = true

    function render(values: readonly number[]) {
      const next = [eyePath(values, 0), eyePath(values, 5), cartonPose(values)]
      for (let i = 0; i < parts.length; i++) {
        if (painted[i] === next[i]) continue
        parts[i].setAttribute(attributes[i], next[i])
        painted[i] = next[i]
      }
    }

    function tick(now: number) {
      const dt = last === null ? 0 : Math.min((now - last) / 1000, 0.04)
      last = now
      age += dt
      const [keys, elapsed] = activeLoop(current, age)
      sample(keys, elapsed, target)

      // Preserve position and velocity when the next state interrupts the current pose.
      const rate = 20
      const decay = Math.exp(-rate * dt)
      for (let i = 0; i < position.length; i++) {
        const delta = position[i] - target[i]
        const carry = velocity[i] + rate * delta
        position[i] = target[i] + (delta + carry * dt) * decay
        velocity[i] = (velocity[i] - rate * carry * dt) * decay
      }
      render(position)
      frame = requestAnimationFrame(tick)
    }

    function stop() {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      last = null
    }

    function sync() {
      if (preference.matches) {
        stop()
        const still = loops[current === 'idle' ? 'welcome' : current][0][1]
        position.splice(0, position.length, ...still)
        velocity.fill(0)
        render(position)
      } else if (visible && !document.hidden) {
        if (frame === null) frame = requestAnimationFrame(tick)
      } else {
        stop()
      }
    }

    const observer = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      sync()
    }) : null
    observer?.observe(root)
    preference.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    updateMood.current = (next) => {
      if (current !== next) age = 0
      current = next
      sync()
    }
    return () => {
      observer?.disconnect()
      preference.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
      stop()
    }
  }, [])

  useEffect(() => updateMood.current(mood), [mood])

  return (
    <svg ref={svg} viewBox="40 23 96 98" className={className} aria-hidden="true" focusable="false">
      <g ref={carton} transform={cartonPose(initialPose.current)}>
        <ClerkBoxFaces />
        <g fill="none" stroke="#fffdf4" strokeWidth="3.4" strokeLinecap="round">
          <path ref={leftEye} d={eyePath(initialPose.current, 0)} />
          <path ref={rightEye} d={eyePath(initialPose.current, 5)} />
        </g>
      </g>
    </svg>
  )
})

function ClerkBoxFaces() {
  return (
    <g stroke="#5d452d" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M47 42 91 29l38 12-45 15z" fill="#d8bd86" />
      <path d="M47 42 84 56v59l-37-14z" fill="#aa8351" />
      <path d="M84 56 129 41l-2 61-43 13z" fill="#c6a56d" />
    </g>
  )
}

/** The mascot at icon sizes stays still, including when a list has many sub-agents. */
export function ClerkBoxIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="43 26 90 92" className={className} aria-hidden="true" focusable="false">
      <ClerkBoxFaces />
      <path d="M100 64v10m13-14v10" fill="none" stroke="#fffdf4" strokeWidth="4.5" strokeLinecap="round" />
    </svg>
  )
}

export default ClerkBoxMascot
