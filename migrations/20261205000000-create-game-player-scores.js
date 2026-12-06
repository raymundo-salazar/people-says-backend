"use strict"
module.exports = {
  async up(q, S) {
    await q.createTable("game_player_scores", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      game_id: {
        type: S.INTEGER,
        allowNull: false,
        references: { model: "games", key: "id" },
        onDelete: "CASCADE",
      },
      player_id: {
        type: S.INTEGER,
        allowNull: false,
        references: { model: "players", key: "id" },
        onDelete: "CASCADE",
      },
      points: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      created_at: { type: S.DATE, allowNull: false, defaultValue: S.NOW },
      updated_at: { type: S.DATE, allowNull: false, defaultValue: S.NOW },
    })
    await q.addConstraint("game_player_scores", {
      fields: ["game_id", "player_id"],
      type: "unique",
      name: "game_player_scores_game_player_unique",
    })
    await q.sequelize.query(
      "INSERT INTO game_player_scores (game_id, player_id, points, created_at, updated_at) SELECT teams.game_id, players.id, COALESCE(SUM(question_responses.awarded_points), 0), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM players JOIN teams ON teams.id = players.team_id LEFT JOIN question_responses ON question_responses.player_id = players.id AND question_responses.game_id = teams.game_id GROUP BY teams.game_id, players.id"
    )
  },
  async down(q) {
    await q.dropTable("game_player_scores")
  },
}
