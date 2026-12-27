import { resetChromeStorage } from '../helpers/chromeMock';
import { installFetchMock, jsonResponse, mockFetch, resetFetchMock, restoreFetch } from '../helpers/fetchMock';
import { TxHistoryService } from '../../src/modules/txHistoryService';
import { type AddressEntry, type HistoryEntry } from '../../src/types/cache';
import { Network } from '../../src/types/electrum';
import { ScriptType } from '../../src/types/wallet';
import { accountManager } from '../../src/accountManager';
import { scanManager } from '../../src/scanManager';
import { electrumService } from '../../src/modules/electrumService';
import type { ElectrumTransaction } from '../../src/types/electrum';
import { logger } from '../../src/utils/logger';

const MY_RECEIVE = 'bc1qmyaddr0';
const MY_CHANGE = 'bc1qchange0';
const REMOTE = 'bc1qremote';

// 64-char hex txid required by verifyMerkleProof input validation
const VALID_TXID = 'a'.repeat(64);
// Single-tx block: merkle_root = reverse(txid_internal) = reverse(reverse(VALID_TXID)) = VALID_TXID
const VALID_MERKLE_ROOT = Buffer.from(VALID_TXID, 'hex').reverse().toString('hex');
// Header where bytes 36-67 hold VALID_MERKLE_ROOT
const VALID_HEADER_HEX = '00'.repeat(36) + VALID_MERKLE_ROOT + '00'.repeat(12);

function fakeRecvTx(): ElectrumTransaction {
  return {
    txid: 'recvtx1',
    hex: '00',
    version: 2,
    locktime: 0,
    confirmations: 6,
    time: 1_700_000_000,
    vin: [{ txid: 'parent1', vout: 0, sequence: 0xffffffff }],
    vout: [
      {
        value: 0.5,
        n: 0,
        scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: MY_RECEIVE },
      },
    ],
  };
}

function fakeSendTx(): ElectrumTransaction {
  return {
    txid: 'sendtx1',
    hex: '00',
    version: 2,
    locktime: 0,
    confirmations: 1,
    time: 1_700_000_100,
    vin: [{ txid: 'parent2', vout: 0, sequence: 0xffffffff }],
    vout: [
      {
        value: 0.4,
        n: 0,
        scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: REMOTE },
      },
      {
        value: 0.099,
        n: 1,
        scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: MY_CHANGE },
      },
    ],
  };
}

function fakeParentForRecv(): ElectrumTransaction {
  return {
    txid: 'parent1',
    hex: '00',
    version: 2,
    locktime: 0,
    vin: [],
    vout: [
      {
        value: 0.5001,
        n: 0,
        scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: REMOTE },
      },
    ],
  };
}

function fakeParentForSend(): ElectrumTransaction {
  return {
    txid: 'parent2',
    hex: '00',
    version: 2,
    locktime: 0,
    vin: [],
    vout: [
      {
        value: 0.5,
        n: 0,
        scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: MY_RECEIVE },
      },
    ],
  };
}

