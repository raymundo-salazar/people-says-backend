"use strict"

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("games", "theme", {
      type: Sequelize.STRING(32),
      allowNull: false,
      defaultValue: "classic",
    })
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("games", "theme")
  },
}
