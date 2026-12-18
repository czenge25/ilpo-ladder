import {
  supabase,
  configured,
  loadLadderSummary,
  changeHouse,
  checkMemberName,
  changeMemberPin,
  signInByName,
  signInAdmin,
  readMemberSession,
  clearMemberSession,
  signOutMember,
  type Ladder,
} from './backend';

import { useEffect, useState, useRef } from 'react';
import { PinEditor, pinInputProps } from './PinEditor';
import { MatchHistory } from './MatchHistory';
import { Dashboard } from './Dashboard';
import { PlayerPicker } from './PlayerPicker';
import { EditResultDialog } from './EditResultDialog';
import { PlayerProfile } from './PlayerProfile';
import { createProfileCache } from './profileCache';
import { usePageVisibility } from './usePageVisibility';
import { MatchActionMenu } from './MatchActionMenu';
import {
  ArrowUpRight,
  Plus,
  Trophy,
  Users,
  Activity,
  ShieldCheck,
  X,
  Search,
  LayoutDashboard,
} from 'lucide-react';
type Standing = {
  id: string;
  name: string;
  rank: number;
  rating: number;
  wins: number;
  losses: number;
};
type ArchivedQuarter = {
  id: number;
  name: string;
  standings: Record<Ladder, Standing[]>;
};

