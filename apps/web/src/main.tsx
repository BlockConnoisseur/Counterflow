import { Component, lazy, Suspense, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/bricolage-grotesque/standard.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import { navigate, StateProvider, useRoute } from './state.tsx';
import { AppToaster, BrandMark, Empty, PageHeader, Shell } from './ui.tsx';
import { Skeleton } from './effects.tsx';
import { Overview } from './landing.tsx';
import { NativeDiscover } from './native-discover.tsx';
import { Docs } from './docs.tsx';
import './styles.css';
import './space.css';
const Discover = lazy(() => import('./markets.tsx').then(module => ({ default: module.Discover })));
const Terminal = lazy(() => import('./markets.tsx').then(module => ({ default: module.Terminal })));
const NativeTerminal = lazy(() => import('./native-markets.tsx').then(module => ({ default: module.NativeTerminal })));
const Explorer = lazy(() => import('./workspace.tsx').then(module => ({ default: module.Explorer })));
const Launch = lazy(() => import('./workspace.tsx').then(module => ({ default: module.Launch })));
const Portfolio = lazy(() => import('./workspace.tsx').then(module => ({ default: module.Portfolio })));
const Protocol = lazy(() => import('./workspace.tsx').then(module => ({ default: module.Protocol })));
const SettingsPage = lazy(() => import('./workspace.tsx').then(module => ({ default: module.SettingsPage })));
const Vault = lazy(() => import('./workspace.tsx').then(module => ({ default: module.Vault })));
const Rewards = lazy(() => import('./rewards.tsx').then(module => ({ default: module.Rewards })));
const LiveDiscover = lazy(() => import('./terminal.tsx').then(module => ({ default: module.LiveDiscover })));
const TokenTerminal = lazy(() => import('./terminal.tsx').then(module => ({ default: module.TokenTerminal })));

const pageMetadata: Record<string, [string, string]> = {
  '/': ['Counterflow — Value flows forward. Verification flows back.', 'Independent authorization and native market infrastructure on Solana. Explore Counterflow’s trading and security model.'],
  '/discover': ['Discover | Counterflow', 'New, almost bonded and migrated Solana tokens, live from the chain.'],
  '/markets': ['Markets | Counterflow', 'Explore native market status and external indexed pools, with clear sources and execution availability.'],
  '/launch': ['Launch a token | Counterflow', 'Prepare and save a token configuration with transparent fees, authorities and publication requirements.'],
  '/vault': ['Security vault | Counterflow', 'Review protected custody availability and independent authorization. Local simulation is optional.'],
  '/portfolio': ['Portfolio | Counterflow', 'Read your connected wallet’s public SOL balance and review available positions and activity.'],
  '/explorer': ['Verification explorer | Counterflow', 'Inspect transaction commitment and separate economic actions from authorization evidence.'],
  '/protocol': ['Protocol status | Counterflow', 'Review native curve and AMM availability, fee allocation and deployment requirements.'],
  '/docs': ['Documentation | Counterflow', 'Understand Counterflow authorization, market mechanics, data sources and current implementation limits.'],
  '/settings': ['Settings | Counterflow', 'Manage appearance, wallet connection and the explicit local simulation preference.'],
  '/rewards': ['Holder rewards | Counterflow', 'Review time-weighted holder distributions, claimable trading fees and verified payout receipts.'],
  '/creator': ['Creator rewards | Counterflow', 'Review fees earned by your native token markets and claim to your protected vault.'],
};

class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div className="page-wrap"><PageHeader title="This page could not load" /><Empty title="Your wallet has not been changed">Reload to try again. If the issue continues, return to the overview.</Empty><div className="button-row"><button type="button" className="button button-primary" onClick={() => location.reload()}>Reload page</button><a href="/" className="button button-secondary">Return home</a></div></div> : this.props.children; }
}

function App() {
  const route = useRoute();
  const [requestedPath, search = ''] = route.split('?');
  const path = requestedPath === '/markets' ? '/discover' : requestedPath;
  useEffect(() => { if (requestedPath === '/markets') history.replaceState(null, '', '/discover' + (search ? '?' + search : '')); }, [requestedPath, search]);
  useEffect(() => {
    const [title, description] = pageMetadata[path] ?? (path.startsWith('/markets/') || path.startsWith('/token/') ? ['Trading terminal | Counterflow', 'Inspect market data, source freshness and trading availability in the Counterflow terminal.'] : ['Page not found | Counterflow', 'This Counterflow destination is unavailable. Return home or browse markets.']);
    if (path !== '/docs') document.title = title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', description);
    document.querySelector('meta[property="og:title"]')?.setAttribute('content', title);
    document.querySelector('meta[property="og:description"]')?.setAttribute('content', description);
    document.querySelector('meta[name="twitter:title"]')?.setAttribute('content', title);
    document.querySelector('meta[name="twitter:description"]')?.setAttribute('content', description);
  }, [path]);
  useEffect(() => {
    const handle = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      if (!link || link.target || link.download || !link.getAttribute('href')?.startsWith('/') || !link.href.startsWith(location.origin + '/')) return;
      event.preventDefault();
      navigate(link.pathname + link.search);
    };
    document.addEventListener('click', handle);
    return () => document.removeEventListener('click', handle);
  }, []);
  let page;
  if (path === '/') page = <Overview />;
  else if (path === '/discover' || path === '/markets') { const source = new URLSearchParams(search).get('source'); page = source === 'external' ? <Discover directory={true} search={search} /> : source === 'native' ? <NativeDiscover search={search} /> : <LiveDiscover />; }
  else if (/^\/token\/[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(path)) page = <TokenTerminal key={path} mint={path.slice('/token/'.length)} />;
  else if (/^\/markets\/native-[^/]+$/.test(path)) page = <NativeTerminal key={path} id={path.slice('/markets/native-'.length)} />;
  else if (/^\/markets\/[^/]+$/.test(path)) page = <Terminal key={path} id={path.slice('/markets/'.length)} />;
  else if (path === '/launch') page = <Launch />;
  else if (path === '/vault') page = <Vault />;
  else if (path === '/portfolio') page = <Portfolio />;
  else if (path === '/explorer') page = <Explorer search={search} />;
  else if (path === '/protocol') page = <Protocol />;
  else if (path === '/docs') page = <Docs search={search} />;
  else if (path === '/settings') page = <SettingsPage />;
  else if (path === '/rewards' || path === '/creator') page = <Rewards key={path} creator={path === '/creator'} />;
  else page = <div className="page-wrap not-found"><BrandMark className="not-found-mark" size={80} /><PageHeader title="This path ends here." description="The page may have moved. Find your way back to Counterflow." /><div className="button-row"><a href="/" className="button button-primary">Return home</a><a href="/markets" className="button button-secondary">Browse markets</a></div></div>;
  useEffect(() => { document.getElementById('main-content')?.focus({ preventScroll: true }); }, [path]);
  return <><Shell path={path}><PageBoundary key={path}><Suspense fallback={<Skeleton page />}>{page}</Suspense></PageBoundary></Shell><AppToaster /></>;
}

createRoot(document.getElementById('root')!).render(<StateProvider><App /></StateProvider>);
