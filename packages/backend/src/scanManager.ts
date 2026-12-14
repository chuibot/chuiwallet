import type { AddressEntry, HistoryEntry, ScanEvent, ScanEventInput, ScanProgress, UtxoEntry } from './types/cache';
import { CacheType, ChangeType } from './types/cache';
import type { ElectrumUtxo, Network } from './types/electrum';
import * as bitcoin from 'bitcoinjs-lib';
import browser from 'webextension-polyfill';
import { addressToScriptHash, toBitcoinNetwork } from './utils/crypto';
import { getCacheKey, selectByChain } from './utils/cache';
import { createEmitter } from './utils/emitter';
import { walletManager } from './walletManager';
import { accountManager } from './accountManager';
import { preferenceManager } from './preferenceManager';
import { electrumService } from './modules/electrumService';
import { logger } from './utils/logger';

type RequestKind = 'history' | 'utxo';

type ScanContext = {
  epoch: number;
  network: Network;
  accountListIndex: number;
  accountIndex: number;
};

export interface ScanManagerConfig {
  externalGapLimit: number;
  internalGapLimit: number;
  forwardExtendMaxPasses: number;
  staleBatchSize: number;
  electrumBatchSize: number;
  pruneThresholdDays: number;
  hotReceiveLookahead: number;
}

export const defaultScanConfig: ScanManagerConfig = {
  externalGapLimit: 200,
  internalGapLimit: 20,
  forwardExtendMaxPasses: 10,
  staleBatchSize: 900,
  electrumBatchSize: 150,
  pruneThresholdDays: 7,
  hotReceiveLookahead: 20,
};

export class ScanManager {
  private config: ScanManagerConfig;
  public addressCacheReceive = new Map<number, AddressEntry>();
  public addressCacheChange = new Map<number, AddressEntry>();
  private historyCacheReceive = new Map<number, HistoryEntry>();
  private historyCacheChange = new Map<number, HistoryEntry>();
  private utxoCacheReceive = new Map<number, UtxoEntry>();
  private utxoCacheChange = new Map<number, UtxoEntry>();
  private highestScannedReceive = -1;
  private highestScannedChange = -1;
  private highestUsedReceive = -1;
  private highestUsedChange = -1;
  public nextReceiveIndex = 0;
  public nextChangeIndex = 0;
  public readonly onStatus = createEmitter<ScanEvent>();
  private epoch = 0;
  private initInflight: { epoch: number; promise: Promise<void> } | null = null;
  private initQueue: Promise<void> = Promise.resolve();
  private initializedEpoch: number | null = null;
  // Coalesce concurrent scans so triggers share one Electrum round-trip per
  // (network, accountIndex, changeType). Account/network in the key prevents
  // a scan started under one context from being reused after a switch.
  private forwardInflight = new Map<string, Promise<void>>();
  private backfillInflight = new Map<string, Promise<void>>();
  private hotReceiveInflight = new Map<string, Promise<void>>();
  // Scan types overlap on the same indices, so each index remembers its newest Electrum
  // request per data type and a reply to an older one is dropped rather than overwriting newer data.
  private requestSeq: Record<RequestKind, Record<ChangeType, Map<number, number>>> = {
    history: { [ChangeType.External]: new Map(), [ChangeType.Internal]: new Map() },
    utxo: { [ChangeType.External]: new Map(), [ChangeType.Internal]: new Map() },
  };

  constructor(config: ScanManagerConfig = defaultScanConfig) {
    this.config = { ...config };
  }

  public init(): Promise<void> {
    const epoch = this.epoch;
    if (this.initializedEpoch === epoch) return Promise.resolve();
    const current = this.initInflight;
    if (current?.epoch === epoch) return current.promise;

    const promise = this.initQueue
      .catch(() => undefined)
      .then(async () => {
        await this.runInit(epoch);
        if (this.epoch === epoch) this.initializedEpoch = epoch;
      })
      .finally(() => {
        if (this.initInflight?.promise === promise) this.initInflight = null;
      });

    this.initInflight = { epoch, promise };
    this.initQueue = promise.catch(() => undefined);
    return promise;
  }

