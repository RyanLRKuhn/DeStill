export interface Repo {
  id: string
  name: string
  path: string
}

export interface Column {
  id: string
  name: string
  repoPath?: string
  baseBranch?: string
}

export type TaskType = 'work' | 'personal' | 'freelance' | 'agent_generated' | 'followup'
export type WorkStatus = 'idle' | 'in_progress' | 'agent' | 'available' | 'review'

export interface Task {
  id: string
  title: string
  description: string
  columnId: string
  createdAt: string
  completed: boolean
  completedAt?: string
  ticket?: string
  taskType?: 'work' | 'personal' | 'freelance'
  status?: WorkStatus
  agentGenerated?: boolean
  agentId?: string
  dueDate?: string
  prUrl?: string
  branchName?: string
  agentSessionId?: string
  agentWorktree?: string
  completionSummary?: string
  agentCostUsd?: number
  agentDurationMs?: number
  archivedColumnName?: string
  model?: string
}

export const MODEL_OPTIONS = [
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }
] as const

export function getTaskType(task: Task): TaskType {
  if (task.agentGenerated) return 'agent_generated'
  if (task.taskType) return task.taskType
  return task.ticket ? 'work' : 'personal'
}

export type RecurrenceRule =
  | { kind: 'once';         date: string }
  | { kind: 'daily' }
  | { kind: 'every_n_days'; n: number }
  | { kind: 'weekly';       dayOfWeek: number }
  | { kind: 'monthly';      dayOfMonth: number }

export interface ScheduledTask {
  id: string
  columnId: string
  title: string
  description: string
  ticket?: string
  dueDate?: string
  prUrl?: string
  timeOfDay: string
  recurrence: RecurrenceRule
  lastFiredAt?: string
  createdAt: string
}

export interface AppData {
  columns: Column[]
  tasks: Task[]
  prompts: Record<TaskType, string>
  scheduledTasks: ScheduledTask[]
}
