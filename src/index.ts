import "dotenv/config"
import express, { type Request, type RequestHandler } from "express"
import cors from "cors"
import * as helmetModule from "helmet"
import { handle as i18nHandle } from "i18next-http-middleware"
import morgan from "morgan"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { Server } from "socket.io"
import { createAdapter } from "@socket.io/redis-adapter"
import { Redis } from "ioredis"
import { Op, QueryTypes } from "sequelize"
import {
  Answer,
  Game,
  GameStrike,
  Player,
  Question,
  QuestionResponse,
  Team,
  database,
} from "./models/index.js"
import {
  createInitialState,
  advancePlayer,
  currentPlayer,
  finishRound,
  otherTeam,
  registerStrike,
  revealAnswer,
  startTiebreaker,
  validateRoundConfigs,
  type GameState,
  type RoundConfig,
  type TeamConfig,
  type TeamId,
} from "./game/rules.js"
import i18n from "./locales/i18n.js"

type Role = "host" | "display" | "blue_button" | "red_button" | "pending"
type GameTheme = "classic" | "christmas" | "valentines"
const gameThemes: GameTheme[] = ["classic", "christmas", "valentines"]
type Device = {
  id: string
  role: Role
  name: string
  deviceType: string
  connectedAt: number
  socketId?: string
  controller?: boolean
}
type Room = {
  game: Game
  state: StoredState
  devices: Map<string, Device>
  buzzerWinner: TeamId | null
  autoTimer?: ReturnType<typeof setTimeout>
}
type StoredState = GameState & {
  questionId: number
  questionPrompt: string
  answerIds: number[]
  answers: Array<{ text: string; points: number; position: number }>
  teamIds?: Record<TeamId, number>
  playerIds?: Record<TeamId, number[]>
  roundQuestions?: Array<{ roundIndex: number; questionId: number; prompt: string }>
  roundWinner?: TeamId | null
  roundPoints?: number
}
const rooms = new Map<string, Room>()
const app = express()
const helmet = helmetModule.default as unknown as () => RequestHandler
const origins = [process.env.APP_ORIGIN, ...(process.env.APP_ORIGINS ?? "").split(",")]
  .filter((value): value is string => Boolean(value))
  .map((value) => value.trim())
  .filter(Boolean)
const allowedOrigins = origins.length ? origins : ["http://localhost:5173", "http://localhost:5174"]
app.set("trust proxy", true)
app.use(helmet())
app.use(cors({ origin: allowedOrigins }))
app.use(express.json())
app.use(morgan("combined"))
app.use(i18nHandle(i18n))
const token = () => randomBytes(24).toString("hex")
const makeCode = () => randomBytes(4).toString("hex").toUpperCase()
const publicState = (state: Record<string, unknown>) => {
  const copy = structuredClone(state)
  const answers = Array.isArray(copy.answers) ? copy.answers : []
  const revealed = Array.isArray(copy.revealed) ? copy.revealed : []
  delete copy.answerIds
  copy.answers = answers.map((answer, index) =>
    revealed.includes(index) ? answer : { ...answer, text: "", points: 0 }
  )
  copy.answerCount = answers.length
  return copy
}
const prepareFaceoff = (state: StoredState) => {
  state.faceoffStrikes = { blue: 0, red: 0 }
  state.faceoffStrikeTeam = undefined
  state.faceoff = {
    bluePlayer: currentPlayer(state, "blue"),
    redPlayer: currentPlayer(state, "red"),
  }
}
async function normalizedState(game: Game): Promise<StoredState> {
  const runtime = (
    await database.query<any>("SELECT * FROM game_runtime WHERE game_id = :gameId", {
      replacements: { gameId: game.id },
      type: QueryTypes.SELECT,
    })
  )[0]
  const rounds = await database.query<any>(
    "SELECT * FROM game_round_configs WHERE game_id = :gameId ORDER BY round_index",
    { replacements: { gameId: game.id }, type: QueryTypes.SELECT }
  )
  const teams = await database.query<any>(
    "SELECT * FROM game_team_states WHERE game_id = :gameId ORDER BY team_key",
    { replacements: { gameId: game.id }, type: QueryTypes.SELECT }
  )
  const runtimeAnswers = await database.query<any>(
    "SELECT * FROM game_runtime_answers WHERE game_id = :gameId ORDER BY answer_index",
    { replacements: { gameId: game.id }, type: QueryTypes.SELECT }
  )
  const roundQuestions = await database.query<any>(
    "SELECT game_round_questions.round_index, game_round_questions.question_id, questions.prompt FROM game_round_questions JOIN questions ON questions.id = game_round_questions.question_id WHERE game_round_questions.game_id=:gameId ORDER BY game_round_questions.round_index",
    { replacements: { gameId: game.id }, type: QueryTypes.SELECT }
  )
  const configuredTeams = await Team.findAll({
    where: { gameId: game.id },
    include: [{ model: Player, as: "players" }],
    order: [["color", "ASC"]],
  })
  const teamConfig = (["blue", "red"] as TeamId[]).map((key) => {
    const row = configuredTeams.find((team) => team.color === key)
    return {
      id: key,
      name:
        teams.find((item) => item.team_key === key)?.team_name ??
        row?.name ??
        (key === "blue" ? "Equipo Azul" : "Equipo Rojo"),
      players:
        (row?.get("players") as Player[] | undefined)
          ?.sort((a, b) => a.sortOrder - b.sortOrder)
          .map((player) => player.name) ?? [],
    }
  }) as [TeamConfig, TeamConfig]
  const playerIds = Object.fromEntries(
    (configuredTeams as Team[]).map((team) => [
      team.color,
      (team.get("players") as Player[] | undefined)
        ?.sort((a, b) => a.sortOrder - b.sortOrder)
        .map((player) => player.id) ?? [],
    ])
  ) as Record<TeamId, number[]>
  const state: StoredState = {
    phase: game.phase as GameState["phase"],
    roundIndex: runtime?.round_index ?? 0,
    roundConfigs: rounds.map((row) => ({
      answerCount: row.answer_count,
      multiplier: row.multiplier,
    })),
    teams: teamConfig,
    scores: {
      blue: teams.find((row) => row.team_key === "blue")?.score ?? 0,
      red: teams.find((row) => row.team_key === "red")?.score ?? 0,
    },
    turnIndex: {
      blue: teams.find((row) => row.team_key === "blue")?.turn_index ?? 0,
      red: teams.find((row) => row.team_key === "red")?.turn_index ?? 0,
    },
    control: runtime?.control ?? null,
    revealed: runtimeAnswers.filter((row) => row.revealed).map((row) => row.answer_index),
    strikes: {
      blue: teams.find((row) => row.team_key === "blue")?.strikes ?? 0,
      red: teams.find((row) => row.team_key === "red")?.strikes ?? 0,
    },
    faceoffStrikes: {
      blue: teams.find((row) => row.team_key === "blue")?.faceoff_strikes ?? 0,
      red: teams.find((row) => row.team_key === "red")?.faceoff_strikes ?? 0,
    },
    faceoffStrikeTeam: runtime?.faceoff_strike_team ?? undefined,
    pot: runtime?.pot ?? 0,
    roundWinner: runtime?.round_winner ?? null,
    roundPoints: runtime?.round_points ?? 0,
    stealTeam: runtime?.steal_team ?? null,
    questionId: runtime?.question_id,
    questionPrompt: "",
    answerIds: runtimeAnswers.map((row) => row.answer_id),
    answers: runtimeAnswers.map((row) => ({
      text: row.text,
      points: row.points,
      position: row.position,
    })),
    teamIds: Object.fromEntries(
      (configuredTeams as Team[]).map((team) => [team.color, team.id])
    ) as Record<TeamId, number>,
    playerIds,
    roundQuestions: roundQuestions.map((row) => ({
      roundIndex: row.round_index,
      questionId: row.question_id,
      prompt: row.prompt,
    })),
  }
  if (
    runtime?.faceoff_first_team ||
    runtime?.faceoff_second_team ||
    game.phase === "faceoff" ||
    game.phase === "decision" ||
    game.phase === "tiebreaker"
  )
    state.faceoff = {
      firstTeam: runtime?.faceoff_first_team ?? undefined,
      firstIndex: runtime?.faceoff_first_index ?? undefined,
      secondTeam: runtime?.faceoff_second_team ?? undefined,
      secondIndex: runtime?.faceoff_second_index ?? undefined,
      activeTeam: game.activeTeam ?? undefined,
      bluePlayer: state.teams[0].players[state.turnIndex.blue],
      redPlayer: state.teams[1].players[state.turnIndex.red],
    }
  if (state.questionId) {
    const question = await Question.findByPk(state.questionId)
    state.questionPrompt = question?.prompt ?? ""
  }
  state.participantScores = await participantScoresForGame(game.id)
  return state
}
async function participantScoresForGame(gameId: number) {
  const rows = await database.query<{
    color: TeamId
    name: string
    points: number | string
  }>(
    "SELECT teams.color, players.name, COALESCE(game_player_scores.points, 0) AS points FROM players JOIN teams ON teams.id = players.team_id LEFT JOIN game_player_scores ON game_player_scores.player_id = players.id AND game_player_scores.game_id = :gameId WHERE teams.game_id = :gameId ORDER BY teams.color, players.sort_order",
    { replacements: { gameId }, type: QueryTypes.SELECT }
  )
  return {
    blue: rows
      .filter((row) => row.color === "blue")
      .map((row) => ({ name: row.name, points: Number(row.points) })),
    red: rows
      .filter((row) => row.color === "red")
      .map((row) => ({ name: row.name, points: Number(row.points) })),
  }
}
async function ensureParticipantScores(gameId: number) {
  const players = await database.query<{ id: number }>(
    "SELECT players.id FROM players JOIN teams ON teams.id = players.team_id WHERE teams.game_id = :gameId",
    { replacements: { gameId }, type: QueryTypes.SELECT }
  )
  for (const player of players)
    await database.query(
      "INSERT INTO game_player_scores (game_id, player_id, points, created_at, updated_at) VALUES (:gameId, :playerId, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT (game_id, player_id) DO NOTHING",
      { replacements: { gameId, playerId: player.id } }
    )
}
async function incrementParticipantScore(gameId: number, playerId: number | null, points: number) {
  if (!playerId || !points) return
  await database.query(
    "UPDATE game_player_scores SET points = points + :points, updated_at = CURRENT_TIMESTAMP WHERE game_id = :gameId AND player_id = :playerId",
    { replacements: { gameId, playerId, points } }
  )
}
async function reassignRoundParticipantPoints(
  gameId: number,
  gameRoundId: number | null,
  playerId: number | null,
  points: number
) {
  if (!gameRoundId) return incrementParticipantScore(gameId, playerId, points)
  const contributions = await database.query<{ playerId: number; points: number | string }>(
    "SELECT player_id AS playerId, SUM(awarded_points) AS points FROM question_responses WHERE game_id = :gameId AND game_round_id = :gameRoundId AND player_id IS NOT NULL GROUP BY player_id",
    { replacements: { gameId, gameRoundId }, type: QueryTypes.SELECT }
  )
  for (const contribution of contributions)
    await incrementParticipantScore(gameId, contribution.playerId, -Number(contribution.points))
  await incrementParticipantScore(gameId, playerId, points)
}
const awardStealPoints = reassignRoundParticipantPoints
const auth = (req: Request, game: Game) =>
  req.header("x-host-token") === game.hostToken ||
  req.body?.hostToken === game.hostToken ||
  req.query.hostToken === game.hostToken
