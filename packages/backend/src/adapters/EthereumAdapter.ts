import { ethers } from 'ethers';
import { Network } from '../types/electrum';
import { chainBalanceCache } from '../modules/chainBalanceCache';
import { chainTransactionHistoryCache, TX_HASH } from '../modules/chainTransactionHistoryCache';
import { assetPriceService } from '../modules/assetPriceService';
import { preferenceManager } from '../preferenceManager';
import { pricingCurrency } from '../utils/fiat';
import {
  ChainType,
  type IChainAdapter,
  type ChainBalance,
  type ChainTransaction,
  type ChainTransactionHistoryOptions,
  type ChainFeeEstimate,
  type ChainMaxSendEstimate,
  type ChainSendOptions,
} from './IChainAdapter';
import { ERC20_TOKEN_DEFINITIONS, type Erc20TokenDefinition } from './erc20TokenDefinitions';
import { isRecord } from '../utils/validation';

const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
];

const INTEGER_STRING = /^\d+$/;
const MAX_FORMAT_UNITS_DECIMALS = 80;
const UINT256_DECIMAL_MAX_LEN = 78;
const WEI_RATE_DECIMAL_MAX_LEN = 30;
const SAFE_INT_DECIMAL_MAX_LEN = 15;
/** ethers waits up to 5 minutes by default; a blocked endpoint should hand over to the next one well before that. */
const RPC_READ_TIMEOUT_MS = 8_000;
/** fetch() never times out on its own, so a stalled indexer would never reach the error state. */
const INDEXER_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`RPC request timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isSameAddress(first: string, second: string): boolean {
  return first.toLowerCase() === second.toLowerCase();
}

type RawIndexerTx = {
  hash: string;
  blockHash?: unknown;
  from: string;
  to: string;
  value: string;
  tokenDecimal?: string;
  gasUsed: string;
  gasPrice: string;
  timeStamp: string;
  confirmations: string;
  isError?: string;
  txreceipt_status?: string;
};

function isBoundedIntegerString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && INTEGER_STRING.test(value);
}

/** A digit string that is also short enough to be a safe JS integer (for parseInt fields). */
function isSafeIntegerString(value: unknown): value is string {
  return isBoundedIntegerString(value, SAFE_INT_DECIMAL_MAX_LEN) && Number.isSafeInteger(Number(value));
}

/** Validate one indexer entry; numeric fields must be bounded integer strings so BigInt/ethers/parseInt cannot throw or yield unsafe values. */
function isIndexerTx(value: unknown, isTokenTransfer: boolean): value is RawIndexerTx {
  if (!isRecord(value)) return false;
  // Token transfer rows have no isError: they come from event logs, which a failed transaction never emits.
  const hasValidIsError = typeof value.isError === 'string' || (isTokenTransfer && value.isError === undefined);
  if (
    typeof value.hash !== 'string' ||
    !TX_HASH.test(value.hash) ||
    typeof value.from !== 'string' ||
    typeof value.to !== 'string' ||
    !hasValidIsError
  ) {
    return false;
  }
  return (
    isBoundedIntegerString(value.value, UINT256_DECIMAL_MAX_LEN) &&
    isSafeIntegerString(value.gasUsed) &&
    isBoundedIntegerString(value.gasPrice, WEI_RATE_DECIMAL_MAX_LEN) &&
    isSafeIntegerString(value.timeStamp) &&
    isSafeIntegerString(value.confirmations)
  );
}

/** Validate an indexer tokenDecimal; defaults to 18 when absent, null when malformed or out of range. */
function parseTokenDecimals(value: unknown): number | null {
  if (value === undefined || value === '') return 18;
  if (typeof value !== 'string' || !INTEGER_STRING.test(value)) return null;
  const decimals = Number(value);
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_FORMAT_UNITS_DECIMALS) {
    return null;
  }
  return decimals;
}

/** Parse an untrusted Blockscout/Etherscan history response, dropping any entry that fails validation. */
export function parseIndexerTransactions(raw: unknown, tokenAddress?: string): ChainTransaction[] {
  if (!isRecord(raw) || raw.status !== '1' || !Array.isArray(raw.result)) {
    return [];
  }

  const isTokenTransfer = tokenAddress !== undefined;
  const isValidRow = (value: unknown): value is RawIndexerTx => isIndexerTx(value, isTokenTransfer);
  // Indexers give no log index, so identical events in one transaction are numbered in order.
  const eventOccurrences = new Map<string, number>();
  return raw.result.filter(isValidRow).flatMap(tx => {
    const resolvedTokenDecimals = parseTokenDecimals(tx.tokenDecimal);
    if (resolvedTokenDecimals === null) return [];

    let historyId = tx.hash.toLowerCase();
    if (isTokenTransfer) {
      const event = [historyId, tx.from.toLowerCase(), tx.to.toLowerCase(), tx.value].join(':');
      const occurrence = eventOccurrences.get(event) ?? 0;
      eventOccurrences.set(event, occurrence + 1);
      historyId = `${event}:${occurrence}`;
    }

    return [
      {
        historyId,
        hash: tx.hash,
        blockHash: typeof tx.blockHash === 'string' ? tx.blockHash.toLowerCase() : undefined,
        from: tx.from,
        to: tx.to,
        amount: tokenAddress
          ? parseFloat(ethers.formatUnits(tx.value, resolvedTokenDecimals))
          : parseFloat(ethers.formatEther(tx.value)),
        fee: parseFloat(ethers.formatEther((BigInt(tx.gasUsed) * BigInt(tx.gasPrice)).toString())),
        timestamp: parseInt(tx.timeStamp, 10),
        confirmations: parseInt(tx.confirmations, 10),
        status:
          tx.isError === '1' || tx.txreceipt_status === '0'
            ? ('failed' as const)
            : parseInt(tx.confirmations, 10) > 0
              ? ('confirmed' as const)
              : ('pending' as const),
        chain: ChainType.Ethereum,
      },
    ];
  });
}

type IndexerHistory = {
  transactions: ChainTransaction[];
  /** Canonical block per reorged transaction hash; null when the chain no longer has the transaction. */
  canonicalBlocks: ReadonlyMap<string, string | null>;
};

export class EthereumAdapter implements IChainAdapter {
  readonly chainType = ChainType.Ethereum;
  readonly symbol = 'ETH';
  readonly decimals = 18;
  readonly displayName = 'Ethereum';

  private provider: ethers.JsonRpcProvider | null = null;
  private rpcUrls: readonly string[] = [];
  private rpcUrlIndex = 0;
  /** Bumped by init(), so reads that span a network or account switch can tell. */
  private rpcGeneration = 0;
  private hdNode: ethers.HDNodeWallet | null = null;
  private activeAddressIndex = 0;
  private network: Network = Network.Mainnet;

  /** Optional Infura/Alchemy project ID injected via constructor */
  private rpcApiKey: string | undefined;

  /** Public RPCs, no API key required. Tried in order when a read fails. */
  private static readonly PUBLIC_RPC: Record<Network, readonly string[]> = {
    [Network.Mainnet]: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth'],
    [Network.Testnet]: [
      'https://ethereum-sepolia-rpc.publicnode.com',
      'https://sepolia.gateway.tenderly.co',
      'https://0xrpc.io/sep',
    ],
  };

  /** Static network definitions prevent ethers from retry-looping on startup discovery. */
  private static readonly RPC_NETWORK: Record<Network, ethers.Network> = {
    [Network.Mainnet]: ethers.Network.from('mainnet'),
    [Network.Testnet]: ethers.Network.from('sepolia'),
  };

  private static readonly INFURA_RPC: Record<Network, string> = {
    [Network.Mainnet]: 'https://mainnet.infura.io/v3/',
    [Network.Testnet]: 'https://sepolia.infura.io/v3/',
  };

  constructor(config?: { rpcApiKey?: string }) {
    this.rpcApiKey = config?.rpcApiKey;
  }

  /**
   * @param addressIndex Wallet account's HD index — each account gets its own EVM address at
   *   m/44'/60'/0'/0/{index}. Must be the account's own index, not its position in the account
   *   list, or the address moves when accounts on another network are added.
   */
  initWithMnemonic(mnemonic: string, addressIndex: number = 0): void {
    this.activeAddressIndex = addressIndex;
    // m/44'/60'/0'/0 is the standard BIP-44 path for Ethereum
    this.hdNode = ethers.HDNodeWallet.fromMnemonic(ethers.Mnemonic.fromPhrase(mnemonic), `m/44'/60'/0'/0`);
  }

  async init(network: Network): Promise<void> {
    this.network = network;
    this.rpcGeneration += 1;

    const publicRpcUrls = EthereumAdapter.PUBLIC_RPC[network];
    this.rpcUrls = this.rpcApiKey
      ? [EthereumAdapter.INFURA_RPC[network] + this.rpcApiKey, ...publicRpcUrls]
      : [...publicRpcUrls];
    this.rpcUrlIndex = 0;
    this.provider = this.createProvider(this.rpcUrls[0], RPC_READ_TIMEOUT_MS);
  }

  /** `timeoutMs` bounds each HTTP request, so a stalled endpoint doesn't hold requests for ethers' 5-minute default. */
  private createProvider(rpcUrl: string, timeoutMs?: number): ethers.JsonRpcProvider {
    const request = new ethers.FetchRequest(rpcUrl);
    if (timeoutMs !== undefined) request.timeout = timeoutMs;
    const rpcNetwork = EthereumAdapter.RPC_NETWORK[this.network];
    return new ethers.JsonRpcProvider(request, rpcNetwork, { staticNetwork: rpcNetwork });
  }

  /**
   * Run an idempotent read, trying each RPC endpoint in turn from the active one. An endpoint becomes
   * active (and so used for fees and sends) only once it answers, so overlapping reads can't skip a healthy one.
   */
  private async readWithFallback<T>(read: (provider: ethers.JsonRpcProvider) => Promise<T>): Promise<T> {
    const { provider: activeProvider, rpcUrls, rpcUrlIndex: startIndex, rpcGeneration } = this;
    if (!activeProvider) throw new Error('Provider not initialized');
    let lastError: unknown;

    for (let offset = 0; offset < rpcUrls.length; offset++) {
      const index = (startIndex + offset) % rpcUrls.length;
      const provider = offset === 0 ? activeProvider : this.createProvider(rpcUrls[index], RPC_READ_TIMEOUT_MS);
      try {
        const result = await withTimeout(read(provider), RPC_READ_TIMEOUT_MS);
        if (rpcGeneration === this.rpcGeneration) {
          this.provider = provider;
          this.rpcUrlIndex = index;
        }
        return result;
      } catch (error) {
        // Host only: an Infura URL carries the API key in its path.
        console.warn(`Ethereum RPC read failed on ${new URL(rpcUrls[index]).host}`, error);
        lastError = error;
      }
      // init() ran mid-read, so the remaining endpoints may belong to another network.
      if (rpcGeneration !== this.rpcGeneration) break;
    }

    throw lastError;
  }

  async connect(): Promise<void> {
    if (this.provider) {
      await this.provider.getBlockNumber(); // Verify the RPC endpoint is reachable
    }
  }

  async disconnect(): Promise<void> {
    // Idempotent — safe to call multiple times.
    // Does NOT null hdNode here; that's done by clearKeys() on lock/logout.
    this.provider = null;
  }

  /**
   * Clear sensitive key material from memory.
   * Call on wallet.lock / wallet.logout.
   */
  clearKeys(): void {
    this.hdNode = null;
    this.activeAddressIndex = 0;
  }

  deriveAddress(accountIndex: number, addressIndex: number): string {
    if (!this.hdNode) {
      throw new Error('EthereumAdapter not initialized with mnemonic');
    }
    // hdNode is rooted at m/44'/60'/0'/0, so deriveChild gives us m/44'/60'/0'/0/{index}.
    // Wallet accounts are separated by addressIndex rather than the hardened account level,
    // hence accountIndex is unused here.
    void accountIndex;
    return this.hdNode.deriveChild(addressIndex).address;
  }

  getReceivingAddress(): string {
    return this.deriveAddress(0, this.activeAddressIndex);
  }

  async getBalance(): Promise<ChainBalance> {
    if (!this.provider) throw new Error('Provider not initialized');
    const address = this.getReceivingAddress();
    const balanceScope = this.getBalanceScope(address);
    const rpcGeneration = this.rpcGeneration;

    const priceIds = this.getTrackedPriceIds();
    const fiatCurrency = pricingCurrency(preferenceManager.get().fiatCurrency);
    const [ethBalanceWei, priceByAssetId] = await Promise.all([
      this.readWithFallback(provider => provider.getBalance(address)),
      assetPriceService.getUsdPrices(priceIds, fiatCurrency.toLowerCase()),
    ]);
    const ethPriceUsd = priceByAssetId.ethereum ?? 0;

    const ethBalanceFloat = parseFloat(ethers.formatEther(ethBalanceWei));
    const ethBalanceUsd = ethBalanceFloat * ethPriceUsd;

    const tokenBalances = await this.readWithFallback(provider =>
      this.getErc20Balances(provider, address, priceByAssetId),
    );
    // The two reads could straddle init(), mixing networks under a cache key that fits neither.
    if (rpcGeneration !== this.rpcGeneration) {
      throw new Error('Ethereum network changed during balance refresh');
    }

    const nextBalance = {
      confirmed: ethBalanceFloat,
      unconfirmed: 0,
      confirmedFiat: ethBalanceUsd,
      unconfirmedFiat: 0,
      nativeFiatRate: ethPriceUsd > 0 ? ethPriceUsd : undefined,
      fiatCurrency,
      tokens: tokenBalances,
    };

    await chainBalanceCache.set(balanceScope, nextBalance);
    return nextBalance;
  }

  async getCachedBalance(): Promise<ChainBalance | null> {
    try {
      const address = this.getReceivingAddress();
      return await chainBalanceCache.get(this.getBalanceScope(address));
    } catch {
      return null;
    }
  }

  /** Etherscan-compatible history indexers, no API key required. Tried in order when one fails. */
  private static readonly INDEXER_API: Record<Network, readonly string[]> = {
    [Network.Mainnet]: [
      'https://eth.blockscout.com/api',
      'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api',
    ],
    [Network.Testnet]: [
      'https://eth-sepolia.blockscout.com/api',
      'https://api.routescan.io/v2/network/testnet/evm/11155111/etherscan/api',
    ],
  };

  async getTransactionHistory(options?: ChainTransactionHistoryOptions): Promise<ChainTransaction[]> {
    this.assertHistoryNetwork(options);
    const tokenAddress = this.resolveTokenContractAddress(options?.tokenSymbol);
    if (options?.tokenSymbol && !tokenAddress) {
      return [];
    }

    const historyScope = this.getHistoryScope(options);
    const rpcGeneration = this.rpcGeneration;
    const cachedTransactions = await chainTransactionHistoryCache.get(historyScope);

    let latest: IndexerHistory;
    try {
      latest = await this.fetchTransactionHistoryFromIndexer(
        historyScope,
        cachedTransactions,
        rpcGeneration,
        tokenAddress,
      );
      this.assertRpcGeneration(rpcGeneration);
    } catch (error) {
      if (rpcGeneration === this.rpcGeneration) {
        // Pending sends can still settle over RPC while the indexer is down; the cache keeps the result.
        await this.reconcilePendingTransactions(historyScope, cachedTransactions);
      }
      throw error;
    }

    const isOrphaned = (transaction: ChainTransaction) => {
      const canonicalBlock = latest.canonicalBlocks.get(transaction.hash.toLowerCase());
      return canonicalBlock !== undefined && transaction.blockHash !== canonicalBlock;
    };
    const mergedTransactions = await chainTransactionHistoryCache.merge(historyScope, latest.transactions, isOrphaned);
    return await this.reconcilePendingTransactions(historyScope, mergedTransactions);
  }

  async getCachedTransactionHistory(options?: ChainTransactionHistoryOptions): Promise<ChainTransaction[]> {
    this.assertHistoryNetwork(options);
    if (options?.tokenSymbol && !this.resolveTokenContractAddress(options.tokenSymbol)) {
      return [];
    }
    return chainTransactionHistoryCache.get(this.getHistoryScope(options));
  }

  /**
   * The background switches this adapter's network before it broadcasts the change to open popups,
   * so a caller names the network it will label rows with.
   */
  private assertHistoryNetwork(options?: ChainTransactionHistoryOptions): void {
    if (options?.network !== undefined && options.network !== this.network) {
      throw new Error('This history read does not match the active Ethereum network');
    }
  }

  private async reconcilePendingTransactions(
    historyScope: {
      chain: ChainType;
      network: Network;
      address: string;
      assetKey?: string;
    },
    transactions: ChainTransaction[],
  ): Promise<ChainTransaction[]> {
    const { provider, rpcGeneration } = this;
    if (!provider || transactions.length === 0) {
      return transactions;
    }

    const pendingTransactions = transactions.filter(transaction => transaction.status === 'pending');
    if (pendingTransactions.length === 0) {
      return transactions;
    }

    try {
      const currentBlockNumber = await provider.getBlockNumber();
      let hasUpdates = false;

      const nextTransactions = await Promise.all(
        transactions.map(async transaction => {
          if (transaction.status !== 'pending') {
            return transaction;
          }

          try {
            const receipt = await provider.getTransactionReceipt(transaction.hash);
            if (!receipt || receipt.blockNumber == null) {
              return transaction;
            }

            const confirmations =
              currentBlockNumber >= receipt.blockNumber ? currentBlockNumber - receipt.blockNumber + 1 : 0;
            const nextStatus = receipt.status === 0 ? ('failed' as const) : ('confirmed' as const);

            hasUpdates = true;
            return {
              ...transaction,
              status: nextStatus,
              confirmations,
            };
          } catch {
            return transaction;
          }
        }),
      );

      // Receipts from before init() switched network or account don't belong in this scope's cache.
      if (rpcGeneration !== this.rpcGeneration) {
        return transactions;
      }
      if (hasUpdates) {
        return await chainTransactionHistoryCache.merge(historyScope, nextTransactions);
      }

      return nextTransactions;
    } catch {
      return transactions;
    }
  }

  private async fetchTransactionHistoryFromIndexer(
    historyScope: { network: Network; address: string },
    cachedTransactions: ChainTransaction[],
    rpcGeneration: number,
    tokenAddress?: string,
  ): Promise<IndexerHistory> {
    let lastError: unknown;
    for (const baseUrl of EthereumAdapter.INDEXER_API[historyScope.network]) {
      this.assertRpcGeneration(rpcGeneration);
      try {
        return await this.fetchFromIndexer(
          baseUrl,
          historyScope.address,
          cachedTransactions,
          rpcGeneration,
          tokenAddress,
        );
      } catch (e) {
        console.warn(`Failed to fetch ETH transaction history from ${new URL(baseUrl).host}`, e);
        lastError = e;
      }
    }
    throw lastError;
  }

  private async fetchFromIndexer(
    baseUrl: string,
    address: string,
    cachedTransactions: ChainTransaction[],
    rpcGeneration: number,
    tokenAddress?: string,
  ): Promise<IndexerHistory> {
    const host = new URL(baseUrl).host;
    const controller = new AbortController();
    // Cleared only after the body is read, so a response that stalls mid-body is also abandoned.
    const timer = setTimeout(() => controller.abort(), INDEXER_TIMEOUT_MS);
    try {
      const action = tokenAddress ? 'tokentx' : 'txlist';
      const contractQuery = tokenAddress ? `&contractaddress=${tokenAddress}` : '';
      const url = `${baseUrl}?module=account&action=${action}&address=${address}${contractQuery}&startblock=0&endblock=99999999&page=1&offset=50&sort=desc`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`${host} HTTP ${res.status}`);

      const raw: unknown = await res.json();
      // An empty history is status "0" with an empty result array; errors carry no array.
      if (!isRecord(raw)) throw new Error(`${host} returned a malformed response`);
      if (!Array.isArray(raw.result)) throw new Error(`${host} error: ${String(raw.message ?? raw.result)}`);
      const { rows, canonicalBlocks } = await this.dropOrphanedRows(raw.result, cachedTransactions, rpcGeneration);
      const transactions = parseIndexerTransactions({ ...raw, result: rows }, tokenAddress);
      // Every remaining row failing validation means this indexer's format is off, so let the next one answer.
      // Rows dropped as orphaned don't count: an empty result after that is a real answer.
      if (rows.length > 0 && transactions.length === 0) {
        throw new Error(`${host} returned no valid transaction rows`);
      }
      return { transactions, canonicalBlocks };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * After a reorg, a transaction can be listed in two blocks with different events: some indexers keep rows from the
   * orphaned block, and the cache can hold events fetched before the reorg. A receipt settles which block is
   * canonical; rows from any other block are dropped. Throws when no RPC answers, so the next indexer can be tried.
   */
  private async dropOrphanedRows(
    rows: unknown[],
    cachedTransactions: ChainTransaction[],
    rpcGeneration: number,
  ): Promise<{ rows: unknown[]; canonicalBlocks: Map<string, string | null> }> {
    const blocksByHash = new Map<string, Set<string>>();
    const addBlock = (hash: string, blockHash: string) => {
      const key = hash.toLowerCase();
      blocksByHash.set(key, (blocksByHash.get(key) ?? new Set<string>()).add(blockHash.toLowerCase()));
    };
    const rowHashes = new Set<string>();
    for (const row of rows) {
      if (!isRecord(row) || typeof row.hash !== 'string' || typeof row.blockHash !== 'string') continue;
      rowHashes.add(row.hash.toLowerCase());
      addBlock(row.hash, row.blockHash);
    }
    for (const transaction of cachedTransactions) {
      if (transaction.blockHash && rowHashes.has(transaction.hash.toLowerCase())) {
        addBlock(transaction.hash, transaction.blockHash);
      }
    }

    const reorgedHashes = [...blocksByHash].filter(([, blocks]) => blocks.size > 1).map(([hash]) => hash);
    if (reorgedHashes.length === 0) return { rows, canonicalBlocks: new Map() };
    // The receipts come from the current provider, which must still be on this history's network.
    this.assertRpcGeneration(rpcGeneration);

    const canonicalBlocks = new Map(
      await Promise.all(reorgedHashes.map(async hash => [hash, await this.findCanonicalBlockHash(hash)] as const)),
    );
    const canonicalRows = rows.filter(row => {
      if (!isRecord(row) || typeof row.hash !== 'string') return true;
      const canonicalBlock = canonicalBlocks.get(row.hash.toLowerCase());
      if (canonicalBlock === undefined) return true;
      return typeof row.blockHash === 'string' && row.blockHash.toLowerCase() === canonicalBlock;
    });
    return { rows: canonicalRows, canonicalBlocks };
  }

  /** Throws once init() has switched network or account since `rpcGeneration` was read. */
  private assertRpcGeneration(rpcGeneration: number): void {
    if (rpcGeneration !== this.rpcGeneration) {
      throw new Error('Ethereum network changed during history refresh');
    }
  }

  /** Hash of the canonical block holding the transaction, or null when the chain doesn't have it. */
  private async findCanonicalBlockHash(hash: string): Promise<string | null> {
    const receipt = await this.readWithFallback(provider => provider.getTransactionReceipt(hash));
    return receipt?.blockHash.toLowerCase() ?? null;
  }

  async estimateFee(_to: string, _amount?: string, options?: ChainSendOptions): Promise<ChainFeeEstimate[]> {
    if (!this.provider) throw new Error('Provider not initialized');
    const network = this.network;
    const requestedTokenAddress = this.resolveRequestedTokenAddress(options);
    if ((options?.tokenSymbol || options?.tokenAddress) && !requestedTokenAddress) {
      throw new Error(`${options?.tokenSymbol ?? 'Token'} is unavailable on this network`);
    }

    const feeFiatCurrency = pricingCurrency(preferenceManager.get().fiatCurrency);
    const feeVsCurrency = feeFiatCurrency.toLowerCase();
    const [feeData, latestBlock, ethPriceUsd, recentFeeMarket, rpcPriorityFee] = await Promise.all([
      this.provider.getFeeData(),
      this.provider.getBlock('latest'),
      assetPriceService.getUsdPrices(['ethereum'], feeVsCurrency).then(p => p.ethereum ?? 0),
      this.getRecentFeeMarket(),
      this.getRpcPriorityFee(),
    ]);

    const gasLimit = options?.gasLimit
      ? this.parsePositiveBigInt(options.gasLimit, 'gas limit')
      : requestedTokenAddress
        ? BigInt(65000)
        : BigInt(21000);

    const tiers = [
      { name: 'Slow', speed: 'slow', numerator: BigInt(9), denominator: BigInt(10) },
      { name: 'Medium', speed: 'medium', numerator: BigInt(1), denominator: BigInt(1) },
      { name: 'Fast', speed: 'fast', numerator: BigInt(115), denominator: BigInt(100) },
    ] as const;

    const baseFeePerGas = recentFeeMarket?.baseFeePerGas ?? latestBlock?.baseFeePerGas ?? null;
    if (baseFeePerGas && baseFeePerGas > BigInt(0)) {
      const prioritySuggestion = feeData.maxPriorityFeePerGas ?? rpcPriorityFee ?? BigInt(0);
      let priorityTips =
        recentFeeMarket?.priorityTips ??
        ([
          prioritySuggestion / BigInt(2),
          prioritySuggestion,
          prioritySuggestion > BigInt(0)
            ? this.applyMultiplier(prioritySuggestion, BigInt(3), BigInt(2))
            : baseFeePerGas / BigInt(10),
        ] as const);

      if (priorityTips.every(priorityTip => priorityTip === BigInt(0))) {
        priorityTips = [BigInt(0), BigInt(0), baseFeePerGas / BigInt(10)] as const;
      }

      return tiers.map((tier, index) => {
        const priorityTip = priorityTips[index];
        const effectiveGasPrice = baseFeePerGas + priorityTip;
        const fallbackMaxFeePerGas = baseFeePerGas * BigInt(2) + priorityTip;
        const suggestedMaxFeePerGas = feeData.maxFeePerGas
          ? this.applyMultiplier(feeData.maxFeePerGas, tier.numerator, tier.denominator)
          : BigInt(0);
        const maxFeePerGas = this.maxBigInt(fallbackMaxFeePerGas, suggestedMaxFeePerGas, effectiveGasPrice);
        const reserveFeeWei = maxFeePerGas * gasLimit;
        const displayFeeWei = effectiveGasPrice * gasLimit;
        const reserveFeeEth = parseFloat(ethers.formatEther(reserveFeeWei));
        const displayFeeEth = parseFloat(ethers.formatEther(displayFeeWei));

        return {
          name: tier.name,
          speed: tier.speed,
          // Reserve the safer max-fee cap for balance checks / send-max.
          fee: reserveFeeEth,
          // Display the effective fee users are likely to pay, not the cap.
          fiatAmount: ethPriceUsd > 0 ? displayFeeEth * ethPriceUsd : undefined,
          fiatCurrency: feeFiatCurrency,
          rateValue: parseFloat(ethers.formatUnits(effectiveGasPrice, 'gwei')),
          rateUnit: 'gwei',
          sendOptions: {
            gasLimit: gasLimit.toString(),
            maxFeePerGasWei: maxFeePerGas.toString(),
            maxPriorityFeePerGasWei: priorityTip.toString(),
            ...(options?.tokenSymbol ? { tokenSymbol: options.tokenSymbol } : {}),
            ...(requestedTokenAddress ? { tokenAddress: requestedTokenAddress } : {}),
            network,
          },
          minerTip: 0,
          timeEstimate: 1,
        };
      });
    }

    const baseGasPrice = feeData.gasPrice ?? BigInt(0);
    if (baseGasPrice <= BigInt(0)) {
      throw new Error('Unable to estimate Ethereum network fee');
    }

    return tiers.map(tier => {
      const gasPrice = this.applyMultiplier(baseGasPrice, tier.numerator, tier.denominator);
      const feeWei = gasPrice * gasLimit;
      const feeEth = parseFloat(ethers.formatEther(feeWei));

      return {
        name: tier.name,
        speed: tier.speed,
        fee: feeEth,
        fiatAmount: ethPriceUsd > 0 ? feeEth * ethPriceUsd : undefined,
        fiatCurrency: feeFiatCurrency,
        rateValue: parseFloat(ethers.formatUnits(gasPrice, 'gwei')),
        rateUnit: 'gwei',
        sendOptions: {
          gasLimit: gasLimit.toString(),
          gasPriceWei: gasPrice.toString(),
          ...(options?.tokenSymbol ? { tokenSymbol: options.tokenSymbol } : {}),
          ...(requestedTokenAddress ? { tokenAddress: requestedTokenAddress } : {}),
          network,
        },
        minerTip: 0,
        timeEstimate: 1,
      };
    });
  }

  /**
   * Max sendable amount for the fee tier in `options`.
   *
   * Done entirely in wei: a node rejects the transaction unless
   * `value + gasLimit * maxFeePerGas <= balance`, so netting the fee off a float balance and
   * re-rounding the result to display precision can overshoot by a few hundred gwei and get
   * the send bounced as "insufficient funds".
   */
  async estimateMaxSend(_to: string, options?: ChainSendOptions): Promise<ChainMaxSendEstimate> {
    if (!this.provider) throw new Error('Provider not initialized');

    const tokenAddress = this.resolveRequestedTokenAddress(options);
    if ((options?.tokenSymbol || options?.tokenAddress) && !tokenAddress) {
      throw new Error(`${options?.tokenSymbol ?? 'Token'} is unavailable on this network`);
    }

    const address = this.getReceivingAddress();
    const gasLimit = options?.gasLimit
      ? this.parsePositiveBigInt(options.gasLimit, 'gas limit')
      : BigInt(tokenAddress ? 65000 : 21000);
    const reserveWei = (await this.resolveReserveGasPriceWei(options)) * gasLimit;
    const fee = parseFloat(ethers.formatEther(reserveWei));

    if (tokenAddress) {
      // Gas is paid in ETH, so the whole token balance is sendable.
      const contract = new ethers.Contract(tokenAddress, ERC20_ABI, this.provider);
      const definedDecimals = this.getErc20TokenDefinition(options?.tokenSymbol)?.decimals;
      const [rawBalance, decimals] = await Promise.all([
        contract.balanceOf(address) as Promise<bigint>,
        definedDecimals === undefined ? (contract.decimals() as Promise<number>) : Promise.resolve(definedDecimals),
      ]);
      const amountString = ethers.formatUnits(rawBalance, Number(decimals));
      return { amount: parseFloat(amountString), amountString, fee };
    }

    const balanceWei = await this.provider.getBalance(address);
    const maxWei = balanceWei > reserveWei ? balanceWei - reserveWei : BigInt(0);
    const amountString = ethers.formatEther(maxWei);
    return { amount: parseFloat(amountString), amountString, fee };
  }

  /** Per-gas price the balance must cover up front — the EIP-1559 cap, not the effective price. */
  private async resolveReserveGasPriceWei(options?: ChainSendOptions): Promise<bigint> {
    if (options?.maxFeePerGasWei) {
      return this.parsePositiveBigInt(options.maxFeePerGasWei, 'max fee per gas');
    }

    if (options?.gasPriceWei) {
      return this.parsePositiveBigInt(options.gasPriceWei, 'gas price');
    }

    const feeData = await this.provider!.getFeeData();
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
    if (!gasPrice || gasPrice <= BigInt(0)) {
      throw new Error('Unable to estimate Ethereum network fee');
    }

    return gasPrice;
  }

  async sendPayment(
    to: string,
    amount: string, // amount in display units (ETH or token display amount)
    options?: ChainSendOptions,
  ): Promise<string> {
    if (!this.provider || !this.hdNode) throw new Error('Not initialized');
    // A send runs only on the network it was quoted on, so a Sepolia quote can never spend mainnet ETH.
    if (options?.network !== this.network) {
      throw new Error('This send does not match the active Ethereum network');
    }
    this.assertSendableRecipient(to);

    // Keeps ethers' default timeout: a broadcast that times out after the node accepted it invites a duplicate send.
    const sendProvider = this.createProvider(this.rpcUrls[this.rpcUrlIndex]);
    const wallet = this.hdNode.deriveChild(this.activeAddressIndex).connect(sendProvider);
    const normalizedAmount = this.normalizeDisplayAmount(amount);
    const overrides = this.buildTransactionOverrides(options);

    // Check if sending ETH or Token
    const tokenAddress = this.resolveRequestedTokenAddress(options);
    if ((options?.tokenSymbol || options?.tokenAddress) && !tokenAddress) {
      throw new Error(`${options?.tokenSymbol ?? 'Token'} is unavailable on this network`);
    }

    let tx;
    if (tokenAddress) {
      // ERC-20 Transfer
      const listedDecimals = this.getErc20TokenDefinition(options?.tokenSymbol)?.decimals;
      if (listedDecimals === undefined) {
        throw new Error(`${options?.tokenSymbol ?? 'Token'} has no listed decimals`);
      }
      const contract = new ethers.Contract(tokenAddress, ERC20_ABI, wallet);
      const amountInBaseUnit = ethers.parseUnits(normalizedAmount, listedDecimals);
      if (amountInBaseUnit <= BigInt(0)) {
        throw new Error('Amount must be greater than 0');
      }
      tx = await contract.transfer(to, amountInBaseUnit, overrides);
    } else {
      // Native ETH Transfer
      const value = ethers.parseEther(normalizedAmount);
      if (value <= BigInt(0)) {
        throw new Error('Amount must be greater than 0');
      }

      tx = await wallet.sendTransaction({
        to,
        value,
        ...overrides,
      });
    }

    return tx.hash;
  }

  private applyMultiplier(value: bigint, numerator: bigint, denominator: bigint): bigint {
    return (value * numerator + denominator - BigInt(1)) / denominator;
  }

  private parsePositiveBigInt(value: string, fieldName: string): bigint {
    if (!/^\d+$/.test(value)) {
      throw new Error(`Invalid ${fieldName}`);
    }

    const parsedValue = BigInt(value);
    if (parsedValue <= BigInt(0)) {
      throw new Error(`${fieldName[0].toUpperCase() + fieldName.slice(1)} must be greater than 0`);
    }

    return parsedValue;
  }

  private parseNonNegativeBigInt(value: string, fieldName: string): bigint {
    if (!/^\d+$/.test(value)) {
      throw new Error(`Invalid ${fieldName}`);
    }

    return BigInt(value);
  }

  private async getRpcPriorityFee(): Promise<bigint | null> {
    if (!this.provider) {
      return null;
    }

    try {
      const rpcPriorityFee = (await this.provider.send('eth_maxPriorityFeePerGas', [])) as string;
      return this.parseOptionalRpcBigInt(rpcPriorityFee);
    } catch {
      return null;
    }
  }

  private async getRecentFeeMarket(): Promise<{
    baseFeePerGas: bigint;
    priorityTips: readonly [bigint, bigint, bigint];
  } | null> {
    if (!this.provider) {
      return null;
    }

    try {
      const feeHistory = (await this.provider.send('eth_feeHistory', ['0x5', 'latest', [10, 50, 90]])) as {
        baseFeePerGas?: string[];
        reward?: string[][];
      };

      if (!Array.isArray(feeHistory.baseFeePerGas) || feeHistory.baseFeePerGas.length === 0) {
        return null;
      }

      const baseFeePerGas = this.parseOptionalRpcBigInt(feeHistory.baseFeePerGas[feeHistory.baseFeePerGas.length - 1]);
      if (baseFeePerGas === null || baseFeePerGas <= BigInt(0)) {
        return null;
      }

      const reward = Array.isArray(feeHistory.reward) ? feeHistory.reward : [];
      const priorityTips = [
        this.averageRpcHexValues(reward.map(values => values?.[0])),
        this.averageRpcHexValues(reward.map(values => values?.[1])),
        this.averageRpcHexValues(reward.map(values => values?.[2])),
      ] as const;

      return { baseFeePerGas, priorityTips };
    } catch {
      return null;
    }
  }

  private averageRpcHexValues(values: Array<string | undefined>): bigint {
    let total = BigInt(0);
    let count = BigInt(0);

    values.forEach(value => {
      const parsedValue = this.parseOptionalRpcBigInt(value);
      if (parsedValue !== null) {
        total += parsedValue;
        count += BigInt(1);
      }
    });

    if (count === BigInt(0)) {
      return BigInt(0);
    }

    return (total + count - BigInt(1)) / count;
  }

  private parseOptionalRpcBigInt(value?: string | null): bigint | null {
    if (!value) {
      return null;
    }

    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }

  private maxBigInt(...values: bigint[]): bigint {
    return values.reduce((maxValue, value) => (value > maxValue ? value : maxValue), BigInt(0));
  }

  private buildTransactionOverrides(options?: ChainSendOptions): ethers.TransactionRequest {
    const overrides: ethers.TransactionRequest = {};
    if (!options) return overrides;

    if (options.gasLimit) {
      overrides.gasLimit = this.parsePositiveBigInt(options.gasLimit, 'gas limit');
    }

    const hasMaxFee = options.maxFeePerGasWei !== undefined;
    const hasMaxPriorityFee = options.maxPriorityFeePerGasWei !== undefined;

    if (hasMaxFee !== hasMaxPriorityFee) {
      throw new Error('Incomplete Ethereum fee options');
    }

    if (hasMaxFee && hasMaxPriorityFee) {
      const maxFeePerGas = this.parsePositiveBigInt(options.maxFeePerGasWei!, 'max fee per gas');
      const maxPriorityFeePerGas = this.parseNonNegativeBigInt(
        options.maxPriorityFeePerGasWei!,
        'max priority fee per gas',
      );

      if (maxPriorityFeePerGas > maxFeePerGas) {
        throw new Error('Max priority fee per gas cannot exceed max fee per gas');
      }

      overrides.maxFeePerGas = maxFeePerGas;
      overrides.maxPriorityFeePerGas = maxPriorityFeePerGas;
      return overrides;
    }

    if (options.gasPriceWei) {
      overrides.gasPrice = this.parsePositiveBigInt(options.gasPriceWei, 'gas price');
    }

    return overrides;
  }

  private normalizeDisplayAmount(amount: string): string {
    const trimmedAmount = amount.trim();
    if (trimmedAmount.startsWith('.')) {
      return `0${trimmedAmount}`;
    }

    if (trimmedAmount.endsWith('.')) {
      return trimmedAmount.slice(0, -1);
    }

    return trimmedAmount;
  }

  private getHistoryScope(options?: ChainTransactionHistoryOptions): {
    chain: ChainType;
    network: Network;
    address: string;
    assetKey?: string;
  } {
    return {
      chain: this.chainType,
      network: this.network,
      address: this.getReceivingAddress(),
      assetKey: options?.tokenSymbol?.toLowerCase(),
    };
  }

  private getBalanceScope(address: string): {
    chain: ChainType;
    network: Network;
    address: string;
  } {
    return {
      chain: this.chainType,
      network: this.network,
      address,
    };
  }

  private resolveTokenContractAddress(tokenSymbol?: string): string | undefined {
    const tokenDefinition = this.getErc20TokenDefinition(tokenSymbol);
    return tokenDefinition?.contracts[this.network] || undefined;
  }

  private resolveRequestedTokenAddress(options?: ChainSendOptions): string | undefined {
    if (!options) {
      return undefined;
    }

    const listedAddress = this.resolveTokenContractAddress(options.tokenSymbol);
    if (!options.tokenAddress) {
      return listedAddress;
    }

    if (!listedAddress || !isSameAddress(options.tokenAddress, listedAddress)) {
      throw new Error('Token contract does not match the token list');
    }

    return listedAddress;
  }

  private assertSendableRecipient(to: string): void {
    const isHexAddress = ethers.isHexString(to, 20) && ethers.isAddress(to);
    if (!isHexAddress) {
      throw new Error('Recipient is not a valid Ethereum address');
    }

    if (isSameAddress(to, ethers.ZeroAddress)) {
      throw new Error('Cannot send to the zero address');
    }

    const tokenContracts = this.getSupportedErc20Tokens().flatMap(token => Object.values(token.contracts));
    if (tokenContracts.some(contract => isSameAddress(to, contract))) {
      throw new Error('Cannot send to a token contract');
    }
  }

  /** Rejects if any token read fails, so a failed read never shows up as a zero balance. */
  private async getErc20Balances(
    provider: ethers.JsonRpcProvider,
    address: string,
    priceByAssetId: Record<string, number>,
  ): Promise<NonNullable<ChainBalance['tokens']>> {
    const tokenEntries = await Promise.all(
      this.getSupportedErc20Tokens().map(async tokenDefinition => {
        const contractAddress = tokenDefinition.contracts[this.network];
        const fiatRate = tokenDefinition.coingeckoId ? priceByAssetId[tokenDefinition.coingeckoId] : undefined;
        let balance = 0;
        let decimals = tokenDefinition.decimals ?? 18;

        if (contractAddress) {
          const contract = new ethers.Contract(contractAddress, ERC20_ABI, provider);
          const [rawBalance, onChainDecimals] = await Promise.all([
            contract.balanceOf(address) as Promise<bigint>,
            tokenDefinition.decimals === undefined
              ? (contract.decimals() as Promise<number>)
              : Promise.resolve(tokenDefinition.decimals),
          ]);
          decimals = Number(onChainDecimals);
          balance = parseFloat(ethers.formatUnits(rawBalance, decimals));
        }

        return [
          tokenDefinition.symbol,
          {
            symbol: tokenDefinition.symbol,
            balance,
            decimals,
            fiatRate,
            balanceFiat: fiatRate ? balance * fiatRate : undefined,
          },
        ] as const;
      }),
    );

    return Object.fromEntries(tokenEntries);
  }

  private getSupportedErc20Tokens(): Erc20TokenDefinition[] {
    return Object.values(ERC20_TOKEN_DEFINITIONS);
  }

  private getTrackedPriceIds(): string[] {
    const tokenPriceIds = this.getSupportedErc20Tokens()
      .map(tokenDefinition => tokenDefinition.coingeckoId)
      .filter((assetId): assetId is string => typeof assetId === 'string' && assetId.length > 0);

    return ['ethereum', ...tokenPriceIds];
  }

  private getErc20TokenDefinition(tokenSymbol?: string): Erc20TokenDefinition | undefined {
    if (!tokenSymbol) {
      return undefined;
    }

    return ERC20_TOKEN_DEFINITIONS[tokenSymbol.toUpperCase()];
  }
}
