import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  Notification,
  Tray,
  nativeImage,
  globalShortcut,
} from "electron";
import { join, isAbsolute, resolve as resolvePath } from "path";
import { homedir } from "os";
import { existsSync, readdirSync, readFileSync } from "fs";
import { randomUUID, createHash, timingSafeEqual } from "crypto";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { spawn, execSync, ChildProcess } from "child_process";
import Store from "electron-store";
import {
  initJiraSync,
  fetchJiraStatuses,
  fetchJiraProjects,
  initialJiraSync,
} from "./jira-sync";
import {
  syncGithubPrReviews,
  testGithubCredentials,
  debugGithubSync,
  fetchPrReviewContext,
} from "./github-sync";
import {
  initialLinearSync,
  fetchLinearStates,
  fetchLinearIssueDetails,
  updateLinearIssueDescription,
} from "./linear-sync";
import { fetchJiraIssueDetails } from "./jira-sync";

const PORT = 7842;

interface Task {
  id: string;
  title: string;
  description: string;
  columnId: string;
  createdAt: string;
  completed: boolean;
  completedAt?: string;
  ticket?: string;
  taskType?: string;
  status?: string;
  agentGenerated?: boolean;
  agentId?: string;
  dueDate?: string;
  prUrl?: string;
  // Agent/branch continuity
  branchName?: string;
  agentSessionId?: string;
  agentWorktree?: string;
  // Completion record
  completionSummary?: string;
  agentCostUsd?: number;
  agentDurationMs?: number;
  archivedColumnName?: string;
  model?: string;
  // Repo for tasks whose column has none (e.g. created via the local API).
  repoPath?: string;
}

type RecurrenceRule =
  | { kind: "once"; date: string }
  | { kind: "daily" }
  | { kind: "every_n_days"; n: number }
  | { kind: "weekly"; dayOfWeek: number }
  | { kind: "monthly"; dayOfMonth: number };

interface ScheduledTask {
  id: string;
  columnId: string;
  title: string;
  description: string;
  ticket?: string;
  dueDate?: string;
  prUrl?: string;
  timeOfDay: string;
  recurrence: RecurrenceRule;
  lastFiredAt?: string;
  createdAt: string;
}

interface AppData {
  columns: { id: string; name: string; repoPath?: string; baseBranch?: string }[];
  tasks: Task[];
  prompts?: Record<string, string>;
  scheduledTasks?: ScheduledTask[];
}

interface Settings {
  jiraToken?: string;
  repos?: { id: string; name: string; path: string }[];
  ngrokAuthToken?: string;
  webhookPort?: number;
  jiraBaseUrl?: string;
  webhookSecret?: string;
  jiraEmail?: string;
  jiraStatusFilters?: string[];
  jiraEnabled?: boolean;
  jiraProjectKey?: string;
  githubToken?: string;
  githubUsername?: string;
  lastGithubSyncAt?: string;
  linearApiKey?: string;
  linearEnabled?: boolean;
  linearStatusFilters?: string[];
  defaultModel?: string;
  // When set, the local API requires `Authorization: Bearer <apiToken>`.
  apiToken?: string;
}

const DEFAULT_MODEL = "opus";

// Per-task override, then the global default, then opus. Passed straight to
// `claude --model`, so reject anything that could be parsed as a flag.
function resolveModel(taskModel: string | undefined, settings: Settings): string {
  for (const candidate of [taskModel, settings.defaultModel]) {
    const m = candidate?.trim();
    if (m && /^[A-Za-z0-9][A-Za-z0-9._\-\[\]]*$/.test(m)) return m;
  }
  return DEFAULT_MODEL;
}

const INBOX_COLUMN_ID = "inbox";

const store = new Store<{ appData: object; settings: Settings }>({
  defaults: {
    appData: { columns: [{ id: INBOX_COLUMN_ID, name: "Inbox" }], tasks: [] },
    settings: {},
  },
});

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;

interface AgentEntry {
  agentId: string;
  process: ChildProcess;
  worktreePath: string;
}
const activeAgents = new Map<string, AgentEntry>();

interface SpawnOptions {
  taskId: string;
  repoPath: string;
  // Sent alone into the resumed session (the chat input).
  message?: string;
  // Appended to the full launch prompt (the start button, plus notes).
  extraInstructions?: string;
}

interface SpawnResult {
  success: boolean;
  error?: string;
  agentId?: string;
  worktreePath?: string;
  branchName?: string;
  sessionId?: Promise<string | null>;
}

// What the most recent agent run for each task is doing. Lives only for this
// app session; after a restart the session log is the source of truth.
type AgentRunState = "running" | "waiting_for_input" | "finished" | "failed";
interface AgentRun {
  state: AgentRunState;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  error?: string;
  output: string;
  lastResult?: {
    isError: boolean;
    subtype?: string;
    text?: string;
    costUsd?: number;
    durationMs?: number;
  };
}
const agentRuns = new Map<string, AgentRun>();
const MAX_RUN_OUTPUT_CHARS = 64_000;

function appendRunOutput(run: AgentRun, text: string): void {
  run.output += text;
  if (run.output.length > MAX_RUN_OUTPUT_CHARS)
    run.output = run.output.slice(-MAX_RUN_OUTPUT_CHARS);
}

// Tools agents may never use. Web access is fully denied (prompt-injection
// surface); the Bash rules are best-effort pattern denials on top of that.
// These deny rules still apply under --dangerously-skip-permissions.
const AGENT_DISALLOWED_TOOLS = [
  "WebFetch",
  "WebSearch",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(rm -rf:*)",
  "Bash(git push --force:*)",
  "Bash(git push -f:*)",
].join(",");

// Agents report completion by printing this block in their normal output —
// DeStill already parses every assistant message, so this needs no network
// tool, no port, and no extra permissions. The taskId is implied by which
// agent produced the text, so the agent can't report against the wrong task.
const COMPLETE_OPEN = "<destill-task-complete>";
const COMPLETE_CLOSE = "</destill-task-complete>";
const COMPLETE_RE = new RegExp(`${COMPLETE_OPEN}\\s*([\\s\\S]*?)\\s*${COMPLETE_CLOSE}`);

function parseCompletionMarker(
  text: string,
): { branchName: string; prUrl: string; summary?: string } | null {
  const body = text.match(COMPLETE_RE)?.[1];
  if (!body) return null;
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.branchName !== "string" || typeof parsed?.prUrl !== "string") {
      console.warn("[agent:complete] marker missing branchName/prUrl");
      return null;
    }
    return {
      branchName: parsed.branchName,
      prUrl: parsed.prUrl,
      summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
    };
  } catch {
    console.warn("[agent:complete] marker body was not valid JSON");
    return null;
  }
}

// Agents file follow-up work into the Inbox the same way: one block per task,
// printed in their reply. Capped per run so a looping agent can't flood it.
const CREATE_OPEN = "<destill-create-task>";
const CREATE_CLOSE = "</destill-create-task>";
const CREATE_RE = new RegExp(`${CREATE_OPEN}\\s*([\\s\\S]*?)\\s*${CREATE_CLOSE}`, "g");
const MAX_AGENT_TASKS_PER_RUN = 5;

