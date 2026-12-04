import { DataTypes, Model, type Sequelize } from "sequelize"
import type { GameAttributes, GameCreationAttributes } from "./types.js"
export class Game extends Model<GameAttributes, GameCreationAttributes> implements GameAttributes {
  declare id: number
  declare code: string
  declare name: string | null
  declare mode: GameAttributes["mode"]
  declare theme: GameAttributes["theme"]
  declare phase: string
  declare activeTeam: "blue" | "red" | null
  declare activePlayerId: number | null
  declare hostToken: string
  declare createdAt: Date
  declare updatedAt: Date
  public static associate(): void {}
}
export function initializeGame(sequelize: Sequelize) {
  Game.init(
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      code: { type: DataTypes.STRING(8), allowNull: false, unique: true },
      name: { type: DataTypes.STRING(120) },
      mode: { type: DataTypes.STRING(32), allowNull: false },
      theme: { type: DataTypes.STRING(32), allowNull: false, defaultValue: "classic" },
      phase: { type: DataTypes.STRING(32), allowNull: false, defaultValue: "lobby" },
      activeTeam: { type: DataTypes.STRING(8), allowNull: true, field: "active_team" },
      activePlayerId: { type: DataTypes.INTEGER, allowNull: true, field: "active_player_id" },
      hostToken: {
        type: DataTypes.STRING(80),
        allowNull: false,
        unique: true,
        field: "host_token",
      },
      createdAt: { type: DataTypes.DATE, field: "created_at" },
      updatedAt: { type: DataTypes.DATE, field: "updated_at" },
    },
    { sequelize, tableName: "games", underscored: true }
  )
}
