import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import './index.css'
import { inApp } from './lib/native'
import { LearnerShell } from './components/shell'
import { SetupGate } from './pages/app/Setup'
import LearnerHomePage from './pages/Home'
import LearnerOsmosisPage from './pages/Osmosis'
import LearnerProgressPage from './pages/Progress'
import LearnerLiveFeedbackPage from './pages/LiveFeedback'

// The Osmosis admin pages carry sigma, graphology and React Flow; they load on first visit.
const page = (load: () => Promise<{ default: () => React.JSX.Element }>) => async () => ({ Component: (await load()).default })

const router = createBrowserRouter([
  { path: '/', element: <Navigate to="/learner" replace /> },
  {
    path: '/learner', element: inApp ? <SetupGate><LearnerShell /></SetupGate> : <LearnerShell />,
    children: [
      { index: true, element: <LearnerHomePage /> },
      { path: 'osmosis', lazy: page(() => import('./pages/learning/LearningPage')) },
      { path: 'osmosis/build', lazy: page(() => import('./pages/learning/CurriculumBuilder')) },
      { path: 'osmosis/history', lazy: page(() => import('./pages/learning/ConversationHistory')) },
      { path: 'osmosis/playground', lazy: page(() => import('./pages/learning/Playground')) },
      { path: 'osmosis/status', element: <LearnerOsmosisPage /> },
      { path: 'progress', element: <LearnerProgressPage /> },
      { path: 'feedback', element: <LearnerLiveFeedbackPage /> },
      // The server refuses to approve a desktop from the app's own session, so that stays in the browser; the app has its own two screens.
      ...(inApp ? [
        { path: 'app/status', lazy: page(() => import('./pages/app/Status')) },
        { path: 'app/settings', lazy: page(() => import('./pages/app/Settings')) },
      ] : [{ path: 'device', lazy: page(() => import('./pages/ApproveDevice')) }]),
    ],
  },
  { path: '*', element: <Navigate to="/learner" replace /> },
])

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
)