const currentRoundId = async (gameId: number, roundIndex: number) => {
  const [round] = await database.query<{ id: number }>(
    "SELECT id FROM game_rounds WHERE game_id=:gameId AND round_index=:roundIndex LIMIT 1",
    { replacements: { gameId, roundIndex }, type: QueryTypes.SELECT }
  )
  return round?.id ?? null
}
const snapshot = (room: Room, privateView = false) => ({
  code: room.game.code,
  name: room.game.name,
  mode: room.game.mode,
  theme: room.game.theme,
  activeTeam: room.game.activeTeam,
  activePlayerId: room.game.activePlayerId,
  activePlayer: (() => {
    if (!room.game.activeTeam || !room.game.activePlayerId) return null
    const state = room.state
    const teamIndex = state.teams.findIndex((team) => team.id === room.game.activeTeam)
    const team = state.teams[teamIndex]
    const playerIndex =
      state.playerIds?.[room.game.activeTeam]?.indexOf(room.game.activePlayerId) ?? -1
    return team && playerIndex >= 0
      ? {
          id: room.game.activePlayerId,
          name: team.players[playerIndex],
          team: room.game.activeTeam,
        }
      : null
  })(),
  state: (() => {
    const state = structuredClone(room.state) as StoredState & {
      strikeLimit?: number
      displayStrikes?: Record<TeamId, number>
    }
    const faceoffMode = ["faceoff", "decision", "tiebreaker"].includes(state.phase)
    state.strikeLimit = faceoffMode ? 5 : state.phase === "steal" ? 1 : 3
    state.displayStrikes = faceoffMode
      ? (state.faceoffStrikes ?? { blue: 0, red: 0 })
      : state.strikes
    return privateView ? state : publicState(state)
  })(),
  devices: [...room.devices.values()],
})
async function loadRoom(code: string) {
  const normalized = code.toUpperCase()
  const cached = rooms.get(normalized)
  if (cached) {
    await syncDevices(cached)
    return cached
  }
  const game = await Game.findOne({ where: { code: normalized } })
  if (!game) return null
  const state = await normalizedState(game)
  if (game.activeTeam) state.control = game.activeTeam
  const room = { game, state, devices: new Map<string, Device>(), buzzerWinner: null }
  rooms.set(normalized, room)
  await syncDevices(room)
  return room
}
async function questionFor(count: number, gameId?: number, categoryIds?: number[]) {
  const where: any = { answersCount: count }
  if (gameId) {
    const rows = await database.query<{ question_id: number }>(
      "SELECT question_id FROM game_questions WHERE game_id=:gameId",
      { replacements: { gameId }, type: QueryTypes.SELECT }
    )
    where.id = rows.map((row) => row.question_id)
  } else if (categoryIds?.length) where.categoryId = categoryIds
  const question = await Question.findOne({ where, order: [["id", "ASC"]] })
  if (!question) throw new Error("question_not_found")
  const answers = await Answer.findAll({
    where: { questionId: question.id },
    order: [["position", "ASC"]],
  })
  return { question, answers }
}
async function candidateQuestion(count: number, categoryIds: number[], excludedIds: number[] = []) {
  const where: any = {
    answersCount: { [Op.gte]: count },
    categoryId: categoryIds,
  }
  if (excludedIds.length) where.id = { [Op.notIn]: excludedIds }
  const questions = await Question.findAll({
    where,
  })
  const shuffled = [...questions].sort(() => Math.random() - 0.5)
  const question = shuffled[0]
  if (!question) throw new Error("question_not_found")
  return {
    id: question.id,
    prompt: question.prompt,
    answerCount: question.answersCount,
    categoryId: question.categoryId,
  }
}
function calculatePoints(
  answers: Array<{ votes: number; text: string; position: number; id: number }>
) {
  const total = answers.reduce((sum, answer) => sum + answer.votes, 0)
  if (!total) throw new Error("question_votes_required")
  const exact = answers.map((answer) => (answer.votes * 100) / total)
  const points = exact.map(Math.floor)
  const remaining = 100 - points.reduce((sum, value) => sum + value, 0)
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort(
      (a, b) => b.remainder - a.remainder || answers[a.index].position - answers[b.index].position
    )
  for (let i = 0; i < remaining; i++) points[order[i].index] += 1
  return answers.map((answer, index) => ({ ...answer, points: points[index] }))
}
async function prepareQuestion(questionId: number, answerCount: number, categoryIds: number[]) {
  if (!Number.isInteger(questionId) || questionId <= 0) throw new Error("invalid_question_id")
  const question = await Question.findOne({ where: { id: questionId, categoryId: categoryIds } })
  if (!question || question.answersCount < answerCount)
    throw new Error("question_does_not_have_enough_answers")
  const answers = await Answer.findAll({
    where: { questionId },
    order: [
      ["votes", "DESC"],
      ["position", "ASC"],
    ],
    limit: answerCount,
  })
  if (answers.length < answerCount) throw new Error("question_does_not_have_enough_answers")
  return {
    question,
    answers: calculatePoints(
      answers.map((answer) => ({
        id: answer.id,
        text: answer.text,
        votes: answer.votes,
        position: answer.position,
      }))
    ),
  }
}
async function persist(room: Room, state: Record<string, unknown>) {
  room.state = state as StoredState
  room.game.phase = typeof state.phase === "string" ? state.phase : "lobby"
  const faceoff = state.faceoff as { activeTeam?: TeamId; firstTeam?: TeamId } | undefined
  room.game.activeTeam =
    (["faceoff", "decision", "tiebreaker"].includes(room.game.phase)
      ? (faceoff?.activeTeam ?? faceoff?.firstTeam)
      : room.game.phase === "steal"
        ? (state.stealTeam as TeamId | null | undefined)
        : (state.control as TeamId | null | undefined)) ?? null
  const activePlayerIds = state.playerIds as Record<TeamId, number[]> | undefined
  const turnIndex = state.turnIndex as Record<TeamId, number> | undefined
  const activeTeam = room.game.activeTeam
  room.game.activePlayerId = activeTeam
    ? (activePlayerIds?.[activeTeam]?.[turnIndex?.[activeTeam] ?? 0] ?? null)
    : null
  const typed = room.state
  const [currentRound] = await database.query<any>(
    "SELECT id FROM game_rounds WHERE game_id=:gameId AND round_index=:roundIndex LIMIT 1",
    {
      replacements: { gameId: room.game.id, roundIndex: typed.roundIndex },
      type: QueryTypes.SELECT,
    }
  )
  for (const key of ["blue", "red"] as TeamId[]) {
    const config = typed.teams.find((team) => team.id === key)!
    const [team] = await Team.findOrCreate({
      where: { gameId: room.game.id, color: key },
      defaults: { gameId: room.game.id, color: key, name: config.name },
    })
    team.name = config.name
    await team.save()
    const players = await Player.findAll({
      where: { teamId: team.id },
      order: [["sortOrder", "ASC"]],
    })
    for (const [sortOrder, name] of config.players.entries()) {
      const player = players[sortOrder] ?? Player.build({ teamId: team.id, name, sortOrder })
      player.name = name
      player.sortOrder = sortOrder
      await player.save()
    }
    if (players.length > config.players.length)
      await Player.destroy({
        where: { teamId: team.id, sortOrder: { [Op.gte]: config.players.length } },
      })
  }
  await database.query(
    "UPDATE game_runtime SET game_round_id=:gameRoundId, question_id=:questionId, round_index=:roundIndex, pot=:pot, control=:control, steal_team=:stealTeam, round_winner=:roundWinner, round_points=:roundPoints, faceoff_strike_team=:faceoffStrikeTeam, faceoff_first_team=:firstTeam, faceoff_first_index=:firstIndex, faceoff_second_team=:secondTeam, faceoff_second_index=:secondIndex, updated_at=CURRENT_TIMESTAMP WHERE game_id=:gameId",
    {
      replacements: {
        gameId: room.game.id,
        gameRoundId: currentRound?.id ?? null,
        questionId: typed.questionId ?? null,
        roundIndex: typed.roundIndex,
        pot: typed.pot,
        control: typed.control ?? null,
        stealTeam: typed.stealTeam ?? null,
        roundWinner: typed.roundWinner ?? null,
        roundPoints: typed.roundPoints ?? 0,
        faceoffStrikeTeam: typed.faceoffStrikeTeam ?? null,
        firstTeam: typed.faceoff?.firstTeam ?? null,
        firstIndex: typed.faceoff?.firstIndex ?? null,
        secondTeam: typed.faceoff?.secondTeam ?? null,
        secondIndex: typed.faceoff?.secondIndex ?? null,
      },
    }
  )
  if (currentRound?.id) {
    await database.query(
      "UPDATE game_rounds SET points=:points, winner_team=:winnerTeam, status=:status, started_at=COALESCE(started_at,CURRENT_TIMESTAMP), finished_at=:finishedAt, updated_at=CURRENT_TIMESTAMP WHERE id=:roundId",
      {
        replacements: {
          roundId: currentRound.id,
          points: typed.roundPoints ?? 0,
          winnerTeam: typed.roundWinner ?? null,
          status: ["round_result", "final"].includes(room.game.phase) ? "finished" : "active",
          finishedAt: ["round_result", "final"].includes(room.game.phase) ? new Date() : null,
        },
      }
    )
  }
  await database.query("DELETE FROM game_round_configs WHERE game_id=:gameId", {
    replacements: { gameId: room.game.id },
  })
  for (const [roundIndex, config] of typed.roundConfigs.entries())
    await database.query(
      "INSERT INTO game_round_configs (game_id, round_index, answer_count, multiplier, created_at, updated_at) VALUES (:gameId,:roundIndex,:answerCount,:multiplier,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
      {
        replacements: {
          gameId: room.game.id,
          roundIndex,
          answerCount: config.answerCount,
          multiplier: config.multiplier,
        },
      }
    )
  for (const key of ["blue", "red"] as TeamId[])
    await database.query(
      "UPDATE game_team_states SET team_name=:name, score=:score, turn_index=:turnIndex, strikes=:strikes, faceoff_strikes=:faceoffStrikes, updated_at=CURRENT_TIMESTAMP WHERE game_id=:gameId AND team_key=:key",
      {
        replacements: {
          gameId: room.game.id,
          key,
          name: typed.teams.find((team) => team.id === key)?.name ?? key,
          score: typed.scores[key],
          turnIndex: typed.turnIndex[key],
          strikes: typed.strikes[key],
          faceoffStrikes: typed.faceoffStrikes[key] ?? 0,
        },
      }
    )
  await ensureParticipantScores(room.game.id)
  await database.query(
    "UPDATE game_runtime_answers SET revealed=false, updated_at=CURRENT_TIMESTAMP WHERE game_id=:gameId",
    { replacements: { gameId: room.game.id } }
  )
  for (const index of typed.revealed)
    await database.query(
      "UPDATE game_runtime_answers SET revealed=true, updated_at=CURRENT_TIMESTAMP WHERE game_id=:gameId AND answer_index=:index",
      { replacements: { gameId: room.game.id, index } }
    )
  await database.query("DELETE FROM game_runtime_answers WHERE game_id=:gameId", {
    replacements: { gameId: room.game.id },
  })
  for (const [index, answer] of typed.answers.entries())
    await database.query(
      "INSERT INTO game_runtime_answers (game_id, answer_index, answer_id, text, points, position, revealed, created_at, updated_at) VALUES (:gameId,:index,:answerId,:text,:points,:position,:revealed,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
      {
        replacements: {
          gameId: room.game.id,
          index,
          answerId: typed.answerIds[index] ?? null,
          text: answer.text,
          points: answer.points,
          position: answer.position,
          revealed: typed.revealed.includes(index),
        },
      }
    )
  typed.participantScores = await participantScoresForGame(room.game.id)
  await room.game.save()
  return state
}
function emitState(io: Server, room: Room) {
  io.to(room.game.code).emit("game:state", snapshot(room))
  for (const client of io.sockets.sockets.values())
    if (client.data.room === room.game.code && client.data.role === "host")
      client.emit("game:state", snapshot(room, true))
}

