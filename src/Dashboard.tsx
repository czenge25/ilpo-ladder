import { useEffect, useState, type ReactNode } from 'react';
import { loadDashboard } from './backend';
import { type ProfileCache } from './profileCache';
import { usePageVisibility } from './usePageVisibility';
export function Dashboard({
  player,
  rank,
  baselines,
  token,
  scope,
  cache,
  renderMatches,
  onPlayer,
}: {
  player: any;
  rank: number | null;
  baselines: any;
  token?: string;
  scope: string;
  cache: ProfileCache;
  renderMatches: (matches: any[]) => ReactNode;
  onPlayer: (id: string) => void;
}) {
  const visible = usePageVisibility(),
    [period, setPeriod] = useState('week'),
    [result, setResult] = useState<{ key: string; value: any } | null>(null),
    [error, setError] = useState(''),
    [retry, setRetry] = useState(0),
    key = `${scope}:dashboard`;
  const data = result?.key === key ? result.value : null,
    previous = baselines?.[period]?.find((p: any) => p.id === player.id),
    change =
      player.rating - (previous?.rating ?? player.starting_rating ?? 1000);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    setError('');
    cache
      .get(key, () => loadDashboard(token))
      .then((value) => {
        if (alive) setResult({ key, value });
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [key, token, visible, cache, retry]);
  return (
    <div className="dashboard">
      <div className="dashboard-heading">
        <h2>{player.name}</h2>
        <button className="secondary" onClick={() => onPlayer(player.id)}>
          View your profile
        </button>
      </div>
      <div className="stats personal-stats">
        <div>
          <small>YOUR RANK</small>
          <strong>{rank ? '#' + rank : '—'}</strong>
          <p>Current ranked players</p>
        </div>
        <div>
          <small>YOUR ELO</small>
          <strong>{Math.round(player.rating).toLocaleString()}</strong>
          <p>
            {player.wins} wins · {player.losses} losses
          </p>
        </div>
        <div>
          <small>RATING CHANGE</small>
          <strong className={change >= 0 ? 'rank-up' : 'rank-down'}>
            {change > 0 ? '+' : ''}
            {Math.round(change)}
          </strong>
          <p>
            {previous
              ? period === 'day'
                ? 'Last 24 hours'
                : period === 'week'
                  ? 'Last 7 days'
                  : 'Last 30 days'
              : player.starting_rating !== undefined
                ? 'Since quarter start'
                : 'Since joining'}
          </p>
          <select
            aria-label="Dashboard rating change period"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
          >
            <option value="day">Last 24 hours</option>
            <option value="week">Last week</option>
            <option value="month">Last month</option>
          </select>
        </div>
        <div>
          <small>CURRENT STREAK</small>
          <strong>
            {data
              ? data.streak.count
                ? `${data.streak.count}${data.streak.type === 'win' ? 'W' : 'L'}`
                : '—'
              : '…'}
          </strong>
          <p>
            {data?.streak.count
              ? data.streak.type === 'win'
                ? 'Consecutive wins'
                : 'Consecutive losses'
              : 'Recorded results'}
          </p>
        </div>
      </div>
      {error && (
        <div className="error" role="alert">
          {error}{' '}
          <button className="textbtn" onClick={() => setRetry((n) => n + 1)}>
            Retry dashboard
          </button>
        </div>
      )}
      {!data && !error && <p role="status">Loading your results…</p>}
      {data && (
        <>
          <section className="panel most-played">
            <div className="panelhead">
              <h2>Most-played opponent</h2>
            </div>
            {data.most_played_opponent ? (
              <div>
                <button
                  className="textbtn"
                  onClick={() => onPlayer(data.most_played_opponent.id)}
                >
                  {data.most_played_opponent.name}
                </button>
                <p>
                  {data.most_played_opponent.games} games ·{' '}
                  {data.most_played_opponent.wins} wins –{' '}
                  {data.most_played_opponent.losses} losses
                </p>
              </div>
            ) : (
              <div>
                <p>Record a game to build your head-to-head stats.</p>
              </div>
            )}
          </section>
          <section className="panel">
            <div className="panelhead">
              <h2>Your recent results</h2>
              <span className="tag">LAST 10</span>
            </div>
            {renderMatches(data.recent_matches)}
          </section>
        </>
      )}
    </div>
  );
}
