import type { ElectrumTransaction } from '../types/electrum';
import type { AddressEntry, TxEntry, TxStatus, TxType } from '../types/cache';
import { CacheType, ChangeType } from '../types/cache';
import browser from 'webextension-polyfill';
import { getCacheKey, removeAccountCaches, removeCachesOfAnotherWallet } from '../utils/cache';
import { getBitcoinPrice } from './blockonomics';
import { scanManager } from '../scanManager';
import { electrumService } from './electrumService';
import { assertElectrumTransaction } from '../utils/electrumValidation';
import { parseMerkleRoot, verifyMerkleProof } from '../utils/merkle';
import { logger } from '../utils/logger';

type ScriptPubKey = Readonly<{
  address?: string;
  addresses?: readonly string[] | string[];
  type?: string;
  asm?: string;
  hex?: string;
}>;

const toSats = (btc: number | string | undefined): bigint => (btc ? BigInt(Math.round(Number(btc) * 1e8)) : BigInt(0));
const toBtc = (sats: bigint): number => Number(sats) / 1e8;

type InPart = { address: string; valueSat: bigint; mine: boolean };
type OutPart = { address: string; valueSat: bigint; mine: boolean };

export class TxHistoryService {
  private txHistoryCache = new Map<string, TxEntry>();
  private parentTxCache = new Map<string, ElectrumTransaction>();
  // Serialises load->mutate->save: loadTxHistory() clears the in-memory cache,
  // so concurrent writers would clobber each other.
  private writeQueue: Promise<unknown> = Promise.resolve();

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  public async get(): Promise<TxEntry[]> {
    return this.withLock(() => this.runGet());
  }

  private async runGet(): Promise<TxEntry[]> {
    await this.loadTxHistory();
    const histories = [...scanManager['historyCacheReceive'].values(), ...scanManager['historyCacheChange'].values()];
    const bitcoinPrice = await getBitcoinPrice();

    for (const entry of histories) {
      for (const [txid, blockHeight] of entry.txs) {
        const cached = this.txHistoryCache.get(txid);
        if (!cached || cached.status === 'PENDING') {
          const raw = await electrumService.getRawTransaction(txid, true);
          assertElectrumTransaction(raw);
          const tx: ElectrumTransaction = raw;
          const newEntry = await this.buildTxEntry(
            tx,
            scanManager.addressCacheReceive,
            scanManager.addressCacheChange,
            bitcoinPrice,
            blockHeight,
          );
          // Only update if status changed or it wasn't there
          if (!cached || newEntry.status !== cached.status || newEntry.confirmations !== cached.confirmations) {
            this.txHistoryCache.set(txid, newEntry);
          }
        }
      }
    }

    await this.saveTxHistory();
    return Array.from(this.txHistoryCache.values()).sort((a, b) => b.timestamp - a.timestamp);
  }