app.get(["/health", "/api/health"], (_req, res) => res.json({ ok: true, service: "people-says" }))
app.post("/api/rooms", async (req, res) => {
  try {
    if (req.body?.theme !== undefined && !gameThemes.includes(req.body.theme))
      throw new Error("invalid_theme")
    const configs: RoundConfig[] = (
      Array.isArray(req.body?.rounds) ? req.body.rounds : [10, 8, 6, 5, 4]
    ).map((item: unknown) =>
      typeof item === "number"
        ? { answerCount: item, multiplier: 1 as const }
        : (item as RoundConfig)
    )
    const incoming = (Array.isArray(req.body?.teams) ? req.body.teams : []) as Array<{
      name?: string
      players?: string[]
    }>
    const teams: [TeamConfig, TeamConfig] = [
      {
        id: "blue",
        name: incoming[0]?.name ?? "Equipo Azul",
        players: incoming[0]?.players?.filter(Boolean) ?? ["Jugador 1"],
      },
      {
        id: "red",
        name: incoming[1]?.name ?? "Equipo Rojo",
        players: incoming[1]?.players?.filter(Boolean) ?? ["Jugador 1"],
      },
    ]
    const state = createInitialState(configs, teams) as StoredState
    const hostToken = token()
    let code = ""
    do code = makeCode()
    while (await Game.findOne({ where: { code } }))
    const requestedCategoryIds = Array.isArray(req.body?.categoryIds)
      ? req.body.categoryIds.map(Number).filter(Number.isInteger)
      : []
    const categoryIds = requestedCategoryIds.length
      ? (
          await database.query<{ id: number }>("SELECT id FROM categories WHERE id IN (:ids)", {
            replacements: { ids: requestedCategoryIds },
            type: QueryTypes.SELECT,
          })
        ).map((category) => category.id)
      : (
          await database.query<{ id: number }>("SELECT id FROM categories ORDER BY id", {
            type: QueryTypes.SELECT,
          })
        ).map((category) => category.id)
    if (!categoryIds.length) throw new Error("category_required")
    const requestedQuestions = Array.isArray(req.body?.questions) ? req.body.questions : []
    const usedQuestionIds = new Set<number>()
    const preparedQuestions = []
    for (let index = 0; index < configs.length; index++) {
      const requestedId = Number(requestedQuestions[index]?.id)
      const hasRequestedQuestion =
        Number.isInteger(requestedId) && requestedId > 0 && !usedQuestionIds.has(requestedId)
      const prepared = hasRequestedQuestion
        ? await prepareQuestion(requestedId, configs[index].answerCount, categoryIds)
        : await (async () => {
            const candidate = await candidateQuestion(configs[index].answerCount, categoryIds, [
              ...usedQuestionIds,
            ])
            if (!Number.isInteger(candidate.id)) throw new Error("question_not_found")
            return prepareQuestion(candidate.id, configs[index].answerCount, categoryIds)
          })()
      usedQuestionIds.add(prepared.question.id)
      preparedQuestions.push(prepared)
    }
    const selected = preparedQuestions[0]
    if (!selected?.answers?.length) throw new Error("questions_required")
    state.questionId = selected.question.id
    state.questionPrompt = selected.question.prompt
    state.roundQuestions = preparedQuestions.map((prepared, roundIndex) => ({
      roundIndex,
      questionId: prepared.question.id,
      prompt: prepared.question.prompt,
    }))
    state.answerIds = selected.answers.map((a) => a.id)
    state.answers = selected.answers.map((a) => ({
      text: a.text,
      points: a.points,
      position: a.position,
    }))
    const game = await Game.create({
      code,
      name: req.body?.name ?? "La gente dice",
      mode: ["classic", "auto"].includes(req.body?.mode) ? req.body.mode : "classic",
      theme: (req.body?.theme ?? "classic") as GameTheme,
      phase: state.phase,
      hostToken,
    })
    await database.query(
      "INSERT INTO game_categories (game_id, category_id, created_at, updated_at) SELECT :gameId, id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM categories WHERE id IN (:categoryIds)",
      { replacements: { gameId: game.id, categoryIds } }
    )
    await database.query(
      "INSERT INTO game_questions (game_id, question_id, created_at, updated_at) SELECT :gameId, id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM questions WHERE category_id IN (:categoryIds)",
      { replacements: { gameId: game.id, categoryIds } }
    )
    for (const [roundIndex, prepared] of preparedQuestions.entries()) {
      await database.query(
        "INSERT INTO game_round_questions (game_id, round_index, question_id, created_at, updated_at) VALUES (:gameId,:roundIndex,:questionId,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        { replacements: { gameId: game.id, roundIndex, questionId: prepared.question.id } }
      )
      const [roundQuestion] = await database.query<any>(
        "SELECT id FROM game_round_questions WHERE game_id=:gameId AND round_index=:roundIndex LIMIT 1",
        { replacements: { gameId: game.id, roundIndex }, type: QueryTypes.SELECT }
      )
      const roundQuestionId = roundQuestion.id
      for (const answer of prepared.answers)
        await database.query(
          "INSERT INTO game_question_answers (game_round_question_id, answer_id, text, votes, points, position, created_at, updated_at) VALUES (:roundQuestionId,:answerId,:text,:votes,:points,:position,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
          {
            replacements: {
              roundQuestionId,
              answerId: answer.id,
              text: answer.text,
              votes: answer.votes,
              points: answer.points,
              position: answer.position,
            },
          }
        )
    }
    for (const [roundIndex, prepared] of preparedQuestions.entries())
      await database.query(
        "INSERT INTO game_rounds (game_id, round_index, question_id, multiplier, status, created_at, updated_at) VALUES (:gameId,:roundIndex,:questionId,:multiplier,'pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        {
          replacements: {
            gameId: game.id,
            roundIndex,
            questionId: prepared.question.id,
            multiplier: configs[roundIndex].multiplier,
          },
        }
      )
    const [currentRound] = await database.query<any>(
      "SELECT id FROM game_rounds WHERE game_id=:gameId AND round_index=0 LIMIT 1",
      { replacements: { gameId: game.id }, type: QueryTypes.SELECT }
    )
    await database.query(
      "INSERT INTO game_runtime (game_id, game_round_id, question_id, round_index, pot, created_at, updated_at) VALUES (:gameId,:gameRoundId,:questionId,0,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
      {
        replacements: {
          gameId: game.id,
          gameRoundId: currentRound.id,
          questionId: selected.question.id,
        },
      }
    )
    for (const [teamIndex, key] of ["blue", "red"].entries())
      await database.query(
        "INSERT INTO game_team_states (game_id, team_key, team_name, created_at, updated_at) VALUES (:gameId,:key,:name,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        { replacements: { gameId: game.id, key, name: teams[teamIndex].name } }
      )
    for (let i = 0; i < configs.length; i++)
      await database.query(
        "INSERT INTO game_round_configs (game_id, round_index, answer_count, multiplier, created_at, updated_at) VALUES (:gameId,:roundIndex,:answerCount,:multiplier,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        {
          replacements: {
            gameId: game.id,
            roundIndex: i,
            answerCount: configs[i].answerCount,
            multiplier: configs[i].multiplier,
          },
        }
      )
    for (const [index, answer] of selected.answers.entries())
      await database.query(
        "INSERT INTO game_runtime_answers (game_id, answer_index, answer_id, text, points, position, created_at, updated_at) VALUES (:gameId,:index,:answerId,:text,:points,:position,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        {
          replacements: {
            gameId: game.id,
            index,
            answerId: answer.id,
            text: answer.text,
            points: answer.points,
            position: answer.position,
          },
        }
      )
    const room = { game, state, devices: new Map<string, Device>(), buzzerWinner: null }
    for (const team of teams) {
      const dbTeam = await Team.create({ gameId: game.id, color: team.id, name: team.name })
      await Player.bulkCreate(
        team.players.map((name, sortOrder) => ({ teamId: dbTeam.id, name, sortOrder }))
      )
    }
    rooms.set(code, room)
    return res.status(201).json({
      code,
      hostToken,
      deviceToken: token(),
      mode: game.mode,
      theme: game.theme,
      state: publicState(state),
      question: {
        id: selected.question.id,
        prompt: selected.question.prompt,
        answers: selected.answers.map((a) => ({ text: a.text, points: a.points })),
      },
    })
  } catch (error) {
    console.error("room_creation_failed", error)
    return res
      .status(400)
      .json({ error: error instanceof Error ? error.message : "room_creation_failed" })
  }
})
app.get("/api/questions/random", async (req, res) => {
  try {
    const selected = await questionFor(
      Math.min(10, Math.max(4, Number(req.query.answerCount ?? 10)))
    )
    return res.json({
      id: selected.question.id,
      prompt: selected.question.prompt,
      answers: selected.answers.map((a) => ({ text: a.text, points: a.votes })),
    })
  } catch {
    return res.status(404).json({ error: "question_not_found" })
  }
})
app.get("/api/categories", async (_req, res) => {
  const categories = await database.query<any>(
    'SELECT categories.id, categories.code, categories.name, categories.description, COUNT(questions.id) AS "questionCount" FROM categories LEFT JOIN questions ON questions.category_id = categories.id GROUP BY categories.id, categories.code, categories.name, categories.description ORDER BY categories.id',
    { type: QueryTypes.SELECT }
  )
  const types = await database.query<any>(
    "SELECT category_type_categories.category_id, category_types.slug, category_types.name, category_types.description FROM category_type_categories JOIN category_types ON category_types.id = category_type_categories.category_type_id ORDER BY category_types.id",
    { type: QueryTypes.SELECT }
  )
  return res.json(
    categories.map((category) => ({
      ...category,
      types: types
        .filter((type) => type.category_id === category.id)
        .map(({ category_id, ...type }) => type),
    }))
  )
})
app.get("/api/questions/selection", async (req, res) => {
  try {
    const categoryIds = String(req.query.categoryIds ?? "")
      .split(",")
      .map(Number)
      .filter(Number.isInteger)
    const excludedIds = String(req.query.excludeIds ?? "")
      .split(",")
      .map(Number)
      .filter(Number.isInteger)
    const answerCount = Number(req.query.answerCount)
    if (!categoryIds.length || ![4, 5, 6, 8, 10].includes(answerCount))
      return res.status(400).json({ error: "invalid_question_selection" })
    return res.json(await candidateQuestion(answerCount, categoryIds, excludedIds))
  } catch (error) {
    return res
      .status(404)
      .json({ error: error instanceof Error ? error.message : "question_not_found" })
  }
})
app.get("/api/rooms/:code", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  return res.json(snapshot(room, auth(req, room.game)))
})
app.patch("/api/rooms/:code", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (!auth(req, room.game)) return res.status(403).json({ error: "host_required" })
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : room.game.name
  const mode = req.body?.mode
  const theme = req.body?.theme
  if (!name) return res.status(400).json({ error: "game_name_required" })
  if (mode !== undefined && !["classic", "auto"].includes(mode))
    return res.status(400).json({ error: "invalid_mode" })
  if (theme !== undefined && !gameThemes.includes(theme))
    return res.status(400).json({ error: "invalid_theme" })
  room.game.name = name
  if (mode !== undefined) room.game.mode = mode
  if (theme !== undefined) room.game.theme = theme
  await room.game.save()
  return res.json(snapshot(room, true))
})
app.get("/api/rooms/:code/state", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  return res.json(snapshot(room, auth(req, room.game)))
})
app.post("/api/rooms/:code/join", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (room.devices.size >= 4) return res.status(409).json({ error: "room_full" })
  const role = req.body?.role as Role
  if (!["display", "blue_button", "red_button", "host"].includes(role))
    return res.status(400).json({ error: "invalid_role" })
  if (role === "host" && !auth(req, room.game))
    return res.status(403).json({ error: "host_required" })
  if (role !== "host" && ![...room.devices.values()].some((device) => device.controller))
    return res.status(409).json({ error: "controller_not_connected" })
  if ([...room.devices.values()].some((device) => device.role === role))
    return res.status(409).json({ error: "role_taken" })
  const deviceToken = token()
  room.devices.set(deviceToken, {
    id: deviceToken,
    role,
    name:
      typeof req.body?.name === "string" && req.body.name.trim()
        ? req.body.name.trim()
        : "Dispositivo",
    deviceType: req.body?.deviceType ?? "desktop",
    controller: role === "host" && auth(req, room.game),
    connectedAt: Date.now(),
  })
  await saveDevicePresence(room, room.devices.get(deviceToken)!)
  return res.json({ deviceToken, ...snapshot(room, role === "host") })
})
app.patch("/api/rooms/:code/teams", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (!auth(req, room.game)) return res.status(403).json({ error: "host_required" })
  const incoming = req.body?.teams as Array<{ name?: string; players?: string[] }>
  if (!Array.isArray(incoming) || incoming.length !== 2 || incoming.some((t) => !t.players?.length))
    return res.status(400).json({ error: "two_teams_with_players_required" })
  const state = room.state as StoredState
  state.teams = [
    { id: "blue", name: incoming[0].name ?? "Equipo Azul", players: incoming[0].players! },
    { id: "red", name: incoming[1].name ?? "Equipo Rojo", players: incoming[1].players! },
  ]
  await persist(room, state)
  return res.json(snapshot(room, true))
})
app.patch("/api/rooms/:code/rounds", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (!auth(req, room.game)) return res.status(403).json({ error: "host_required" })
  const rounds = req.body?.rounds as RoundConfig[]
  const errors = validateRoundConfigs(rounds ?? [])
  if (errors.length) return res.status(400).json({ error: errors.join(" ") })
  const state = room.state as GameState
  state.roundConfigs = rounds
  await persist(room, state)
  return res.json(snapshot(room, true))
})
app.patch("/api/rooms/:code/questions", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (!auth(req, room.game)) return res.status(403).json({ error: "host_required" })
  const incoming = req.body?.questions as Array<{ id?: number }>
  const state = room.state as StoredState
  const configs = state.roundConfigs ?? []
  if (!Array.isArray(incoming) || incoming.length !== configs.length)
    return res.status(400).json({ error: "questions_required" })
  const categoryRows = await database.query<{ category_id: number }>(
    "SELECT category_id FROM game_categories WHERE game_id=:gameId",
    { replacements: { gameId: room.game.id }, type: QueryTypes.SELECT }
  )
  const categoryIds = categoryRows.map((row) => row.category_id)
  const usedQuestionIds = new Set<number>()
  const preparedQuestions = []
  try {
    for (const [roundIndex, config] of configs.entries()) {
      const questionId = Number(incoming[roundIndex]?.id)
      if (!Number.isInteger(questionId) || usedQuestionIds.has(questionId))
        throw new Error("invalid_question_selection")
      const prepared = await prepareQuestion(questionId, config.answerCount, categoryIds)
      usedQuestionIds.add(questionId)
      preparedQuestions.push({ roundIndex, ...prepared })
    }
    await database.query(
      "DELETE FROM game_question_answers WHERE game_round_question_id IN (SELECT id FROM game_round_questions WHERE game_id=:gameId)",
      { replacements: { gameId: room.game.id } }
    )
    await database.query("DELETE FROM game_round_questions WHERE game_id=:gameId", {
      replacements: { gameId: room.game.id },
    })
    for (const prepared of preparedQuestions) {
      await database.query(
        "INSERT INTO game_round_questions (game_id, round_index, question_id, created_at, updated_at) VALUES (:gameId,:roundIndex,:questionId,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        {
          replacements: {
            gameId: room.game.id,
            roundIndex: prepared.roundIndex,
            questionId: prepared.question.id,
          },
        }
      )
      const [roundQuestion] = await database.query<{ id: number }>(
        "SELECT id FROM game_round_questions WHERE game_id=:gameId AND round_index=:roundIndex LIMIT 1",
        {
          replacements: { gameId: room.game.id, roundIndex: prepared.roundIndex },
          type: QueryTypes.SELECT,
        }
      )
      for (const answer of prepared.answers)
        await database.query(
          "INSERT INTO game_question_answers (game_round_question_id, answer_id, text, votes, points, position, created_at, updated_at) VALUES (:roundQuestionId,:answerId,:text,:votes,:points,:position,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
          {
            replacements: {
              roundQuestionId: roundQuestion.id,
              answerId: answer.id,
              text: answer.text,
              votes: answer.votes,
              points: answer.points,
              position: answer.position,
            },
          }
        )
    }
    const selected = preparedQuestions[state.roundIndex ?? 0] ?? preparedQuestions[0]
    state.questionId = selected.question.id
    state.questionPrompt = selected.question.prompt
    state.roundQuestions = preparedQuestions.map((prepared) => ({
      roundIndex: prepared.roundIndex,
      questionId: prepared.question.id,
      prompt: prepared.question.prompt,
    }))
    state.answerIds = selected.answers.map((answer) => answer.id)
    state.answers = selected.answers.map((answer) => ({
      text: answer.text,
      points: answer.points,
      position: answer.position,
    }))
    await database.query("DELETE FROM game_runtime_answers WHERE game_id=:gameId", {
      replacements: { gameId: room.game.id },
    })
    for (const [index, answer] of selected.answers.entries())
      await database.query(
        "INSERT INTO game_runtime_answers (game_id, answer_index, answer_id, text, points, position, created_at, updated_at) VALUES (:gameId,:index,:answerId,:text,:points,:position,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        {
          replacements: {
            gameId: room.game.id,
            index,
            answerId: answer.id,
            text: answer.text,
            points: answer.points,
            position: answer.position,
          },
        }
      )
    await persist(room, state)
    return res.json(snapshot(room, true))
  } catch (error) {
    return res
      .status(400)
      .json({ error: error instanceof Error ? error.message : "invalid_question_selection" })
  }
})
app.post("/api/rooms/:code/actions", async (req, res) => {
  const room = await loadRoom(req.params.code)
  if (!room) return res.status(404).json({ error: "room_not_found" })
  if (!auth(req, room.game)) return res.status(403).json({ error: "host_required" })
  try {
    await applyAction(room, req.body?.action)
    return res.json(snapshot(room, true))
  } catch (error) {
    return res
      .status(409)
      .json({ error: error instanceof Error ? error.message : "invalid_action" })
  }
})

