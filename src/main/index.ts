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
import { join } from "path";
import { homedir } from "os";
import { existsSync, readdirSync, readFileSync } from "fs";
import { randomUUID } from "crypto";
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
  if (!proc.stdin || proc.stdin.destroyed) return false;
  const msg = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  };
  return proc.stdin.write(JSON.stringify(msg) + "\n");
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
      new Notification({
        title: "Scheduled task added",
        body: `"${s.title}" has been added to your board.`,
        sound: "default",
      }).show();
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
): { success: boolean; reviewTaskId?: string; error?: string } {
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

  // Let the agent process exit cleanly now that its work is reported.
  activeAgents.get(taskId)?.process.stdin?.end();

  // Follow-up run on an agent-generated review task: the human review gate
  // stays — record the update and hand the task back to the user un-completed.
  if (task.agentGenerated) {
    store.set("appData", {
      ...data,
      tasks: data.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              status: "idle",
              branchName,
              prUrl,
              ...(completionSummary ? { completionSummary } : {}),
            }
          : t,
      ),
    });
    notifyRenderer();
    new Notification({
      title: "Follow-up pushed",
      body: `"${task.title}" — the PR has been updated and is ready for another look.`,
      sound: "default",
    }).show();
    return { success: true };
  }

  const updatedTasks = data.tasks.map((t) =>
    t.id === taskId
      ? {
          ...t,
          completed: true,
          completedAt: new Date().toISOString(),
          status: "idle",
          branchName,
          prUrl,
          ...(completionSummary ? { completionSummary } : {}),
        }
      : t,
  );

  const reviewTask: Task = {
    id: randomUUID(),
    title: `Review PR: ${task.title}`,
    description: `Branch: ${branchName}`,
    columnId: task.columnId,
    createdAt: new Date().toISOString(),
    completed: false,
    status: "idle",
    agentGenerated: true,
    prUrl,
    branchName,
    ...(task.ticket ? { ticket: task.ticket } : {}),
    ...(task.agentSessionId ? { agentSessionId: task.agentSessionId } : {}),
    ...(task.agentWorktree ? { agentWorktree: task.agentWorktree } : {}),
    ...(completionSummary ? { completionSummary } : {}),
  };

  const firstInColumn = updatedTasks.findIndex(
    (t) => t.columnId === task.columnId && !t.completed,
  );
  if (firstInColumn === -1) {
    updatedTasks.push(reviewTask);
  } else {
    updatedTasks.splice(firstInColumn, 0, reviewTask);
  }

  store.set("appData", { ...data, tasks: updatedTasks });
  notifyRenderer();

  new Notification({
    title: "PR Ready for Review",
    body: `"${task.title}" is complete — a Review PR task needs your attention.`,
    sound: "default",
  }).show();

  return { success: true, reviewTaskId: reviewTask.id };
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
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

