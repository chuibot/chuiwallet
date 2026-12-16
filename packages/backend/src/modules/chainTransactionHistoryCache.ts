import type { ChainTransaction, ChainType } from '../adapters/IChainAdapter';
import type { Network } from '../types/electrum';
import browser from 'webextension-polyfill';

// A transaction hash: 0x and 64 hex characters. Anything else is not a hash and must not reach a link.
export const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

interface ChainHistoryScope {
  chain: ChainType;
  network: Network;
  address: string;
  assetKey?: string;
}

export class ChainTransactionHistoryCache {
  private static readonly STORAGE_KEY_PREFIX = 'chain_tx_history:';

  private caches = new Map<string, Map<string, ChainTransaction>>();

  async get(scope: ChainHistoryScope): Promise<ChainTransaction[]> {
    const cache = await this.load(scope);
    return this.sortTransactions(Array.from(cache.values()));
  }

  /** `isStale` removes cached entries first, such as events from a block the chain abandoned. */
  async merge(
    scope: ChainHistoryScope,
    latestTransactions: ChainTransaction[],
    isStale?: (transaction: ChainTransaction) => boolean,
  ): Promise<ChainTransaction[]> {
    const cache = await this.load(scope);
    if (isStale) {
      for (const [key, transaction] of cache) {
        if (isStale(transaction)) cache.delete(key);
      }
    }

    latestTransactions.forEach(transaction => {
      if (!transaction.hash) {
        return;
      }

      const hashKey = transaction.hash.toLowerCase();
      const historyKey = transaction.historyId ?? hashKey;
      // Token history cached by older versions is keyed by hash; its event entries replace it.
      if (historyKey !== hashKey) cache.delete(hashKey);
      cache.set(historyKey, transaction);
    });

    await this.save(scope, cache);
    return this.sortTransactions(Array.from(cache.values()));
  }

  async clear(): Promise<void> {
    this.caches.clear();

    const storedEntries = await browser.storage.local.get(null);
    const cacheKeys = Object.keys(storedEntries).filter(key =>
      key.startsWith(ChainTransactionHistoryCache.STORAGE_KEY_PREFIX),
    );

    if (cacheKeys.length > 0) {
      await browser.storage.local.remove(cacheKeys);
    }
  }

  private async load(scope: ChainHistoryScope): Promise<Map<string, ChainTransaction>> {
    const cacheKey = this.getStorageKey(scope);
    const existingCache = this.caches.get(cacheKey);
    if (existingCache) {
      return existingCache;
    }

    const storedHistory = await browser.storage.local.get(cacheKey);
    const transactions = new Map<string, ChainTransaction>();
    const serializedEntries = (storedHistory[cacheKey] as [string, ChainTransaction][]) ?? [];

    serializedEntries.forEach(([hash, transaction]) => {
      if (!hash || !transaction || !TX_HASH.test(transaction.hash)) {
        return;
      }

      transactions.set(hash, transaction);
    });

    this.caches.set(cacheKey, transactions);
    return transactions;
  }

  /** Best effort: the in-memory map is already updated, so a failed write only loses persistence. */
  private async save(scope: ChainHistoryScope, cache: Map<string, ChainTransaction>): Promise<void> {
    const cacheKey = this.getStorageKey(scope);
    try {
      await browser.storage.local.set({
        [cacheKey]: Array.from(cache.entries()),
      });
    } catch (error) {
      console.warn('Failed to persist chain transaction history', error);
    }
  }

  private getStorageKey(scope: ChainHistoryScope): string {
    const assetSegment = scope.assetKey ? `:${scope.assetKey.toLowerCase()}` : '';
    return `${ChainTransactionHistoryCache.STORAGE_KEY_PREFIX}${scope.chain}:${scope.network}:${scope.address.toLowerCase()}${assetSegment}`;
  }

  private sortTransactions(transactions: ChainTransaction[]): ChainTransaction[] {
    return [...transactions].sort((left, right) => right.timestamp - left.timestamp);
  }
}

export const chainTransactionHistoryCache = new ChainTransactionHistoryCache();
