import { DataTypes, Model, type Sequelize } from "sequelize"
import type { AnswerAttributes, AnswerCreationAttributes } from "./types.js"
export class Answer
  extends Model<AnswerAttributes, AnswerCreationAttributes>
  implements AnswerAttributes
{
  declare id: number
  declare questionId: number
  declare text: string
  declare votes: number
  declare position: number
  declare createdAt: Date
  declare updatedAt: Date
  public static associate(): void {}
}
export function initializeAnswer(sequelize: Sequelize) {
  Answer.init(
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      questionId: { type: DataTypes.INTEGER, allowNull: false },
      text: { type: DataTypes.STRING(160), allowNull: false },
      votes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      position: { type: DataTypes.INTEGER, allowNull: false },
      createdAt: { type: DataTypes.DATE, field: "created_at" },
      updatedAt: { type: DataTypes.DATE, field: "updated_at" },
    },
    { sequelize, tableName: "answers", underscored: true }
  )
}