function parseCreateTaskMarkers(text: string): { title: string; description: string }[] {
  const found: { title: string; description: string }[] = [];
  for (const [, body] of text.matchAll(CREATE_RE)) {
    try {
      const parsed = JSON.parse(body);
      const title = typeof parsed?.title === "string" ? parsed.title.trim() : "";
      if (!title) {
        console.warn("[agent:create-task] marker missing title");
        continue;
      }
      found.push({
        title: title.slice(0, 200),
        description:
          typeof parsed.description === "string" ? parsed.description.trim().slice(0, 4000) : "",
      });
    } catch {
      console.warn("[agent:create-task] marker body was not valid JSON");
    }
  }
  return found;
}

// Where a task goes when its agent stops without reporting: back to review
// if a PR already exists, otherwise back to the pool.
function releasedStatus(task: Task): string {
  if (task.completed) return "idle";
  return task.prUrl ? "review" : "available";
}

function updateTaskFields(taskId: string, patch: Partial<Task>): void {
  const data = store.get("appData") as AppData;
  store.set("appData", {
    ...data,
    tasks: data.tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t)),
  });
  notifyRenderer();
}

// Extract "ABC-123" from Linear (/issue/ABC-123/...) or Jira (/browse/ABC-123) URLs.
function parseTicketIdentifier(ticketUrl: string): string | null {
  try {
    const parts = new URL(ticketUrl).pathname.split("/").filter(Boolean);
    const issueIdx = parts.indexOf("issue");
    if (issueIdx !== -1 && parts[issueIdx + 1]) return parts[issueIdx + 1];
    const browseIdx = parts.indexOf("browse");
    if (browseIdx !== -1 && parts[browseIdx + 1]) return parts[browseIdx + 1];
    return null;
  } catch {
    return null;
  }
}

// Find an existing worktree that has `branch` checked out, if any.
function findWorktreeForBranch(repoPath: string, branch: string): string | null {
  try {
    execSync("git worktree prune", { cwd: repoPath });
    const out = execSync("git worktree list --porcelain", { cwd: repoPath }).toString();
    for (const block of out.split("\n\n")) {
      const wt = block.match(/^worktree (.+)$/m)?.[1];
      const br = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (wt && br === branch) return wt;
    }
  } catch (err) {
    console.error("[agent] worktree list failed:", err);
  }
  return null;
}

// A GUI-launched app inherits launchd's minimal PATH, not the shell's — so
// version-manager shims (nvm, rbenv, volta) where `claude` and friends live
// are invisible. Ask the login shell once and reuse its PATH for every spawn.
let shellPathCache: string | null = null;
function resolveShellPath(): string {
  if (shellPathCache) return shellPathCache;
  const fallback = `/usr/local/bin:/opt/homebrew/bin:${process.env.HOME ?? ""}/.local/bin:${process.env.PATH ?? "/usr/bin:/bin"}`;
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const out = execSync(`"${shell}" -ilc 'echo $PATH'`, {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim()
      .split("\n")
      .pop();
    shellPathCache = out ? `${out}:${fallback}` : fallback;
  } catch (err) {
    console.warn("[env] could not read login shell PATH:", err);
    shellPathCache = fallback;
  }
  return shellPathCache;
}

// Resolve the repo's default branch — repos differ (main, master, develop),
// so never assume "main". Prefers origin/HEAD, then the remote's advertised
// HEAD, then the first candidate branch that actually exists.
function detectDefaultBranch(repoPath: string): string {
  const run = (cmd: string) =>
    execSync(cmd, { cwd: repoPath, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    // refs/remotes/origin/HEAD -> refs/remotes/origin/develop
    const name = run("git symbolic-ref --quiet refs/remotes/origin/HEAD").replace(
      /^refs\/remotes\/origin\//,
      "",
    );
    if (name) return name;
  } catch {
    // origin/HEAD not set locally — fall through
  }
  try {
    // Ask the remote directly, then cache it so later spawns work offline.
    const name = run("git ls-remote --symref origin HEAD").match(
      /^ref: refs\/heads\/(\S+)\s+HEAD$/m,
    )?.[1];
    if (name) {
      try {
        execSync(`git remote set-head origin "${name}"`, { cwd: repoPath });
      } catch {
        // caching is best-effort
      }
      return name;
    }
  } catch {
    // offline or no remote — fall through
  }
  for (const candidate of ["main", "master", "develop", "trunk"]) {
    for (const ref of [`refs/remotes/origin/${candidate}`, `refs/heads/${candidate}`]) {
      try {
        run(`git rev-parse --verify --quiet "${ref}"`);
        return candidate;
      } catch {
        // not this one
      }
    }
  }
  console.warn("[agent] could not detect default branch — falling back to main");
  return "main";
}

async function fetchTicketDetails(task: Task, settings: Settings): Promise<string> {
  if (!task.ticket) return "";
  const t = task.ticket;
  if (t.includes("atlassian") && settings.jiraEmail && settings.jiraToken && settings.jiraBaseUrl) {
    return fetchJiraIssueDetails(t, settings.jiraEmail, settings.jiraToken, settings.jiraBaseUrl);
  }
  if (t.includes("linear.app") && settings.linearApiKey) {
    return fetchLinearIssueDetails(t, settings.linearApiKey);
  }
  return `Ticket: ${t}`;
}

function writeAgentMessage(proc: ChildProcess, text: string): boolean {
  if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
  const msg = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  };
  return proc.stdin.write(JSON.stringify(msg) + "\n");
}

// Pass a message to a running agent, the same way the app's chat input does.
function deliverLiveMessage(taskId: string, text: string): { success: boolean; error?: string } {
  const entry = activeAgents.get(taskId);
  if (!entry) return { success: false, error: "No active agent for task" };
  if (!writeAgentMessage(entry.process, text))
    return { success: false, error: "Agent stdin is not writable" };
  const run = agentRuns.get(taskId);
  if (run) {
    run.state = "running";
    appendRunOutput(run, `[you] ${text}\n`);
  }
  return { success: true };
}

// Rebuild a readable transcript from Claude Code's own session log so a
// task's conversation survives app restarts.
function readSessionTranscript(task: Task): { role: "user" | "assistant"; text: string }[] {
  if (!task.agentSessionId) return [];
  const root = join(homedir(), ".claude", "projects");
  let file: string | null = null;
  try {
    for (const dir of readdirSync(root)) {
      const candidate = join(root, dir, `${task.agentSessionId}.jsonl`);
      if (existsSync(candidate)) {
        file = candidate;
        break;
      }
    }
  } catch {
    return [];
  }
  if (!file) return [];

  const entries: { role: "user" | "assistant"; text: string }[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let ev: { type?: string; message?: { content?: unknown } };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== "user" && ev.type !== "assistant") continue;
    const content = ev.message?.content;
    const text = (
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((b: { type?: string }) => b.type === "text")
              .map((b: { text?: string }) => b.text ?? "")
              .join("\n")
          : ""
    )
      .replace(COMPLETE_RE, "")
      .trim();
    if (!text) continue;
    const role = ev.type;
    // Launch prompts embed the whole ticket and instructions; don't dump them.
    entries.push({
      role,
      text: role === "user" && text.length > 500 ? `${text.slice(0, 500)}…` : text,
    });
  }
  return entries;
}