async function applyAction(
  room: Room,
  input: {
    type?: string
    team?: TeamId
    index?: number
    winner?: TeamId | "play" | "pass"
    answerIndex?: number
    answerText?: string
    source?: "manual" | "timer"
  }
) {
  const state = room.state as StoredState
  if (!state.teamIds) {
    const teamIds = {} as Record<TeamId, number>
    const playerIds = {} as Record<TeamId, number[]>
    for (const team of state.teams) {
      const row = await Team.create({ gameId: room.game.id, name: team.name, color: team.id })
      teamIds[team.id] = row.id
      const players = await Promise.all(
        team.players.map((name, sortOrder) => Player.create({ teamId: row.id, name, sortOrder }))
      )
      playerIds[team.id] = players.map((player) => player.id)
    }
    state.teamIds = teamIds
    state.playerIds = playerIds
    await persist(room, state)
  }
  if (input.type === "start") {
    if (state.phase !== "lobby") throw new Error("game_already_started")
    const roles = [...room.devices.values()].map((device) => device.role)
    const roleSet = new Set(roles)
    const validCombination =
      (roles.length === 1 && roleSet.has("host")) ||
      (roles.length === 2 && roleSet.size === 2 && roleSet.has("host") && roleSet.has("display")) ||
      (roles.length === 3 &&
        roleSet.size === 3 &&
        roleSet.has("host") &&
        roleSet.has("blue_button") &&
        roleSet.has("red_button")) ||
      (roles.length === 4 &&
        roleSet.size === 4 &&
        (["host", "display", "blue_button", "red_button"] as Role[]).every((role) =>
          roleSet.has(role)
        ))
    if (!validCombination) {
      throw new Error(
        "Configuraciones válidas: Presentador; Presentador y Pantalla pública; Presentador con Pulsador azul y Pulsador rojo; o los cuatro roles completos."
      )
    }
    room.buzzerWinner = null
    state.revealed = []
    state.strikes = { blue: 0, red: 0 }
    state.pot = 0
    state.roundWinner = null
    state.roundPoints = 0
    state.control = null
    state.turnIndex = {
      blue: state.roundIndex % Math.max(state.teams[0].players.length, 1),
      red: state.roundIndex % Math.max(state.teams[1].players.length, 1),
    }
    state.faceoff = undefined
    state.stealTeam = null
    state.phase = "waiting"
    return persist(room, state)
  }
  if (input.type === "start_round") {
    if (state.phase !== "waiting") throw new Error("round_start_not_available")
    room.buzzerWinner = null
    state.phase = "faceoff"
    prepareFaceoff(state)
    return persist(room, state)
  }
  if (input.type === "pause") {
    room.buzzerWinner = null
    state.phase = "lobby"
    state.revealed = []
    state.strikes = { blue: 0, red: 0 }
    state.pot = 0
    state.roundWinner = null
    state.roundPoints = 0
    state.control = null
    state.faceoff = undefined
    state.stealTeam = null
    return persist(room, state)
  }
  if (input.type === "end") {
    if (room.autoTimer) clearTimeout(room.autoTimer)
    state.phase = "final"
    state.control = null
    return persist(room, state)
  }
  if (input.type === "cancel_faceoff") {
    if (!["faceoff", "tiebreaker", "decision"].includes(state.phase))
      throw new Error("faceoff_not_active")
    const { bluePlayer, redPlayer } = state.faceoff ?? {}
    room.buzzerWinner = null
    state.faceoff = { bluePlayer, redPlayer }
    state.control = null
    state.phase = "faceoff"
    return persist(room, state)
  }
  if (input.type === "faceoff_answer" && input.team && Number.isInteger(input.index)) {
    const index = input.index as number
    if (!["faceoff", "tiebreaker"].includes(state.phase)) throw new Error("faceoff_not_active")
    const attempt = state.faceoff
    if (!attempt || attempt.firstTeam === undefined) {
      state.faceoff = {
        ...attempt,
        firstTeam: input.team,
        activeTeam: input.team,
        firstIndex: index,
      }
      if (index === 0) {
        state.control = input.team
        state.phase = "decision"
      }
      return persist(room, state)
    }
    if (attempt.firstTeam === input.team) throw new Error("same_team_cannot_answer_twice")
    if (attempt.firstIndex === undefined) throw new Error("faceoff_not_active")
    state.faceoff = { ...attempt, secondTeam: input.team, secondIndex: index }
    const first = state.answers[attempt.firstIndex]
    const second = state.answers[index]
    state.control = first.position < second.position ? attempt.firstTeam! : input.team
    state.phase = "decision"
    return persist(room, state)
  }
  if (input.type === "decision" && input.team && ["play", "pass"].includes(String(input.winner))) {
    if (state.phase !== "decision" || state.control !== input.team)
      throw new Error("decision_not_active")
    if (input.winner === "pass") state.control = otherTeam(input.team)
    state.faceoffStrikes = { blue: 0, red: 0 }
    state.faceoffStrikeTeam = undefined
    state.phase = "turn"
    state.strikes = { blue: 0, red: 0 }
    return persist(room, state)
  }
  if (input.type === "reveal_answer" && Number.isInteger(input.index)) {
    const answer = state.answers[input.index!]
    if (!answer) throw new Error("answer_not_found")
    if (state.revealed.includes(input.index!)) throw new Error("answer_already_revealed")
    const faceoffMode = ["faceoff", "decision", "tiebreaker"].includes(state.phase)
    const stealMode = state.phase === "steal"
    if (
      (!faceoffMode && !stealMode && state.phase !== "turn") ||
      (!faceoffMode && !stealMode && !state.control)
    )
      throw new Error("turn_not_active")
    const team = stealMode
      ? state.stealTeam
      : faceoffMode
        ? (state.faceoff?.activeTeam ?? state.faceoff?.firstTeam)
        : state.control
    if (!team) throw new Error("turn_not_active")
    if (stealMode) {
      const next = { ...state, revealed: [...state.revealed, input.index!] }
      next.pot = state.pot + answer.points * state.roundConfigs[state.roundIndex].multiplier
      const playerId = state.playerIds?.[team]?.[state.turnIndex[team]] ?? null
      const gameRoundId = await currentRoundId(room.game.id, state.roundIndex)
      await awardStealPoints(room.game.id, gameRoundId, playerId, next.pot)
      await QuestionResponse.create({
        questionId: state.questionId,
        answerId: state.answerIds[input.index!],
        gameId: room.game.id,
        gameRoundId,
        roundIndex: state.roundIndex,
        teamId: state.teamIds?.[team] ?? null,
        playerId,
        submittedText: answer.text,
        isValid: true,
        awardedPoints: next.pot,
      })
      return persist(room, finishRound(next, team))
    }
    const next = revealAnswer(state, answer, input.index!)
    const playerId = state.playerIds?.[team]?.[state.turnIndex[team]] ?? null
    const awardedPoints = answer.points * state.roundConfigs[state.roundIndex].multiplier
    await QuestionResponse.create({
      questionId: state.questionId,
      answerId: state.answerIds[input.index!],
      gameId: room.game.id,
      gameRoundId: await currentRoundId(room.game.id, state.roundIndex),
      roundIndex: state.roundIndex,
      teamId: state.teamIds?.[team] ?? null,
      playerId,
      submittedText: answer.text,
      isValid: true,
      awardedPoints,
    })
    await incrementParticipantScore(room.game.id, playerId, awardedPoints)
    if (faceoffMode) {
      const attempt = state.faceoff ?? {}
      const firstTeam = attempt.firstTeam ?? team
      const firstIndex = attempt.firstIndex

      if (state.faceoffStrikeTeam && team !== state.faceoffStrikeTeam) {
        next.control = team
        next.phase = "turn"
        next.turnIndex = advancePlayer(next, team).turnIndex
        next.faceoffStrikes = { blue: 0, red: 0 }
        next.faceoffStrikeTeam = undefined
        next.faceoff = undefined
        return persist(room, next)
      }

      if (firstIndex === undefined) {
        next.faceoff = {
          ...attempt,
          firstTeam: team,
          firstIndex: input.index!,
          activeTeam: otherTeam(team),
        }
        if (answer.position === 1) {
          next.control = team
          next.phase = "turn"
          next.turnIndex = advancePlayer(next, team).turnIndex
          next.faceoffStrikes = { blue: 0, red: 0 }
          next.faceoff = undefined
        }
        return persist(room, next)
      }

      const first = state.answers[firstIndex]
      const winner = answer.points > first.points ? team : firstTeam
      await reassignRoundParticipantPoints(
        room.game.id,
        await currentRoundId(room.game.id, state.roundIndex),
        state.playerIds?.[winner]?.[state.turnIndex[winner]] ?? null,
        next.pot
      )
      next.control = winner
      next.phase = "turn"
      next.turnIndex = advancePlayer(next, winner).turnIndex
      next.faceoffStrikes = { blue: 0, red: 0 }
      next.faceoffStrikeTeam = undefined
      next.faceoff = undefined
      return persist(room, next)
    }
    if (next.phase === "round_result") {
      return persist(room, finishRound(next, state.control ?? team))
    }
    if (next.phase === "turn") next.turnIndex = advancePlayer(next, team).turnIndex
    return persist(room, next)
  }
  if (input.type === "strike" && input.team) {
    if (!["faceoff", "decision", "tiebreaker", "turn", "steal"].includes(state.phase))
      throw new Error("strike_not_active")
    if (state.phase === "steal") {
      if (state.stealTeam !== input.team) throw new Error("not_steal_team")
      await GameStrike.create({
        gameId: room.game.id,
        gameRoundId: await currentRoundId(room.game.id, state.roundIndex),
        questionId: state.questionId,
        teamId: state.teamIds?.[input.team] ?? null,
        playerId: state.playerIds?.[input.team]?.[state.turnIndex[input.team]] ?? null,
        roundIndex: state.roundIndex,
        phase: "steal",
        source: input.source === "timer" ? "timer" : "manual",
      })
      return persist(room, finishRound(state, state.control!))
    }
    await GameStrike.create({
      gameId: room.game.id,
      gameRoundId: await currentRoundId(room.game.id, state.roundIndex),
      questionId: state.questionId,
      teamId: state.teamIds?.[input.team] ?? null,
      playerId: state.playerIds?.[input.team]?.[state.turnIndex[input.team]] ?? null,
      roundIndex: state.roundIndex,
      phase: state.phase === "turn" ? "turn" : "faceoff",
      source: input.source === "timer" ? "timer" : "manual",
    })
    if (state.phase !== "turn") {
      const firstFaceoffTeam = state.faceoff?.firstTeam
      const firstFaceoffIndex = state.faceoff?.firstIndex
      if (firstFaceoffTeam && firstFaceoffIndex !== undefined && input.team !== firstFaceoffTeam) {
        state.control = firstFaceoffTeam
        state.phase = "turn"
        state.turnIndex = advancePlayer(state, firstFaceoffTeam).turnIndex
        state.faceoffStrikes = { blue: 0, red: 0 }
        state.faceoffStrikeTeam = undefined
        state.faceoff = undefined
        return persist(room, state)
      }
      if (state.faceoffStrikeTeam && state.faceoffStrikeTeam !== input.team) {
        state.faceoffStrikeTeam = undefined
        state.faceoff = {
          ...(state.faceoff ?? {}),
          activeTeam: otherTeam(input.team),
          firstIndex: undefined,
        }
        return persist(room, state)
      }
      state.faceoffStrikes = {
        ...(state.faceoffStrikes ?? { blue: 0, red: 0 }),
        [input.team]: Math.min(5, (state.faceoffStrikes?.[input.team] ?? 0) + 1),
      }
      state.faceoffStrikeTeam = input.team
      state.faceoff = {
        ...(state.faceoff ?? {}),
        activeTeam: otherTeam(input.team),
      }
      return persist(room, state)
    }
    const next = registerStrike(state, input.team)
    if (next.phase !== "steal") next.turnIndex = advancePlayer(next, input.team).turnIndex
    return persist(room, next)
  }
  if (
    input.type === "steal_answer" &&
    (Number.isInteger(input.answerIndex) || typeof input.answerText === "string")
  ) {
    if (state.phase !== "steal" || !state.stealTeam || !state.control)
      throw new Error("steal_not_active")
    const normalize = (value: string) =>
      value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
    const submittedText = String(input.answerText ?? "").trim()
    const answerIndex = Number.isInteger(input.answerIndex)
      ? input.answerIndex!
      : state.answers.findIndex((answer) => normalize(answer.text) === normalize(submittedText))
    const answer = state.answers[answerIndex]
    if (!answer) throw new Error("answer_not_found")
    const valid =
      !state.revealed.includes(answerIndex) &&
      (!input.answerText || normalize(answer.text) === normalize(input.answerText))
    const winner = valid ? state.stealTeam : state.control
    const awardedPoints = valid
      ? state.pot + answer.points * state.roundConfigs[state.roundIndex].multiplier
      : 0
    const playerId = state.playerIds?.[state.stealTeam]?.[state.turnIndex[state.stealTeam]] ?? null
    const gameRoundId = await currentRoundId(room.game.id, state.roundIndex)
    if (valid) await awardStealPoints(room.game.id, gameRoundId, playerId, awardedPoints)
    await QuestionResponse.create({
      questionId: state.questionId,
      answerId: state.answerIds[answerIndex],
      gameId: room.game.id,
      gameRoundId,
      roundIndex: state.roundIndex,
      teamId: state.teamIds?.[state.stealTeam] ?? null,
      playerId,
      submittedText: submittedText || answer.text,
      isValid: valid,
      awardedPoints,
    })
    return persist(room, finishRound(valid ? { ...state, pot: awardedPoints } : state, winner))
  }
  if (input.type === "finish_round" && (input.winner === "blue" || input.winner === "red")) {
    if (!["round_result", "steal"].includes(state.phase)) throw new Error("round_not_finished")
    return persist(room, finishRound(state, input.winner))
  }
  if (input.type === "next_round") {
    if (state.phase !== "round_result" && state.phase !== "tiebreaker")
      throw new Error("next_round_not_available")
    if (state.phase === "tiebreaker") {
      const tie = startTiebreaker(state)
      state.phase = tie.phase
      state.roundIndex = tie.roundIndex
      state.roundConfigs = tie.roundConfigs
    } else {
      state.roundIndex += 1
    }
    const config = state.roundConfigs[state.roundIndex]
    if (!config) {
      state.phase = "final"
      return persist(room, state)
    }
    room.buzzerWinner = null
    state.turnIndex = {
      blue: state.roundIndex % Math.max(state.teams[0].players.length, 1),
      red: state.roundIndex % Math.max(state.teams[1].players.length, 1),
    }
    const [assignedQuestion] = await database.query<{ question_id: number; category_id: number }>(
      "SELECT game_round_questions.question_id, questions.category_id FROM game_round_questions JOIN questions ON questions.id = game_round_questions.question_id WHERE game_round_questions.game_id=:gameId AND game_round_questions.round_index=:roundIndex LIMIT 1",
      {
        replacements: { gameId: room.game.id, roundIndex: state.roundIndex },
        type: QueryTypes.SELECT,
      }
    )
    if (!assignedQuestion) throw new Error("question_not_found")
    const selected = await prepareQuestion(assignedQuestion.question_id, config.answerCount, [
      assignedQuestion.category_id,
    ])
    state.questionId = selected.question.id
    state.questionPrompt = selected.question.prompt
    state.answerIds = selected.answers.map((a) => a.id)
    state.answers = selected.answers.map((a) => ({
      text: a.text,
      points: a.points,
      position: a.position,
    }))
    state.revealed = []
    state.strikes = { blue: 0, red: 0 }
    state.pot = 0
    state.roundWinner = null
    state.roundPoints = 0
    state.control = null
    state.faceoff = undefined
    state.stealTeam = null
    state.phase = "waiting"
    return persist(room, state)
  }
  throw new Error("unsupported_action")
}
function scheduleAuto(room: Room) {
  if (room.game.mode !== "auto") return
  if (room.autoTimer) clearTimeout(room.autoTimer)
  if (["lobby", "waiting"].includes(room.state.phase)) return
  room.autoTimer = setTimeout(async () => {
    const state = room.state as StoredState
    try {
      if (state.phase === "faceoff") {
        await applyAction(room, { type: "faceoff_answer", team: "blue", index: 0 })
      } else if (state.phase === "decision") {
        await applyAction(room, { type: "decision", team: state.control ?? "blue", winner: "play" })
      } else if (state.phase === "turn") {
        const index = state.answers.findIndex((_, candidate) => !state.revealed.includes(candidate))
        if (index >= 0) await applyAction(room, { type: "reveal_answer", index })
      } else if (state.phase === "round_result") {
        await applyAction(room, { type: "finish_round", winner: state.control ?? "blue" })
        if (room.state.phase === "round_result") await applyAction(room, { type: "next_round" })
      }
      emitState(io, room)
      scheduleAuto(room)
    } catch (error) {
      console.error("auto_game_error", error)
    }
  }, 2000)
}

