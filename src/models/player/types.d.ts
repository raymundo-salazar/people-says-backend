export interface PlayerAttributes {
  id: number
  teamId: number
  name: string
  sortOrder: number
  createdAt: Date
  updatedAt: Date
}
export interface PlayerCreationAttributes {
  teamId: number
  name: string
  sortOrder: number
}
