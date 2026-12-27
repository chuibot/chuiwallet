import type { Network } from '../types/electrum';

/**
 * Supported blockchain types
 */
export enum ChainType {
  Bitcoin = 'bitcoin',
  Ethereum = 'ethereum',
}

/**
 * Balance for a specific chain/token
 */
export interface TokenBalance {
  symbol: string;
  balance: number;
  decimals: number;
  fiatRate?: number;
  balanceFiat?: number;
}

export interface ChainBalance {
  /** Amount in display units (satoshis for BTC, ETH for Ethereum) */
  confirmed: number;
  unconfirmed: number;
  /** Fiat-converted values */
  confirmedFiat: number;
  unconfirmedFiat: number;
  /** Native asset fiat rate (e.g. ETH/USD) when available */
  nativeFiatRate?: number;
  /** Currency nativeFiatRate and the token fiat rates were priced in. */
  fiatCurrency?: string;
  /** For chains with tokens (e.g. ETH has USDT) — balances in display units */
  tokens?: Record<string, TokenBalance>;
}

export interface ChainBalancesResult {
  balances: Partial<Record<ChainType, ChainBalance>>;
  /** Chains whose balance could not be read this time. */
  failedChains: ChainType[];
}

/**
 * Normalized transaction record across chains
 */
export interface ChainTransaction {
  /** Unique within one address's history. A token transaction can emit several transfer events that share its hash. */
  historyId?: string;
  hash: string;
  /** Lowercase hash of the block holding the transaction, used to spot rows from a block orphaned by a reorg. */
  blockHash?: string;
  from: string;
  to: string;
  /** Amount in native smallest unit */
  amount: number;
  /** Fee in native smallest unit */
  fee: number;
  /** Unix timestamp (seconds) */
  timestamp: number;
  confirmations: number;
  status: 'confirmed' | 'pending' | 'failed';
  chain: ChainType;
}

export interface ChainTransactionHistoryOptions {
  /** Optional token symbol for token transfer history on multi-asset chains */
  tokenSymbol?: string;
  /** For EVM history: the network the caller will label the rows with. A read on any other network is refused. */
  network?: Network;
}

/**
 * Fee estimate for a transaction
 */
export interface ChainFeeEstimate {
  /** Display name (e.g. "Standard", "Fast") - maps to 'speed' or 'name' */
  name?: string;
  speed?: string;
  /** Fee in display units */
  fee: number;
  /** Estimated confirmation time description */
  estimatedTime?: string;
  timeEstimate?: number; // numeric estimate in minutes/blocks
  /** Fee in fiat */
  fiatAmount?: number;
  /** Currency fiatAmount was priced in. */
  fiatCurrency?: string;
  /** Chain-specific fee rate metadata (e.g. sat/vB, gwei) */
  rateValue?: number;
  rateUnit?: string;
  /** Adapter-specific options that should be used for sending */
  sendOptions?: ChainSendOptions;
  minerTip?: number;
}

/**
 * Max-sendable amount for a sweep (entire balance to one recipient), with the
 * real on-chain fee already netted off. Only meaningful for chains where the
 * fee is paid out of the same balance being sent (e.g. BTC).
 */
export interface ChainMaxSendEstimate {
  /** Max sendable amount in display units, after the fee */
  amount: number;
  /**
   * The same amount as an exact decimal string. Send this rather than re-formatting `amount`:
   * a float round-trip can round the sweep up past the balance and get the transaction rejected.
   */
  amountString: string;
  /** Fee in display units */
  fee: number;
}

/**
 * Options for sending a transaction
 */
export interface ChainSendOptions {
  quotedFeeSats?: number;
  /** For EVM transactions: gas limit */
  gasLimit?: string;
  /** For BTC: fee rate in sat/vB */
  feeRate?: number;
  /** For EVM transactions: EIP-1559 fee fields (in Wei) */
  maxFeePerGasWei?: string;
  maxPriorityFeePerGasWei?: string;
  /** For legacy EVM transactions: gas price in Wei */
  gasPriceWei?: string;
  /** For ERC-20 transfers resolved by the adapter */
  tokenSymbol?: string;
  /** For ERC-20 transfers */
  tokenAddress?: string;
  /** Sweep the entire spendable balance to `to`, netting the real fee off the amount sent */
  isMax?: boolean;
  /** For EVM transactions: the network the fee was quoted on. A send on any other network is refused. */
  network?: Network;
}

/**
 * Common interface for all blockchain adapters.
 *
 * Each supported chain implements this interface, allowing the rest of the
 * codebase to interact with any chain through a unified API.
 */
export interface IChainAdapter {
  readonly chainType: ChainType;
  /** Ticker symbol, e.g. 'BTC', 'ETH', 'USDT' */
  readonly symbol: string;
  /** Decimal places for display (8 for BTC, 18 for ETH, 6 for USDT) */
  readonly decimals: number;
  /** Human-readable chain name */
  readonly displayName: string;

  // ── Lifecycle ─────────────────────────────────────────────────────

  /** Initialize the adapter for the given network */
  init(network: Network): Promise<void>;

  /** Establish connection to the chain's backend/RPC */
  connect(): Promise<void>;

  /** Tear down connections */
  disconnect(): Promise<void>;

  // ── Address & Account ─────────────────────────────────────────────

  /**
   * Derive an address for the given account and address index.
   *
   * For BTC: uses scriptType-specific derivation.
   * For ETH: uses BIP-44 m/44'/60'/0'/0/{addressIndex}.
   */
  deriveAddress(accountIndex: number, addressIndex: number): string;

  /** Get the current receiving address */
  getReceivingAddress(): string;

  // ── Balance ───────────────────────────────────────────────────────

  /** Fetch the current balance from the network */
  getBalance(): Promise<ChainBalance>;
  /** Optional cached balance snapshot, when the adapter supports it */
  getCachedBalance?(): Promise<ChainBalance | null>;

  // ── Transactions ──────────────────────────────────────────────────

  /** Fetch transaction history */
  getTransactionHistory(options?: ChainTransactionHistoryOptions): Promise<ChainTransaction[]>;
  /** Optional cached transaction history, when the adapter supports it */
  getCachedTransactionHistory?(options?: ChainTransactionHistoryOptions): Promise<ChainTransaction[]>;

  /** Send a payment, returns the transaction hash */
  sendPayment(to: string, amount: string, options?: ChainSendOptions): Promise<string>;

  /** Estimate fees for a transaction */
  estimateFee(to: string, amount?: string, options?: ChainSendOptions): Promise<ChainFeeEstimate[]>;

  /** Compute the true max sendable amount for a sweep, netting the real fee off the balance */
  estimateMaxSend?(to: string, options?: ChainSendOptions): Promise<ChainMaxSendEstimate>;
}