function QuarterArchive({
  past,
  ladder,
}: {
  past: ArchivedQuarter[];
  ladder: Ladder;
}) {
  const latest = past[0];
  if (!latest) return null;
  const podium = latest.standings[ladder].slice(0, 3);
  return (
    <section className="panel quarter-archive">
      <div className="panelhead">
        <h2>{latest.name} top three</h2>
      </div>
      {podium.length ? (
        <ol className="quarter-podium">
          {podium.map((player) => (
            <li key={player.id}>
              <span>{player.name}</span>
              <strong>{Math.round(player.rating).toLocaleString()} Elo</strong>
            </li>
          ))}
        </ol>
      ) : (
        <p>No rated results in this format.</p>
      )}
      <details className="quarter-standings">
        <summary>Past Quarters</summary>
        {past.map((quarter) => (
          <section key={quarter.id}>
            <h3>{quarter.name}</h3>
            {quarter.standings[ladder].length ? (
              <table aria-label={quarter.name + ' final standings'}>
                <thead>
                  <tr>
                    <th>Rank</th>
                    <th>Player</th>
                    <th>Elo</th>
                    <th>W–L</th>
                  </tr>
                </thead>
                <tbody>
                  {quarter.standings[ladder].map((player) => (
                    <tr key={player.id}>
                      <td>{player.rank}</td>
                      <td>{player.name}</td>
                      <td>{Math.round(player.rating).toLocaleString()}</td>
                      <td>
                        {player.wins}–{player.losses}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>No rated results in this format.</p>
            )}
          </section>
        ))}
      </details>
    </section>
  );
}

function lastDayOfQuarter(endsAt: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: 'America/Chicago',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(Date.parse(endsAt) - 1));
}

type DoublesSlot = 'partner' | 'opponent_one' | 'opponent_two';
export default function Home() {
  const [data, setData] = useState<any>(null);
  const [tab, setTab] = useState('Leaderboard');
  const [modal, setModal] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const [profile, setProfile] = useState<any>(null);
  const [session, setSession] = useState<any>(null);
  const [authReady, setAuthReady] = useState(false);
  const [memberSession, setMemberSession] = useState(readMemberSession);
  const [adminLogin, setAdminLogin] = useState(false);
  const mutation = useRef(false),
    requestId = useRef(''),
    userRef = useRef<string | null>(null);
  const [pinOpen, setPinOpen] = useState(false),
    [loginMember, setLoginMember] = useState<{
      first: string;
      last: string;
      name: string;
      setup: boolean;
    } | null>(null),
    [movementPeriod, setMovementPeriod] = useState('week');
  const [ladder, setLadder] = useState<Ladder>('overall');
  const [matchFormat, setMatchFormat] = useState('singles');
  const [doublesPlayers, setDoublesPlayers] = useState<
    Partial<Record<DoublesSlot, string>>
  >({});
  const [matchOpponent, setMatchOpponent] = useState(''),
    [rankPage, setRankPage] = useState(1),
    [editingMatch, setEditingMatch] = useState<any>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );
  function showNotice(message: string, delay = 4000) {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(message);
    noticeTimer.current = setTimeout(() => {
      setNotice('');
      noticeTimer.current = null;
    }, delay);
  }
  const visible = usePageVisibility();
  const [profileCache] = useState(() => createProfileCache());
  useEffect(() => {
    if (modal === 'match') {
      requestId.current = crypto.randomUUID();
      setMatchOpponent('');
      setDoublesPlayers({});
      setMatchFormat('singles');
    }
  }, [modal]);
  useEffect(() => {
    if (!supabase) {
      setAuthReady(true);
      return;
    }
    let alive = true;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, next) => {
      if (!alive) return;
      setSession(next);
      setAuthReady(true);
    });
    supabase.auth.getSession().then(({ data, error }) => {
      if (!alive) return;
      if (error) setError(error.message);
      setSession(data.session);
      setAuthReady(true);
    });
    return () => {
      alive = false;
      subscription.unsubscribe();
    };
  }, []);
  const identity = session?.user.id || memberSession?.id || null;
  useEffect(() => {
    userRef.current = session?.user.id || memberSession?.token || null;
    profileCache.clear();
    setRankPage(1);
    setLadder('overall');
    setEditingMatch(null);
    setData(null);
    setProfile(null);
    setModal('');
    setError('');
  }, [identity, memberSession?.token]);
  useEffect(() => {
    if (!identity || !visible) return;
    refresh();
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') refresh(true);
    }, 30000);
    return () => clearInterval(id);
  }, [identity, memberSession?.token, visible]);

  async function login(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (adminLogin) {
        const next = await signInAdmin(
          String(f.get('email')),
          String(f.get('password')),
        );
        setMemberSession(null);
        setSession(next);
      } else if (!loginMember) {
        const first = String(f.get('firstName')),
          last = String(f.get('lastName')),
          info = await checkMemberName(first, last);
        setLoginMember({
          first,
          last,
          name: info.name,
          setup: info.needs_pin_setup,
        });
      } else {
        const pin = String(f.get('pin'));
        if (loginMember.setup && pin !== f.get('confirmPin'))
          throw Error('The PINs do not match.');
        const next = await signInByName(
          loginMember.first,
          loginMember.last,
          pin,
          loginMember.setup,
        );
        setMemberSession(next);
        setLoginMember(null);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function savePin(current: string, next: string) {
    if (busy || !memberSession) return;
    setBusy(true);
    setError('');
    try {
      const updated = await changeMemberPin(memberSession.token, current, next);
      setMemberSession(updated);
      setPinOpen(false);
      setData(await loadLadderSummary(updated.token));
      showNotice('PIN saved. Other devices have been signed out.', 5000);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setError('');
    try {
      if (session) {
        const { error } = await supabase!.auth.signOut();
        if (error) throw error;
        setSession(null);
      } else if (memberSession) {
        await signOutMember(memberSession.token);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      clearMemberSession();
      setMemberSession(null);
      setData(null);
      setProfile(null);
      setModal('');
      setPinOpen(false);
      setLoginMember(null);
      setTab('Leaderboard');
      setBusy(false);
    }
  }
  async function refresh(quiet = false) {
    const user = userRef.current;
    try {
      const d = await loadLadderSummary(
        session ? undefined : memberSession?.token,
      );
      if (user === userRef.current) {
        setData(d);
        setProfile((current: any) =>
          current
            ? d.players.find((p: any) => p.id === current.id) || null
            : null,
        );
        if (!quiet) setError('');
      }
    } catch (e: any) {
      if (user === userRef.current) {
        if (e.code === 'RATE_LIMITED') {
          if (!quiet) setError(e.message);
          return;
        }
        setData(null);
        setError(e.message);
        if (
          !session &&
          /session expired|sign in again|inactive/i.test(e.message)
        ) {
          clearMemberSession();
          setMemberSession(null);
        }
      }
    }
  }
  async function act(body: any) {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      await changeHouse(body, session ? undefined : memberSession?.token);
      profileCache.clear();
      setModal('');
      setEditingMatch(null);
      await refresh();
      showNotice(body.action === 'add' ? 'Member added.' : 'Changes saved.');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      mutation.current = false;
    }
  }
  const players = data?.players || [],
    games = data?.matches || [],
    active = players.filter((p: any) => p.active),
    confirmed = games.filter((m: any) => m.status === 'confirmed'),
    disputed = games.filter((m: any) => m.status === 'disputed'),
    voided = games.filter((m: any) => m.status === 'void');
  const name = (id: string) =>
    players.find((p: any) => p.id === id)?.name || 'Member';
  const overallRanked = active.filter((p: any) => p.wins + p.losses > 0);
  const ranked =
    ladder === 'overall'
      ? overallRanked
      : active
          .filter((p: any) => p.format_stats?.[ladder])
          .map((p: any) => ({ ...p, ...p.format_stats[ladder] }))
          .filter((p: any) => p.wins + p.losses > 0)
          .sort(
            (a: any, b: any) =>
              b.rating - a.rating ||
              a.name.localeCompare(b.name) ||
              a.id.localeCompare(b.id),
          );
  const rankedIds = new Set(ranked.map((p: any) => p.id));
  const baselines =
    ladder === 'overall'
      ? data?.rank_baselines
      : data?.format_baselines?.[ladder];
  const movementBaseline = (baselines?.[movementPeriod] || [])
    .filter((p: any) => rankedIds.has(p.id))
    .sort((a: any, b: any) => a.rank - b.rank)
    .map((p: any, index: number) => ({ ...p, rank: index + 1 }));
  const rankPages = Math.max(1, Math.ceil(ranked.length / 10)),
    currentRankPage = Math.min(rankPage, rankPages);
  useEffect(
    () => setRankPage((page) => Math.min(page, rankPages)),
    [rankPages],
  );
  useEffect(() => setRankPage(1), [data?.seasons?.current?.id]);
  const currentPlayer = players.find((p: any) => p.id === data?.me);
  const currentRankIndex = overallRanked.findIndex(
    (p: any) => p.id === currentPlayer?.id,
  );
  const currentRank = currentRankIndex >= 0 ? currentRankIndex + 1 : null;
  const overallCount = data?.match_counts?.recorded ?? confirmed.length;
  const recordedCount =
    tab === 'Leaderboard' && ladder !== 'overall'
      ? (data?.format_match_counts?.[ladder] ?? 0)
      : overallCount;
  const leader = tab === 'Leaderboard' ? ranked[0] : overallRanked[0];
  const initials = (s: string) =>
    s
      .split(' ')
      .map((x) => x[0])
      .slice(0, 2)
      .join('')
      .toUpperCase();
  function rankingsTable(list: any[], offset = 0) {
    return (
      <div className="tablewrap">
        <table aria-label="Leaderboard rankings">
          <thead>
            <tr>
              <th>RANK</th>
              <th>PLAYER</th>
              <th>MOVEMENT</th>
              <th>ELO</th>
              <th>W – L</th>
              <th>LAST GAME</th>
            </tr>
          </thead>
          <tbody>
            {list.map((p: any, index: number) => {
              const i = offset + index;
              return (
                <tr
                  key={p.id}
                  onClick={() =>
                    setProfile(
                      players.find((member: any) => member.id === p.id) ?? p,
                    )
                  }
                  tabIndex={0}
                  onKeyDown={(e) =>
                    e.key === 'Enter' &&
                    setProfile(
                      players.find((member: any) => member.id === p.id) ?? p,
                    )
                  }
                >
                  <td>
                    <span
                      className={
                        i === 0 && recordedCount ? 'rank first' : 'rank'
                      }
                    >
                      {String(i + 1).padStart(2, '0')}
                    </span>
                  </td>
                  <td>
                    <span className="player">
                      <span className={'avatar tone' + (i % 4)}>
                        {initials(p.name)}
                      </span>
                      <strong>{p.name}</strong>
                    </span>
                  </td>
                  <td>
                    {(() => {
                      const previous = movementBaseline.find(
                        (r: any) => r.id === p.id,
                      );
                      if (!previous)
                        return (
                          <span
                            className="rank-new"
                            title="No comparable rank at the start of this period"
                          >
                            New
                          </span>
                        );
                      const change = previous.rank - (i + 1);
                      return (
                        <span
                          className={
                            change > 0
                              ? 'rank-up'
                              : change < 0
                                ? 'rank-down'
                                : 'rank-same'
                          }
                          aria-label={
                            change > 0
                              ? `Up ${change} places`
                              : change < 0
                                ? `Down ${-change} places`
                                : 'No rank change'
                          }
                        >
                          {change > 0
                            ? '↑ ' + change
                            : change < 0
                              ? '↓ ' + -change
                              : '—'}
                        </span>
                      );
                    })()}
                  </td>
                  <td className="elo">
                    {Math.round(p.rating).toLocaleString()}
                  </td>
                  <td>
                    {p.wins} <span className="muted">–</span> {p.losses}
                  </td>
                  <td className={p.delta >= 0 ? 'up' : 'down'}>
                    {p.wins + p.losses
                      ? (p.delta > 0 ? '+' : '') + Math.round(p.delta)
                      : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }
  function matchActions(g: any) {
    const actions = [];
    if (data.admin)
      actions.push({
        label: 'Edit result',
        onSelect: () => {
          setError('');
          setEditingMatch(g);
        },
      });
    const participant =
      data.me &&
      [g.winner, g.winner_partner, g.loser, g.loser_partner].includes(data.me);
    if ((data.admin || participant) && g.status === 'confirmed')
      actions.push({
        label: 'Dispute',
        onSelect: () => {
          if (
            confirm(
              'Dispute this result? It will stop affecting ratings until an admin restores or removes it.',
            )
          )
            act({ action: 'dispute', id: g.id });
        },
      });
    if (data.admin && g.status === 'disputed')
      actions.push({
        label: 'Restore result',
        onSelect: () => act({ action: 'resolve', id: g.id }),
      });
    if (data.admin)
      actions.push(
        g.status === 'void'
          ? {
              label: 'Unvoid',
              onSelect: () => {
                if (
                  confirm(
                    'Unvoid this match? It will return to the match list and ratings will be recalculated.',
                  )
                )
                  act({ action: 'unvoid', id: g.id });
              },
            }
          : {
              label: 'Remove',
              danger: true,
              onSelect: () => {
                if (
                  confirm('Remove this result? Ratings will be recalculated.')
                )
                  act({ action: 'void', id: g.id });
              },
            },
      );
    return actions;
  }
  function teamName(first: string, second?: string) {
    return second ? `${name(first)} & ${name(second)}` : name(first);
  }
  function resultElo(g: any) {
    if (
      g.winner_partner &&
      typeof g.overall_delta === 'number' &&
      typeof g.doubles_delta === 'number'
    )
      return `+${Math.round(g.overall_delta)} Overall · +${Math.round(g.doubles_delta)} Doubles per winner`;
    return `+${Math.round(g.delta || 0)} Elo`;
  }
  function gameList(list: any[]) {
    return list.length ? (
      list.map((g: any) => (
        <div className="game" key={g.id}>
          <div className="ball small">8</div>
          <div className="gamebody">
            <strong>
              {teamName(g.winner, g.winner_partner)} <span>vs.</span>{' '}
              {teamName(g.loser, g.loser_partner)}
            </strong>
            <p>
              {g.status === 'confirmed'
                ? `${teamName(g.winner, g.winner_partner)} won · ${resultElo(g)}`
                : g.status === 'void'
                  ? 'Result voided'
                  : g.status === 'disputed'
                    ? 'Result disputed'
                    : 'Result recorded'}{' '}
              ·{' '}
              {new Date(g.played_at ?? g.created).toLocaleDateString(
                undefined,
                { month: 'short', day: 'numeric' },
              )}
            </p>
            {g.note && <p>{g.note}</p>}
            {g.winner_partner && <small>2v2</small>}
          </div>
          <span className={'badge ' + g.status}>
            {g.status === 'confirmed' ? 'recorded' : g.status}
          </span>
          <MatchActionMenu
            label={`Actions for ${teamName(g.winner, g.winner_partner)} vs. ${teamName(g.loser, g.loser_partner)}`}
            actions={matchActions(g)}
            disabled={busy}
          />
        </div>
      ))
    ) : (
      <div className="empty compact">
        <Activity />
        <h3>No games yet</h3>
        <p>Recorded games will appear here.</p>
      </div>
    );
  }
  function disputedList() {
    return (
      <details className="disputed-list">
        <summary>
          Disputed matches <span className="count">{disputed.length}</span>
        </summary>
        {gameList(disputed)}
      </details>
    );
  }
  function voidedList() {
    return (
      <details className="disputed-list">
        <summary>
          Voided matches <span className="count">{voided.length}</span>
        </summary>
        {gameList(voided)}
      </details>
    );
  }
  function submitMatch(f: FormData) {
    if (matchFormat === 'doubles') {
      const teamA = [data.admin ? f.get('team_a') : data.me, f.get('partner')],
        teamB = [f.get('opponent_one'), f.get('opponent_two')];
      if (
        [...teamA, ...teamB].some((id) => !id) ||
        new Set([...teamA, ...teamB]).size !== 4 ||
        !['a', 'b'].includes(String(f.get('winning_team')))
      ) {
        setError('Select four different players and the winning team.');
        return;
      }
      const [w, l] =
        f.get('winning_team') === 'a' ? [teamA, teamB] : [teamB, teamA];
      void act({
        action: 'submit',
        id: requestId.current,
        winner: w[0],
        winner_partner: w[1],
        loser: l[0],
        loser_partner: l[1],
        note: f.get('note'),
      });
    } else
      void act({
        action: 'submit',
        id: requestId.current,
        winner: f.get('winner'),
        loser: data.admin
          ? f.get('loser')
          : f.get('winner') === data.me
            ? f.get('opponent')
            : data.me,
        note: f.get('note'),
      });
  }
  function doublesPlayer(label: string, field: DoublesSlot | 'team_a') {
    if (data.admin || field === 'team_a')
      return (
        <label>
          {label}
          <select name={field} required defaultValue="">
            <option value="" disabled>
              Select player
            </option>
            {active.map((p: any) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      );
    const taken = Object.entries(doublesPlayers)
      .filter(([slot]) => slot !== field)
      .map(([, id]) => id);
    return (
      <PlayerPicker
        name={field}
        label={label}
        value={doublesPlayers[field] ?? ''}
        players={active.filter(
          (p: any) => p.id !== data.me && !taken.includes(p.id),
        )}
        onChange={(id) => setDoublesPlayers((p) => ({ ...p, [field]: id }))}
        autoFocus={field === 'partner'}
      />
    );
  }
  return (
    <div className="app">
      <aside>
        <a className="brand" href={import.meta.env.BASE_URL}>
          <span className="ball">8</span> ILPO LADDER
        </a>
        <div className="house-label">POOL RANKINGS</div>
        <nav>
          {[
            ...(data?.me ? [['Dashboard', LayoutDashboard]] : []),
            ['Leaderboard', Trophy],
            ['Matches', Activity],
            ['Members', Users],
            ...(data?.admin ? [['Admin', ShieldCheck]] : []),
          ].map(([label, Icon]: any) => (
            <button
              key={label}
              className={tab === label ? 'selected' : ''}
              onClick={() => {
                setTab(label);
                setProfile(null);
                setSearch('');
              }}
            >
              <Icon size={19} />
              {label}
              {label === 'Matches' && disputed.length > 0 && (
                <em>{disputed.length}</em>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebottom">
          <div className="sidebar-meta">
            <div className="live-dot" /> Pool rankings and results
            <hr />
          </div>
          <button
            className="identity identity-button"
            disabled={!currentPlayer || data?.pin_required}
            aria-label={
              currentPlayer
                ? `View ${currentPlayer.name}’s stats`
                : 'Account information'
            }
            onClick={() => {
              if (currentPlayer) {
                setError('');
                setProfile(currentPlayer);
              }
            }}
          >
            <span className="avatar">
              {currentPlayer
                ? initials(currentPlayer.name)
                : data?.admin
                  ? 'AD'
                  : memberSession
                    ? initials(memberSession.name)
                    : 'IL'}
            </span>
            <span className="identity-details">
              <strong>
                {currentPlayer?.name ||
                  (data?.admin ? 'Administrator' : 'Member')}
              </strong>
              <small>
                {currentPlayer
                  ? `${currentRank ? '#' + currentRank + ' · ' : ''}${Math.round(currentPlayer.rating).toLocaleString()} Elo`
                  : data?.email ||
                    memberSession?.name ||
                    session?.user?.email ||
                    'Sign in'}
              </small>
            </span>
          </button>
        </div>
      </aside>
      <main>
        <header>
          <span>
            ILPO LADDER <span className="slash">/</span> {tab}
          </span>
          <div className="headeractions">
            {identity && (
              <button className="textbtn" onClick={logout} disabled={busy}>
                Sign out
              </button>
            )}
          </div>
        </header>
        <section className="content">
          <div className="heading">
            <div>
              <div className="eyebrow">POOL LEADERBOARD</div>
              <h1>
                {tab === 'Dashboard'
                  ? 'Dashboard'
                  : tab === 'Leaderboard'
                    ? 'ILPO Ladder'
                    : tab === 'Admin'
                      ? 'Administration'
                      : tab === 'Matches'
                        ? 'Matches'
                        : 'Members'}
              </h1>
              <p>
                {tab === 'Dashboard'
                  ? 'Your rating and recent results.'
                  : tab === 'Admin'
                    ? 'Manage members and match results.'
                    : tab === 'Members'
                      ? 'View member ratings and records.'
                      : 'Pool ratings, results, and match history.'}
              </p>
            </div>
            <button
              className="primary"
              disabled={
                !data ||
                data.pin_required ||
                active.length < 2 ||
                (!data.admin && !data.me)
              }
              onClick={() => {
                setError('');
                setModal('match');
              }}
            >
              <Plus size={18} /> Record a game
            </button>
          </div>
          {notice && <div className="notice">{notice}</div>}
          {error && (
            <div className="error">
              {error}
              <button
                className="textbtn"
                onClick={() => {
                  setError('');
                  refresh();
                }}
              >
                Retry
              </button>
            </div>
          )}
          {!configured && (
            <section className="panel empty">
              <h3>Setup required</h3>
              <p>
                Add the Supabase project URL and publishable key, then rebuild
                the app. See SETUP.md in the project.
              </p>
            </section>
          )}
          {configured && !authReady && (
            <div className="empty">Checking sign-in…</div>
          )}
          {configured && authReady && !identity && (
            <section className="panel loginpanel">
              <span className="ball">8</span>
              <h2>
                {adminLogin
                  ? 'Admin sign-in'
                  : loginMember?.setup
                    ? 'Create your six-digit PIN'
                    : loginMember
                      ? 'Enter your PIN'
                      : 'Sign in to ILPO Ladder'}
              </h2>
              <p>
                {adminLogin
                  ? 'Enter your administrator email and password.'
                  : loginMember?.setup
                    ? `First-time setup for ${loginMember.name}. You are creating a new PIN, not entering an existing one. You’ll use it with your name next time.`
                    : loginMember
                      ? `Welcome back, ${loginMember.name}. Enter your six-digit PIN.`
                      : 'Enter your first and last name as listed on the roster.'}
              </p>
              <form
                key={
                  adminLogin
                    ? 'admin'
                    : loginMember
                      ? loginMember.name + String(loginMember.setup)
                      : 'name'
                }
                onSubmit={login}
              >
                {adminLogin ? (
                  <>
                    <label>
                      Email
                      <input
                        name="email"
                        type="email"
                        autoComplete="username"
                        required
                      />
                    </label>
                    <label>
                      Password
                      <input
                        name="password"
                        type="password"
                        autoComplete="current-password"
                        required
                      />
                    </label>
                  </>
                ) : loginMember ? (
                  <>
                    <label>
                      {loginMember.setup ? 'Create a six-digit PIN' : 'PIN'}
                      <input
                        {...pinInputProps}
                        name="pin"
                        autoComplete={
                          loginMember.setup
                            ? 'new-password'
                            : 'current-password'
                        }
                        autoFocus
                      />
                    </label>
                    {loginMember.setup && (
                      <label>
                        Confirm your PIN
                        <input
                          {...pinInputProps}
                          name="confirmPin"
                          autoComplete="new-password"
                        />
                      </label>
                    )}
                    {!loginMember.setup && (
                      <p className="hint">
                        Forgot your PIN? Ask an admin to reset it.
                      </p>
                    )}
                  </>
                ) : (
                  <div className="namefields">
                    <label>
                      First name
                      <input
                        name="firstName"
                        autoComplete="given-name"
                        placeholder="First name"
                        maxLength={50}
                        required
                      />
                    </label>
                    <label>
                      Last name
                      <input
                        name="lastName"
                        autoComplete="family-name"
                        placeholder="Last name"
                        maxLength={50}
                        required
                      />
                    </label>
                  </div>
                )}
                <button className="primary wide" disabled={busy}>
                  {busy
                    ? 'Please wait…'
                    : adminLogin
                      ? 'Sign in'
                      : !loginMember
                        ? 'Continue'
                        : loginMember.setup
                          ? 'Set PIN and sign in'
                          : 'Sign in'}
                </button>
              </form>
              {loginMember && (
                <button
                  className="textbtn switchlogin"
                  disabled={busy}
                  onClick={() => {
                    setLoginMember(null);
                    setError('');
                  }}
                >
                  Use a different name
                </button>
              )}
              <button
                className="textbtn switchlogin"
                disabled={busy}
                onClick={() => {
                  setAdminLogin(!adminLogin);
                  setLoginMember(null);
                  setError('');
                }}
              >
                {adminLogin ? 'Member sign-in' : 'Admin sign-in'}
              </button>
            </section>
          )}
          {identity && !data && !error && <div className="empty">Loading…</div>}
          {data?.pin_required && (
            <section className="panel loginpanel">
              <h2>Create your six-digit PIN</h2>
              <p>
                First-time setup for {name(data.me)}. Choose a new PIN to
                protect your account. You’ll use it with your name next time you
                sign in.
              </p>
              <PinEditor initial busy={busy} onSave={savePin} />
            </section>
          )}
          {data && !data.pin_required && (
            <>
              {tab === 'Leaderboard' && data.seasons?.current && (
                <p className="season-status">
                  <strong>{data.seasons.current.name}</strong>
                  {data.seasons.current.ends_at && (
                    <>
                      {' '}
                      · Rated through{' '}
                      {lastDayOfQuarter(data.seasons.current.ends_at)} (Chicago
                      time)
                    </>
                  )}
                </p>
              )}
              {tab === 'Leaderboard' && data.doubles_enabled && (
                <div
                  className="ladder-views"
                  role="group"
                  aria-label="Leaderboard rating view"
                >
                  {(['overall', 'singles', 'doubles'] as const).map((mode) => (
                    <button
                      key={mode}
                      className="secondary"
                      aria-pressed={ladder === mode}
                      onClick={() => {
                        setLadder(mode);
                        setRankPage(1);
                      }}
                    >
                      {mode[0].toUpperCase() + mode.slice(1)}
                    </button>
                  ))}
                </div>
              )}
              {tab !== 'Dashboard' && (
                <div className="stats">
                  <div>
                    <small>
                      {tab === 'Leaderboard'
                        ? 'RANKED PLAYERS'
                        : 'ACTIVE PLAYERS'}
                    </small>
                    <strong>
                      {(tab === 'Leaderboard' ? ranked.length : active.length)
                        .toString()
                        .padStart(2, '0')}
                      <Users size={21} />
                    </strong>
                    <p>
                      {data.seasons
                        ? 'Current quarter'
                        : 'Everyone starts at 1,000 Elo'}
                    </p>
                  </div>
                  <div>
                    <small>GAMES PLAYED</small>
                    <strong>
                      {recordedCount.toString().padStart(2, '0')}
                      <Activity size={21} />
                    </strong>
                    <p>Recorded results</p>
                  </div>
                  <div>
                    <small>TOP RATED</small>
                    <strong className="leader">
                      {leader?.name || 'No results yet'}
                      <Trophy size={21} />
                    </strong>
                    <p>
                      {leader
                        ? `${Math.round(leader.rating)} Elo`
                        : 'Play a game to establish rankings'}
                    </p>
                  </div>
                </div>
              )}
              {tab === 'Dashboard' && currentPlayer && (
                <Dashboard
                  player={currentPlayer}
                  rank={currentRank}
                  baselines={data.rank_baselines}
                  token={session ? undefined : memberSession?.token}
                  scope={`${session ? 'admin' : 'member'}:${identity}:${data.revision}`}
                  cache={profileCache}
                  renderMatches={gameList}
                  onPlayer={(id) => {
                    const person = players.find((p: any) => p.id === id);
                    if (person) setProfile(person);
                  }}
                />
              )}
              {tab === 'Leaderboard' && (
                <div className="columns">
                  <section className="panel">
                    <div className="panelhead">
                      <h2>
                        Rankings <span className="count">{ranked.length}</span>
                      </h2>
                      <div className="movement-control">
                        <span>Rank movement</span>
                        <div role="group" aria-label="Rank movement period">
                          {[
                            ['day', 'Last 24 hours'],
                            ['week', 'Last week'],
                            ['month', 'Last month'],
                          ].map(([value, label]) => (
                            <button
                              key={value}
                              aria-pressed={movementPeriod === value}
                              onClick={() => setMovementPeriod(value)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                    {rankingsTable(
                      ranked.slice(
                        (currentRankPage - 1) * 10,
                        currentRankPage * 10,
                      ),
                      (currentRankPage - 1) * 10,
                    )}
                    {ranked.length > 0 && (
                      <nav
                        className="history-pagination"
                        aria-label="Ranking pages"
                      >
                        <button
                          className="secondary"
                          disabled={currentRankPage <= 1}
                          onClick={() => setRankPage(currentRankPage - 1)}
                        >
                          Previous
                        </button>
                        <span role="status">
                          Page {currentRankPage} of {rankPages}
                          <small>
                            {(currentRankPage - 1) * 10 + 1}–
                            {Math.min(currentRankPage * 10, ranked.length)} of{' '}
                            {ranked.length} players
                          </small>
                        </span>
                        <button
                          className="secondary"
                          disabled={currentRankPage >= rankPages}
                          onClick={() => setRankPage(currentRankPage + 1)}
                        >
                          Next
                        </button>
                      </nav>
                    )}
                    {!ranked.length && (
                      <div className="empty">
                        <Users size={32} />
                        <h3>No ranked players yet</h3>
                        <p>
                          Players appear here after their first rated game in
                          this view.
                        </p>
                        {data.admin && (
                          <button
                            className="primary"
                            onClick={() => setModal('member')}
                          >
                            <Plus size={16} /> Add member
                          </button>
                        )}
                      </div>
                    )}
                    <div className="panelfoot">
                      Movement compares the current ranked players
                    </div>
                  </section>
                  <div>
                    {data.seasons && (
                      <QuarterArchive
                        past={data.seasons.past}
                        ladder={ladder}
                      />
                    )}
                    <section className="panel recent">
                      <div className="panelhead">
                        <h2>Recent matches</h2>
                      </div>
                      {gameList(
                        ladder === 'overall'
                          ? confirmed.slice(0, 3)
                          : (data.format_recent_matches?.[ladder] ?? []),
                      )}
                      <button
                        className="allgames"
                        onClick={() => setTab('Matches')}
                      >
                        View all games <ArrowUpRight size={16} />
                      </button>
                    </section>
                    <section className="felt">
                      <div className="eyebrow">RATING SYSTEM</div>
                      <h2>How Elo works</h2>
                      <p>
                        Ratings update as soon as a game is recorded.
                        <br />
                        Beating a higher-rated player earns more points.
                      </p>
                      <details className="elo-math">
                        <summary>The math behind Elo</summary>
                        <div className="elo-math-body">
                          <p>
                            New players start at 1,000 Elo. At each new quarter,
                            returning ratings move halfway back toward 1,000.
                            Before each game, your rating (R) and the other
                            player’s rating (O) determine your expected chance
                            of winning (E):
                          </p>
                          <div className="elo-formula">
                            E = 1 / (1 + 10<sup>(O − R) / 400</sup>)
                          </div>
                          <p>
                            Your result (S) is 1 for a win or 0 for a loss. The
                            rating change is:
                          </p>
                          <div className="elo-formula">
                            Change = K × (S − E)
                            <br />
                            New rating = R + Change
                          </div>
                          <p>
                            Singles uses K = 32. In doubles, Elo compares the
                            average of each pair, then applies the same change
                            to both teammates. K = 16 for Overall doubles and K
                            = 32 on the Doubles ladder. At equal ratings, a
                            singles winner gains 16 points and a doubles winner
                            gains 8 Overall points. An upset transfers more
                            points; an expected win transfers fewer.
                          </p>
                          <p>
                            Both players gain or lose the same amount.
                            Calculations keep full precision; displayed ratings
                            are rounded. Disputed and voided games do not affect
                            Elo.
                          </p>
                        </div>
                      </details>
                      <div className="table-art">
                        <div className="cue" />
                        <span className="artball white" />
                        <span className="artball eight">8</span>
                        <span className="artball yellow">1</span>
                      </div>
                      <span className="feltbottom">
                        8-BALL · ELO RATINGS <ArrowUpRight size={18} />
                      </span>
                    </section>
                  </div>
                </div>
              )}
              {tab === 'Matches' && (
                <>
                  <MatchHistory
                    key={data.seasons?.current?.id}
                    token={session ? undefined : memberSession?.token}
                    revision={data.revision}
                    renderMatches={gameList}
                  />
                  {disputedList()}
                  {voidedList()}
                </>
              )}
              {(tab === 'Members' || tab === 'Admin') && (
                <>
                  {tab === 'Admin' && (
                    <section className="panel resultadmin">
                      <div className="panelhead">
                        <h2>Result administration</h2>
                        <span className="tag">AUDIT HISTORY</span>
                      </div>
                      <MatchHistory
                        key={data.seasons?.current?.id}
                        token={session ? undefined : memberSession?.token}
                        revision={data.revision}
                        renderMatches={gameList}
                      />
                      {disputedList()}
                      {voidedList()}
                    </section>
                  )}
                  <section className="panel">
                    <div className="panelhead">
                      <h2>
                        {tab === 'Admin' ? 'Member management' : 'Member list'}
                      </h2>
                      {data.admin && (
                        <button
                          className="primary"
                          onClick={() => {
                            setError('');
                            setModal('member');
                          }}
                        >
                          <Plus size={16} /> Add member
                        </button>
                      )}
                    </div>
                    {tab === 'Admin' && (
                      <div className="adminnote">
                        <ShieldCheck size={20} />
                        <span>
                          Add each member’s first and last name. Members create
                          a six-digit PIN on first sign-in and can then record
                          their games. Ratings update immediately. Only
                          password-authenticated admins can void games or
                          deactivate members.
                        </span>
                      </div>
                    )}
                    <div className="search">
                      <Search size={17} />
                      <input
                        placeholder="Find a member…"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </div>
                    {players
                      .filter((p: any) =>
                        p.name.toLowerCase().includes(search.toLowerCase()),
                      )
                      .map((p: any, i: number) => (
                        <div className="member" key={p.id}>
                          <span className={'avatar tone' + (i % 4)}>
                            {initials(p.name)}
                          </span>
                          <button
                            className="membername"
                            onClick={() => setProfile(p)}
                          >
                            <strong>{p.name}</strong>
                            <small>{`${p.wins + p.losses} games played${p.active ? '' : ' · inactive'}`}</small>
                          </button>
                          <strong>
                            {Math.round(p.rating)} <small>Elo</small>
                          </strong>
                          {tab === 'Admin' && (
                            <>
                              <button
                                className="secondary"
                                disabled={busy}
                                onClick={() => {
                                  if (
                                    confirm(
                                      `Reset ${p.name}’s PIN? They will be signed out and must create a new PIN on their next sign-in.`,
                                    )
                                  )
                                    act({ action: 'reset_pin', id: p.id });
                                }}
                              >
                                Reset PIN
                              </button>
                              <button
                                className="secondary"
                                disabled={busy}
                                onClick={() =>
                                  act({
                                    action: 'edit',
                                    id: p.id,
                                    active: !p.active,
                                  })
                                }
                              >
                                {p.active ? 'Deactivate' : 'Reactivate'}
                              </button>
                            </>
                          )}
                        </div>
                      ))}
                    {!players.length && (
                      <div className="empty">
                        <Users size={32} />
                        <h3>No members yet</h3>
                        <p>
                          Add members using the button above. New players start
                          at 1,000 Elo.
                        </p>
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
          <footer>
            <span className="ball tiny">8</span> ILPO LADDER{' '}
            <span>Pool rankings</span>
          </footer>
        </section>
      </main>
      {modal && (
        <div className="overlay" onClick={() => !busy && setModal('')}>
          <section
            className="dialog"
            role="dialog"
            aria-modal="true"
            aria-label={modal === 'member' ? 'Add member' : 'Record game'}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="close"
              onClick={() => setModal('')}
              aria-label="Close"
            >
              <X />
            </button>
            <div className="eyebrow">
              {modal === 'member' ? 'MEMBER DETAILS' : 'MATCH DETAILS'}
            </div>
            <h2>{modal === 'member' ? 'Add member' : 'Record a game'}</h2>
            <p>
              {modal === 'member'
                ? 'New players start at 1,000 Elo.'
                : matchFormat === 'doubles'
                  ? 'Select both teams and the winning side.'
                  : data.admin
                    ? 'Select the winner and loser.'
                    : 'Choose your opponent, then select who won.'}
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                if (modal === 'member')
                  void act({
                    action: 'add',
                    name:
                      String(f.get('firstName')).trim() +
                      ' ' +
                      String(f.get('lastName')).trim(),
                  });
                else submitMatch(f);
              }}
            >
              {modal === 'member' ? (
                <>
                  <div className="namefields">
                    <label>
                      First name
                      <input
                        name="firstName"
                        autoFocus
                        required
                        maxLength={40}
                        placeholder="e.g. Cameron"
                      />
                    </label>
                    <label>
                      Last name
                      <input
                        name="lastName"
                        required
                        maxLength={40}
                        placeholder="e.g. Zenge"
                      />
                    </label>
                  </div>
                  <p className="hint">
                    The member can sign in using this name. Names must be unique
                    among active members.
                  </p>
                </>
              ) : (
                <>
                  <label>
                    Match format
                    <select
                      value={matchFormat}
                      onChange={(e) => {
                        setMatchFormat(e.target.value);
                        setMatchOpponent('');
                        setDoublesPlayers({});
                        setError('');
                      }}
                    >
                      <option value="singles">1v1 Singles</option>
                      <option
                        value="doubles"
                        disabled={!data.doubles_enabled || active.length < 4}
                      >
                        2v2 Doubles
                      </option>
                    </select>
                  </label>
                  {matchFormat === 'doubles' ? (
                    <>
                      <p>
                        <strong>Team 1</strong>
                        {!data.admin && ` · ${name(data.me)} (you)`}
                      </p>
                      {data.admin && doublesPlayer('First teammate', 'team_a')}
                      {doublesPlayer(
                        data.admin ? 'Second teammate' : 'Partner',
                        'partner',
                      )}
                      <p>
                        <strong>Team 2</strong>
                      </p>
                      {doublesPlayer('First opponent', 'opponent_one')}
                      {doublesPlayer('Second opponent', 'opponent_two')}
                      <label>
                        Winning team
                        <select name="winning_team" required defaultValue="">
                          <option value="" disabled>
                            Select winning team
                          </option>
                          <option value="a">Team 1</option>
                          <option value="b">Team 2</option>
                        </select>
                      </label>
                    </>
                  ) : data.admin ? (
                    <>
                      <label>
                        Winner
                        <select name="winner" required defaultValue="">
                          <option value="" disabled>
                            Select winner
                          </option>
                          {active.map((p: any) => (
                            <option value={p.id} key={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Loser
                        <select name="loser" required defaultValue="">
                          <option value="" disabled>
                            Select loser
                          </option>
                          {active.map((p: any) => (
                            <option value={p.id} key={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  ) : (
                    <>
                      <PlayerPicker
                        players={active.filter((p: any) => p.id !== data.me)}
                        value={matchOpponent}
                        onChange={setMatchOpponent}
                        autoFocus
                      />
                      <label>
                        Winner
                        <select
                          name="winner"
                          key={matchOpponent}
                          required
                          disabled={!matchOpponent}
                          defaultValue=""
                        >
                          <option value="" disabled>
                            {matchOpponent
                              ? 'Select winner'
                              : 'Choose an opponent first'}
                          </option>
                          {matchOpponent && (
                            <>
                              <option value={data.me}>
                                {name(data.me)} (you)
                              </option>
                              <option value={matchOpponent}>
                                {name(matchOpponent)}
                              </option>
                            </>
                          )}
                        </select>
                      </label>
                    </>
                  )}
                  <label>
                    Game note <span>(optional)</span>
                    <input
                      name="note"
                      maxLength={240}
                      placeholder="Optional details about this game"
                    />
                  </label>
                </>
              )}
              {error && <div className="error">{error}</div>}
              <button className="primary wide" disabled={busy}>
                {busy
                  ? 'Saving…'
                  : modal === 'member'
                    ? 'Add member'
                    : 'Record game'}
                <ArrowUpRight size={17} />
              </button>
            </form>
          </section>
        </div>
      )}
      {editingMatch && data?.admin && (
        <EditResultDialog
          match={editingMatch}
          players={players}
          busy={busy}
          error={error}
          onClose={() => setEditingMatch(null)}
          onSave={act}
        />
      )}
      {pinOpen && (
        <div className="overlay" onClick={() => !busy && setPinOpen(false)}>
          <section
            className="dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Change PIN"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="close"
              disabled={busy}
              aria-label="Close"
              onClick={() => setPinOpen(false)}
            >
              <X />
            </button>
            <h2>Change PIN</h2>
            <p>
              Enter your current PIN and choose a new six-digit PIN. Other
              devices will be signed out.
            </p>
            <PinEditor initial={false} busy={busy} onSave={savePin} />
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
          </section>
        </div>
      )}
      {profile && data && (
        <PlayerProfile
          key={
            data.seasons?.current?.id
              ? data.seasons.current.id + ':' + profile.id
              : profile.id
          }
          seasonName={data.seasons?.current?.name}
          player={profile}
          initialLadder={tab === 'Leaderboard' ? ladder : 'overall'}
          doublesEnabled={!!data.doubles_enabled}
          token={session ? undefined : memberSession?.token}
          scope={`${session ? 'admin' : 'member'}:${identity}:${data.revision}`}
          cache={profileCache}
          isOwnProfile={profile.id === data.me}
          canChangePin={
            profile.id === data.me && !data.admin && !data.pin_required
          }
          busy={busy}
          onClose={() => setProfile(null)}
          onChangePin={() => {
            setProfile(null);
            setError('');
            setPinOpen(true);
          }}
        />
      )}
    </div>
  );
}
