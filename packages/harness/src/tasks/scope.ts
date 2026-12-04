import { AsyncLocalStorage } from "node:async_hooks"
export interface TaskScope { id: string; thread: string; signal: AbortSignal; modelCall: (input: number, output: number) => void; searchCall: () => void }
export const taskScope = new AsyncLocalStorage<TaskScope>()
export const currentTask = () => taskScope.getStore()
