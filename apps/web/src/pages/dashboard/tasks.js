// My tasks for the home page (Phase 15): GET /tasks?mine=true, due today in the salon's day and overdue (Phase 14's
// filters), under ['tasks'] so tasks.changed refetches them.
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { MY_TASKS_KEY, myDayTasks, REFRESH_MS } from './data'

export function useMyTasks() {
  const today = useQuery({ queryKey: [...MY_TASKS_KEY, 'today'], queryFn: () => api('/tasks?mine=true&due=today&limit=50'), refetchInterval: REFRESH_MS })
  const overdue = useQuery({ queryKey: [...MY_TASKS_KEY, 'overdue'], queryFn: () => api('/tasks?mine=true&due=overdue&limit=50'), refetchInterval: REFRESH_MS })
  return {
    loading: today.isLoading || overdue.isLoading,
    error: today.error ?? overdue.error,
    retry: () => void (today.refetch(), overdue.refetch()),
    today: today.data?.data ?? [],
    list: myDayTasks(today.data?.data ?? [], overdue.data?.data ?? []),
  }
}
