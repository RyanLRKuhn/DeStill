import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('store', {
  read: () => ipcRenderer.invoke('store:read'),
  write: (data: unknown) => ipcRenderer.invoke('store:write', data),
  agentCompleteTask: (params: { taskId: string; branchName: string; prUrl: string }) =>
    ipcRenderer.invoke('task:agent-complete', params),
  onChanged: (callback: () => void) => {
    ipcRenderer.on('store:changed', callback)
    return () => ipcRenderer.removeListener('store:changed', callback)
  },
  onQuickCapture: (callback: () => void) => {
    ipcRenderer.on('quickcapture:show', callback)
    return () => ipcRenderer.removeListener('quickcapture:show', callback)
  }
})

contextBridge.exposeInMainWorld('settings', {
  get: () => ipcRenderer.invoke('settings:get'),
  set: (settings: { jiraToken?: string; jiraEmail?: string; jiraBaseUrl?: string; jiraStatusFilters?: string[]; repos?: { id: string; name: string; path: string }[]; jiraEnabled?: boolean; linearApiKey?: string; linearEnabled?: boolean; linearStatusFilters?: string[]; githubToken?: string; githubUsername?: string; jiraProjectKey?: string; defaultModel?: string; apiToken?: string }) =>
    ipcRenderer.invoke('settings:set', settings)
})

contextBridge.exposeInMainWorld('github', {
  resync: () => ipcRenderer.invoke('github:resync'),
  test: (params: { token: string; username: string }) => ipcRenderer.invoke('github:test', params),
  debug: (params: { token: string; username: string; repos: string[] }) => ipcRenderer.invoke('github:debug', params)
})

contextBridge.exposeInMainWorld('jira', {
  fetchProjects: (params: { baseUrl: string; email: string; token: string }) =>
    ipcRenderer.invoke('jira:fetch-projects', params),
  fetchStatuses: (params: { baseUrl: string; email: string; token: string; projectKey: string }) =>
    ipcRenderer.invoke('jira:fetch-statuses', params),
  resync: () => ipcRenderer.invoke('jira:resync')
})

contextBridge.exposeInMainWorld('linear', {
  fetchStates: (params: { apiKey: string }) => ipcRenderer.invoke('linear:fetch-states', params),
  resync: () => ipcRenderer.invoke('linear:resync'),
  updateDescription: (params: { ticketUrl: string; breakdown: string }) =>
    ipcRenderer.invoke('linear:update-description', params)
})

contextBridge.exposeInMainWorld('agent', {
  spawn: (params: { taskId: string; repoPath: string; message?: string }) =>
    ipcRenderer.invoke('agent:spawn', params),

  history: (params: { taskId: string }) =>
    ipcRenderer.invoke('agent:history', params),

  plan: (params: { taskId: string }) =>
    ipcRenderer.invoke('agent:plan', params),

  sendInput: (params: { taskId: string; text: string }) =>
    ipcRenderer.invoke('agent:input', params),

  onLog: (callback: (payload: { taskId: string; chunk: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { taskId: string; chunk: string }) =>
      callback(payload)
    ipcRenderer.on('agent:log', handler)
    return () => ipcRenderer.removeListener('agent:log', handler)
  },

  onUserInput: (callback: (payload: { taskId: string; text: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { taskId: string; text: string }) =>
      callback(payload)
    ipcRenderer.on('agent:user-input', handler)
    return () => ipcRenderer.removeListener('agent:user-input', handler)
  },

  onExited: (callback: (payload: { taskId: string; code: number | null }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { taskId: string; code: number | null }) =>
      callback(payload)
    ipcRenderer.on('agent:exited', handler)
    return () => ipcRenderer.removeListener('agent:exited', handler)
  }
})
