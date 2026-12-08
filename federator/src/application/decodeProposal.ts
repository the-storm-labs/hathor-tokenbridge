import type { ValidationResult } from '../domain/validation/proposals';
import type { DecodedTx } from '../domain/types';
import type { HathorWalletPort } from '../ports/HathorWalletPort';
import { WalletOperationError } from '../ports/HathorWalletPort';

/**
 * Decodes a proposal for validation, turning a failure to decode into a verdict.
 *
 * A proposal's hex comes off the coordination contract, written by whichever federator proposed
 * it, so it is input like any other: one that does not parse is an invalid proposal, not a fault
 * in this process. The one case kept apart is the wallet not knowing an output the proposal
 * spends, which is usually the wallet being a moment behind and is reported as retryable.
 */
export async function decodeProposal(
  wallet: HathorWalletPort,
  txHex: string,
): Promise<{ proposal: DecodedTx } | { refusal: ValidationResult }> {
  try {
    return { proposal: await wallet.decodeTxHex(txHex) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      refusal: {
        valid: false,
        reason: `The proposal could not be decoded: ${message}`,
        retryable: error instanceof WalletOperationError,
      },
    };
  }
}
