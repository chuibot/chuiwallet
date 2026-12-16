import { resetChromeStorage } from '../helpers/chromeMock';
import { ChainTransactionHistoryCache } from '../../src/modules/chainTransactionHistoryCache';
import { ChainType, type ChainTransaction } from '../../src/adapters/IChainAdapter';
import { Network } from '../../src/types/electrum';

const tx = (hash: string, timestamp: number, status: ChainTransaction['status'] = 'confirmed'): ChainTransaction => ({
  hash,
  from: '0xSender',
  to: '0xReceiver',
  amount: 1,
  fee: 0.001,
  timestamp,
  confirmations: 6,
  status,
  chain: ChainType.Ethereum,
});

describe('ChainTransactionHistoryCache', () => {
  beforeEach(() => resetChromeStorage());

  it('returns empty array when no history is cached', async () => {
    const cache = new ChainTransactionHistoryCache();
    expect(await cache.get({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' })).toEqual([]);
  });

  it('merge() inserts and persists transactions, sorted newest-first', async () => {
    const cache = new ChainTransactionHistoryCache();
    const merged = await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [
      tx('0x1', 100),
      tx('0x2', 300),
      tx('0x3', 200),
    ]);
    expect(merged.map(t => t.hash)).toEqual(['0x2', '0x3', '0x1']);
  });

  it('merge() updates an existing entry by hash (latest wins)', async () => {
    const cache = new ChainTransactionHistoryCache();
    await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [
      tx('0x1', 100, 'pending'),
    ]);
    const merged = await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [
      tx('0x1', 100, 'confirmed'),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].status).toBe('confirmed');
  });

  it('skips entries with missing hash', async () => {
    const cache = new ChainTransactionHistoryCache();
    const merged = await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [
      { ...tx('0x1', 100) },
      { ...tx('', 200) },
    ]);
    expect(merged.map(t => t.hash)).toEqual(['0x1']);
  });

  it('separates entries by assetKey for token vs native history', async () => {
    const cache = new ChainTransactionHistoryCache();
    await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [tx('0xnative', 1)]);
    await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA', assetKey: 'usdt' }, [
      tx('0xtoken', 2),
    ]);
    expect(
      (await cache.get({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' })).map(t => t.hash),
    ).toEqual(['0xnative']);
    expect(
      (await cache.get({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA', assetKey: 'usdt' })).map(
        t => t.hash,
      ),
    ).toEqual(['0xtoken']);
  });

  it('merge() keys entries by historyId, so events sharing a hash are all kept', async () => {
    const cache = new ChainTransactionHistoryCache();
    const scope = { chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA', assetKey: 'usdt' };
    const events = [
      { ...tx('0x1', 100), historyId: '0x1:a' },
      { ...tx('0x1', 100), historyId: '0x1:b' },
    ];

    await cache.merge(scope, events);
    const merged = await cache.merge(scope, events);

    expect(merged.map(t => t.historyId).sort()).toStrictEqual(['0x1:a', '0x1:b']);
  });

  it('merge() replaces a legacy hash-keyed token entry with its event entries, across reloads', async () => {
    const scope = { chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA', assetKey: 'usdt' };
    const hash = '0x' + '1'.repeat(64);
    await new ChainTransactionHistoryCache().merge(scope, [tx(hash, 100)]);

    await new ChainTransactionHistoryCache().merge(scope, [
      { ...tx(hash, 100), historyId: `${hash}:a` },
      { ...tx(hash, 100), historyId: `${hash}:b` },
    ]);

    const reloaded = await new ChainTransactionHistoryCache().get(scope);
    expect(reloaded.map(t => t.historyId).sort()).toStrictEqual([`${hash}:a`, `${hash}:b`]);
  });

  it('merge() matches an entry without historyId to one whose historyId is its hash', async () => {
    const cache = new ChainTransactionHistoryCache();
    const scope = { chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' };
    await cache.merge(scope, [tx('0xABC', 100, 'pending')]);

    const merged = await cache.merge(scope, [{ ...tx('0xABC', 100, 'confirmed'), historyId: '0xabc' }]);

    expect(merged).toHaveLength(1);
    expect(merged[0].status).toBe('confirmed');
  });

  it('drops saved entries whose hash is not a transaction hash when loading from storage', async () => {
    const scope = { chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' };
    const realHash = '0x' + 'ab'.repeat(32);
    const trapHash = '../../../../settings/advanced/reveal-seed?';
    // Written by an older version, before indexer hashes were checked.
    await new ChainTransactionHistoryCache().merge(scope, [tx(realHash, 100), tx(trapHash, 200)]);

    const reloaded = await new ChainTransactionHistoryCache().get(scope);
    expect(reloaded.map(t => t.hash)).toEqual([realHash]);
  });

  it('clear() removes only chain_tx_history:* keys', async () => {
    const cache = new ChainTransactionHistoryCache();
    await chrome.storage.local.set({ unrelated: 'keep' });
    await cache.merge({ chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' }, [tx('0x1', 1)]);
    await cache.clear();
    const all = await chrome.storage.local.get(null);
    expect(all.unrelated).toBe('keep');
    expect(Object.keys(all).some(k => k.startsWith('chain_tx_history:'))).toBe(false);
  });

  it('merge() still returns the merged history when the storage write fails', async () => {
    const cache = new ChainTransactionHistoryCache();
    const scope = { chain: ChainType.Ethereum, network: Network.Mainnet, address: '0xA' };
    const setSpy = jest
      .spyOn(chrome.storage.local, 'set')
      .mockImplementation(() => Promise.reject(new Error('QUOTA_BYTES quota exceeded')));

    try {
      const merged = await cache.merge(scope, [tx('0x1', 100)]);
      expect(merged.map(t => t.hash)).toEqual(['0x1']);
      expect((await cache.get(scope)).map(t => t.hash)).toEqual(['0x1']);
    } finally {
      setSpy.mockRestore();
    }
  });
});
