import { decisionsRouter } from "./routers/decisions";
import { statusPoliciesRouter } from "./routers/statusPolicies";
import { createRouter, publicQuery } from "./middleware";
import { authRouter } from "./routers/auth";
import { issuesRouter } from "./routers/issues";
import { worklogsRouter } from "./routers/worklogs";
import { statsRouter } from "./routers/stats";
import { timersRouter } from "./routers/timers";
import { settingsRouter } from "./routers/settings";
import { reportsRouter } from "./routers/reports";
import { outboxRouter } from "./routers/outbox";
import { weeksRouter } from "./routers/weeks";
import { notificationsRouter } from "./routers/notifications";
import { workScheduleRouter } from "./routers/workSchedule";
import { issueNotesRouter } from "./routers/issueNotes";
import { todosRouter } from "./routers/todos";
import { estimatesRouter } from "./routers/estimates";
import { forecastRouter } from "./routers/forecast";
import { ideasRouter } from "./routers/ideas";
import { pinboardRouter } from "./routers/pinboard";
import { infoRouter } from "./routers/info";
import { backupRouter } from "./routers/backup";
import { modulesRouter } from "./routers/modules";
import { storeRouter } from "./routers/store";
import { usersRouter } from "./routers/users";
import { connectionsRouter } from "./routers/connections";
import { bucketsRouter } from "./routers/buckets";
import { clientsRouter } from "./routers/clients";
import { queriesRouter } from "./routers/queries";
import { desksRouter } from "./routers/desks";
import { sinksRouter } from "./routers/sinks";
import { notesRouter } from "./routers/notes";
import { mailsRouter } from "./routers/mails";
import { egressRouter } from "./routers/egress";
import { alertsRouter } from "./routers/alerts";
import { plannedRouter } from "./routers/planned";
import { projectPathsRouter } from "./routers/projectPaths";
import { workspaceRouter } from "./routers/workspace";
import { flowMapRouter } from "./routers/flowMap";
import { plannerRouter } from "./routers/planner";
import { teamRouter } from "./routers/team";
import { peopleRouter } from "./routers/people";
import { auditRouter } from "./routers/audit";
import { rolesRouter } from "./routers/roles";
import { teamsRouter } from "./routers/teams";
import { ssoRouter } from "./routers/sso";
import { feedbackRouter } from "./routers/feedback";
import { chatRouter } from "./routers/chat";
import { followsRouter } from "./routers/follows";
import { aiRouter } from "./routers/ai";
import { aiPlanningRouter } from "./routers/aiPlanning";
import { codeRouter } from "./routers/code";
import { agentKeysRouter } from "./routers/agentKeys";
import { agentActivityRouter } from "./routers/agentActivity";
import { workRouter } from "./routers/work";
import { questionnairesRouter } from "./routers/questionnaires";
import { clusterRouter } from "./routers/cluster";

export const appRouter = createRouter({
  ping: publicQuery.query(() => ({ ok: true, ts: Date.now() })),
  auth: authRouter,
  issues: issuesRouter,
  worklogs: worklogsRouter,
  stats: statsRouter,
  timers: timersRouter,
  decisions: decisionsRouter,
  statusPolicies: statusPoliciesRouter,
  settings: settingsRouter,
  reports: reportsRouter,
  outbox: outboxRouter,
  weeks: weeksRouter,
  notifications: notificationsRouter,
  workSchedule: workScheduleRouter,
  issueNotes: issueNotesRouter,
  pinboard: pinboardRouter,
  todos: todosRouter,
  estimates: estimatesRouter,
  forecast: forecastRouter,
  ideas: ideasRouter,
  info: infoRouter,
  backup: backupRouter,
  modules: modulesRouter,
  store: storeRouter,
  users: usersRouter,
  connections: connectionsRouter,
  buckets: bucketsRouter,
  clients: clientsRouter,
  queries: queriesRouter,
  desks: desksRouter,
  sinks: sinksRouter,
  notes: notesRouter,
  mails: mailsRouter,
  egress: egressRouter,
  alerts: alertsRouter,
  planned: plannedRouter,
  projectPaths: projectPathsRouter,
  workspace: workspaceRouter,
  flowMap: flowMapRouter,
  planner: plannerRouter,
  team: teamRouter,
  people: peopleRouter,
  audit: auditRouter,
  roles: rolesRouter,
  teams: teamsRouter,
  sso: ssoRouter,
  feedback: feedbackRouter,
  chat: chatRouter,
  follows: followsRouter,
  ai: aiRouter,
  aiPlanning: aiPlanningRouter,
  code: codeRouter,
  agentKeys: agentKeysRouter,
  agentActivity: agentActivityRouter,
  work: workRouter,
  questionnaires: questionnairesRouter,
  cluster: clusterRouter,
});

export type AppRouter = typeof appRouter;
