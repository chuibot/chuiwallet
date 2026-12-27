import browser from 'webextension-polyfill';
import type { AddressEntry } from '../types/cache';
import { CacheType, ChangeType } from '../types/cache';
import { accountManager } from '../accountManager';
import { wallet } from '../modules/wallet';
import type { Account } from '../types/wallet';

export function getAccountCacheKey(
  account: Pick<Account, 'network' | 'index'>,
  type: string = CacheType.Address,
  chain: string = ChangeType.External,
): string {
  return `${type}_${account.network}_${chain}_${account.index}`;
}

export function getCacheKey(type: string = CacheType.Address, chain: string = ChangeType.External): string {
  return getAccountCacheKey(accountManager.getActiveAccount(), type, chain);
}

export async function removeAccountCaches(types: CacheType[]): Promise<void> {
  const stored = await browser.storage.local.get(null);
  const keys = Object.keys(stored).filter(key => types.some(type => key.startsWith(`${type}_`)));
  if (keys.length > 0) await browser.storage.local.remove(keys);
}

async function isCachedByAnotherWallet(account: Account, changeType: ChangeType): Promise<boolean> {
  const key = getAccountCacheKey(account, CacheType.Address, changeType);
  const stored = await browser.storage.local.get(key);
  const [firstCached] = (stored[key] as [number, AddressEntry][] | undefined) ?? [];
  if (!firstCached) return false;

  const [index, entry] = firstCached;
  const chain = selectByChain(0, 1, changeType);
  return entry.address !== wallet.deriveAddress(account, chain, index);
}

export async function removeCachesOfAnotherWallet(): Promise<void> {
  const account = accountManager.getActiveAccount();
  const isFromAnotherWallet =
    (await isCachedByAnotherWallet(account, ChangeType.External)) ||
    (await isCachedByAnotherWallet(account, ChangeType.Internal));
  if (isFromAnotherWallet) await removeAccountCaches(Object.values(CacheType));
}

export function selectByChain<T>(external: T, internal: T, changeType: ChangeType): T {
  return changeType === ChangeType.External ? external : internal;
}

export function coinKey(index: number, coin: { txid: string; vout: number; value: number }): string {
  return `${index}:${coin.txid}:${coin.vout}:${coin.value}`;
}
