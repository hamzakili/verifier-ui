import { Wallet, RefreshCw, AlertTriangle } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { formatNumber, formatDateTime } from '../lib/format';

/**
 * Account balance for the active provider (Dashboard). The available balance is the backend's
 * `creditsRemaining`, which for MillionVerifier is the official `credits` field. Bulk and
 * renewing credits are shown separately and never added to it.
 */
export default function CreditBalanceCard() {
  const { account, refreshAccount, activeProvider, activeProviderName, server } = useApp();
  const hasBalance = typeof account.creditsRemaining === 'number';
  const isMv = activeProvider === 'millionverifier' && account.provider === 'millionverifier';
  const sandbox = account.balanceSource === 'mock';

  let status;
  if (!server.reachable && !server.loading) status = { text: 'Server offline', cls: 'bg-red-500' };
  else if (account.loading && !hasBalance) status = { text: 'Connecting…', cls: 'bg-slate-300' };
  else if (account.stale) status = { text: 'Refresh failed', cls: 'bg-amber-500' };
  else if (account.error) status = { text: 'Unavailable', cls: 'bg-red-500' };
  else if (sandbox) status = { text: 'Mock sandbox', cls: 'bg-amber-500' };
  else status = { text: 'Connected', cls: 'bg-emerald-500' };

  return (
    <div className={`card p-5 ${account.stale ? 'ring-1 ring-amber-300' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium text-slate-500">Available credits</p>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => refreshAccount()}
            disabled={account.loading}
            className="rounded-md p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-60"
            aria-label="Refresh credit balance"
            title="Refresh credit balance"
          >
            <RefreshCw className={`h-4 w-4 ${account.loading ? 'animate-spin' : ''}`} />
          </button>
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
            <Wallet className="h-[18px] w-[18px]" />
          </span>
        </div>
      </div>

      {account.loading && !hasBalance ? (
        <div className="mt-2 h-8 w-28 animate-pulse rounded-md bg-slate-100" />
      ) : (
        <p className="mt-1 text-[28px] font-semibold leading-tight tracking-tight tabular-nums text-slate-900">
          {formatNumber(account.creditsRemaining)}
        </p>
      )}

      <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
        <span className={`inline-block h-2 w-2 rounded-full ${status.cls}`} />
        <span>
          {activeProviderName || 'Provider'} · {status.text}
        </span>
      </p>

      {isMv && hasBalance && (
        <dl className="mt-2 grid grid-cols-2 gap-x-3 text-xs">
          <div>
            <dt className="text-slate-500">Bulk credits</dt>
            <dd className="font-medium tabular-nums text-slate-700">{formatNumber(account.bulkCredits)}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Renewing credits</dt>
            <dd className="font-medium tabular-nums text-slate-700">{formatNumber(account.renewingCredits)}</dd>
          </div>
        </dl>
      )}

      {account.stale && (
        <p className="mt-2 flex items-start gap-1.5 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
          <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
          <span>This balance may be outdated: the last refresh failed ({String(account.error).replace(/\.\s*$/, '')}).</span>
        </p>
      )}
      {account.error && !hasBalance && !account.loading && (
        <p className="mt-2 text-xs text-red-600">{activeProviderName} balance unavailable: {account.error}</p>
      )}

      <p className="mt-2 text-[11px] text-slate-400">
        {account.fetchedAt ? `Last updated ${formatDateTime(account.fetchedAt)}` : 'Not updated yet'} · auto-refreshes every 5 min
      </p>
    </div>
  );
}
