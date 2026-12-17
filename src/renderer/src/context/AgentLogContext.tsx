import React, { createContext, useContext, useEffect, useState, useCallback } from 'react'

export interface AgentLogEntry {
  role: 'assistant' | 'user'
  text: string
}

interface AgentLogState {
  // Transcript per taskId. Session-only — not persisted across restarts.
  entries: Record<string, AgentLogEntry[]>
  // Exit codes for agents that have terminated this session.
  exited: Record<string, number | null>
}

interface AgentLogContextValue extends AgentLogState {
  sendInput: (taskId: string, text: string) => Promise<{ success: boolean; error?: string }>
  loadHistory: (taskId: string) => Promise<void>
  startWithMessage: (
    taskId: string,
    repoPath: string,
    text: string
  ) => Promise<{ success: boolean; error?: string }>
}

const AgentLogContext = createContext<AgentLogContextValue | null>(null)

export function AgentLogProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AgentLogState>({ entries: {}, exited: {} })

  useEffect(() => {
    const unsubLog = window.agent.onLog(({ taskId, chunk }) => {
      setState((prev) => {
        const list = prev.entries[taskId] ?? []
        const last = list[list.length - 1]
        // Coalesce consecutive assistant chunks into one bubble
        const next =
          last && last.role === 'assistant'
            ? [...list.slice(0, -1), { role: 'assistant' as const, text: last.text + chunk }]
            : [...list, { role: 'assistant' as const, text: chunk }]
        return { ...prev, entries: { ...prev.entries, [taskId]: next } }
      })
    })
    // Messages sent through the local API, not this window's input
    const unsubUserInput = window.agent.onUserInput(({ taskId, text }) => {
      setState((prev) => ({
        ...prev,
        entries: {
          ...prev.entries,
          [taskId]: [...(prev.entries[taskId] ?? []), { role: 'user', text }]
        }
      }))
    })
    const unsubExited = window.agent.onExited(({ taskId, code }) => {
      setState((prev) => ({ ...prev, exited: { ...prev.exited, [taskId]: code } }))
    })
    return () => {
      unsubLog()
      unsubUserInput()
      unsubExited()
    }
  }, [])

  const recordUserMessage = useCallback((taskId: string, text: string) => {
    setState((prev) => ({
      ...prev,
      entries: {
        ...prev.entries,
        [taskId]: [...(prev.entries[taskId] ?? []), { role: 'user', text }]
      },
      // A new turn means the previous exit record is stale for display
      exited: { ...prev.exited, [taskId]: prev.exited[taskId] ?? null }
    }))
  }, [])

  const sendInput = useCallback(
    async (taskId: string, text: string) => {
      const result = await window.agent.sendInput({ taskId, text })
      if (result.success) recordUserMessage(taskId, text)
      return result
    },
    [recordUserMessage]
  )

  const loadHistory = useCallback(async (taskId: string) => {
    const { entries } = await window.agent.history({ taskId })
    if (entries.length === 0) return
    // Live output that arrived meanwhile wins; history only fills an empty pane.
    setState((prev) =>
      (prev.entries[taskId]?.length ?? 0) > 0
        ? prev
        : { ...prev, entries: { ...prev.entries, [taskId]: entries } }
    )
  }, [])

  const startWithMessage = useCallback(
    async (taskId: string, repoPath: string, text: string) => {
      const result = await window.agent.spawn({ taskId, repoPath, message: text })
      if (result.success) recordUserMessage(taskId, text)
      return result
    },
    [recordUserMessage]
  )

  return (
    <AgentLogContext.Provider value={{ ...state, sendInput, startWithMessage, loadHistory }}>
      {children}
    </AgentLogContext.Provider>
  )
}

export function useAgentLogs() {
  const ctx = useContext(AgentLogContext)
  if (!ctx) throw new Error('useAgentLogs must be used within AgentLogProvider')
  return ctx
}
