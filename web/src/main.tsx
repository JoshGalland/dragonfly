import './app.css';
import { Match, Show, Switch, onMount, type ParentProps } from 'solid-js';
import { render } from 'solid-js/web';
import { Route, Router, useLocation } from '@solidjs/router';
import { authReady, initAuth, signedIn } from './lib/auth';
import { Shell } from './components/Shell';
import { Spinner } from './components/ui';
import { SignIn } from './pages/SignIn';
import { Callback } from './pages/Callback';
import { Issues } from './pages/Issues';
import { IssueView } from './pages/IssueView';
import { Board } from './pages/Board';
import { Report } from './pages/Report';
import { Projects } from './pages/Projects';
import { ProjectView } from './pages/ProjectView';
import { ActivityFeed } from './pages/Activity';
import { Account } from './pages/Account';
import { Chat } from './pages/Chat';
import { NotFound } from './pages/NotFound';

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
        <Shell>{props.children}</Shell>
      </Match>
    </Switch>
  );
}

function App() {
  onMount(() => void initAuth());
  return (
    <Router root={Root}>
      <Route path="/" component={Issues} />
      <Route path="/issues/:key" component={IssueView} />
      <Route path="/board" component={Board} />
      <Route path="/chat/:channel?" component={Chat} />
      <Route path="/report" component={Report} />
      <Route path="/projects" component={Projects} />
      <Route path="/projects/:key" component={ProjectView} />
      <Route path="/activity" component={ActivityFeed} />
      <Route path="/account" component={Account} />
      <Route path="/auth/callback" component={Callback} />
      <Route path="*" component={NotFound} />
    </Router>
  );
}

render(() => <App />, document.getElementById('root')!);