function startHttpServer(): void {
  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    // GET /tasks — list all incomplete tasks with column name
    if (method === "GET" && url === "/tasks") {
      const data = store.get("appData") as AppData;
      const tasks = data.tasks
        .filter((t) => !t.completed)
        .map((t) => ({
          ...t,
          columnName:
            data.columns.find((c) => c.id === t.columnId)?.name ?? null,
        }));
      return send(res, 200, tasks);
    }

    // GET /tasks/completed?from=YYYY-MM-DD&to=YYYY-MM-DD — list completed tasks in date range
    if (method === "GET" && url.startsWith("/tasks/completed")) {
      const params = new URL(url, `http://127.0.0.1:${PORT}`).searchParams;
      const from = params.get("from") ? new Date(params.get("from")!) : null;
      const to = params.get("to") ? new Date(params.get("to")!) : null;
      if (to) to.setHours(23, 59, 59, 999);

      const data = store.get("appData") as AppData;
      const tasks = data.tasks
        .filter((t) => {
          if (!t.completed || !t.completedAt) return false;
          const completedAt = new Date(t.completedAt);
          if (from && completedAt < from) return false;
          if (to && completedAt > to) return false;
          return true;
        })
        .map((t) => ({
          ...t,
          columnName:
            data.columns.find((c) => c.id === t.columnId)?.name ?? null,
        }));
      return send(res, 200, tasks);
    }

    // POST /task/agent-complete — complete a task and create a Review PR task
    if (method === "POST" && url === "/task/agent-complete") {
      try {
        const body = (await readBody(req)) as {
          taskId?: string;
          branchName?: string;
          prUrl?: string;
          summary?: string;
        };
        if (!body?.taskId || !body?.branchName || !body?.prUrl) {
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
      } catch {
        return send(res, 400, { error: "Invalid JSON body" });
      }
    }

    send(res, 404, { error: "Not found" });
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
            ? { ...t, status: "available", agentId: undefined }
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
    (_event, { taskId, text }: { taskId: string; text: string }) => {
      const entry = activeAgents.get(taskId);
      if (!entry) return { success: false, error: "No active agent for task" };
      const ok = writeAgentMessage(entry.process, text);
      return ok
        ? { success: true }
        : { success: false, error: "Agent stdin is not writable" };
    },
  );

  // Rebuild a readable transcript from Claude Code's own session log so a
  // task's conversation survives app restarts.
  ipcMain.handle("agent:history", (_event, { taskId }: { taskId: string }) => {
    const task = (store.get("appData") as AppData).tasks.find((t) => t.id === taskId);
    if (!task?.agentSessionId) return { entries: [] };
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
      return { entries: [] };
    }
    if (!file) return { entries: [] };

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
    return { entries };
  });

  ipcMain.handle(
    "agent:spawn",
    async (
      _event,
      {
        taskId,
        repoPath: repoPathArg,
        message,
      }: { taskId: string; repoPath: string; message?: string },
    ) => {
      const data = store.get("appData") as AppData;
      const task = data.tasks.find((t) => t.id === taskId);
      if (!task) return { success: false, error: "Task not found" };
      if (activeAgents.has(taskId))
        return { success: false, error: "An agent is already running for this task" };

      const column = data.columns.find((c) => c.id === task.columnId);
      const repoPath = column?.repoPath || repoPathArg;
      if (!repoPath)
        return { success: false, error: "No repository linked to this column" };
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
        updateTaskFields(taskId, { status: "available", agentId: undefined });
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
          status: task.completed ? "idle" : "available",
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

      const taskDescription =
        userMessage ??
        [
          promptTemplate,
          branchContext,
          completionContext,
          ticketDetails,
          prFeedback,
          [task.title, task.description].filter(Boolean).join("\n"),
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

      claudeProcess.on("error", (err) => {
        console.error(`[agent:spawn] spawn error:`, err);
        activeAgents.delete(taskId);
        updateTaskFields(taskId, { status: "available", agentId: undefined });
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
        process.stdout.write(`[agent ${taskId.slice(0, 8)}] ${text}`);
        BrowserWindow.getAllWindows().forEach((win) =>
          win.webContents.send("agent:log", { taskId, chunk: text }),
        );
      };

      let streamBuf = "";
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
                  emitText(block.text.replace(COMPLETE_RE, "").trimEnd() + "\n");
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
            } else if (event.type === "result") {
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
        activeAgents.delete(taskId);
        // If the agent died without reporting completion, release the task.
        const d = store.get("appData") as AppData;
        const t = d.tasks.find((x) => x.id === taskId);
        if (t && t.status === "agent") {
          updateTaskFields(taskId, {
            status: t.completed ? "idle" : "available",
            agentId: undefined,
          });
        }
        BrowserWindow.getAllWindows().forEach((win) =>
          win.webContents.send("agent:exited", { taskId, code }),
        );
      });

      return { success: true, agentId };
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
        ? { ...rest, status: "available" }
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