function createTrayIcon(): Electron.NativeImage {
  // 16x16 RGBA — draw a minimal "T" shape as a template image
  const size = 16;
  const buf = Buffer.alloc(size * size * 4, 0);
  const set = (x: number, y: number) => {
    const i = (y * size + x) * 4;
    buf[i] = 0;
    buf[i + 1] = 0;
    buf[i + 2] = 0;
    buf[i + 3] = 255;
  };
  // Horizontal bar (row 3, columns 2–13)
  for (let x = 2; x <= 13; x++) set(x, 3);
  // Vertical stem (rows 3–13, column 7–8)
  for (let y = 3; y <= 13; y++) {
    set(7, y);
    set(8, y);
  }
  const icon = nativeImage.createFromBuffer(buf, { width: size, height: size });
  icon.setTemplateImage(true);
  return icon;
}

function hhmm(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function toDateStr(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function isDue(s: ScheduledTask, now: Date): boolean {
  if (s.timeOfDay !== hhmm(now)) return false;
  const r = s.recurrence;
  const today = toDateStr(now);
  const lastDay = s.lastFiredAt ? toDateStr(new Date(s.lastFiredAt)) : null;
  if (r.kind === "once") return r.date === today && lastDay === null;
  if (lastDay === today) return false;
  if (r.kind === "daily") return true;
  if (r.kind === "every_n_days") {
    if (!s.lastFiredAt) return true;
    return (
      Math.floor(
        (now.getTime() - new Date(s.lastFiredAt).getTime()) / 86_400_000,
      ) >= r.n
    );
  }
  if (r.kind === "weekly") return now.getDay() === r.dayOfWeek;
  if (r.kind === "monthly") return now.getDate() === r.dayOfMonth;
  return false;
}

function startScheduler(): void {
  setInterval(() => {
    const now = new Date();
    const data = store.get("appData") as AppData;
    const scheduled = data.scheduledTasks ?? [];
    if (scheduled.length === 0) return;

    let dirty = false;
    const newTasks: Task[] = [];
    const updatedScheduled = scheduled.map((s) => {
      if (!isDue(s, now)) return s;
      dirty = true;
      const task: Task = {
        id: randomUUID(),
        title: s.title,
        description: s.description,
        columnId: s.columnId,
        createdAt: now.toISOString(),
        completed: false,
        status: "idle",
        ...(s.ticket ? { ticket: s.ticket } : {}),
        ...(s.dueDate ? { dueDate: s.dueDate } : {}),
        ...(s.prUrl ? { prUrl: s.prUrl } : {}),
      };
      newTasks.push(task);
      showNotification(
        "Scheduled task added",
        `"${s.title}" has been added to your board.`,
      );
      return { ...s, lastFiredAt: now.toISOString() };
    });

    if (dirty) {
      store.set("appData", {
        ...data,
        tasks: [...data.tasks, ...newTasks],
        scheduledTasks: updatedScheduled,
      });
      notifyRenderer();
    }
  }, 60_000);
}

function showNotification(title: string, body: string): void {
  const notification = new Notification({ title, body, sound: "default" });
  // macOS can refuse to deliver (e.g. the app isn't code-signed, or
  // notifications are off for it) — surface why instead of failing silently.
  notification.on("failed", (_event, error) => {
    console.error(`[notification] "${title}" failed: ${error}`);
  });
  notification.show();
}

function notifyRenderer(): void {
  BrowserWindow.getAllWindows().forEach((win) =>
    win.webContents.send("store:changed"),
  );
}

function agentCompleteTask(
  taskId: string,
  branchName: string,
  prUrl: string,
  summary?: string,
): { success: boolean; error?: string } {
  const data = store.get("appData") as AppData;
  const task = data.tasks.find((t) => t.id === taskId);
  if (!task) return { success: false, error: "Task not found" };
  if (task.status !== "agent")
    return {
      success: false,
      error:
        "Task is not in agent status. The agent must pick up the task before completing it.",
    };

  const completionSummary = summary?.slice(0, 4000);
  const isFollowUp = Boolean(task.prUrl);

  // Let the agent process exit cleanly now that its work is reported.
  activeAgents.get(taskId)?.process.stdin?.end();

  // The human review gate: the task stays open in "review" until the user
  // marks it complete.
  updateTaskFields(taskId, {
    status: "review",
    branchName,
    prUrl,
    ...(completionSummary ? { completionSummary } : {}),
  });

  showNotification(
    isFollowUp ? "Follow-up pushed" : "PR Ready for Review",
    isFollowUp
      ? `"${task.title}" — the PR has been updated and is ready for another look.`
      : `"${task.title}" is ready for your review.`,
  );

  return { success: true };
}

function createInboxTask(
  sourceTask: Task,
  fields: { title: string; description: string },
): void {
  const data = store.get("appData") as AppData;
  const provenance = `Filed by the agent working on "${sourceTask.title}".`;
  const task: Task = {
    id: randomUUID(),
    title: fields.title,
    description: [fields.description, provenance].filter(Boolean).join("\n\n"),
    columnId: INBOX_COLUMN_ID,
    createdAt: new Date().toISOString(),
    completed: false,
    status: "idle",
    agentGenerated: true,
  };
  store.set("appData", { ...data, tasks: [...data.tasks, task] });
  notifyRenderer();
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new HttpError(413, "Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "null"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Spawns can await network calls (ticket details, PR feedback) before the
// process is registered in activeAgents; this closes that window so two
// callers can't launch two agents for one task.
const spawningTasks = new Set<string>();

async function spawnAgent(opts: SpawnOptions): Promise<SpawnResult> {
  if (spawningTasks.has(opts.taskId))
    return { success: false, error: "An agent is already starting for this task" };
  spawningTasks.add(opts.taskId);
  try {
    return await spawnAgentInner(opts);
  } finally {
    spawningTasks.delete(opts.taskId);
  }
}

async function spawnAgentInner({
  taskId,
  repoPath: repoPathArg,
  message,
  extraInstructions,
}: SpawnOptions): Promise<SpawnResult> {
  const data = store.get("appData") as AppData;
  const task = data.tasks.find((t) => t.id === taskId);
  if (!task) return { success: false, error: "Task not found" };
  if (activeAgents.has(taskId))
    return { success: false, error: "An agent is already running for this task" };

  const column = data.columns.find((c) => c.id === task.columnId);
  const repoPath = column?.repoPath || task.repoPath || repoPathArg;
  if (!repoPath)
    return { success: false, error: "No repository linked to this column or task" };
  const baseBranch = column?.baseBranch?.trim() || detectDefaultBranch(repoPath);

  // Follow-up mode: the task already has a branch (Review PR tasks, or
  // any task an agent previously completed against a branch).
  const isFollowUp = Boolean(task.branchName);
  const identifier = task.ticket ? parseTicketIdentifier(task.ticket) : null;
  const branchName = isFollowUp
    ? task.branchName!
    : identifier
      ? `feature/${identifier.replace(/[^A-Za-z0-9._/-]/g, "-")}`
      : `task/${taskId.slice(0, 8)}`;

  console.log(
    `[agent:spawn] taskId=${taskId} repo=${repoPath} branch=${branchName} followUp=${isFollowUp} base=${baseBranch}`,
  );

  const agentId = randomUUID();
  updateTaskFields(taskId, { status: "agent", agentId });

  const failSpawn = (err: unknown) => {
    console.error(`[agent:spawn] failed:`, err);
    updateTaskFields(taskId, { status: releasedStatus(task), agentId: undefined });
    const now = new Date().toISOString();
    agentRuns.set(taskId, {
      state: "failed",
      startedAt: now,
      endedAt: now,
      error: String(err),
      output: "",
    });
    return { success: false, error: String(err) };
  };

  // ── Resolve the worktree ─────────────────────────────
  // Reuse an existing worktree that already has this branch checked out
  // (git refuses to check out the same branch in two worktrees).
  let worktreePath = findWorktreeForBranch(repoPath, branchName);
  if (worktreePath) {
    console.log(`[agent:spawn] reusing worktree ${worktreePath}`);
  } else {
    worktreePath = join(repoPath, "..", ".task-worktrees", `task-${taskId}`);
    try {
      try {
        execSync(`git fetch origin "${isFollowUp ? branchName : baseBranch}"`, {
          cwd: repoPath,
        });
      } catch {
        console.warn(`[agent:spawn] fetch failed — continuing with local refs`);
      }
      if (isFollowUp) {
        try {
          // Branch exists locally
          execSync(`git worktree add "${worktreePath}" "${branchName}"`, { cwd: repoPath });
        } catch {
          // Branch only exists on origin
          execSync(
            `git worktree add "${worktreePath}" -b "${branchName}" "origin/${branchName}"`,
            { cwd: repoPath },
          );
        }
      } else {
        try {
          execSync(
            `git worktree add "${worktreePath}" -b "${branchName}" "origin/${baseBranch}"`,
            { cwd: repoPath },
          );
        } catch {
          try {
            // Branch already exists from a previous run — attach to it
            execSync(`git worktree add "${worktreePath}" "${branchName}"`, { cwd: repoPath });
          } catch {
            // No origin/<base> (e.g. no remote) — branch off the local base
            // branch, NOT the currently checked-out HEAD.
            execSync(
              `git worktree add "${worktreePath}" -b "${branchName}" "${baseBranch}"`,
              { cwd: repoPath },
            );
          }
        }
      }
      console.log(`[agent:spawn] worktree ready at ${worktreePath}`);
    } catch (err) {
      return failSpawn(err);
    }
  }

  // Resume only when the prior session ran in this same worktree —
  // Claude Code sessions are scoped to their working directory.
  const resumeSessionId =
    task.agentSessionId && task.agentWorktree === worktreePath
      ? task.agentSessionId
      : undefined;

  // A message to an existing session carries only the user's words — the
  // resumed session already holds the prompt, ticket and prior work. If
  // that session can't be resumed, fail loudly instead of sending a
  // context-free message.
  const userMessage = message?.trim();
  if (userMessage && !resumeSessionId) {
    updateTaskFields(taskId, {
      status: releasedStatus(task),
      agentId: undefined,
    });
    return {
      success: false,
      error: "No resumable session for this task. Launch an agent (⚡) to start a new one.",
    };
  }

  updateTaskFields(taskId, { branchName, agentWorktree: worktreePath });

  // ── Build the prompt ─────────────────────────────────
  const settings = store.get("settings") as Settings;
  const promptKey = isFollowUp
    ? "followup"
    : (task.taskType ?? (task.ticket ? "work" : "personal"));
  const promptTemplate =
    (data.prompts as Record<string, string> | undefined)?.[promptKey] ?? "";

  const ticketDetails = userMessage ? "" : await fetchTicketDetails(task, settings);

  let prFeedback = "";
  if (!userMessage && isFollowUp && task.prUrl && settings.githubToken) {
    prFeedback = await fetchPrReviewContext(task.prUrl, settings.githubToken);
  }

  const branchContext = isFollowUp
    ? [
        "## Branch Context",
        `You are already checked out on the existing branch \`${branchName}\` inside a dedicated git worktree. Do NOT create or switch branches.`,
        task.prUrl
          ? `An open draft PR already exists for this branch: ${task.prUrl} — push your commits to this branch to update it. Do NOT open a new PR.`
          : `Push your commits with: git push origin ${branchName}`,
      ].join("\n")
    : [
        "## Branch Context",
        `You are already checked out on the new branch \`${branchName}\` (created from origin/${baseBranch}) inside a dedicated git worktree. Do NOT create or switch branches.`,
        `Open your draft PR against \`${baseBranch}\`.`,
      ].join("\n");

  const completionContext = [
    "## Completion",
    "When your work is pushed and the PR is created or updated, report it by",
    "printing this block as the LAST thing in your final message — nothing after it:",
    "",
    `${COMPLETE_OPEN}`,
    '{"branchName":"<branch>","prUrl":"<url>","summary":"<2-5 sentence summary of what you implemented, what you intentionally left out, and any TODOs for the reviewer>"}',
    `${COMPLETE_CLOSE}`,
    "",
    "Print it literally in your reply — do NOT use a tool, a shell command, or a file.",
    "Emit it exactly once, only when the PR genuinely exists.",
  ].join("\n");

  const createTaskContext = [
    "## Filing Follow-up Tasks",
    "If you find work worth doing that is outside this task's scope — a bug, a",
    "blocker, a TODO you stubbed, a refactor you deliberately skipped — file it",
    "in the user's Inbox by printing one block per task in your reply:",
    "",
    `${CREATE_OPEN}`,
    '{"title":"<short, actionable title>","description":"<what and why, with file paths>"}',
    `${CREATE_CLOSE}`,
    "",
    "Print it literally in your reply — do NOT use a tool, a shell command, or a file.",
    `File at most ${MAX_AGENT_TASKS_PER_RUN} tasks, and only for work a human should actually triage.`,
  ].join("\n");

  const extra = extraInstructions?.trim();
  const taskDescription =
    userMessage ??
    [
      promptTemplate,
      branchContext,
      completionContext,
      createTaskContext,
      ticketDetails,
      prFeedback,
      [task.title, task.description].filter(Boolean).join("\n"),
      extra ? `## Additional Instructions\n${extra}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

  // ── Spawn claude ─────────────────────────────────────
  const spawnEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: resolveShellPath(),
    ...(settings.jiraToken ? { JIRA_API_TOKEN: settings.jiraToken } : {}),
  };
  const args = [
    "-p",
    "--model",
    resolveModel(task.model, settings),
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--disallowedTools",
    AGENT_DISALLOWED_TOOLS,
  ];
  if (resumeSessionId) args.push("--resume", resumeSessionId);

  console.log(`[agent:spawn] spawning claude in ${worktreePath} (resume=${resumeSessionId ?? "no"})`);
  const claudeProcess = spawn("claude", args, {
    cwd: worktreePath,
    stdio: ["pipe", "pipe", "pipe"],
    env: spawnEnv,
  });
  console.log(`[agent:spawn] claude pid=${claudeProcess.pid}`);

  // Resolves with Claude's session id once its init event arrives (or the
  // known id when resuming), or null if the process dies first.
  let resolveSession: (id: string | null) => void = () => {};
  const sessionId = new Promise<string | null>((resolve) => {
    resolveSession = resolve;
  });
  if (resumeSessionId) resolveSession(resumeSessionId);

  const run: AgentRun = {
    state: "running",
    startedAt: new Date().toISOString(),
    output: userMessage ? `[you] ${userMessage}\n` : "",
  };
  agentRuns.set(taskId, run);

  claudeProcess.on("error", (err) => {
    console.error(`[agent:spawn] spawn error:`, err);
    resolveSession(null);
    run.state = "failed";
    run.endedAt = new Date().toISOString();
    run.error = err.message;
    activeAgents.delete(taskId);
    updateTaskFields(taskId, { status: releasedStatus(task), agentId: undefined });
    // The IPC call already resolved, so the only way the user learns the
    // agent never started is the log pane — say why, not just nothing.
    const detail =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? "Could not start the agent: `claude` was not found on PATH.\nInstall it with `npm install -g @anthropic-ai/claude-code`, then restart DeStill."
        : `Could not start the agent: ${err.message}`;
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send("agent:log", { taskId, chunk: `${detail}\n` }),
    );
  });

  // Initial prompt goes over stdin as a stream-json user message; stdin
  // stays open so the user (or a follow-up instruction) can reply.
  writeAgentMessage(claudeProcess, taskDescription);

  activeAgents.set(taskId, {
    agentId,
    process: claudeProcess,
    worktreePath,
  });

  const emitText = (text: string) => {
    appendRunOutput(run, text);
    process.stdout.write(`[agent ${taskId.slice(0, 8)}] ${text}`);
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send("agent:log", { taskId, chunk: text }),
    );
  };

  let streamBuf = "";
  let tasksFiled = 0;
  claudeProcess.stdout?.on("data", (chunk: Buffer) => {
    streamBuf += chunk.toString();
    const lines = streamBuf.split("\n");
    streamBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "assistant") {
          const content = event.message?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type !== "text") continue;
              // Strip the marker so the user sees prose, not protocol.
              emitText(
                block.text.replace(COMPLETE_RE, "").replace(CREATE_RE, "").trimEnd() + "\n",
              );
              for (const fields of parseCreateTaskMarkers(block.text)) {
                if (tasksFiled >= MAX_AGENT_TASKS_PER_RUN) {
                  emitText(`Skipped filing "${fields.title}": task limit reached for this run.\n`);
                  continue;
                }
                createInboxTask(task, fields);
                tasksFiled++;
                emitText(`Filed to Inbox: ${fields.title}\n`);
              }
              const done = task.completed ? null : parseCompletionMarker(block.text);
              if (done) {
                const res = agentCompleteTask(
                  taskId,
                  done.branchName,
                  done.prUrl,
                  done.summary,
                );
                console.log(`[agent:complete] taskId=${taskId}`, res);
                if (!res.success) emitText(`Could not complete task: ${res.error}\n`);
              }
            }
          }
        } else if (event.type === "text") {
          emitText(event.text);
        } else if (event.type === "system" && event.subtype === "init" && event.session_id) {
          updateTaskFields(taskId, { agentSessionId: event.session_id });
          resolveSession(event.session_id);
        } else if (event.type === "result") {
          // The turn is over; the process stays alive on open stdin, waiting
          // for a follow-up message.
          run.state = "waiting_for_input";
          run.lastResult = {
            isError: Boolean(event.is_error),
            subtype: typeof event.subtype === "string" ? event.subtype : undefined,
            text: typeof event.result === "string" ? event.result.slice(0, 4000) : undefined,
            costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
            durationMs: typeof event.duration_ms === "number" ? event.duration_ms : undefined,
          };
          // Chatting with a closed task: one turn, then let the process go.
          if (task.completed) claudeProcess.stdin?.end();
          const patch: Partial<Task> = {};
          if (typeof event.total_cost_usd === "number") patch.agentCostUsd = event.total_cost_usd;
          if (typeof event.duration_ms === "number") patch.agentDurationMs = event.duration_ms;
          if (Object.keys(patch).length > 0) updateTaskFields(taskId, patch);
        }
      } catch {
        // non-JSON line — emit as-is
        emitText(line + "\n");
      }
    }
  });
  claudeProcess.stderr?.on("data", (chunk: Buffer) => emitText(chunk.toString()));

  claudeProcess.on("exit", (code) => {
    console.log(`[agent:spawn] claude exited taskId=${taskId} code=${code}`);
    resolveSession(null);
    if (run.state !== "failed") {
      run.state = code === 0 && !run.lastResult?.isError ? "finished" : "failed";
      if (run.state === "failed" && !run.error)
        run.error = run.lastResult?.isError
          ? `Last turn ended with an error (${run.lastResult.subtype ?? "error"})`
          : `claude exited with code ${code}`;
    }
    run.endedAt = new Date().toISOString();
    run.exitCode = code;
    activeAgents.delete(taskId);
    // If the agent died without reporting completion, release the task.
    const d = store.get("appData") as AppData;
    const t = d.tasks.find((x) => x.id === taskId);
    if (t && t.status === "agent") {
      updateTaskFields(taskId, {
        status: releasedStatus(t),
        agentId: undefined,
      });
    }
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send("agent:exited", { taskId, code }),
    );
  });

  return { success: true, agentId, worktreePath, branchName, sessionId };
}

// ── Local API ──────────────────────────────────────────

const API_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const MAX_BODY_BYTES = 1_000_000;
const SESSION_ID_WAIT_MS = 30_000;
const DEFAULT_OUTPUT_TAIL = 4000;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function tokensMatch(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Listening on loopback keeps other machines out, but not webpages open in
// the user's browser: a cross-origin text/plain POST needs no preflight, and
// this API launches agents that skip permission prompts. So refuse anything
// a browser sent, pin Host (DNS rebinding), and check the optional token.
function checkApiAccess(req: IncomingMessage): HttpError | null {
  if (!API_HOSTS.has((req.headers.host ?? "").toLowerCase()))
    return new HttpError(403, `Address requests to 127.0.0.1:${PORT}`);
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined)
    return new HttpError(403, "Browser requests are not accepted");
  const token = (store.get("settings") as Settings).apiToken?.trim();
  if (token) {
    const auth = req.headers.authorization ?? "";
    const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!tokensMatch(given, token)) return new HttpError(401, "Missing or invalid API token");
  }
  return null;
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await readBody(req);
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, "Invalid JSON body");
  }
  if (body === null) return {};
  if (typeof body !== "object" || Array.isArray(body))
    throw new HttpError(400, "Body must be a JSON object");
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HttpError(400, `${key} must be at most ${max} characters`);
  return trimmed || undefined;
}

function samePath(a: string, b: string): boolean {
  return resolvePath(a) === resolvePath(b);
}

// Accept a configured repo's name or id, or the path of a repo DeStill
// already knows about. Never an arbitrary directory: agents run unattended.
function resolveRepo(input: string, data: AppData, settings: Settings): string {
  const repos = settings.repos ?? [];
  const lower = input.toLowerCase();
  const named = repos.find((r) => r.id === input || r.name.toLowerCase() === lower);
  if (named) return named.path;
  if (isAbsolute(input)) {
    const known = [
      ...repos.map((r) => r.path),
      ...data.columns.map((c) => c.repoPath).filter((p): p is string => Boolean(p)),
    ];
    const match = known.find((p) => samePath(p, input));
    if (match) return match;
  }
  const names = repos.map((r) => r.name).join(", ") || "none configured";
  throw new HttpError(
    400,
    `Unknown repo "${input}". Use the name, id, or path of a repo in DeStill settings (${names}).`,
  );
}

function resolveColumn(input: string, data: AppData): AppData["columns"][number] {
  const lower = input.toLowerCase();
  const column =
    data.columns.find((c) => c.id === input) ??
    data.columns.find((c) => c.name.toLowerCase() === lower);
  if (column) return column;
  const names = data.columns.map((c) => c.name).join(", ");
  throw new HttpError(400, `Unknown column "${input}". Columns: ${names}`);
}

function effectiveRepoPath(task: Task, data: AppData): string | null {
  return data.columns.find((c) => c.id === task.columnId)?.repoPath || task.repoPath || null;
}

function agentStateFor(task: Task): string {
  return agentRuns.get(task.id)?.state ?? (task.agentSessionId ? "stopped" : "not_started");
}

// Every task the API returns has the same shape, with the fields that say
// where its work lives always present (null when unset).
function describeTask(task: Task, data: AppData, settings: Settings) {
  const repoPath = effectiveRepoPath(task, data);
  return {
    ...task,
    columnName: data.columns.find((c) => c.id === task.columnId)?.name ?? null,
    status: task.status ?? null,
    ticket: task.ticket ?? null,
    repoPath,
    repoName: repoPath
      ? (settings.repos?.find((r) => samePath(r.path, repoPath))?.name ?? null)
      : null,
    branchName: task.branchName ?? null,
    agentWorktree: task.agentWorktree ?? null,
    prUrl: task.prUrl ?? null,
    agentSessionId: task.agentSessionId ?? null,
    agentState: agentStateFor(task),
  };
}

function findTaskOr404(taskId: string): { task: Task; data: AppData } {
  const data = store.get("appData") as AppData;
  const task = data.tasks.find((t) => t.id === taskId);
  if (!task) throw new HttpError(404, "Task not found");
  return { task, data };
}

async function waitForSessionId(p: Promise<string | null> | undefined): Promise<string | null> {
  if (!p) return null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SESSION_ID_WAIT_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// The app's chat pane records its own messages; show API-sent ones too.
function broadcastUserMessage(taskId: string, text: string): void {
  BrowserWindow.getAllWindows().forEach((win) =>
    win.webContents.send("agent:user-input", { taskId, text }),
  );
}

// POST /tasks
function apiCreateTask(body: Record<string, unknown>) {
  const title = optionalString(body, "title", 200);
  if (!title) throw new HttpError(400, "title is required");
  const description = optionalString(body, "description", 20_000) ?? "";
  const ticket = optionalString(body, "ticket", 2000);
  const model = optionalString(body, "model", 100);
  const taskType = optionalString(body, "taskType", 20) ?? "work";
  if (!["work", "personal", "freelance"].includes(taskType))
    throw new HttpError(400, "taskType must be work, personal, or freelance");

  const data = store.get("appData") as AppData;
  const settings = store.get("settings") as Settings;
  const columnInput = optionalString(body, "column", 200);
  const repoInput = optionalString(body, "repo", 1000);
  const repoPath = repoInput ? resolveRepo(repoInput, data, settings) : undefined;

  // No column given: the column already linked to that repo, else the Inbox.
  const column = columnInput
    ? resolveColumn(columnInput, data)
    : (repoPath && data.columns.find((c) => c.repoPath && samePath(c.repoPath, repoPath))) ||
      data.columns.find((c) => c.id === INBOX_COLUMN_ID) || { id: INBOX_COLUMN_ID, name: "Inbox" };
  if (repoPath && column.repoPath && !samePath(column.repoPath, repoPath))
    throw new HttpError(
      400,
      `Column "${column.name}" is linked to ${column.repoPath}; omit repo or pick another column.`,
    );

  const task: Task = {
    id: randomUUID(),
    title,
    description,
    columnId: column.id,
    createdAt: new Date().toISOString(),
    completed: false,
    status: "idle",
    taskType,
    ...(ticket ? { ticket } : {}),
    ...(model ? { model } : {}),
    // Only needed when the column doesn't already supply the repo.
    ...(repoPath && !column.repoPath ? { repoPath } : {}),
  };
  store.set("appData", { ...data, tasks: [...data.tasks, task] });
  notifyRenderer();
  return { id: task.id, task: describeTask(task, { ...data, tasks: [...data.tasks, task] }, settings) };
}

// POST /tasks/:id/spawn — what the app's start button does.
async function apiSpawn(taskId: string, body: Record<string, unknown>) {
  const { task, data } = findTaskOr404(taskId);
  if (activeAgents.has(taskId) || spawningTasks.has(taskId))
    throw new HttpError(409, "An agent is already running for this task; use /message instead");

  const settings = store.get("settings") as Settings;
  const repoInput = optionalString(body, "repo", 1000);
  const message = optionalString(body, "message", 100_000);
  let repoPath = effectiveRepoPath(task, data);
  if (repoInput) {
    const requested = resolveRepo(repoInput, data, settings);
    if (repoPath && !samePath(repoPath, requested))
      throw new HttpError(409, `This task already works in ${repoPath}`);
    if (!repoPath) {
      updateTaskFields(taskId, { repoPath: requested });
      repoPath = requested;
    }
  }
  if (!repoPath)
    throw new HttpError(400, "No repo for this task: pass repo, or move it to a column linked to one");

  const result = await spawnAgent({ taskId, repoPath, extraInstructions: message });
  if (!result.success) throw new HttpError(500, result.error ?? "Failed to start agent");
  const sessionId = await waitForSessionId(result.sessionId);
  const run = agentRuns.get(taskId);
  if (run?.state === "failed") throw new HttpError(500, run.error ?? "Agent failed to start");
  return {
    taskId,
    agentId: result.agentId,
    worktreePath: result.worktreePath,
    branchName: result.branchName,
    sessionId,
    agentState: run?.state ?? null,
  };
}

// POST /tasks/:id/message — what the app's chat input does.
async function apiMessage(taskId: string, body: Record<string, unknown>) {
  const message = optionalString(body, "message", 100_000);
  if (!message) throw new HttpError(400, "message is required");
  const { task, data } = findTaskOr404(taskId);

  if (activeAgents.has(taskId)) {
    const result = deliverLiveMessage(taskId, message);
    if (!result.success)
      throw new HttpError(409, `${result.error}. The agent may be shutting down; retry shortly.`);
    broadcastUserMessage(taskId, message);
    return {
      taskId,
      delivered: "live",
      sessionId: task.agentSessionId ?? null,
      agentState: agentStateFor(task),
    };
  }
  if (spawningTasks.has(taskId))
    throw new HttpError(409, "The agent is still starting; retry shortly");
  if (!task.agentSessionId)
    throw new HttpError(409, "This task has no Claude session yet; POST /tasks/:id/spawn first");
  const repoPath = effectiveRepoPath(task, data);
  if (!repoPath) throw new HttpError(409, "No repo for this task");

  const result = await spawnAgent({ taskId, repoPath, message });
  if (!result.success) throw new HttpError(409, result.error ?? "Could not resume the session");
  broadcastUserMessage(taskId, message);
  const sessionId = await waitForSessionId(result.sessionId);
  return {
    taskId,
    delivered: "resumed",
    sessionId,
    worktreePath: result.worktreePath,
    agentState: agentStateFor(task),
  };
}

// GET /tasks/:id/agent?tail=N
function apiAgentStatus(taskId: string, params: URLSearchParams) {
  const { task } = findTaskOr404(taskId);
  const run = agentRuns.get(taskId);
  const requested = Number.parseInt(params.get("tail") ?? "", 10);
  const tail = Number.isFinite(requested)
    ? Math.min(Math.max(requested, 1), MAX_RUN_OUTPUT_CHARS)
    : DEFAULT_OUTPUT_TAIL;

  // This app session's run output when there is any; otherwise fall back to
  // Claude Code's session log (e.g. after DeStill restarts).
  let output = run?.output ?? "";
  let outputSource = "live";
  if (!output) {
    output = readSessionTranscript(task)
      .map((e) => (e.role === "user" ? `[you] ${e.text}` : e.text))
      .join("\n\n");
    outputSource = "session_log";
  }

  return {
    taskId,
    agentState: agentStateFor(task),
    running: activeAgents.has(taskId),
    taskStatus: task.status ?? null,
    sessionId: task.agentSessionId ?? null,
    worktreePath: task.agentWorktree ?? null,
    branchName: task.branchName ?? null,
    prUrl: task.prUrl ?? null,
    completionSummary: task.completionSummary ?? null,
    startedAt: run?.startedAt ?? null,
    endedAt: run?.endedAt ?? null,
    exitCode: run?.exitCode ?? null,
    error: run?.error ?? null,
    lastResult: run?.lastResult ?? null,
    output: output.slice(-tail),
    outputSource,
  };
}

async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const denied = checkApiAccess(req);
  if (denied) throw denied;

  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // GET /tasks — list all incomplete tasks
  if (method === "GET" && path === "/tasks") {
    const data = store.get("appData") as AppData;
    const settings = store.get("settings") as Settings;
    return send(
      res,
      200,
      data.tasks.filter((t) => !t.completed).map((t) => describeTask(t, data, settings)),
    );
  }

  // GET /tasks/completed?from=YYYY-MM-DD&to=YYYY-MM-DD — list completed tasks in date range
  if (method === "GET" && path === "/tasks/completed") {
    const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")!) : null;
    const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")!) : null;
    if (to) to.setHours(23, 59, 59, 999);

    const data = store.get("appData") as AppData;
    const settings = store.get("settings") as Settings;
    const tasks = data.tasks
      .filter((t) => {
        if (!t.completed || !t.completedAt) return false;
        const completedAt = new Date(t.completedAt);
        if (from && completedAt < from) return false;
        if (to && completedAt > to) return false;
        return true;
      })
      .map((t) => describeTask(t, data, settings));
    return send(res, 200, tasks);
  }

  if (method === "POST" && path === "/tasks") {
    return send(res, 201, apiCreateTask(await readJsonObject(req)));
  }

  // POST /task/agent-complete — move a task to review once its PR is up
  if (method === "POST" && path === "/task/agent-complete") {
    const body = (await readJsonObject(req)) as {
      taskId?: string;
      branchName?: string;
      prUrl?: string;
      summary?: string;
    };
    if (!body.taskId || !body.branchName || !body.prUrl) {
      return send(res, 400, {
        error: "taskId, branchName, and prUrl are required",
      });
    }
    const result = agentCompleteTask(
      body.taskId,
      body.branchName,
      body.prUrl,
      typeof body.summary === "string" ? body.summary : undefined,
    );
    return send(res, result.success ? 200 : 404, result);
  }

  const match = path.match(/^\/tasks\/([^/]+)(?:\/(spawn|message|agent))?$/);
  if (match) {
    const taskId = decodeURIComponent(match[1]);
    const route = `${method} ${match[2] ?? ""}`;
    if (route === "GET ") {
      const { task, data } = findTaskOr404(taskId);
      return send(res, 200, describeTask(task, data, store.get("settings") as Settings));
    }
    if (route === "POST spawn") return send(res, 200, await apiSpawn(taskId, await readJsonObject(req)));
    if (route === "POST message")
      return send(res, 200, await apiMessage(taskId, await readJsonObject(req)));
    if (route === "GET agent") return send(res, 200, apiAgentStatus(taskId, url.searchParams));
    return send(res, 405, { error: `${method} not allowed here` });
  }

  send(res, 404, { error: "Not found" });
}

function startHttpServer(): void {
  const server = createServer((req, res) => {
    handleApiRequest(req, res).catch((err) => {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      console.error("[api] request failed:", err);
      send(res, 500, { error: "Internal error" });
    });
  });

  server.on("error", (err) => {
    console.error(`[api] could not listen on 127.0.0.1:${PORT}:`, err);
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`DeStill API listening on http://127.0.0.1:${PORT}`);
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#111118",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false,
    },
  });

  mainWindow.on("ready-to-show", () => {
    mainWindow!.show();
  });

  mainWindow.on("close", (e) => {
    if (process.platform === "darwin" && !isQuitting) {
      e.preventDefault();
      mainWindow!.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: "deny" };
  });

  if (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

app.whenReady().then(() => {
  app.setName("DeStill");
  app.setAppUserModelId("com.personal.destill");

  // No agent process can survive a restart — reset any task stuck in
  // "agent" status so the panel and board reflect reality.
  {
    const d = store.get("appData") as AppData;
    if (d.tasks.some((t) => t.status === "agent")) {
      store.set("appData", {
        ...d,
        tasks: d.tasks.map((t) =>
          t.status === "agent"
            ? { ...t, status: releasedStatus(t), agentId: undefined }
            : t,
        ),
      });
    }
  }

  ipcMain.handle("store:read", () => {
    return store.get("appData");
  });

  ipcMain.handle("store:write", (_event, data) => {
    store.set("appData", data);
  });

  ipcMain.handle("settings:get", () => {
    return store.get("settings");
  });

  ipcMain.handle("settings:set", (_event, settings: Settings) => {
    store.set("settings", { ...store.get("settings"), ...settings });
  });

  ipcMain.handle("jira:resync", async () => {
    try {
      await initialJiraSync(store, notifyRenderer);
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle("linear:resync", async () => {
    try {
      await initialLinearSync(store, notifyRenderer);
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle(
    "linear:fetch-states",
    async (_event, { apiKey }: { apiKey: string }) => {
      try {
        const states = await fetchLinearStates(apiKey);
        return { states };
      } catch (err) {
        return { error: String(err) };
      }
    },
  );

  ipcMain.handle(
    "github:debug",
    async (
      _event,
      {
        token,
        username,
        repos,
      }: { token: string; username: string; repos: string[] },
    ) => {
      return debugGithubSync(token, username, repos);
    },
  );

  ipcMain.handle(
    "github:test",
    async (
      _event,
      { token, username }: { token: string; username: string },
    ) => {
      return testGithubCredentials(token, username);
    },
  );

  ipcMain.handle("github:resync", async () => {
    try {
      const result = await syncGithubPrReviews(store, notifyRenderer);
      return { success: true, ...result };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle(
    "jira:fetch-projects",
    async (
      _event,
      {
        baseUrl,
        email,
        token,
      }: { baseUrl: string; email: string; token: string },
    ) => {
      try {
        const projects = await fetchJiraProjects(baseUrl, email, token);
        return { projects };
      } catch (err) {
        return { error: String(err) };
      }
    },
  );

  ipcMain.handle(
    "jira:fetch-statuses",
    async (
      _event,
      {
        baseUrl,
        email,
        token,
        projectKey,
      }: { baseUrl: string; email: string; token: string; projectKey: string },
    ) => {
      try {
        const statuses = await fetchJiraStatuses(
          baseUrl,
          email,
          token,
          projectKey,
        );
        return { statuses };
      } catch (err) {
        return { error: String(err) };
      }
    },
  );

  ipcMain.handle(
    "task:agent-complete",
    (
      _event,
      {
        taskId,
        branchName,
        prUrl,
        summary,
      }: { taskId: string; branchName: string; prUrl: string; summary?: string },
    ) => {
      return agentCompleteTask(taskId, branchName, prUrl, summary);
    },
  );

  ipcMain.handle(
    "agent:input",
    (_event, { taskId, text }: { taskId: string; text: string }) =>
      deliverLiveMessage(taskId, text),
  );

  ipcMain.handle("agent:history", (_event, { taskId }: { taskId: string }) => {
    const task = (store.get("appData") as AppData).tasks.find((t) => t.id === taskId);
    return { entries: task ? readSessionTranscript(task) : [] };
  });

  ipcMain.handle(
    "agent:spawn",
    async (_event, params: { taskId: string; repoPath: string; message?: string }) => {
      const { success, agentId, error } = await spawnAgent(params);
      return { success, agentId, error };
    },
  );

  ipcMain.handle("agent:plan", async (_event, { taskId }: { taskId: string }) => {
    const data = store.get("appData") as AppData;
    const task = data.tasks.find((t) => t.id === taskId);
    if (!task) return { success: false, error: "Task not found" };
    const column = data.columns.find((c) => c.id === task.columnId);
    if (!column?.repoPath)
      return { success: false, error: "No repository linked to this column" };

    const settings = store.get("settings") as Settings;
    const ticketDetails = await fetchTicketDetails(task, settings);

    const planPrompt = [
      [
        "You are in read-only planning mode inside this repository. Read the ticket below,",
        "explore the codebase as needed, and produce a hierarchical breakdown of the work into",
        "explicit tasks suitable for execution by an AI coding agent.",
        "",
        "Requirements:",
        "- Output a markdown checklist, nested to show which subtasks belong together and their dependencies.",
        "- Each item must be a concrete, verifiable action, referencing real files, modules, or patterns from this codebase where possible.",
        "- End with a short 'Assumptions & open questions' section.",
        "",
        "Output ONLY the breakdown markdown — no preamble.",
      ].join("\n"),
      ticketDetails,
      [task.title, task.description].filter(Boolean).join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");

    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: resolveShellPath(),
    };

    return new Promise((resolve) => {
      const proc = spawn(
        "claude",
        [
          "-p",
          planPrompt,
          "--model",
          resolveModel(task.model, settings),
          "--permission-mode",
          "plan",
          "--output-format",
          "json",
          "--disallowedTools",
          "WebFetch,WebSearch",
        ],
        { cwd: column.repoPath!, stdio: ["ignore", "pipe", "pipe"], env: spawnEnv },
      );
      let out = "";
      let errOut = "";
      const timeout = setTimeout(() => {
        proc.kill();
        resolve({ success: false, error: "Plan run timed out after 5 minutes" });
      }, 5 * 60_000);
      proc.stdout?.on("data", (c: Buffer) => { out += c.toString(); });
      proc.stderr?.on("data", (c: Buffer) => { errOut += c.toString(); });
      proc.on("error", (err) => {
        clearTimeout(timeout);
        resolve({ success: false, error: String(err) });
      });
      proc.on("exit", (code) => {
        clearTimeout(timeout);
        try {
          const parsed = JSON.parse(out) as { result?: string; is_error?: boolean };
          if (parsed.result && !parsed.is_error) {
            resolve({ success: true, plan: parsed.result });
          } else {
            resolve({ success: false, error: parsed.result || errOut.slice(-500) || `exit ${code}` });
          }
        } catch {
          resolve({ success: false, error: (errOut || out).slice(-500) || `exit ${code}` });
        }
      });
    });
  });

  ipcMain.handle(
    "linear:update-description",
    async (_event, { ticketUrl, breakdown }: { ticketUrl: string; breakdown: string }) => {
      const settings = store.get("settings") as Settings;
      if (!settings.linearApiKey)
        return { success: false, error: "Linear API key not configured" };
      return updateLinearIssueDescription(settings.linearApiKey, ticketUrl, breakdown);
    },
  );

  tray = new Tray(createTrayIcon());
  tray.setToolTip("DeStill");
  tray.on("click", () => {
    if (!mainWindow) createWindow();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  globalShortcut.register("CommandOrControl+Shift+Space", () => {
    if (!mainWindow) createWindow();
    mainWindow!.show();
    mainWindow!.focus();
    mainWindow!.webContents.send("quickcapture:show");
  });

  startHttpServer();
  startScheduler();
  initJiraSync(store, notifyRenderer).catch((err) =>
    console.error("[jira] initJiraSync failed:", err),
  );
  initialLinearSync(store, notifyRenderer).catch((err) =>
    console.error("[linear] initialLinearSync failed:", err),
  );
  createWindow();

  app.on("activate", () => {
    if (!mainWindow) createWindow();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on("before-quit", (event) => {
  isQuitting = true;
  if (activeAgents.size === 0) return;

  event.preventDefault();

  const data = store.get("appData") as AppData;
  const agentTaskIds = new Set(activeAgents.keys());
  store.set("appData", {
    ...data,
    tasks: data.tasks.map((t) => {
      if (!agentTaskIds.has(t.id)) return t;
      const { agentId: _removed, ...rest } = t;
      return rest.status === "agent" && !rest.completed
        ? { ...rest, status: releasedStatus(rest) }
        : rest;
    }),
  });

  for (const [taskId, entry] of activeAgents) {
    entry.process.kill();
    activeAgents.delete(taskId);
  }

  app.quit();
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