describe('TxHistoryService.get', () => {
  beforeAll(() => installFetchMock());
  afterAll(() => restoreFetch());

  beforeEach(async () => {
    resetChromeStorage();
    resetFetchMock();
    mockFetch('blockonomics.co/api/price', () => jsonResponse({ price: 60_000 }));

    accountManager.accounts = [];
    accountManager.activeAccountIndex = -1;
    await accountManager.init();
    await accountManager.add({
      name: 'A1',
      index: 0,
      network: Network.Mainnet,
      xpub: 'xpub-test',
      scriptType: ScriptType.P2WPKH,
    });

    const recvAddr: AddressEntry = { address: MY_RECEIVE, firstSeen: 0, lastChecked: 0, everUsed: true };
    const chgAddr: AddressEntry = { address: MY_CHANGE, firstSeen: 0, lastChecked: 0, everUsed: true };
    scanManager.addressCacheReceive.clear();
    scanManager.addressCacheChange.clear();
    scanManager.addressCacheReceive.set(0, recvAddr);
    scanManager.addressCacheChange.set(0, chgAddr);

    const histReceive: Map<number, HistoryEntry> = (
      scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }
    ).historyCacheReceive;
    const histChange: Map<number, HistoryEntry> = (
      scanManager as unknown as { historyCacheChange: Map<number, HistoryEntry> }
    ).historyCacheChange;
    histReceive.clear();
    histChange.clear();
  });

  function setReceiveHistory(txids: string[]): void {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: txids.map((id, i) => [id, 800_000 + i] as [string, number]) });
  }

  function setChangeHistory(txids: string[]): void {
    const map = (scanManager as unknown as { historyCacheChange: Map<number, HistoryEntry> }).historyCacheChange;
    map.set(0, { lastChecked: 0, txs: txids.map((id, i) => [id, 800_000 + i] as [string, number]) });
  }

  function mockAllTxs(): void {
    const txMap: Record<string, ElectrumTransaction> = {
      recvtx1: fakeRecvTx(),
      parent1: fakeParentForRecv(),
      sendtx1: fakeSendTx(),
      parent2: fakeParentForSend(),
    };
    jest.spyOn(electrumService, 'getRawTransaction').mockImplementation(async (txid: string) => txMap[txid]);
    // getBlockHeader throws (no rpcClient in tests) → verified=false → confirmed txs stay PENDING.
    // Tests that need a CONFIRMED result use VALID_TXID fixtures with explicit mocks.
    jest.spyOn(electrumService, 'getBlockHeader').mockRejectedValue(new Error('Electrum not connected'));
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  }

  afterEach(() => jest.restoreAllMocks());

  it('classifies an incoming UTXO as RECEIVE with the correct amount and fee', async () => {
    setReceiveHistory(['recvtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    const txs = await svc.get();
    const recv = txs.find(t => t.transactionHash === 'recvtx1')!;
    expect(recv.type).toBe('RECEIVE');
    expect(recv.amountBtc).toBeCloseTo(0.5, 8);
    expect(recv.feeBtc).toBeCloseTo(0.0001, 8);
    expect(recv.amountUsd).toBeCloseTo(0.5 * 60_000, 5);
    // Merkle proof unavailable in unit tests (no rpcClient) — tx stays PENDING until proof verified
    expect(recv.status).toBe('PENDING');
  });

  it('classifies a self-spend with change as SEND with the external amount', async () => {
    setChangeHistory(['sendtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    const txs = await svc.get();
    const send = txs.find(t => t.transactionHash === 'sendtx1')!;
    expect(send.type).toBe('SEND');
    expect(send.amountBtc).toBeCloseTo(0.4, 8);
    expect(send.receiver).toBe(REMOTE);
    expect(send.sender).toBe(MY_RECEIVE);
  });

  it('returns transactions sorted by timestamp descending', async () => {
    setReceiveHistory(['recvtx1']);
    setChangeHistory(['sendtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    const txs = await svc.get();
    expect(txs.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < txs.length; i++) {
      expect(txs[i - 1].timestamp).toBeGreaterThanOrEqual(txs[i].timestamp);
    }
  });

  it('persists history to chrome.storage.local under the cache key', async () => {
    setReceiveHistory(['recvtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    await svc.get();
    const all = await chrome.storage.local.get(null);
    const txKey = Object.keys(all).find(k => k.startsWith('tx_'));
    expect(txKey).toBeDefined();
  });

  it('clearCache removes the persisted entry and clears in-memory caches', async () => {
    setReceiveHistory(['recvtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    await svc.get();
    await svc.clearCache();
    const all = await chrome.storage.local.get(null);
    const txKey = Object.keys(all).find(k => k.startsWith('tx_'));
    expect(txKey).toBeUndefined();
  });

  it('reset() clears in-memory caches without touching storage', async () => {
    setReceiveHistory(['recvtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    await svc.get();
    svc.reset();
    const all = await chrome.storage.local.get(null);
    const txKey = Object.keys(all).find(k => k.startsWith('tx_'));
    expect(txKey).toBeDefined();
  });

  it('addOptimisticPending() inserts a SEND/PENDING entry surfaced by get()', async () => {
    const svc = new TxHistoryService();
    await svc.addOptimisticPending({
      txid: 'pendingtx1',
      toAddress: 'bc1qrecipient',
      fromAddress: MY_RECEIVE,
      amountSats: 100_000,
      feeSats: 1_000,
    });
    const txs = await svc.get();
    const pending = txs.find(t => t.transactionHash === 'pendingtx1')!;
    expect(pending.type).toBe('SEND');
    expect(pending.status).toBe('PENDING');
    expect(pending.amountBtc).toBeCloseTo(0.001, 8);
    expect(pending.feeBtc).toBeCloseTo(0.00001, 8);
    expect(pending.receiver).toBe('bc1qrecipient');
    expect(pending.sender).toBe(MY_RECEIVE);
    expect(pending.amountUsd).toBeCloseTo(0.001 * 60_000, 5);
  });

  it('addOptimisticPending() is a no-op when an entry for the txid already exists', async () => {
    setReceiveHistory(['recvtx1']);
    mockAllTxs();
    const svc = new TxHistoryService();
    await svc.get(); // populates cache with the canonical recvtx1 entry
    await svc.addOptimisticPending({
      txid: 'recvtx1',
      toAddress: 'bc1qsomeoneelse',
      fromAddress: MY_RECEIVE,
      amountSats: 999,
      feeSats: 1,
    });
    const txs = await svc.get();
    const recv = txs.find(t => t.transactionHash === 'recvtx1')!;
    expect(recv.type).toBe('RECEIVE');
    expect(recv.receiver).not.toBe('bc1qsomeoneelse');
  });

  function fakeConfirmedTxWithValidId(): ElectrumTransaction {
    return {
      txid: VALID_TXID,
      hex: '00',
      version: 2,
      locktime: 0,
      confirmations: 6,
      time: 1_700_000_000,
      vin: [],
      vout: [
        {
          value: 0.5,
          n: 0,
          scriptPubKey: { asm: '', hex: '', type: 'witness_v0_keyhash', address: MY_RECEIVE },
        },
      ],
    };
  }

  it('runs merkle verification for confirmed tx and succeeds silently on valid proof', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue(fakeConfirmedTxWithValidId() as unknown as string);
    jest.spyOn(electrumService, 'getBlockHeader').mockResolvedValue(VALID_HEADER_HEX);
    jest.spyOn(electrumService, 'getMerkleProof').mockResolvedValue({ block_height: 800_000, pos: 0, merkle: [] });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const svc = new TxHistoryService();
    const txs = await svc.get();
    expect(txs.find(t => t.transactionHash === VALID_TXID)?.status).toBe('CONFIRMED');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('holds tx as PENDING when merkle proof does not match (hard block, not soft fail)', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue(fakeConfirmedTxWithValidId() as unknown as string);
    // Header with all-zero merkle root — won't match VALID_TXID single-tx proof
    jest.spyOn(electrumService, 'getBlockHeader').mockResolvedValue('00'.repeat(80));
    jest.spyOn(electrumService, 'getMerkleProof').mockResolvedValue({ block_height: 800_000, pos: 0, merkle: [] });
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const svc = new TxHistoryService();
    const txs = await svc.get();
    expect(txs.find(t => t.transactionHash === VALID_TXID)?.status).toBe('PENDING');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('holds tx as PENDING when getMerkleProof throws (server refuses proof)', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue(fakeConfirmedTxWithValidId() as unknown as string);
    jest.spyOn(electrumService, 'getBlockHeader').mockResolvedValue(VALID_HEADER_HEX);
    jest.spyOn(electrumService, 'getMerkleProof').mockRejectedValue(new Error('Electrum not connected'));
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const svc = new TxHistoryService();
    const txs = await svc.get();
    expect(txs.find(t => t.transactionHash === VALID_TXID)?.status).toBe('PENDING');
    expect(warnSpy).toHaveBeenCalled();
  });

  it('shows no confirmations for a payment that is not proven', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue({ ...fakeConfirmedTxWithValidId(), confirmations: 1000 } as unknown as string);
    jest.spyOn(electrumService, 'getBlockHeader').mockRejectedValue(new Error('not enough proof-of-work'));
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const svc = new TxHistoryService();
    const entry = (await svc.get()).find(t => t.transactionHash === VALID_TXID)!;
    expect(entry.status).toBe('PENDING');
    expect(entry.confirmations).toBe(0);
  });

  it('shows the confirmations of a proven payment', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue(fakeConfirmedTxWithValidId() as unknown as string);
    jest.spyOn(electrumService, 'getBlockHeader').mockResolvedValue(VALID_HEADER_HEX);
    jest.spyOn(electrumService, 'getMerkleProof').mockResolvedValue({ block_height: 800_000, pos: 0, merkle: [] });
    const svc = new TxHistoryService();
    const entry = (await svc.get()).find(t => t.transactionHash === VALID_TXID)!;
    expect(entry.status).toBe('CONFIRMED');
    expect(entry.confirmations).toBe(6);
  });

  it('holds a tx as PENDING when the server claims confirmations but names no block', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 0]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue({ ...fakeConfirmedTxWithValidId(), confirmations: 1000 } as unknown as string);
    const svc = new TxHistoryService();
    const entry = (await svc.get()).find(t => t.transactionHash === VALID_TXID)!;
    expect(entry.status).toBe('PENDING');
    expect(entry.confirmations).toBe(0);
  });

  it('skips merkle verification for unconfirmed txs (height = 0)', async () => {
    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 0]] }); // height=0 = unconfirmed
    const pendingTx: ElectrumTransaction = { ...fakeConfirmedTxWithValidId(), confirmations: 0 };
    jest.spyOn(electrumService, 'getRawTransaction').mockResolvedValue(pendingTx as unknown as string);
    const getHeaderSpy = jest.spyOn(electrumService, 'getBlockHeader');
    const svc = new TxHistoryService();
    await svc.get();
    expect(getHeaderSpy).not.toHaveBeenCalled();
  });

  it('addOptimisticPending() is replaced by the canonical entry once the tx is proven confirmed', async () => {
    const svc = new TxHistoryService();
    await svc.addOptimisticPending({
      txid: VALID_TXID,
      toAddress: MY_RECEIVE,
      fromAddress: '',
      amountSats: 50_000,
      feeSats: 500,
    });
    expect((await svc.get()).find(t => t.transactionHash === VALID_TXID)!.type).toBe('SEND');

    const map = (scanManager as unknown as { historyCacheReceive: Map<number, HistoryEntry> }).historyCacheReceive;
    map.set(0, { lastChecked: 0, txs: [[VALID_TXID, 800_000]] });
    jest
      .spyOn(electrumService, 'getRawTransaction')
      .mockResolvedValue(fakeConfirmedTxWithValidId() as unknown as string);
    jest.spyOn(electrumService, 'getBlockHeader').mockResolvedValue(VALID_HEADER_HEX);
    jest.spyOn(electrumService, 'getMerkleProof').mockResolvedValue({ block_height: 800_000, pos: 0, merkle: [] });

    const tx = (await svc.get()).find(t => t.transactionHash === VALID_TXID)!;
    expect(tx.status).toBe('CONFIRMED');
    expect(tx.type).toBe('RECEIVE');
  });
});