  private async buildTxEntry(
    tx: ElectrumTransaction,
    addressCacheReceive: Map<number, AddressEntry>,
    addressCacheChange: Map<number, AddressEntry>,
    btcUsdRate?: number,
    blockHeight = 0,
  ): Promise<TxEntry> {
    const myReceiveSet = this.buildAddressSet(addressCacheReceive);
    const myChangeSet = this.buildAddressSet(addressCacheChange);
    const myAllSet = new Set<string>([...myReceiveSet, ...myChangeSet]);

    const inputs: InPart[] = await this.resolveInputs(tx, myAllSet);
    const outputs: OutPart[] = this.resolveOutputs(tx, myAllSet);

    const inTotalSat = inputs.reduce((s, i) => s + i.valueSat, BigInt(0));
    const outTotalSat = outputs.reduce((s, o) => s + o.valueSat, BigInt(0));
    const feeSat = inTotalSat > BigInt(0) && inTotalSat > outTotalSat ? inTotalSat - outTotalSat : BigInt(0);

    const anyInMine = inputs.some(i => i.mine);
    const anyOutMine = outputs.some(o => o.mine);

    let type: TxType;
    if (anyInMine) type = 'SEND';
    else if (anyOutMine) type = 'RECEIVE';
    else type = 'RECEIVE';

    const isOpReturn = (spk: ScriptPubKey | undefined) =>
      spk?.type === 'nulldata' || (typeof spk?.asm === 'string' && spk.asm.startsWith('OP_RETURN'));

    const opReturnSat = tx.vout.reduce((s, v) => (isOpReturn(v.scriptPubKey) ? s + toSats(v.value) : s), BigInt(0));

    let amountSat: bigint;
    if (type === 'RECEIVE') {
      amountSat = outputs.filter(o => o.mine).reduce((s, o) => s + o.valueSat, BigInt(0));
    } else {
      // For SEND, handle change or self-transfer (subtract everything that came back)
      const returnedSat = outputs.filter(o => o.mine).reduce((s, o) => s + o.valueSat, BigInt(0));
      const sent = outTotalSat - returnedSat - opReturnSat;
      amountSat = sent > BigInt(0) ? sent : BigInt(0);
    }

    const { sender, receiver } = this.pickSenderReceiverFromOutputs(type, inputs, tx, myChangeSet);

    let status: TxStatus = tx.confirmations && tx.confirmations > 0 ? 'CONFIRMED' : 'PENDING';

    if (status === 'CONFIRMED' && blockHeight > 0) {
      let verified = false;
      try {
        const headerHex = await electrumService.getBlockHeader(blockHeight);
        const merkleRoot = parseMerkleRoot(headerHex);
        const proof = await electrumService.getMerkleProof(tx.txid, blockHeight);
        verified = verifyMerkleProof(tx.txid, proof.pos, proof.merkle, merkleRoot);
        if (!verified) {
          logger.error(`Merkle proof MISMATCH for tx ${tx.txid} at height ${blockHeight} — possible attack`);
        }
      } catch (e) {
        logger.warn(`Merkle verification unavailable for ${tx.txid}:`, e);
      }
      if (!verified) {
        status = 'PENDING';
      }
    }

    const rawTs = (tx.time ?? tx.blocktime ?? Math.floor(Date.now() / 1000)) as number;
    const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;

    const amountBtc = toBtc(amountSat);
    const feeBtc = toBtc(feeSat);
    const amountUsd = btcUsdRate ? amountBtc * btcUsdRate : 0;
    const feeUsd = btcUsdRate ? feeBtc * btcUsdRate : 0;

    return {
      type,
      status,
      amountBtc,
      amountUsd,
      feeBtc,
      feeUsd,
      timestamp: tsMs,
      confirmations: tx.confirmations ?? 0,
      transactionHash: tx.txid,
      sender,
      receiver,
    };
  }

  private buildAddressSet(cache: Map<number, AddressEntry>): Set<string> {
    const s = new Set<string>();
    for (const [, e] of cache) s.add(e.address.toLowerCase());
    return s;
  }

  private addrFromScript(spk: ScriptPubKey | undefined): string {
    if (!spk) return '';
    if (spk.address) return String(spk.address).toLowerCase();
    const arr = spk.addresses;
    if (Array.isArray(arr) && arr.length > 0) return String(arr[0]).toLowerCase();
    return '';
  }

  private async resolveInputs(tx: ElectrumTransaction, myAllSet: Set<string>): Promise<InPart[]> {
    const results: InPart[] = [];
    for (const vin of tx.vin) {
      if (!vin.txid) continue; // coinbase etc.
      const parent = await this.getParentTx(vin.txid);
      const prev = parent?.vout?.[vin.vout];
      const addr = this.addrFromScript(prev?.scriptPubKey as ScriptPubKey | undefined);
      const valueSat = toSats(prev?.value as number | string | undefined);
      const mine = addr !== '' && myAllSet.has(addr);
      results.push({ address: addr, valueSat, mine });
    }
    return results;
  }

  private resolveOutputs(tx: ElectrumTransaction, myAllSet: Set<string>): OutPart[] {
    const outs: OutPart[] = [];
    for (const vout of tx.vout) {
      const address = this.addrFromScript(vout.scriptPubKey as ScriptPubKey | undefined);
      const valueSat = toSats(vout.value as number | string | undefined);
      const mine = address !== '' && myAllSet.has(address);
      outs.push({ address, valueSat, mine });
    }
    return outs;
  }

  private async getParentTx(txid: string): Promise<ElectrumTransaction> {
    const cached = this.parentTxCache.get(txid);
    if (cached) return cached;
    const raw = await electrumService.getRawTransaction(txid, true);
    assertElectrumTransaction(raw);
    this.parentTxCache.set(txid, raw);
    return raw;
  }

