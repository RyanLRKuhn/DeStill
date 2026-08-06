import React, { useEffect, useRef, useState } from 'react'
import { useApp } from '../context/AppContext'
import { useAgentLogs } from '../context/AgentLogContext'

function AgentInput({ taskId }: { taskId: string }) {
  const { sendInput } = useAgentLogs()
  const [text, setText] = useState('')

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    const result = await sendInput(taskId, text.trim())
    if (result.success) setText('')
  }

  return (
    <form className="agent-input-form" onSubmit={handleSubmit}>
      <input
        className="agent-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Send input to agent..."
        autoComplete="off"
        spellCheck={false}
      />
      <button type="submit" className="agent-input-send" disabled={!text.trim()}>↵</button>
    </form>
  )
}

export function AgentLogPanel() {
  const { state } = useApp()
  const { entries, exited } = useAgentLogs()
  const [open, setOpen] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)

  // Panel membership: tasks currently in agent status, plus active tasks
  // that produced output this session.
  const agentTasks = state.tasks.filter((t) => t.status === 'agent')
  const activeTaskIds = new Set(state.tasks.filter((t) => !t.completed).map((t) => t.id))
  const allTaskIds = new Set([
    ...agentTasks.map((t) => t.id),
    ...Object.keys(entries).filter((id) => activeTaskIds.has(id))
  ])

  useEffect(() => {
    if (agentTasks.length > 0) setOpen(true)
  }, [agentTasks.length])

  useEffect(() => {
    if (open) bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [entries, open])

  if (allTaskIds.size === 0) return null

  const activeCount = agentTasks.length

  function getTaskTitle(taskId: string): string {
    return state.tasks.find((t) => t.id === taskId)?.title ?? taskId.slice(0, 8)
  }

  return (
    <div className={`agent-log-panel ${open ? 'agent-log-open' : 'agent-log-collapsed'}`}>
      <div className="agent-log-header" onClick={() => setOpen((v) => !v)}>
        <span className="agent-log-title">
          Agents {activeCount > 0 && <span className="agent-log-badge">{activeCount} running</span>}
        </span>
        <button className="agent-log-toggle">{open ? '▼' : '▲'}</button>
      </div>
      {open && (
        <div className="agent-log-body">
          {Array.from(allTaskIds).map((taskId) => {
            const task = state.tasks.find((t) => t.id === taskId)
            const running = task?.status === 'agent'
            const exitCode = exited[taskId]
            const lines = entries[taskId] ?? []
            return (
              <div key={taskId} className="agent-log-task">
                <div className="agent-log-task-header">
                  <span className="agent-log-task-title">{getTaskTitle(taskId)}</span>
                  <span className={`agent-log-task-status ${running ? 'running' : 'exited'}`}>
                    {running
                      ? lines.length === 0 ? 'starting…' : 'running'
                      : `exited ${exitCode ?? '?'}`}
                  </span>
                </div>
                <pre className="agent-log-output">
                  {lines.map((l) => (l.role === 'user' ? `\n> ${l.text}\n` : l.text)).join('')}
                </pre>
                {running && <AgentInput taskId={taskId} />}
              </div>
            )
          })}
          <div ref={bottomRef} />
        </div>
      )}
    </div>
  )
}
