/// <reference types="vite/client" />

import { AppData, Repo } from './types'

declare global {
  interface Window {
    store: {
      read: () => Promise<AppData>
      write: (data: AppData) => Promise<void>
      agentCompleteTask: (params: { taskId: string; branchName: string; prUrl: string; summary?: string }) => Promise<{ success: boolean; error?: string }>
      onChanged: (callback: () => void) => () => void
      onQuickCapture: (callback: () => void) => () => void
    }
    settings: {
      get: () => Promise<{ jiraToken?: string; jiraEmail?: string; jiraBaseUrl?: string; jiraStatusFilters?: string[]; repos?: Repo[]; jiraEnabled?: boolean; jiraProjectKey?: string; githubToken?: string; githubUsername?: string; linearApiKey?: string; linearEnabled?: boolean; linearStatusFilters?: string[]; defaultModel?: string; apiToken?: string }>
      set: (settings: { jiraToken?: string; jiraEmail?: string; jiraBaseUrl?: string; jiraStatusFilters?: string[]; repos?: Repo[]; jiraEnabled?: boolean; jiraProjectKey?: string; githubToken?: string; githubUsername?: string; linearApiKey?: string; linearEnabled?: boolean; linearStatusFilters?: string[]; defaultModel?: string; apiToken?: string }) => Promise<void>
    }
    github: {
      resync: () => Promise<{ success: boolean; created?: number; error?: string }>
      test: (params: { token: string; username: string }) => Promise<{ ok: boolean; login?: string; error?: string }>
      debug: (params: { token: string; username: string; repos: string[] }) => Promise<{ lines: string[] }>
    }
    jira: {
      fetchProjects: (params: { baseUrl: string; email: string; token: string }) => Promise<{ projects?: { key: string; name: string }[]; error?: string }>
      fetchStatuses: (params: { baseUrl: string; email: string; token: string; projectKey: string }) => Promise<{ statuses?: string[]; error?: string }>
      resync: () => Promise<{ success: boolean; error?: string }>
    }
    linear: {
      fetchStates: (params: { apiKey: string }) => Promise<{ states?: string[]; error?: string }>
      resync: () => Promise<{ success: boolean; error?: string }>
      updateDescription: (params: { ticketUrl: string; breakdown: string }) => Promise<{ success: boolean; error?: string }>
    }
    agent: {
      spawn: (params: {
        taskId: string
        repoPath: string
        message?: string
      }) => Promise<{ success: boolean; agentId?: string; error?: string }>
      history: (params: { taskId: string }) => Promise<{ entries: { role: 'user' | 'assistant'; text: string }[] }>
      plan: (params: { taskId: string }) => Promise<{ success: boolean; plan?: string; error?: string }>
      sendInput: (params: { taskId: string; text: string }) => Promise<{ success: boolean; error?: string }>
      onLog: (callback: (payload: { taskId: string; chunk: string }) => void) => () => void
      onUserInput: (callback: (payload: { taskId: string; text: string }) => void) => () => void
      onExited: (callback: (payload: { taskId: string; code: number | null }) => void) => () => void
    }
  }
}
