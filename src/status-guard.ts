import type { Status } from "./types"

/** Older servers omit `ready`, so a non-empty account list stands in for it. */
export function statusReady(status: Status) {
  return status.ready === undefined ? status.accounts.length > 0 : status.ready === true
}

/** Keeps the newest snapshot when a late reply carries an older epoch or revision. */
export function acceptStatus(previous: Status | undefined, next: Status): Status {
  if (previous?.epoch !== next.epoch) {
    return previous?.epoch !== undefined && (next.epoch === undefined || next.epoch < previous.epoch) ? previous : next
  }
  if (previous?.revision !== undefined && (next.revision === undefined || next.revision < previous.revision)) {
    return previous
  }
  return next
}
