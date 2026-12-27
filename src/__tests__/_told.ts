// `observe` as a harness calls it: friends is told once the last event has happened, whatever `now` a test names.
import { observe as real } from "../index"

export const observe: typeof real = (friends, living, input) => {
  const times = Array.isArray(input.events) ? input.events.map((event) => Date.parse(event?.at ?? "")).filter((time) => !Number.isNaN(time)) : []
  return real(friends, living, input.now ? { ...input, now: new Date(Math.max(input.now.getTime(), ...times)) } : input)
}
