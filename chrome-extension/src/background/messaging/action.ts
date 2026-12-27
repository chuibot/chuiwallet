import type { Runtime } from 'webextension-polyfill';
import { Network } from '@extension/backend/src/types/electrum';
import type { EthereumAdapter } from '@extension/backend/src/adapters/EthereumAdapter';
import type { AppAction } from '@src/background/messaging/index';
import { getSessionPassword, setSessionPassword } from '@extension/backend/src/utils/sessionStorageHelper';
import { getApprovalRequest, rejectApproval, resolveApproval } from '@src/background/messaging/rpc';
import {
  getLockoutRemainingMs,
  recordPasswordFailure,
  recordPasswordSuccess,
} from '@src/background/messaging/passwordRateLimit';
import { preferenceManager } from '@extension/backend/src/preferenceManager';
import { walletManager } from '@extension/backend/src/walletManager';
import { accountManager } from '@extension/backend/src/accountManager';
import { historyService } from '@extension/backend/src/modules/txHistoryService';
import { chainBalanceCache } from '@extension/backend/src/modules/chainBalanceCache';
import { chainTransactionHistoryCache } from '@extension/backend/src/modules/chainTransactionHistoryCache';
import { syncLog } from '@extension/backend/src/modules/syncLog';
import { chainRegistry } from '@extension/backend/src/adapters/ChainRegistry';
import {
  ChainType,
  type ChainSendOptions,
  type ChainTransactionHistoryOptions,
  type IChainAdapter,
} from '@extension/backend/src/adapters/IChainAdapter';
import { logger } from '@extension/backend/src/utils/logger';
import { emitFiatCurrency, emitPreferences, emitSession } from '@src/background/messaging/port';
import { isActiveSyncRunning, resetScanRuntime, runAllScans, runHotScan, runResync } from '@src/background/scanRuntime';

type Handler = (params: unknown, sender: Runtime.MessageSender) => Promise<unknown> | unknown;
type ParamsRecord = Record<string, unknown>;

class ActionError extends Error {
  readonly code: string;
  readonly data?: Record<string, unknown>;

  constructor(code: string, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
    this.name = 'ActionError';
  }
}

function expectObjectParams(action: string, params: unknown): ParamsRecord {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}`);
  }
  return params as ParamsRecord;
}

function expectStringParam(
  action: string,
  params: ParamsRecord,
  key: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = params[key];
  if (typeof value !== 'string') {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" is required`);
  }
  return value;
}