  private async runInit(epoch: number): Promise<void> {
    if (this.epoch !== epoch) return;

    // Sync with user preferences
    try {
      const prefs = preferenceManager.get();
      this.config.externalGapLimit = prefs.gapLimitReceive;
      this.config.internalGapLimit = prefs.gapLimitChange;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (e) {
      // ignore if not initialized, use defaults
    }

    await this.loadAddress(epoch);
    if (this.epoch !== epoch) return;
    await this.loadHistory(epoch);
    if (this.epoch !== epoch) return;
    await this.loadUtxo(epoch);
    if (this.epoch !== epoch) return;
    this.initHighestScanned();
    this.initHighestUsed();
    console.log(`Highest Scanned (Receive|Change): ${this.highestScannedReceive} | ${this.highestScannedChange}`);
    console.log(`Highest Used (Receive|Change): ${this.highestUsedReceive} | ${this.highestUsedChange}`);
  }

  /**
   * Forward scan the address chain by deriving to gapLimit
   * @param changeType
   */
  // Not async: an async wrapper would re-wrap the cached promise in a fresh
  // one (per spec), breaking the identity check the dedupe test relies on.
  public forwardScan(changeType: ChangeType = ChangeType.External): Promise<void> {
    const ctx = this.currentContext();
    if (!ctx) return Promise.resolve();
    const key = this.contextKey(ctx, changeType);
    const existing = this.forwardInflight.get(key);
    if (existing) return existing;
    const p: Promise<void> = this.runForwardScan(changeType, ctx).finally(() => {
      if (this.forwardInflight.get(key) === p) this.forwardInflight.delete(key);
    });
    this.forwardInflight.set(key, p);
    return p;
  }

  private async runForwardScan(changeType: ChangeType, ctx: ScanContext): Promise<void> {
    let passes = 0;
    while (passes < this.config.forwardExtendMaxPasses) {
      if (!this.isCurrentContext(ctx)) return;
      const gapLimit = selectByChain(this.config.externalGapLimit, this.config.internalGapLimit, changeType);
      const highestUsed = selectByChain(this.highestUsedReceive, this.highestUsedChange, changeType);
      const highestScanned = selectByChain(this.highestScannedReceive, this.highestScannedChange, changeType);
      const windowToScan = computeForwardScanWindow(highestUsed, gapLimit, highestScanned);
      if (windowToScan <= 0) {
        this.emitScanEvent({
          type: 'scan',
          changeType,
          message: `Forward scan up-to-date (used=${highestUsed}, scanned=${highestScanned}, gap=${gapLimit})`,
          data: { scanType: 'forward' },
        });
        break;
      }

      const startIndex = highestScanned + 1;
      const endIndex = startIndex + windowToScan - 1;

      // derive missing first
      await this.derive(startIndex, endIndex, changeType, ctx);
      if (!this.isCurrentContext(ctx)) return;

      // Build indices to scan
      const indices = [];
      for (let i = startIndex; i <= endIndex; i++) {
        indices.push(i);
      }
      await this.scan(indices, changeType, ctx);
      passes++;
    }
  }

  /**
   * Backfill scan continuously scan unused derived addresses within threshold limit (days) order by staleness, in batch of staleBatchSize
   * @param changeType
   */
  public backfillScan(changeType: ChangeType = ChangeType.External): Promise<void> {
    const ctx = this.currentContext();
    if (!ctx) return Promise.resolve();
    const key = this.contextKey(ctx, changeType);
    const existing = this.backfillInflight.get(key);
    if (existing) return existing;
    const p: Promise<void> = this.runBackfillScan(changeType, ctx).finally(() => {
      if (this.backfillInflight.get(key) === p) this.backfillInflight.delete(key);
    });
    this.backfillInflight.set(key, p);
    return p;
  }

  /** Rechecks every derived address, including used ones that backfill skips, then extends past the gap. */
  public async fullScan(changeType: ChangeType = ChangeType.External): Promise<void> {
    const ctx = this.currentContext();
    if (!ctx) return;
    const highestScanned = selectByChain(this.highestScannedReceive, this.highestScannedChange, changeType);
    const indices = Array.from({ length: highestScanned + 1 }, (_, index) => index);
    await this.scan(indices, changeType, ctx);
    if (!this.isCurrentContext(ctx)) return;
    await this.forwardScan(changeType);
  }

  public getEpoch(): number {
    return this.epoch;
  }

  public getScanProgress(changeType: ChangeType): ScanProgress {
    return {
      highestScanned: selectByChain(this.highestScannedReceive, this.highestScannedChange, changeType),
      highestUsed: selectByChain(this.highestUsedReceive, this.highestUsedChange, changeType),
    };
  }

  public scanHotReceiveAddresses(): Promise<void> {
    const ctx = this.currentContext();
    if (!ctx || electrumService.status !== 'connected') return Promise.resolve();
    const key = this.contextKey(ctx, ChangeType.External);
    const existing = this.hotReceiveInflight.get(key);
    if (existing) return existing;
    const p: Promise<void> = this.runHotReceiveScan(ctx).finally(() => {
      if (this.hotReceiveInflight.get(key) === p) this.hotReceiveInflight.delete(key);
    });
    this.hotReceiveInflight.set(key, p);
    return p;
  }

  private async runHotReceiveScan(ctx: ScanContext): Promise<void> {
    const count = Math.max(1, this.config.hotReceiveLookahead);
    const startIndex = this.nextReceiveIndex;
    const endIndex = startIndex + count - 1;
    await this.derive(startIndex, endIndex, ChangeType.External, ctx);
    if (!this.isCurrentContext(ctx)) return;
    await this.scan(this.hotReceiveIndices(startIndex, endIndex), ChangeType.External, ctx);
  }

  private contextKey(ctx: ScanContext, changeType: ChangeType): string {
    return `${ctx.network}:${ctx.accountIndex}:${changeType}`;
  }

  private currentContext(): ScanContext | null {
    try {
      const prefs = preferenceManager.get();
      const account = accountManager.getActiveAccount();
      if (prefs.activeAccountIndex !== accountManager.activeAccountIndex || prefs.activeNetwork !== account.network) {
        return null;
      }
      return {
        epoch: this.epoch,
        network: account.network,
        accountListIndex: prefs.activeAccountIndex,
        accountIndex: account.index,
      };
    } catch {
      return null;
    }
  }

  private isCurrentContext(ctx: ScanContext): boolean {
    const current = this.currentContext();
    return (
      current !== null &&
      current.epoch === ctx.epoch &&
      current.network === ctx.network &&
      current.accountListIndex === ctx.accountListIndex &&
      current.accountIndex === ctx.accountIndex
    );
  }

  private async runBackfillScan(changeType: ChangeType, ctx: ScanContext): Promise<void> {
    const gapLimit = selectByChain(this.config.externalGapLimit, this.config.internalGapLimit, changeType);
    const highestUsed = selectByChain(this.highestUsedReceive, this.highestUsedChange, changeType);
    const highestScanned = selectByChain(this.highestScannedReceive, this.highestScannedChange, changeType);
    const addressCache = selectByChain(this.addressCacheReceive, this.addressCacheChange, changeType);
    const historyCache = selectByChain(this.historyCacheReceive, this.historyCacheChange, changeType);
    const utxoCache = selectByChain(this.utxoCacheReceive, this.utxoCacheChange, changeType);

    // Nothing derived yet
    if (highestScanned < 0) return;

    // Backfill window: only within derived space, bounded by highestUsed + gap
    const windowEnd = Math.min(highestScanned, Math.max(0, highestUsed) + gapLimit);
    const usedPending: number[] = [];
    const staleUnused: Array<{ index: number; lastChecked: number }> = [];
    for (let idx = 0; idx <= windowEnd; idx++) {
      const addr = addressCache.get(idx);
      if (!addr) continue;

      // Check index is used but pending
      if (this.isLiveIndex(idx, historyCache, utxoCache)) {
        usedPending.push(idx);
        continue;
      }

      // Check unused candidate
      if (!addr.everUsed) {
        staleUnused.push({ index: idx, lastChecked: addr.lastChecked || 0 });
      }
    }

    staleUnused.sort((a, b) => a.lastChecked - b.lastChecked);
    const room = Math.max(0, this.config.staleBatchSize - usedPending.length);
    const pickUnused = staleUnused.slice(0, room).map(x => x.index);
    const indicesToScan = Array.from(new Set([...usedPending, ...pickUnused]));
    if (indicesToScan.length === 0) return;
    if (!this.isCurrentContext(ctx)) return;

    const MAX_LOG = 100;
    const preview =
      indicesToScan.length > MAX_LOG
        ? `${indicesToScan.slice(0, MAX_LOG).join(', ')} … (+${indicesToScan.length - MAX_LOG} more)`
        : indicesToScan.join(', ');

    this.emitScanEvent({
      type: 'scan',
      changeType,
      message: `scanning ${indicesToScan.length} indices: [${preview}]`,
      indices: indicesToScan,
      data: { scanType: 'backfill' },
    });
    await this.scan(indicesToScan, changeType, ctx);
  }

  private hotReceiveIndices(startIndex: number, endIndex: number): number[] {
    const indices = new Set<number>();
    for (const index of this.liveReceiveIndices()) indices.add(index);
    for (let index = startIndex; index <= endIndex; index++) indices.add(index);
    return Array.from(indices).sort((a, b) => a - b);
  }

  private liveReceiveIndices(): number[] {
    const indices = new Set<number>();
    for (const index of this.historyCacheReceive.keys()) {
      if (this.isLiveIndex(index, this.historyCacheReceive, this.utxoCacheReceive)) indices.add(index);
    }
    for (const index of this.utxoCacheReceive.keys()) {
      if (this.isLiveIndex(index, this.historyCacheReceive, this.utxoCacheReceive)) indices.add(index);
    }
    return Array.from(indices);
  }

  private async derive(startIndex: number, endIndex: number, changeType: ChangeType, ctx: ScanContext) {
    logger.log(`Scanning from ${startIndex} to ${endIndex} (${endIndex - startIndex} Indexes)`);
    const addressCache = changeType === ChangeType.External ? this.addressCacheReceive : this.addressCacheChange;
    for (let index = startIndex; index <= endIndex; index++) {
      if (!addressCache.has(index)) {
        const nowTimestamp = Date.now();
        const address = walletManager.deriveAddress(changeType === ChangeType.External ? 0 : 1, index);
        if (!address) {
          throw new Error('Unable to derive address');
        }
        const entry: AddressEntry = {
          address,
          firstSeen: nowTimestamp,
          lastChecked: 0,
          everUsed: false,
        };
        addressCache.set(index, entry);
      }
    }
    if (!this.isCurrentContext(ctx)) return;
    this.bumpHighestScanned(endIndex, changeType);
    await this.saveAddress();
  }

  private async scan(indices: number[], changeType: ChangeType, ctx: ScanContext) {
    if (electrumService.status !== 'connected') {
      return;
    }

    const bitcoinNetwork = toBitcoinNetwork(ctx.network);
    const addressCache = changeType === ChangeType.External ? this.addressCacheReceive : this.addressCacheChange;
    const historyCache = changeType === ChangeType.External ? this.historyCacheReceive : this.historyCacheChange;
    const utxoCache = changeType === ChangeType.External ? this.utxoCacheReceive : this.utxoCacheChange; // Assume added

    // Tracking for events update
    const historyTouched = new Set<number>();
    const utxoTouched = new Set<number>();

    // Batch in groups for concurrency (adjust based on Electrum limits)
    for (let i = 0; i < indices.length; i += this.config.electrumBatchSize) {
      if (!this.isCurrentContext(ctx)) return;
      // Bootstrap for batch scanning
      const batchTimestamp = Date.now();
      const batch = indices.slice(i, i + this.config.electrumBatchSize);
      this.emitScanEvent({
        type: 'scan',
        changeType,
        message: `Scanning ${changeType} addresses ${batch}`,
        indices: batch,
      });

      const presentBatch = batch.flatMap(index => {
        const entry = addressCache.get(index);
        if (!entry) return [];
        const scriptHash = addressToScriptHash(entry.address, bitcoinNetwork);
        return [{ index, entry, scriptHash }];
      });
      if (presentBatch.length === 0) continue;
      const scriptHashes = presentBatch.map(({ scriptHash }) => [scriptHash]);
      const batchIndices = presentBatch.map(({ index }) => index);

      // Scan Histories
      const historyRequest = this.issueRequest('history', batchIndices, changeType);
      const histories = await electrumService.getHistoryBatch(scriptHashes);
      if (!this.isCurrentContext(ctx)) return;
      for (let batchIndex = 0; batchIndex < presentBatch.length; batchIndex++) {
        const { index: hdIndex, entry } = presentBatch[batchIndex];
        if (!this.isLatestRequest('history', historyRequest, hdIndex, changeType)) continue;
        entry.lastChecked = batchTimestamp;
        const history = histories[batchIndex] ?? [];
        if (history.length > 0) {
          entry.everUsed = true;
          const changed = this.upsertHistoryIfUsed(historyCache, hdIndex, batchTimestamp, history);
          if (changed) historyTouched.add(hdIndex);
          this.bumpHighestUsed(hdIndex, changeType);
        }
      }
      if (!this.isCurrentContext(ctx)) return;
      await this.saveHistory();
      if (!this.isCurrentContext(ctx)) return;

      // Scan Utxo
      const utxoRequest = this.issueRequest('utxo', batchIndices, changeType);
      const reportedUtxosByIndex = await electrumService.getUtxoBatch(scriptHashes);
      if (!this.isCurrentContext(ctx)) return;
      const utxosByIndex = await Promise.all(
        presentBatch.map(({ index, entry }, batchIndex) =>
          this.withUnprovenCoinsUnconfirmed(
            reportedUtxosByIndex[batchIndex] ?? [],
            bitcoin.address.toOutputScript(entry.address, bitcoinNetwork),
            utxoCache.get(index),
          ),
        ),
      );
      if (!this.isCurrentContext(ctx)) return;
      for (let batchIndex = 0; batchIndex < presentBatch.length; batchIndex++) {
        const { index: hdIndex } = presentBatch[batchIndex];
        if (!this.isLatestRequest('utxo', utxoRequest, hdIndex, changeType)) continue;
        const utxos = utxosByIndex[batchIndex] ?? [];
        if (utxos.length > 0) {
          const changed = this.upsertUtxo(utxoCache, hdIndex, batchTimestamp, utxos);
          if (changed) utxoTouched.add(hdIndex);
          this.bumpHighestUsed(hdIndex, changeType);
        } else if (utxoCache.has(hdIndex)) {
          utxoCache.delete(hdIndex);
          utxoTouched.add(hdIndex);
        }
      }
      if (!this.isCurrentContext(ctx)) return;
      await this.saveUtxo();
      if (!this.isCurrentContext(ctx)) return;
      await this.saveAddress();
      if (!this.isCurrentContext(ctx)) return;
    }

    const affectedIndices = Array.from(new Set([...historyTouched, ...utxoTouched]));
    if (affectedIndices.length > 0) {
      this.emitScanEvent({
        type: 'scan',
        changeType,
        utxoChanged: utxoTouched.size > 0,
        historyChanged: historyTouched.size > 0,
        indices: affectedIndices,
      });
    }
  }

  private async withUnprovenCoinsUnconfirmed(
    utxos: ElectrumUtxo[],
    addressScript: Buffer,
    cached: UtxoEntry | undefined,
  ): Promise<ElectrumUtxo[]> {
    const checked: ElectrumUtxo[] = [];
    for (const utxo of utxos) {
      const needsProof = utxo.height > 0 && !this.wasProven(utxo, cached);
      const isProven = !needsProof || (await this.isProvenCoin(utxo, addressScript));
      checked.push(isProven ? utxo : { ...utxo, height: 0 });
    }
    return checked;
  }

  private wasProven(utxo: ElectrumUtxo, cached: UtxoEntry | undefined): boolean {
    return (cached?.utxos ?? []).some(
      known =>
        known.txid === utxo.tx_hash &&
        known.vout === utxo.tx_pos &&
        known.value === utxo.value &&
        known.height === utxo.height,
    );
  }

  private async isProvenCoin(utxo: ElectrumUtxo, addressScript: Buffer): Promise<boolean> {
    try {
      if (!(await electrumService.isTransactionInBlock(utxo.tx_hash, utxo.height))) return false;
      const rawHex = await electrumService.getRawTransaction(utxo.tx_hash);
      if (typeof rawHex !== 'string') return false;
      const output = bitcoin.Transaction.fromHex(rawHex).outs[utxo.tx_pos];
      return output !== undefined && output.value === utxo.value && output.script.equals(addressScript);
    } catch (error) {
      logger.warn(`No proof for coin ${utxo.tx_hash}:${utxo.tx_pos} at height ${utxo.height}`, error);
      return false;
    }
  }

  private issueRequest(kind: RequestKind, indices: number[], changeType: ChangeType): Map<number, number> {
    const requestSeq = this.requestSeq[kind][changeType];
    const issued = new Map<number, number>();
    for (const index of indices) {
      const seq = (requestSeq.get(index) ?? 0) + 1;
      requestSeq.set(index, seq);
      issued.set(index, seq);
    }
    return issued;
  }

  private isLatestRequest(
    kind: RequestKind,
    issued: Map<number, number>,
    index: number,
    changeType: ChangeType,
  ): boolean {
    const requestSeq = this.requestSeq[kind][changeType];
    return requestSeq.get(index) === issued.get(index);
  }

  private upsertHistoryIfUsed(
    cache: Map<number, HistoryEntry>,
    hdIndex: number,
    ts: number,
    history: { tx_hash: string; height: number }[],
  ) {
    if (!history || history.length === 0) return false;

    const nextTxs = history.map(tx => [tx.tx_hash, tx.height] as [string, number]);
    const prev = cache.get(hdIndex);

    if (prev) {
      const prevTxs = prev.txs;
      if (
        prevTxs.length === nextTxs.length &&
        prevTxs.every(([id, h], i) => id === nextTxs[i][0] && h === nextTxs[i][1])
      ) {
        prev.lastChecked = ts;
        return false;
      }
    }

    cache.set(hdIndex, {
      lastChecked: ts,
      txs: nextTxs,
    });
    return true;
  }

  private upsertUtxo(
    cache: Map<number, UtxoEntry>,
    hdIndex: number,
    ts: number,
    utxos: { tx_hash: string; tx_pos: number; value: number; height: number }[],
  ) {
    const nextUtxos = utxos.map(utxo => ({
      txid: utxo.tx_hash,
      vout: utxo.tx_pos,
      value: utxo.value,
      height: utxo.height,
    }));
    const prev = cache.get(hdIndex);

    if (prev) {
      const prevUtxos = prev.utxos ?? [];
      if (
        prevUtxos.length === nextUtxos.length &&
        prevUtxos.every((u, i) => {
          const n = nextUtxos[i];
          return u.txid === n.txid && u.vout === n.vout && u.value === n.value && u.height === n.height;
        })
      ) {
        prev.lastChecked = ts;
        return false;
      }
    }

    cache.set(hdIndex, {
      lastChecked: ts,
      utxos: nextUtxos,
    });
    return true;
  }

  private bumpHighestScanned(endIndex: number, changeType: ChangeType) {
    if (changeType === ChangeType.External) {
      this.highestScannedReceive = Math.max(this.highestScannedReceive, endIndex);
    } else {
      this.highestScannedChange = Math.max(this.highestScannedChange, endIndex);
    }
  }

  private bumpHighestUsed(index: number, changeType: ChangeType) {
    if (changeType === ChangeType.External) {
      this.highestUsedReceive = Math.max(this.highestUsedReceive, index);
      this.nextReceiveIndex = this.highestUsedReceive + 1;
    } else {
      this.highestUsedChange = Math.max(this.highestUsedChange, index);
      this.nextChangeIndex = this.highestUsedChange + 1;
    }
  }

  private initHighestScanned() {
    this.highestScannedReceive = this.getHighestIndex(this.addressCacheReceive);
    this.highestScannedChange = this.getHighestIndex(this.addressCacheChange);
  }

  private initHighestUsed() {
    this.highestUsedReceive = this.getHighestIndex(this.historyCacheReceive);
    this.highestUsedChange = this.getHighestIndex(this.historyCacheChange);
    this.nextReceiveIndex = this.highestUsedReceive + 1;
    this.nextChangeIndex = this.highestUsedChange + 1;
  }

  private getHighestIndex(map: Map<number, unknown>): number {
    if (map.size === 0) return -1;
    let max = -Infinity;
    for (const k of map.keys()) {
      max = Math.max(max, k);
    }
    return max;
  }

  private isLiveIndex(idx: number, historyCache: Map<number, HistoryEntry>, utxoCache: Map<number, UtxoEntry>) {
    const hasPending = !!historyCache.get(idx)?.txs?.some(([, h]) => h <= 0); // unconfirmed
    const hasUtxo = (utxoCache.get(idx)?.utxos?.length ?? 0) > 0; // currently holds coins
    return hasPending || hasUtxo;
  }

  private async saveAddress() {
    const receiveKey = getCacheKey(CacheType.Address, ChangeType.External);
    const changeKey = getCacheKey(CacheType.Address, ChangeType.Internal);
    const receiveSerialised = Array.from(this.addressCacheReceive);
    const changeSerialised = Array.from(this.addressCacheChange);
    await browser.storage.local.set({ [receiveKey]: receiveSerialised });
    await browser.storage.local.set({ [changeKey]: changeSerialised });
  }

  private async loadAddress(epoch: number = this.epoch) {
    const receiveKey = getCacheKey(CacheType.Address, ChangeType.External);
    const changeKey = getCacheKey(CacheType.Address, ChangeType.Internal);
    const receiveAddresses = await browser.storage.local.get(receiveKey);
    const changeAddresses = await browser.storage.local.get(changeKey);
    if (this.epoch !== epoch) return;
    if (Object.keys(receiveAddresses).length === 0 || Object.keys(changeAddresses).length === 0) {
      // Save empty address map to initialize data structure
      await this.saveAddress();
    } else {
      this.addressCacheReceive.clear();
      const storedReceive = receiveAddresses[receiveKey] as [number, AddressEntry][];
      for (const [index, entry] of storedReceive) {
        this.addressCacheReceive.set(index, entry);
      }
      const storedChange = changeAddresses[changeKey] as [number, AddressEntry][];
      for (const [index, entry] of storedChange) {
        this.addressCacheChange.set(index, entry);
      }
    }
  }

  private async saveHistory() {
    const receiveKey = getCacheKey(CacheType.History, ChangeType.External);
    const changeKey = getCacheKey(CacheType.History, ChangeType.Internal);
    const receiveSerialised = Array.from(this.historyCacheReceive);
    const changeSerialised = Array.from(this.historyCacheChange);
    await browser.storage.local.set({ [receiveKey]: receiveSerialised });
    await browser.storage.local.set({ [changeKey]: changeSerialised });
  }

  private async loadHistory(epoch: number = this.epoch) {
    const receiveKey = getCacheKey(CacheType.History, ChangeType.External);
    const changeKey = getCacheKey(CacheType.History, ChangeType.Internal);
    const receiveHistory = await browser.storage.local.get(receiveKey);
    const changeHistory = await browser.storage.local.get(changeKey);
    if (this.epoch !== epoch) return;
    if (Object.keys(receiveHistory).length === 0 || Object.keys(changeHistory).length === 0) {
      // Save empty history map to initialize data structure
      await this.saveHistory();
    } else {
      this.historyCacheReceive.clear();
      const storedReceive = receiveHistory[receiveKey] as [number, HistoryEntry][];
      for (const [index, entry] of storedReceive) {
        this.historyCacheReceive.set(index, entry);
      }
      const storedChange = changeHistory[changeKey] as [number, HistoryEntry][];
      for (const [index, entry] of storedChange) {
        this.historyCacheChange.set(index, entry);
      }
    }
  }

  private async saveUtxo() {
    const receiveKey = getCacheKey(CacheType.Utxo, ChangeType.External);
    const changeKey = getCacheKey(CacheType.Utxo, ChangeType.Internal);
    const receiveSerialised = Array.from(this.utxoCacheReceive);
    const changeSerialised = Array.from(this.utxoCacheChange);
    await browser.storage.local.set({ [receiveKey]: receiveSerialised });
    await browser.storage.local.set({ [changeKey]: changeSerialised });
  }

  private async loadUtxo(epoch: number = this.epoch) {
    const receiveKey = getCacheKey(CacheType.Utxo, ChangeType.External);
    const changeKey = getCacheKey(CacheType.Utxo, ChangeType.Internal);
    const receiveUtxo = await browser.storage.local.get(receiveKey);
    const changeUtxo = await browser.storage.local.get(changeKey);
    if (this.epoch !== epoch) return;
    if (Object.keys(receiveUtxo).length === 0 || Object.keys(changeUtxo).length === 0) {
      // Save empty utxo map to initialize data structure
      await this.saveUtxo();
    } else {
      this.utxoCacheReceive.clear();
      const storedReceive = receiveUtxo[receiveKey] as [number, UtxoEntry][];
      for (const [index, entry] of storedReceive) {
        this.utxoCacheReceive.set(index, entry);
      }
      const storedChange = changeUtxo[changeKey] as [number, UtxoEntry][];
      for (const [index, entry] of storedChange) {
        this.utxoCacheChange.set(index, entry);
      }
    }
  }

  public async clearCache() {
    try {
      const keys = [
        getCacheKey(CacheType.Address, ChangeType.External),
        getCacheKey(CacheType.Address, ChangeType.Internal),
        getCacheKey(CacheType.History, ChangeType.External),
        getCacheKey(CacheType.History, ChangeType.Internal),
        getCacheKey(CacheType.Utxo, ChangeType.External),
        getCacheKey(CacheType.Utxo, ChangeType.Internal),
      ];
      //Todo: clear for multiple accounts
      await browser.storage.local.remove(keys);
    } catch (e) {
      logger.error(e);
    } finally {
      this.clear();
    }
  }

  public clear() {
    this.epoch++;
    this.initializedEpoch = null;
    this.forwardInflight.clear();
    this.backfillInflight.clear();
    this.hotReceiveInflight.clear();
    for (const byChain of Object.values(this.requestSeq)) {
      for (const seq of Object.values(byChain)) seq.clear();
    }
    this.addressCacheReceive.clear();
    this.addressCacheChange.clear();
    this.historyCacheReceive.clear();
    this.historyCacheChange.clear();
    this.utxoCacheReceive.clear();
    this.utxoCacheChange.clear();
    this.highestScannedReceive = -1;
    this.highestScannedChange = -1;
    this.highestUsedReceive = -1;
    this.highestUsedChange = -1;
    this.nextReceiveIndex = 0;
    this.nextChangeIndex = 0;
  }

  private emitScanEvent(event: ScanEventInput) {
    const { utxoChanged = false, historyChanged = false, ...rest } = event;

    this.onStatus.emit({
      ...rest,
      utxoChanged,
      historyChanged,
    });
  }
}

export function computeForwardScanWindow(highestUsed: number, gapLimit: number, highestScanned: number): number {
  return Math.max(0, highestUsed) + gapLimit - highestScanned;
}

export const scanManager = new ScanManager();