const server = createServer(app)
const io = new Server(server, { cors: { origin: allowedOrigins } })
const redisUrl = process.env.REDIS_URL ?? process.env.UPSTASH_REDIS_URL
let presenceClient: Redis | null = null
const redisAdapterReady = redisUrl
  ? (async () => {
      const pubClient = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: null })
      const subClient = pubClient.duplicate()
      presenceClient = pubClient.duplicate()
      await Promise.all([pubClient.connect(), subClient.connect(), presenceClient.connect()])
      io.adapter(createAdapter(pubClient, subClient))
      console.log("Socket.IO Redis adapter conectado")
    })().catch((error) => {
      presenceClient = null
      console.error("socket_redis_adapter_failed", error)
    })
  : Promise.resolve()
const deviceKey = (code: string) => `people-says:room:${code.toUpperCase()}:devices`
async function syncDevices(room: Room) {
  await redisAdapterReady
  if (!presenceClient) return
  const stored = await presenceClient.hgetall(deviceKey(room.game.code))
  const devices = new Map<string, Device>()
  for (const [id, value] of Object.entries(stored)) {
    try {
      const device = JSON.parse(value) as Device
      const localDevice = room.devices.get(id)
      devices.set(id, { ...device, socketId: localDevice?.socketId })
    } catch (error) {
      console.error("invalid_device_presence", { id, error })
    }
  }
  room.devices = devices
}
async function saveDevicePresence(room: Room, device: Device) {
  await redisAdapterReady
  if (!presenceClient) return
  const stored = { ...device, socketId: undefined }
  await presenceClient.hset(deviceKey(room.game.code), device.id, JSON.stringify(stored))
  await presenceClient.expire(deviceKey(room.game.code), 60 * 60)
}
async function removeDevicePresence(room: Room, deviceId: string) {
  await redisAdapterReady
  if (!presenceClient) return
  await presenceClient.hdel(deviceKey(room.game.code), deviceId)
}
async function broadcastPresence(room: Room) {
  await syncDevices(room)
  io.to(room.game.code).emit("room:presence", { devices: [...room.devices.values()] })
}
io.on("connection", (socket) => {
  void redisAdapterReady.then(() => {
    socket.on(
      "room:join",
      async (payload: {
        code: string
        role: Role
        name?: string
        deviceType?: string
        deviceToken?: string
        hostToken?: string
      }) => {
        const room = await loadRoom(payload.code)
        if (!room) return socket.emit("game:error", { error: "room_not_found" })
        await syncDevices(room)
        const id = payload.deviceToken ?? socket.id
        const existing = room.devices.get(id)
        const name = payload.name?.trim() || "Dispositivo"
        const controller = existing?.controller || payload.hostToken === room.game.hostToken
        if (
          payload.role !== "host" &&
          !controller &&
          ![...room.devices.values()].some((device) => device.controller || device.role === "host")
        )
          return socket.emit("game:error", { error: "controller_not_connected" })
        const occupant =
          payload.role !== "pending"
            ? [...room.devices.values()].find(
                (device) => device.role === payload.role && device.id !== id
              )
            : undefined
        if (occupant && payload.hostToken !== room.game.hostToken)
          return socket.emit("game:error", { error: "role_taken" })
        if (occupant) {
          occupant.role = "pending"
          await saveDevicePresence(room, occupant)
          io.to(`device:${occupant.id}`).emit("device:role-replaced", {
            message: "El dispositivo principal reasignó tu rol. Selecciona otro para continuar.",
          })
        }
        if (!room.devices.has(id) && room.devices.size >= 4)
          return socket.emit("game:error", { error: "room_full" })
        room.devices.set(id, {
          id,
          role: payload.role,
          name,
          deviceType: payload.deviceType ?? "desktop",
          connectedAt: Date.now(),
          socketId: socket.id,
          controller,
        })
        await saveDevicePresence(room, room.devices.get(id)!)
        socket.data.room = room.game.code
        socket.data.role = payload.role
        socket.data.deviceId = id
        socket.join(room.game.code)
        socket.join(`device:${id}`)
        socket.emit("room:snapshot", snapshot(room, payload.role === "host"))
        await broadcastPresence(room)
      }
    )
    socket.on(
      "game:action",
      async (payload: {
        code: string
        hostToken?: string
        action: {
          type: string
          team?: TeamId
          index?: number
          winner?: TeamId | "play" | "pass"
          answerIndex?: number
          answerText?: string
        }
      }) => {
        const room = await loadRoom(payload.code)
        const socketRole = socket.data.role as Role | undefined
        if (!room || (payload.hostToken !== room.game.hostToken && socketRole !== "host"))
          return socket.emit("game:error", { error: "host_required" })
        try {
          const actionPhase = room.state.phase
          await applyAction(room, payload.action)
          if (payload.action.type === "strike" && payload.action.team) {
            const updatedState = room.state
            const count =
              actionPhase === "steal"
                ? 1
                : actionPhase === "turn"
                  ? updatedState.strikes[payload.action.team]
                  : (updatedState.faceoffStrikes?.[payload.action.team] ?? 1)
            io.to(room.game.code).emit("game:strike", { count, team: payload.action.team })
          }
          if (payload.action.type === "reveal_answer")
            io.to(room.game.code).emit("game:answer-revealed", { index: payload.action.index })
          emitState(io, room)
          scheduleAuto(room)
        } catch (error) {
          socket.emit("game:error", {
            error: error instanceof Error ? error.message : "invalid_action",
          })
        }
      }
    )
    socket.on("buzzer:press", async (payload: { code: string; team: TeamId }) => {
      const room = await loadRoom(payload.code)
      if (!room || room.buzzerWinner)
        return room && socket.emit("buzzer:locked", { winner: room.buzzerWinner })
      room.buzzerWinner = payload.team
      const state = room.state as StoredState
      if (["faceoff", "tiebreaker"].includes(state.phase))
        state.faceoff = {
          ...(state.faceoff ?? {}),
          bluePlayer: state.faceoff?.bluePlayer ?? currentPlayer(state, "blue"),
          redPlayer: state.faceoff?.redPlayer ?? currentPlayer(state, "red"),
          firstTeam: payload.team,
          activeTeam: payload.team,
        }
      await persist(room, state)
      io.to(room.game.code).emit("buzzer:winner", { winner: payload.team })
      emitState(io, room)
    })
    socket.on("buzzer:reset", (payload: { code: string }) => {
      const room = rooms.get(payload.code.toUpperCase())
      if (room) {
        room.buzzerWinner = null
        io.to(room.game.code).emit("buzzer:reset")
      }
    })
    socket.on("disconnect", () => {
      const room = rooms.get(socket.data.room as string)
      const id = socket.data.deviceId as string | undefined
      if (!room || !id) return
      setTimeout(() => {
        void (async () => {
          await syncDevices(room)
          if (room.devices.get(id)?.socketId !== socket.id) return
          room.devices.delete(id)
          await removeDevicePresence(room, id)
          await broadcastPresence(room)
        })()
      }, 350)
    })
  })
})
database.authenticate().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
if (!process.env.VERCEL)
  server.listen(Number(process.env.PORT ?? 3010), () =>
    console.log(`People Says API en http://localhost:${process.env.PORT ?? 3010}`)
  )
export { app, io, server }
export default app