function expectNumberParam(
  action: string,
  params: ParamsRecord,
  key: string,
  options: { integer?: boolean; min?: number } = {},
): number {
  const value = params[key];
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" must be a number`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" must be >= ${options.min}`);
  }
  return value;
}

function expectBooleanParam(action: string, params: ParamsRecord, key: string): boolean {
  const value = params[key];
  if (typeof value !== 'boolean') {
    throw new ActionError('BAD_REQUEST', `Invalid params for ${action}: "${key}" must be a boolean`);
  }
  return value;
}

function expectEnumParam<T extends string>(
  action: string,
  params: ParamsRecord,
  key: string,
  allowed: readonly T[],
): T {
  const value = params[key];
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ActionError(
      'BAD_REQUEST',
      `Invalid params for ${action}: "${key}" must be one of ${allowed.map(item => `"${item}"`).join(', ')}`,
    );
  }
  return value as T;
}

async function requireUnlockedWallet(action: string): Promise<string> {
  const sessionPassword = await getSessionPassword();
  if (!sessionPassword) {
    throw new ActionError('WALLET_LOCKED', `${action} is unavailable while wallet is locked`);
  }
  return sessionPassword;
}

function isPasswordCorrect(password: string): Promise<boolean> {
  return runOnePasswordCheck(async () => {
    const remainingMs = await getLockoutRemainingMs();
    if (remainingMs > 0) {
      const seconds = Math.ceil(remainingMs / 1000);
      throw new ActionError('RATE_LIMITED', `Too many failed attempts. Try again in ${seconds}s`, { remainingMs });
    }
    const isCorrect = await walletManager.verifyPassword(password);
    if (isCorrect) {
      await recordPasswordSuccess();
    } else {
      await recordPasswordFailure();
    }
    return isCorrect;
  });
}

async function requirePassword(action: string, payload: ParamsRecord): Promise<string> {
  const password = expectStringParam(action, payload, 'password');
  if (!(await isPasswordCorrect(password))) {
    throw new ActionError('INVALID_PASSWORD', 'Invalid password');
  }
  return password;
}

function getEthereumAdapter(): EthereumAdapter | undefined {
  return chainRegistry.get(ChainType.Ethereum) as EthereumAdapter | undefined;
}

function clearEthereumKeys(): void {
  const ethAdapter = getEthereumAdapter();
  if (ethAdapter) ethAdapter.clearKeys();
}

function supportsCachedTransactionHistory(adapter: IChainAdapter): adapter is IChainAdapter & {
  getCachedTransactionHistory: (options?: ChainTransactionHistoryOptions) => Promise<unknown>;
} {
  return (
    'getCachedTransactionHistory' in adapter &&
    typeof (
      adapter as IChainAdapter & {
        getCachedTransactionHistory?: unknown;
      }
    ).getCachedTransactionHistory === 'function'
  );
}

// The session queue releases before the ETH rehydrate and broadcast, so switches also wait for each other here
// and each one publishes the account it installed.
let switchQueue: Promise<unknown> = Promise.resolve();

function runSettledSwitch<T>(fn: () => Promise<T>): Promise<T> {
  const next = switchQueue.then(fn, fn);
  switchQueue = next.catch(() => undefined);
  return next;
}

let passwordQueue: Promise<unknown> = Promise.resolve();

function runOnePasswordCheck<T>(fn: () => Promise<T>): Promise<T> {
  const next = passwordQueue.then(fn, fn);
  passwordQueue = next.catch(() => undefined);
  return next;
}

function triggerAccountScans(): void {
  void runAllScans().catch(error => logger.error('Failed to trigger account scans', error));
}

function activeEvmNetwork(): Network {
  const preferences = preferenceManager.get();
  return preferences.activeEvmNetwork ?? preferences.activeNetwork;
}

/**
 * Point the EthereumAdapter at the active account on the current EVM network.
 * Called on wallet restore, create, account switch/create, and network switch.
 */
async function hydrateEthAdapter(mnemonic: string): Promise<void> {
  const ethAdapter = getEthereumAdapter();
  if (!ethAdapter) return;
  const addressIndex = walletManager.getEvmAddressIndex();
  if (addressIndex !== null) {
    ethAdapter.initWithMnemonic(mnemonic, addressIndex);
  }
  await ethAdapter.init(activeEvmNetwork());
}

/** Re-derive the EVM address for whichever account is active now. No-op while locked. */
async function rehydrateEthAdapterForActiveAccount(): Promise<void> {
  const generation = walletManager.getSessionGeneration();
  const sessionPassword = await getSessionPassword();
  if (!sessionPassword) return;
  const mnemonic = await walletManager.getMnemonic(sessionPassword);
  // A lock that landed while the vault was being read has already cleared the adapter's keys.
  if (!mnemonic || generation !== walletManager.getSessionGeneration()) return;
  await hydrateEthAdapter(mnemonic);
}

export async function lockExpiredSession(): Promise<void> {
  if (!(await walletManager.lockIfSessionExpired())) return;
  clearEthereumKeys();
  emitSession('locked');
}

const handlers: Record<string, Handler> = {
  'wallet.exist': () => {
    return walletManager.isRestorable();
  },
  'wallet.restore': async () => {
    if (!(await walletManager.restoreIfPossible())) return false;
    const generation = walletManager.getSessionGeneration();
    await rehydrateEthAdapterForActiveAccount();
    // A lock queued behind the restore has cleared the wallet again by now.
    if (generation !== walletManager.getSessionGeneration()) return false;
    triggerAccountScans();
    return true;
  },
  'wallet.create': async params => {
    const payload = expectObjectParams('wallet.create', params);
    const password = expectStringParam('wallet.create', payload, 'password');
    let mnemonic: string | undefined;

    if ('mnemonic' in payload && payload.mnemonic !== undefined) {
      if (typeof payload.mnemonic !== 'string' || payload.mnemonic.trim().length === 0) {
        throw new ActionError('BAD_REQUEST', 'Invalid params for wallet.create: "mnemonic" must be a string');
      }
      mnemonic = payload.mnemonic;
    }

    await walletManager.createWallet(mnemonic, password);
    await setSessionPassword(password);
    const mnemonicToHydrate = mnemonic ?? (await walletManager.getMnemonic(password));
    if (mnemonicToHydrate) {
      await hydrateEthAdapter(mnemonicToHydrate);
    }
    resetScanRuntime();
    triggerAccountScans();
    return { preferences: preferenceManager.get(), accounts: accountManager.accounts };
  },
  'wallet.getMnemonic': async params => {
    await requireUnlockedWallet('wallet.getMnemonic');
    const payload = expectObjectParams('wallet.getMnemonic', params);
    const password = await requirePassword('wallet.getMnemonic', payload);
    return walletManager.getMnemonic(password);
  },
  'wallet.verifyMnemonic': async params => {
    const sessionPassword = await requireUnlockedWallet('wallet.verifyMnemonic');
    const payload = expectObjectParams('wallet.verifyMnemonic', params);
    const candidate = expectStringParam('wallet.verifyMnemonic', payload, 'mnemonic');
    const mnemonic = await walletManager.getMnemonic(sessionPassword);
    return mnemonic !== null && candidate.trim() === mnemonic.trim();
  },
  'wallet.getXpub': async () => {
    return walletManager.getXpub();
  },
  'wallet.verifyPassword': async params => {
    const payload = expectObjectParams('wallet.verifyPassword', params);
    const password = expectStringParam('wallet.verifyPassword', payload, 'password');
    return isPasswordCorrect(password);
  },
  'wallet.getBalance': async () => {
    return await walletManager.getBalance();
  },
  'wallet.getReceivingAddress': async () => {
    const address = walletManager.getAddress();
    void runHotScan().catch(error => logger.error('Receive address hot scan failed', error));
    return address;
  },
  'wallet.switchNetwork': async params => {
    const payload = expectObjectParams('wallet.switchNetwork', params);
    const network = expectEnumParam('wallet.switchNetwork', payload, 'network', Object.values(Network));
    return runSettledSwitch(async () => {
      const success = await walletManager.switchNetwork(network);
      if (!success) {
        throw new ActionError('WALLET_LOCKED', 'wallet.switchNetwork is unavailable while wallet is locked');
      }

      await rehydrateEthAdapterForActiveAccount();

      emitPreferences(preferenceManager.get());
      triggerAccountScans();
      return success;
    });
  },
  'wallet.switchEvmNetwork': async params => {
    const payload = expectObjectParams('wallet.switchEvmNetwork', params);
    const network = expectEnumParam('wallet.switchEvmNetwork', payload, 'network', Object.values(Network));
    return runSettledSwitch(async () => {
      await walletManager.switchEvmNetwork(network);

      const ethAdapter = getEthereumAdapter();
      if (ethAdapter) {
        await ethAdapter.init(network);
        await rehydrateEthAdapterForActiveAccount();
      }

      emitPreferences(preferenceManager.get());
      return true;
    });
  },
  'preferences.setFiatCurrency': async params => {
    const payload = expectObjectParams('preferences.setFiatCurrency', params);
    const currency = expectStringParam('preferences.setFiatCurrency', payload, 'currency');
    const { fiatCurrency } = await preferenceManager.update({ fiatCurrency: currency });
    emitFiatCurrency(fiatCurrency);
    return { fiatCurrency };
  },
  'wallet.setBackupStatus': async (params: unknown) => {
    const payload = expectObjectParams('wallet.setBackupStatus', params);
    const isBackedUp = expectBooleanParam('wallet.setBackupStatus', payload, 'isBackedUp');
    // This will merge the new value and save to chrome.storage automatically
    return await preferenceManager.update({ isWalletBackedUp: isBackedUp });
  },
  'preferences.get': async () => {
    return preferenceManager.get();
  },
  'accounts.get': async () => {
    return accountManager.accounts;
  },
  'accounts.switch': async params => {
    await requireUnlockedWallet('accounts.switch');
    const payload = expectObjectParams('accounts.switch', params);
    const accountIndex = expectNumberParam('accounts.switch', payload, 'accountIndex', { integer: true, min: 0 });
    return runSettledSwitch(async () => {
      await walletManager.switchAccount(accountIndex);

      await rehydrateEthAdapterForActiveAccount();

      const preferences = preferenceManager.get();
      emitPreferences(preferences);
      triggerAccountScans();
      return preferences;
    });
  },
  'accounts.create': async () => {
    await requireUnlockedWallet('accounts.create');
    return runSettledSwitch(async () => {
      await walletManager.createAccount();

      await rehydrateEthAdapterForActiveAccount();

      const preferences = preferenceManager.get();
      emitPreferences(preferences);
      triggerAccountScans();
      return { preferences, accounts: accountManager.accounts };
    });
  },
  'transactions.get': async () => {
    return await historyService.get();
  },
  'scan.status': () => {
    return { syncing: isActiveSyncRunning() };
  },
  'scan.resync': () => {
    return runResync();
  },
  'scan.log': async () => {
    const account = accountManager.getActiveAccount();
    return syncLog.get({ network: account.network, accountIndex: account.index });
  },
  'fee.estimates': async param => {
    if (typeof param !== 'string' || param.trim().length === 0) {
      throw new ActionError('BAD_REQUEST', 'Invalid params for fee.estimates: destination address is required');
    }
    return await walletManager.getFeeEstimates(param);
  },
  'payment.send': async param => {
    await requireUnlockedWallet('payment.send');
    const payload = expectObjectParams('payment.send', param);
    await requirePassword('payment.send', payload);
    const toAddress = expectStringParam('payment.send', payload, 'toAddress');
    const amountInSats = expectNumberParam('payment.send', payload, 'amountInSats', { min: 1 });
    const feerate = expectNumberParam('payment.send', payload, 'feerate', { min: 1 });
    return await walletManager.sendPayment(toAddress, amountInSats, feerate);
  },
  'wallet.lock': async () => {
    await walletManager.lock();
    // Clear ETH key material from memory
    clearEthereumKeys();
    emitSession('locked');
  },
  'wallet.logout': async () => {
    try {
      await walletManager.logout();
      await chainBalanceCache.clear();
      await chainTransactionHistoryCache.clear();
      await syncLog.clear();
      resetScanRuntime();
      emitSession('loggedOut');
    } finally {
      // Clear ETH key material from memory
      clearEthereumKeys();
    }
  },
  'provider.getApproval': async params => {
    const payload = expectObjectParams('provider.getApproval', params);
    const id = expectStringParam('provider.getApproval', payload, 'id');
    return getApprovalRequest(id);
  },
  'provider.resolveApproval': async params => {
    const payload = expectObjectParams('provider.resolveApproval', params);
    const id = expectStringParam('provider.resolveApproval', payload, 'id');
    const approved = expectBooleanParam('provider.resolveApproval', payload, 'approved');
    const accountIndex = expectNumberParam('provider.resolveApproval', payload, 'accountIndex', {
      integer: true,
      min: 0,
    });
    resolveApproval(id, approved, accountIndex);
    return true;
  },
  'provider.rejectApproval': async params => {
    const payload = expectObjectParams('provider.rejectApproval', params);
    const id = expectStringParam('provider.rejectApproval', payload, 'id');
    const reason = expectStringParam('provider.rejectApproval', payload, 'reason');
    rejectApproval(id, reason);
    return true;
  },
  ping: () => 'pong',
  echo: params => {
    const p = params as { msg?: unknown } | undefined;
    return { echoed: typeof p?.msg === 'string' ? p.msg : '' };
  },

  // Multi-Chain Handlers for Delegation to the chain adapter registry for a unified chain API.

  'chain.getBalance': async params => {
    const payload = expectObjectParams('chain.getBalance', params);
    const chain = expectEnumParam('chain.getBalance', payload, 'chain', Object.values(ChainType));
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    return adapter.getBalance();
  },

  'chain.getAllBalances': async () => {
    return chainRegistry.getAllBalances();
  },

  'chain.getCachedAllBalances': async () => {
    return chainRegistry.getAllCachedBalances();
  },

  'chain.getReceivingAddress': async params => {
    const payload = expectObjectParams('chain.getReceivingAddress', params);
    const chain = expectEnumParam('chain.getReceivingAddress', payload, 'chain', Object.values(ChainType));
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    return adapter.getReceivingAddress();
  },

  'chain.getTransactionHistory': async params => {
    const payload = expectObjectParams('chain.getTransactionHistory', params);
    const chain = expectEnumParam('chain.getTransactionHistory', payload, 'chain', Object.values(ChainType));
    const rawOptions = payload.options;
    const options =
      rawOptions === undefined
        ? undefined
        : (expectObjectParams('chain.getTransactionHistory.options', rawOptions) as ChainTransactionHistoryOptions);
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    return adapter.getTransactionHistory(options);
  },

  'chain.getCachedTransactionHistory': async params => {
    const payload = expectObjectParams('chain.getCachedTransactionHistory', params);
    const chain = expectEnumParam('chain.getCachedTransactionHistory', payload, 'chain', Object.values(ChainType));
    const rawOptions = payload.options;
    const options =
      rawOptions === undefined
        ? undefined
        : (expectObjectParams(
            'chain.getCachedTransactionHistory.options',
            rawOptions,
          ) as ChainTransactionHistoryOptions);
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    if (supportsCachedTransactionHistory(adapter)) {
      return adapter.getCachedTransactionHistory(options);
    }
    return adapter.getTransactionHistory(options);
  },

  'chain.estimateFee': async params => {
    const payload = expectObjectParams('chain.estimateFee', params);
    const chain = expectEnumParam('chain.estimateFee', payload, 'chain', Object.values(ChainType));
    const to = expectStringParam('chain.estimateFee', payload, 'to');
    const rawAmount = payload.amount;
    const amount = rawAmount === undefined ? undefined : expectStringParam('chain.estimateFee', payload, 'amount');
    const rawOptions = payload.options;
    const options =
      rawOptions === undefined
        ? undefined
        : (expectObjectParams('chain.estimateFee.options', rawOptions) as ChainSendOptions);
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    return adapter.estimateFee(to, amount, options);
  },

  'chain.estimateMaxSend': async params => {
    const payload = expectObjectParams('chain.estimateMaxSend', params);
    const chain = expectEnumParam('chain.estimateMaxSend', payload, 'chain', Object.values(ChainType));
    const to = expectStringParam('chain.estimateMaxSend', payload, 'to');
    const rawOptions = payload.options;
    const options =
      rawOptions === undefined
        ? undefined
        : (expectObjectParams('chain.estimateMaxSend.options', rawOptions) as ChainSendOptions);
    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    if (!adapter.estimateMaxSend) throw new Error(`chain.estimateMaxSend not supported for ${chain}`);
    return adapter.estimateMaxSend(to, options);
  },

  'chain.sendPayment': async params => {
    await requireUnlockedWallet('chain.sendPayment');
    const payload = expectObjectParams('chain.sendPayment', params);
    await requirePassword('chain.sendPayment', payload);
    const chain = expectEnumParam('chain.sendPayment', payload, 'chain', Object.values(ChainType));
    const to = expectStringParam('chain.sendPayment', payload, 'to');
    const amount = expectStringParam('chain.sendPayment', payload, 'amount');
    const accountIndex = expectNumberParam('chain.sendPayment', payload, 'accountIndex', { integer: true, min: 0 });
    const rawOptions = payload.options;
    const options =
      rawOptions === undefined
        ? undefined
        : (expectObjectParams('chain.sendPayment.options', rawOptions) as ChainSendOptions);

    const adapter = chainRegistry.get(chain);
    if (!adapter) throw new Error(`Unsupported chain: ${chain}`);
    if (accountIndex !== accountManager.activeAccountIndex) {
      throw new Error('This send does not match the active account');
    }
    return adapter.sendPayment(to, amount, options);
  },
};

export type RouterResponse =
  { status: 'ok'; data: unknown } | { status: 'error'; error: { code: string; message: string; data?: unknown } };

export async function handle(message: AppAction, sender: Runtime.MessageSender): Promise<RouterResponse> {
  try {
    if (!message.action) {
      return { status: 'error', error: { code: 'BAD_REQUEST', message: 'Action is required' } };
    }
    const fn = handlers[message.action];
    if (!fn)
      return { status: 'error', error: { code: 'METHOD_NOT_FOUND', message: `Method not found: ${message.action}` } };
    const data = await fn(message.params, sender);
    return { status: 'ok', data };
  } catch (e) {
    if (e instanceof ActionError) {
      return { status: 'error', error: { code: e.code, message: e.message, data: e.data } };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { status: 'error', error: { code: 'INTERNAL', message: msg } };
  }
}
