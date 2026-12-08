/**
 * The Bridge contract's token registry, and the `Cross` events it emits when funds are locked.
 */

export interface CrossEvent {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly receiver: string;
  readonly sender: string;
  readonly amount: bigint;
  readonly tokenAddress: string;
  readonly originChainId: number;
  readonly destinationChainId: number;
}

/** A token as the bridge knows it on both sides. */
export interface TokenMapping {
  /** The token's address on Hathor. */
  readonly hathorToken: string;
  /** The token's address on the EVM side. */
  readonly evmToken: string;
  /** The chain the token is native to. */
  readonly originChainId: number;
  /**
   * The ERC-20 that actually exists on the EVM side: the one AllowTokens keeps limits for and the
   * one that answers `decimals()`. For an EVM-native token it is `evmToken`; for a Hathor-native one
   * `evmToken` is a pseudo-address (`uidToAddress(uid)`) with no contract behind it, so asking it
   * reads "not allowed" from AllowTokens and fails outright on `decimals()`. Use `evmToken` only
   * where the Bridge itself expects the original address, such as a vote.
   */
  readonly evmTokenContract: string;
}

export interface BridgePort {
  /** Resolves a token given its EVM address. */
  mappingByEvmToken(evmToken: string): Promise<TokenMapping>;
  /** Resolves a token given its Hathor address. */
  mappingByHathorToken(hathorToken: string): Promise<TokenMapping>;
  /** Decimals of the token as deployed on the EVM side. */
  getEvmTokenDecimals(evmToken: string): Promise<number>;
  /** `Cross` events in a block range, bound for the given destination chain. */
  getCrossEvents(fromBlock: number, toBlock: number, destinationChainId: number): Promise<CrossEvent[]>;

  /**
   * Every `Cross` event a transaction emitted, in log order; empty when it emitted none or is not
   * mined.
   *
   * Phrased as "the events of this transaction" rather than "look up the block, then scan it":
   * a proposal validator wants the events, and how the adapter finds them is the adapter's
   * business. All of them, because one transaction may lock funds more than once and a proposal
   * has to be matched against the lock it actually settles.
   */
  findCrossEvents(transactionHash: string): Promise<CrossEvent[]>;
}

export interface TransferLimits {
  readonly allowed: boolean;
  readonly min: bigint;
  readonly mediumAmount: bigint;
  readonly largeAmount: bigint;
}

export interface Confirmations {
  readonly smallAmountConfirmations: number;
  readonly mediumAmountConfirmations: number;
  readonly largeAmountConfirmations: number;
}

/** The AllowTokens contract: per-token limits and the confirmation depths they require. */
export interface AllowTokensPort {
  getLimits(evmToken: string): Promise<TransferLimits>;
  /** The depths this federator waits for before acting first - scaled by its place in the order. */
  getConfirmations(): Promise<Confirmations>;
  /**
   * The depths as the contract states them, unscaled: the least any federator may accept before
   * putting its signature on somebody else's proposal.
   */
  getBaseConfirmations(): Promise<Confirmations>;
}