  private pickSenderReceiverFromOutputs(
    txType: TxType,
    inputs: InPart[],
    tx: ElectrumTransaction,
    myChangeSet: Set<string>,
  ): { sender: string; receiver: string } {
    const vouts = tx.vout as ReadonlyArray<{
      value: number | string;
      scriptPubKey?: ScriptPubKey;
    }>;

    if (txType === 'SEND') {
      const sender = inputs.find(i => i.mine)?.address || '';
      const externals = vouts
        .map(v => {
          const addr = this.addrFromScript(v.scriptPubKey);
          const isChange = addr !== '' && myChangeSet.has(addr);
          const isOpRet = this.isOpReturn(v.scriptPubKey);
          return { addr, valueSat: toSats(v.value), isChange, isOpRet };
        })
        .filter(x => x.addr !== '' && !x.isChange && !x.isOpRet);

      const receiver = externals.sort((a, b) => Number(b.valueSat - a.valueSat))[0]?.addr || '';
      return { sender, receiver };
    } else {
      const sender = inputs.find(i => !i.mine)?.address || '';
      const ours = vouts
        .map(v => {
          const addr = this.addrFromScript(v.scriptPubKey);
          const isOpRet = this.isOpReturn(v.scriptPubKey);
          return { addr, valueSat: toSats(v.value), isOpRet };
        })
        .filter(x => x.addr !== '' && !x.isOpRet);

      const receiver = ours.sort((a, b) => Number(b.valueSat - a.valueSat))[0]?.addr || '';
      return { sender, receiver };
    }
  }

  private isOpReturn(spk: ScriptPubKey | undefined): boolean {
    return !!(spk && (spk.type === 'nulldata' || (typeof spk.asm === 'string' && spk.asm.startsWith('OP_RETURN'))));
  }

  private async saveTxHistory() {
    const cacheKey = getCacheKey(CacheType.Tx, ChangeType.External);
    const txHistorySerialised = Array.from(this.txHistoryCache.entries());
    await browser.storage.local.set({ [cacheKey]: txHistorySerialised });
  }

  private async loadTxHistory() {
    await removeCachesOfAnotherWallet();
    const cacheKey = getCacheKey(CacheType.Tx, ChangeType.External);
    const txHistory = await browser.storage.local.get(cacheKey);
    if (Object.keys(txHistory).length === 0) {
      await this.saveTxHistory();
    } else {
      this.txHistoryCache.clear();
      const storedTxHistory = (txHistory[cacheKey] as [string, TxEntry][]) ?? [];
      for (const [txid, entry] of storedTxHistory) this.txHistoryCache.set(txid, entry);
    }
  }

  public addOptimisticPending(args: {
    txid: string;
    toAddress: string;
    fromAddress: string;
    amountSats: number;
    feeSats: number;
  }): Promise<void> {
    return this.withLock(async () => {
      await this.loadTxHistory();
      if (this.txHistoryCache.has(args.txid)) return;

      const btcUsdRate = await getBitcoinPrice().catch(() => undefined);
      const amountBtc = args.amountSats / 1e8;
      const feeBtc = args.feeSats / 1e8;
      const entry: TxEntry = {
        type: 'SEND',
        status: 'PENDING',
        amountBtc,
        amountUsd: btcUsdRate ? amountBtc * btcUsdRate : 0,
        feeBtc,
        feeUsd: btcUsdRate ? feeBtc * btcUsdRate : 0,
        timestamp: Date.now(),
        confirmations: 0,
        transactionHash: args.txid,
        sender: args.fromAddress,
        receiver: args.toAddress,
      };
      this.txHistoryCache.set(args.txid, entry);
      await this.saveTxHistory();
    });
  }

  public async clearCache(): Promise<void> {
    try {
      await removeAccountCaches([CacheType.Tx]);
    } catch (e) {
      console.error(e);
    } finally {
      this.txHistoryCache.clear();
      this.parentTxCache.clear();
    }
  }

  public reset(): void {
    this.txHistoryCache.clear();
    this.parentTxCache.clear();
  }
}

export const historyService = new TxHistoryService();
