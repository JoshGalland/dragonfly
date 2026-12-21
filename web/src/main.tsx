import './app.css';
import { ErrorBoundary, Match, Show, Switch, createEffect, on, onMount, type ParentProps } from 'solid-js';
import { render } from 'solid-js/web';
import { Navigate, Route, Router, useLocation, useParams } from '@solidjs/router';
import { authReady, initAuth, signedIn } from './lib/auth';
import { installErrorReporting, reportClientError } from './lib/errorReport';
import { Shell } from './components/Shell';
import { Button, ErrorBox, PageHeader, Spinner } from './components/ui';
import { SignIn } from './pages/SignIn';
import { Callback } from './pages/Callback';
import { Issues } from './pages/Issues';
import { IssueView } from './pages/IssueView';
import { Board } from './pages/Board';
import { Factory } from './pages/Factory';
import { Report } from './pages/Report';
import { Projects } from './pages/Projects';
import { ProjectView } from './pages/ProjectView';
import { ActivityFeed } from './pages/Activity';
import { Account } from './pages/Account';
import { Chat } from './pages/Chat';
import { SkillNew, SkillView, Skills } from './pages/Skills';
import { Brain, BrainEntryView, BrainNew } from './pages/Brain';
import { NotFound } from './pages/NotFound';
import { WaitingPage } from './pages/Waiting';
import { SkillProposalView } from './pages/SkillProposal';
import { Git } from './pages/Git';
import { GitChange } from './pages/GitChange';
import { GitAdmin } from './pages/GitAdmin';
import { Runs } from './pages/Runs';
import { RunView } from './pages/RunView';

/** Backstop for anything a page throws while rendering: show the error, and try again on navigation or on request. */
function PageError(props: { error: unknown; reset: () => void }) {
  const loc = useLocation();
  createEffect(on(() => loc.pathname + loc.search, () => props.reset(), { defer: true }));
  onMount(() => reportClientError(props.error, 'boundary'));
  return (
    <div class="animate-page">
      <PageHeader title="Something went wrong" />
      <ErrorBox error={props.error} class="mt-5" action={<Button size="sm" onClick={() => props.reset()}>Try again</Button>} />
    </div>
  );
}

function Root(props: ParentProps) {
  const loc = useLocation();
  return (
    <Switch>
      <Match when={loc.pathname === '/auth/callback'}>{props.children}</Match>
      <Match when={!authReady()}>
        <div class="flex min-h-dvh items-center justify-center text-ink-3">
          <Spinner class="size-6" />
          <span class="sr-only">Loading</span>
        </div>
      </Match>
      <Match when={!signedIn()}>
        <SignIn />
      </Match>
      <Match when={true}>
        <Shell>
          <ErrorBoundary fallback={(err, reset) => <PageError error={err} reset={reset} />}>{props.children}</ErrorBoundary>
        </Shell>
      </Match>
    </Switch>
  );
}

function TicketAlias() {
  const params = useParams<{ key: string }>();
  return <Navigate href={`/issues/${encodeURIComponent(params.key)}`} />;
}

function App() {
  onMount(() => void initAuth());
  return (
    <Router root={Root}>
      <Route path="/" component={Issues} />
      <Route path="/issues/:key" component={IssueView} />
      {/* People say ticket; the app's addresses stay /issues/... so links already shared keep working. */}
      <Route path="/tickets" component={() => <Navigate href={() => `/${location.search}`} />} />
      <Route path="/tickets/new" component={() => <Navigate href={() => `/report${location.search}`} />} />
      <Route path="/tickets/:key" component={TicketAlias} />
      <Route path="/board" component={Board} />
      <Route path="/factory" component={Factory} />
      <Route path="/runs" component={Runs} />
      <Route path="/runs/:id" component={RunView} />
      <Route path="/git" component={Git} />
      <Route path="/git/admin" component={GitAdmin} />
      <Route path="/git/changes/:id" component={GitChange} />
      <Route path="/chat/:channel?" component={Chat} />
      <Route path="/report" component={Report} />
      <Route path="/projects" component={Projects} />
      <Route path="/projects/:key" component={ProjectView} />
      <Route path="/brain" component={Brain} />
      <Route path="/brain/new" component={BrainNew} />
      <Route path="/brain/entries/:id" component={BrainEntryView} />
      <Route path="/skills" component={Skills} />
      <Route path="/skills/new" component={SkillNew} />
      <Route path="/skills/:id" component={SkillView} />
      <Route path="/skills/proposals/:id" component={SkillProposalView} />
      <Route path="/activity" component={ActivityFeed} />
      <Route path="/waiting" component={WaitingPage} />
      <Route path="/account" component={Account} />
      <Route path="/auth/callback" component={Callback} />
      <Route path="*" component={NotFound} />
    </Router>
  );
}

installErrorReporting();
render(() => <App />, document.getElementById('root')!);
