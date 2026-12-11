// RoomGrantStore — persistence seam for owner-authorized ScopedRoomGrant records.
// Mirrors GrantStore so callers can supply an in-memory store or FileRoomGrantStore
// without coupling core evaluation logic to the filesystem.

import type { ScopedRoomGrant } from "./room-grants"

export interface RoomGrantStore {
  get(id: string): Promise<ScopedRoomGrant | null>
  put(id: string, grant: ScopedRoomGrant): Promise<void>
  delete(id: string): Promise<void>
  listAll(): Promise<ScopedRoomGrant[]>
}
