import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppProvider } from './context/AppContext';
import { Layout } from './components/Layout';
import { OverviewPage } from './pages/OverviewPage';
import { KnowledgeBasePage } from './pages/KnowledgeBasePage';
import { AssistantPage } from './pages/AssistantPage';
import { SemanticSearchPage } from './pages/SemanticSearchPage';
import { AgentsPage } from './pages/AgentsPage';
import { EvaluationPage } from './pages/EvaluationPage';
import { ObservabilityPage } from './pages/ObservabilityPage';
import { GovernancePage } from './pages/GovernancePage';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { SettingsPage } from './pages/SettingsPage';

export default function App() {
  return (
    <HashRouter>
      <AppProvider>
        <Layout>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/knowledge-base" element={<KnowledgeBasePage />} />
            <Route path="/assistant" element={<AssistantPage />} />
            <Route path="/search" element={<SemanticSearchPage />} />
            <Route path="/agents" element={<AgentsPage />} />
            <Route path="/evaluation" element={<EvaluationPage />} />
            <Route path="/observability" element={<ObservabilityPage />} />
            <Route path="/governance" element={<GovernancePage />} />
            <Route path="/audit-logs" element={<AuditLogsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Layout>
      </AppProvider>
    </HashRouter>
  );
}
