/**
 * Ceiling on what a single transfer may move, per token. Anything above it is refused outright by
 * every flow - no proposal, no signature, no push, no vote - and needs a human.
 *
 * This is not a validation of the transfer's honesty; the flows do that. It bounds how much any
 * single transfer can move if a validation somewhere is ever wrong.
 *
 * Amounts are in Hathor units - two decimals on every token and every network - so one table
 * serves both directions without depending on the EVM token's decimals.
 */

export interface HardStopLimit {
  readonly symbol: string;
  /** Largest amount allowed, in Hathor units (hundredths of a token). Equal is allowed. */
  readonly maxHathorAmount: bigint;
}

/** The ceilings in force. Built from HARD_STOP_* in the environment; defaults are mainnet's. */
export interface HardStopConfig {
  /** HTR, matched by its Hathor uid (`00`), which is the same on every network. */
  readonly htrMaxHathorAmount: bigint;
  readonly usdcMaxHathorAmount: bigint;
  /** USDC is matched by its EVM contract, since its Hathor uid differs per network. */
  readonly usdcContract: string;
}

const HTR_UID = '00';
/** Native USDC on Arbitrum One. */
export const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

export const DEFAULT_HARD_STOP: HardStopConfig = {
  htrMaxHathorAmount: 400_000_00n,
  usdcMaxHathorAmount: 1_000_00n,
  usdcContract: ARBITRUM_USDC,
};

/** The limit for a token, if it has one. */
export function hardStopLimitFor(
  token: { hathorToken: string; evmTokenContract: string },
  config: HardStopConfig = DEFAULT_HARD_STOP,
): HardStopLimit | undefined {
  if (token.hathorToken === HTR_UID) {
    return { symbol: 'HTR', maxHathorAmount: config.htrMaxHathorAmount };
  }
  if (token.evmTokenContract.toLowerCase() === config.usdcContract.toLowerCase()) {
    return { symbol: 'USDC', maxHathorAmount: config.usdcMaxHathorAmount };
  }
  return undefined;
}

/** The limit exceeded by `hathorAmount` of this token, or undefined if the amount is allowed. */
export function exceededHardStop(
  token: { hathorToken: string; evmTokenContract: string },
  hathorAmount: bigint,
  config: HardStopConfig = DEFAULT_HARD_STOP,
): HardStopLimit | undefined {
  const limit = hardStopLimitFor(token, config);
  return limit && hathorAmount > limit.maxHathorAmount ? limit : undefined;
}

/** A Hathor-unit amount as a token amount: 4000000 -> "40000", 150 -> "1.50". */
export function formatHathorAmount(amount: bigint): string {
  const whole = amount / 100n;
  const cents = amount % 100n;
  return cents === 0n ? `${whole}` : `${whole}.${cents.toString().padStart(2, '0')}`;
}

export function describeHardStop(limit: HardStopLimit): string {
  return `${formatHathorAmount(limit.maxHathorAmount)} ${limit.symbol}`;
}

export function describeHardStopConfig(config: HardStopConfig): string {
  return (
    `HTR <= ${formatHathorAmount(config.htrMaxHathorAmount)}, ` +
    `USDC (${config.usdcContract}) <= ${formatHathorAmount(config.usdcMaxHathorAmount)}`
  );
}
