import React, { useEffect, useRef, useState } from 'react'
import { Column as ColumnType, Task } from '../types'
import { useApp } from '../context/AppContext'
import { useAgentLogs } from '../context/AgentLogContext'
import { PlanModal } from './PlanModal'

interface Props {
  column: ColumnType
  onClose: () => void
}

function taskState(task: Task): { label: string; cls: string } {
  if (task.completed) return { label: 'Done', cls: 'done' }
  if (task.status === 'agent') return { label: 'Running', cls: 'running' }
  // agentGenerated + prUrl is a legacy "Review PR" task; agent-filed tasks have no PR.
  if (task.status === 'review' || (task.agentGenerated && task.prUrl)) return { label: 'Review', cls: 'review' }
  // Has a branch but never reported completion — the agent stopped mid-run.
  if (task.branchName) return { label: 'Stopped', cls: 'idle' }
  return { label: 'Not started', cls: 'idle' }
}

export function ColumnSessionView({ column, onClose }: Props) {
  const { state } = useApp()
  const { entries, exited, sendInput, startWithMessage, loadHistory } = useAgentLogs()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [planning, setPlanning] = useState(false)
  const [spawnError, setSpawnError] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const columnTasks = state.tasks.filter((t) => t.columnId === column.id)
  const active = columnTasks.filter((t) => !t.completed)
  const completed = columnTasks.filter((t) => t.completed).slice(-20).reverse()

  const selected =
    columnTasks.find((t) => t.id === selectedId) ?? active[0] ?? completed[0] ?? null
  const transcript = selected ? entries[selected.id] ?? [] : []
  const isRunning = selected?.status === 'agent'
  const exitCode = selected ? exited[selected.id] : undefined

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [transcript.length, selected?.id])

  const hasSession = Boolean(selected?.agentSessionId)
  const canChat = isRunning || (hasSession && Boolean(column.repoPath))

  useEffect(() => {
    setSpawnError(null)
  }, [selected?.id])

  useEffect(() => {
    if (selected?.agentSessionId) void loadHistory(selected.id)
  }, [selected?.id, selected?.agentSessionId, loadHistory])

  async function handleSpawn() {
    if (!selected || !column.repoPath) return
    setSpawnError(null)
    const result = await window.agent.spawn({ taskId: selected.id, repoPath: column.repoPath })
    if (!result.success) setSpawnError(result.error ?? 'Failed to start agent')
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault()
    if (!selected || !input.trim()) return
    setSpawnError(null)
    const text = input.trim()
    const result = isRunning
      ? await sendInput(selected.id, text)
      : await startWithMessage(selected.id, column.repoPath ?? '', text)
    if (result.success) setInput('')
    else setSpawnError(result.error ?? 'Failed to send message')
  }

  return (
    <div className="session-view">
      <div className="session-sidebar">
        <div className="session-sidebar-header">
          <button className="session-back" onClick={onClose} title="Back to board">←</button>
          <h2>{column.name}</h2>
        </div>
        <div className="session-task-list">
          {active.map((task) => (
            <SessionTaskItem key={task.id} task={task} selected={selected?.id === task.id} onSelect={() => setSelectedId(task.id)} />
          ))}
          {completed.length > 0 && <div className="session-list-divider">Completed</div>}
          {completed.map((task) => (
            <SessionTaskItem key={task.id} task={task} selected={selected?.id === task.id} onSelect={() => setSelectedId(task.id)} />
          ))}
          {columnTasks.length === 0 && <div className="session-empty">No tasks in this column</div>}
        </div>
      </div>

      <div className="session-main">
        {selected ? (
          <>
            <div className="session-header">
              <div className="session-header-info">
                <span className="session-task-title">{selected.title}</span>
                <span className={`session-badge session-badge-${taskState(selected).cls}`}>
                  {taskState(selected).label}
                </span>
                {selected.branchName && <span className="session-branch">{selected.branchName}</span>}
              </div>
              <div className="session-header-actions">
                {selected.ticket && (
                  <a className="task-ticket" href={selected.ticket} target="_blank" rel="noreferrer">
                    {selected.ticket.split('/').filter(Boolean).slice(-2)[0] ?? 'Ticket'} ↗
                  </a>
                )}
                {selected.prUrl && (
                  <button className="task-pr-link" onClick={() => window.open(selected.prUrl, '_blank')}>
                    Open PR ↗
                  </button>
                )}
                {!selected.completed && selected.ticket && !isRunning && (
                  <button className="btn-secondary" onClick={() => setPlanning(true)}>⊞ Plan</button>
                )}
                {!selected.completed && !isRunning && (
                  <button className="btn-primary" onClick={handleSpawn}>
                    ⚡ Start agent
                  </button>
                )}
              </div>
            </div>

            <div className="session-transcript">
              {transcript.length === 0 && (
                <div className="session-transcript-empty">
                  {isRunning
                    ? 'Agent starting…'
                    : selected.completionSummary
                      ? `Last run summary: ${selected.completionSummary}`
                      : selected.branchName
                        ? 'Send a message to continue where the agent left off.'
                        : 'No agent has run for this task yet.'}
                </div>
              )}
              {transcript.map((entry, i) => (
                <div key={i} className={`session-msg session-msg-${entry.role}`}>
                  <pre>{entry.text}</pre>
                </div>
              ))}
              {!isRunning && exitCode !== undefined && transcript.length > 0 && (
                <div className="session-exit">agent exited ({exitCode ?? '?'})</div>
              )}
              <div ref={bottomRef} />
            </div>

            {spawnError && <div className="session-error">{spawnError}</div>}

            <form className="session-input-row" onSubmit={handleSend}>
              <input
                className="session-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  isRunning
                    ? 'Reply to the agent…'
                    : hasSession
                      ? 'Message the agent (continues the session)…'
                      : 'Launch an agent (⚡) to start a session'
                }
                disabled={!canChat}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="submit" className="btn-primary" disabled={!canChat || !input.trim()}>
                Send
              </button>
            </form>
          </>
        ) : (
          <div className="session-empty session-empty-main">Select a task</div>
        )}
      </div>
      {planning && selected && <PlanModal task={selected} onClose={() => setPlanning(false)} />}
    </div>
  )
}

function SessionTaskItem({
  task,
  selected,
  onSelect
}: {
  task: Task
  selected: boolean
  onSelect: () => void
}) {
  const s = taskState(task)
  return (
    <button className={`session-task-item${selected ? ' selected' : ''}`} onClick={onSelect}>
      <span className="session-task-item-title">{task.title}</span>
      <span className={`session-badge session-badge-${s.cls}`}>{s.label}</span>
    </button>
  )
}
