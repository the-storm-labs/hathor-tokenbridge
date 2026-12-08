import { BRIDGE_NORMALISED_DECIMALS, toEvmAmount } from '../domain/amounts';
import { InvalidTransactionError, TransferNotReadyError, UnknownTokenError } from '../domain/errors';
import { DEFAULT_HARD_STOP, describeHardStop, exceededHardStop } from '../domain/hardStop';
import type { HardStopConfig } from '../domain/hardStop';
import { HathorTxIdEncoding, deriveEvmOriginIdentity } from '../domain/hathorOrigin';
import { readDestination } from '../domain/bridgePayload';
import { balanceOf, readBridgedToken, transactionEffect } from '../domain/tokenData';
import { TransactionType } from '../domain/transactionTypes';
import { validateMeltProposal, validateOriginTransaction } from '../domain/validation/proposals';
import type { ValidationResult } from '../domain/validation/proposals';
import type { AllowTokensPort, BridgePort, TokenMapping } from '../ports/BridgePort';
import type { ProposalIdentity } from '../ports/HathorFederationPort';
import type { DecodedTx } from '../domain/types';
import type { HathorWalletPort, HistoryEntry } from '../ports/HathorWalletPort';
import type { LoggerPort } from '../ports/LoggerPort';
import { shouldGrowAuthorityPool } from './authorityPool';
import { decodeProposal } from './decodeProposal';
import type { EvmVoter } from './EvmVoter';
import type { ProposalCoordinator, ProposalStrategy } from './ProposalCoordinator';

/**
 * Moves a transfer that started on Hathor over to the EVM side.
 *
 * Two shapes, again decided by where the token is native. A token native to the EVM chain arrived
 * on Hathor as minted supply, so it is melted there before being released on the EVM side - two
 * steps, and the vote only happens once the melt has settled. A token native to Hathor is simply
 * locked in the multisig, so the vote is the whole job.
 *
 * Replaces HathorBroker, which reached this second case by constructing a whole FederatorHTR just
 * to borrow its _voteTransaction method.
 */
export interface HathorToEvmFlowDeps {
  readonly wallet: HathorWalletPort;
  readonly bridge: BridgePort;
  readonly allowTokens: AllowTokensPort;
  readonly coordinator: ProposalCoordinator;
  readonly voter: EvmVoter;
  readonly logger: LoggerPort;
  readonly evmChainId: number;
  readonly hathorChainId: number;
  readonly inputLockTtlMs: number;
  /** Confirmations required before acting, multiplied by this federator's order. */
  readonly minConfirmations: number;
  readonly multisigOrder: number;
  /** HATHOR_AUTHORITY_POOL_TARGET: melt authorities to grow the multisig's pool to; 0 = off. */
  readonly authorityPoolTarget?: number | undefined;
  /** Per-token ceilings above which nothing is processed. Defaults to mainnet's. */
  readonly hardStop?: HardStopConfig | undefined;
}

/** A transfer out of Hathor, as read off the transaction that deposited the funds. */
export interface HathorTransfer {
  readonly hathorSenderAddress: string;
  readonly evmReceiverAddress: string;
  readonly hathorAmount: bigint;
  readonly hathorTokenAddress: string;
  readonly hathorTxId: string;
}

/** What a transaction at the multisig turned out to be. */
type DepositReading =
  | { readonly status: 'deposit'; readonly transfer: HathorTransfer }
  /** Could still become a deposit: not confirmed deeply enough yet. */
  | { readonly status: 'not-ready'; readonly reason: string }
  /** Will never be one. */
  | { readonly status: 'not-a-deposit'; readonly reason: string };

export class HathorToEvmFlow {
  private readonly deps: HathorToEvmFlowDeps;

  constructor(deps: HathorToEvmFlowDeps) {
    this.deps = deps;
  }

  /**
   * Handles a transaction that arrived at the bridge's multisig.
   *
   * @returns whether the transaction is done with - false means "come back to it", which for the
   *          history replay means its progress cursor must not advance past it.
   */
  async handleIncoming(tx: HistoryEntry): Promise<boolean> {
    const { logger, minConfirmations, multisigOrder } = this.deps;

    // Each federator waits longer than the one before it, so they do not all race to propose.
    const reading = await this.readDeposit(tx, tx.txId, minConfirmations * multisigOrder);
    if (reading.status === 'not-ready') {
      logger.info(reading.reason);
      return false;
    }
    if (reading.status === 'not-a-deposit') {
      logger.info(reading.reason);
      return true;
    }

    return this.transfer(reading.transfer, 'history');
  }

  /**
   * Reads a transaction as a deposit into the bridge: who sent how much of which token, and where
   * on the EVM side it is headed. Everything a transfer is later proposed, signed or voted with
   * comes out of here, from the transaction itself - whichever way the flow was entered.
   *
   * An unreadable transaction is not a failure here, it is a verdict: this runs over everything
   * the multisig touches, and most of that is not a bridge request. The federation's own mints,
   * melts and transfers are the clearest case - they are funded by the multisig and return change
   * to it, and must never be read back in as somebody's deposit.
   *
   * @param requiredConfirmations how deep the transaction must be. Never less than one block is
   *        accepted, whatever is asked for: until a block confirms a transaction, the network has
   *        not settled whether it stands.
   */
  private async readDeposit(tx: DecodedTx, txId: string, requiredConfirmations: number): Promise<DepositReading> {
    const { wallet } = this.deps;
    const notADeposit = (reason: string): DepositReading => ({ status: 'not-a-deposit', reason });

    const required = Math.max(1, requiredConfirmations);
    const confirmations = await wallet.getConfirmationCount(txId);
    if (confirmations < required) {
      return {
        status: 'not-ready',
        reason: `Transaction ${txId} has ${confirmations} of ${required} confirmations; waiting.`,
      };
    }

    const origin = validateOriginTransaction(tx);
    if (!origin.valid) {
      return notADeposit(`Ignoring ${txId}: ${origin.reason}`);
    }

    for (const input of tx.inputs) {
      const address = input.decoded.address;
      if (address !== undefined && (await wallet.isOwnAddress(address))) {
        return notADeposit(`Transaction ${txId} is funded by the multisig itself; it is not a deposit.`);
      }
    }

    // Read the funds as they were recorded, spent or not: by the time history is replayed the
    // outputs may already have been consumed by the melt this very flow created.
    let token: ReturnType<typeof readBridgedToken>;
    try {
      token = readBridgedToken(tx.inputs, tx.outputs, { requireUnspent: false });
    } catch (error) {
      if (error instanceof InvalidTransactionError) {
        return notADeposit(`Transaction ${txId} is not a bridge request: ${error.message}`);
      }
      throw error;
    }
    if (!token) {
      return notADeposit(`Transaction ${txId} moves no custom token into the multisig; nothing to do.`);
    }

    if (!(await wallet.isOwnAddress(token.receiverAddress))) {
      return notADeposit(`Transaction ${txId} pays ${token.receiverAddress}, which is not ours; ignoring.`);
    }

    let destination: string | undefined;
    try {
      destination = readDestination(tx);
    } catch (error) {
      // More than one destination. Nothing about that changes on a later look.
      return notADeposit(`Transaction ${txId} is not a bridge request: ${(error as Error).message}`);
    }
    if (!destination) {
      return notADeposit(`Transaction ${txId} carries no EVM destination; nothing to do.`);
    }

    return {
      status: 'deposit',
      transfer: {
        hathorSenderAddress: token.senderAddress,
        evmReceiverAddress: destination,
        hathorAmount: token.amount,
        hathorTokenAddress: token.tokenAddress,
        hathorTxId: txId,
      },
    };
  }

  /**
   * Checks a transfer another federator announced on the coordination contract against the
   * Hathor transaction it names, and returns the transfer as that transaction states it.
   *
   * The announcement is only a pointer. It is honoured when the transaction it points at is a
   * deposit and says the same thing field for field; from then on the announcement's own fields
   * are not used again.
   *
   * @returns the transfer, or undefined when the announcement is not backed by the transaction -
   *          which has been logged, and is final.
   * @throws TransferNotReadyError when this wallet does not know the transaction yet, or it is
   *         not confirmed deeply enough.
   */
  private async confirmAnnounced(claimed: HathorTransfer): Promise<HathorTransfer | undefined> {
    const { wallet, logger, minConfirmations } = this.deps;

    const tx = await wallet.getTransaction(claimed.hathorTxId);
    if (!tx) {
      throw new TransferNotReadyError(`Origin transaction ${claimed.hathorTxId} is unknown to this wallet or voided.`);
    }

    const reading = await this.readDeposit(tx, claimed.hathorTxId, minConfirmations);
    if (reading.status === 'not-ready') {
      throw new TransferNotReadyError(reading.reason);
    }
    if (reading.status === 'not-a-deposit') {
      logger.error(`Ignoring a federation event naming ${claimed.hathorTxId}. ${reading.reason}`);
      return undefined;
    }

    const actual = reading.transfer;
    const differs = (
      ['hathorTokenAddress', 'hathorAmount', 'hathorSenderAddress', 'evmReceiverAddress'] as const
    ).filter((field) => actual[field] !== claimed[field]);
    if (differs.length > 0) {
      logger.error(
        `Ignoring a federation event naming ${claimed.hathorTxId}: it does not match that transaction ` +
          `(${differs.map((field) => `${field} is ${actual[field]}, event says ${claimed[field]}`).join('; ')}).`,
      );
      return undefined;
    }

    return actual;
  }

  /** The bridge's mapping for a deposited token, or undefined - logged - when it has none. */
  private async mappingFor(transfer: HathorTransfer): Promise<TokenMapping | undefined> {
    try {
      return await this.deps.bridge.mappingByHathorToken(transfer.hathorTokenAddress);
    } catch (error) {
      if (error instanceof UnknownTokenError) {
        this.deps.logger.info(`Transaction ${transfer.hathorTxId} moves a token the bridge does not list; ignoring.`);
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Re-enters the melt of a transfer another federator has proposed or signed, so this federator
   * does whatever step is now outstanding.
   *
   * Only a token native to the EVM chain is ever coordinated this way. A Hathor-native token has
   * no proposal - its release is voted straight from the wallet's history - so an event claiming
   * one is not acted on.
   */
  async advanceMelt(claimed: HathorTransfer): Promise<boolean> {
    const transfer = await this.confirmAnnounced(claimed);
    if (!transfer) {
      return true;
    }
    return this.transfer(transfer, 'federation-event');
  }

  private async transfer(params: HathorTransfer, enteredFrom: 'history' | 'federation-event'): Promise<boolean> {
    const { allowTokens, logger, evmChainId, coordinator } = this.deps;

    const mapping = await this.mappingFor(params);
    if (!mapping) {
      return true;
    }
    if (this.hardStopped(params, mapping)) {
      return true;
    }
    const isEvmNative = mapping.originChainId === evmChainId;
    const evmAmount = await this.toEvmAmount(params.hathorAmount, mapping);

    const limits = await allowTokens.getLimits(mapping.evmTokenContract);
    if (evmAmount < limits.min) {
      logger.info(
        `Transaction ${params.hathorTxId} moves ${evmAmount} of ${mapping.evmToken}, below the ` +
          `minimum of ${limits.min}; ignoring.`,
      );
      return true;
    }

    if (!isEvmNative) {
      if (enteredFrom !== 'history') {
        logger.warn(
          `Ignoring a federation event for ${params.hathorTxId}: ${mapping.hathorToken} is native to Hathor, ` +
            'and such a transfer is settled from the wallet history alone.',
        );
        return true;
      }
      // Native to Hathor: the funds sit in the multisig, and releasing them on the EVM side is
      // the whole transfer.
      return this.vote(params, mapping, evmAmount, 'text');
    }

    // Native to the EVM chain: burn the Hathor-side supply first. The vote follows once the melt
    // has settled, via settleMeltedTransfer.
    const identity: ProposalIdentity = {
      originalTokenAddress: params.hathorTokenAddress,
      transactionHash: params.hathorTxId,
      value: params.hathorAmount,
      sender: params.hathorSenderAddress,
      receiver: params.evmReceiverAddress,
      transactionType: TransactionType.MELT,
    };

    return coordinator.coordinate(identity, this.meltStrategy(params, mapping));
  }

  /**
   * Casts the EVM vote for a transfer whose melt has settled. Driven by the ProposalSent event
   * rather than by the melt call, because the melt only counts once it is on chain.
   *
   * The event says a melt happened; this checks that it did. The deposit is read back from Hathor
   * as for any other announcement, and the melt it names must be a transaction this wallet knows
   * that destroyed that amount of that token.
   *
   * @param meltTxId the Hathor transaction the event names as the melt.
   */
  async settleMeltedTransfer(claimed: HathorTransfer, meltTxId: string): Promise<boolean> {
    const { wallet, logger, evmChainId } = this.deps;

    const transfer = await this.confirmAnnounced(claimed);
    if (!transfer) {
      return true;
    }

    const mapping = await this.mappingFor(transfer);
    if (!mapping) {
      return true;
    }
    if (mapping.originChainId !== evmChainId) {
      logger.warn(
        `Ignoring a melt reported for ${transfer.hathorTxId}: ${mapping.hathorToken} is native to Hathor and is ` +
          'never melted.',
      );
      return true;
    }
    if (this.hardStopped(transfer, mapping)) {
      return true;
    }

    const melt = await wallet.getTransaction(meltTxId);
    if (!melt) {
      throw new TransferNotReadyError(`Melt transaction ${meltTxId} is unknown to this wallet or voided.`);
    }
    const effect = transactionEffect(melt);
    const melted = -balanceOf(effect, transfer.hathorTokenAddress);
    if (!effect.canMelt.has(transfer.hathorTokenAddress) || melted !== transfer.hathorAmount) {
      logger.error(
        `Ignoring a melt reported for ${transfer.hathorTxId}: transaction ${meltTxId} melts ${melted} of ` +
          `${transfer.hathorTokenAddress}, not the ${transfer.hathorAmount} that was deposited.`,
      );
      return true;
    }

    const evmAmount = await this.toEvmAmount(transfer.hathorAmount, mapping);
    return this.vote(transfer, mapping, evmAmount, 'bytes');
  }

  /**
   * Refuses a transfer above the per-token ceiling - no melt proposal, signature, push or vote.
   * Checked in `transfer` and `settleMeltedTransfer`, which are the only ways into `vote` and the
   * melt coordination.
   */
  private hardStopped(params: { hathorAmount: bigint; hathorTxId: string }, mapping: TokenMapping): boolean {
    const limit = exceededHardStop(mapping, params.hathorAmount, this.deps.hardStop ?? DEFAULT_HARD_STOP);
    if (!limit) {
      return false;
    }
    this.deps.logger.error(
      `HARD STOP: transfer ${params.hathorTxId} moves ${params.hathorAmount} (Hathor units) of ` +
        `${mapping.hathorToken}, above the ${describeHardStop(limit)} ceiling. Not processing it; ` +
        `it needs manual review.`,
    );
    return true;
  }

  private async vote(
    params: { hathorSenderAddress: string; evmReceiverAddress: string; hathorTxId: string },
    mapping: TokenMapping,
    evmAmount: bigint,
    txIdEncoding: HathorTxIdEncoding,
  ): Promise<boolean> {
    const origin = deriveEvmOriginIdentity(params.hathorSenderAddress, params.hathorTxId, txIdEncoding);

    return this.deps.voter.vote({
      originalTokenAddress: mapping.evmToken,
      sender: origin.sender,
      receiver: params.evmReceiverAddress,
      amount: evmAmount,
      blockHash: origin.idHash,
      transactionHash: origin.idHash,
      logIndex: origin.logIndex,
      originChainId: this.deps.hathorChainId,
      destinationChainId: this.deps.evmChainId,
    });
  }

  private meltStrategy(transfer: HathorTransfer, mapping: TokenMapping): ProposalStrategy {
    const { wallet, logger, inputLockTtlMs, minConfirmations, authorityPoolTarget = 0 } = this.deps;
    const hathorTxId = transfer.hathorTxId;

    return {
      build: async (identity) =>
        wallet.createMeltProposal({
          token: mapping.hathorToken,
          amount: identity.value,
          markInputsAsUsed: true,
          inputLockTtlMs,
          fixedAddress: await wallet.getAddressAtIndex(0),
          extraAuthority: await shouldGrowAuthorityPool(
            wallet,
            logger,
            mapping.hathorToken,
            'melt',
            authorityPoolTarget,
          ),
        }),

      validate: async (txHex, identity): Promise<ValidationResult> => {
        // The transaction being melted against must still exist and still be valid: a voided one
        // means the funds never really arrived.
        const originTx = await wallet.getTransaction(hathorTxId);
        if (!originTx) {
          return {
            valid: false,
            reason: `Origin transaction ${hathorTxId} is unknown or voided.`,
            retryable: true,
          };
        }

        // Read again rather than carried over from whoever entered the flow: this runs before
        // proposing, before signing and before pushing, and the deposit has to hold at each.
        const reading = await this.readDeposit(originTx, hathorTxId, minConfirmations);
        if (reading.status !== 'deposit') {
          return { valid: false, reason: reading.reason, retryable: reading.status === 'not-ready' };
        }

        const deposit = reading.transfer;
        if (
          identity.transactionHash !== hathorTxId ||
          identity.originalTokenAddress !== deposit.hathorTokenAddress ||
          identity.value !== deposit.hathorAmount ||
          identity.sender !== deposit.hathorSenderAddress ||
          identity.receiver !== deposit.evmReceiverAddress
        ) {
          return {
            valid: false,
            reason: `The proposal's token, amount, sender or receiver is not what origin transaction ${hathorTxId} states.`,
          };
        }

        const decoded = await decodeProposal(wallet, txHex);
        if ('refusal' in decoded) {
          return decoded.refusal;
        }
        return validateMeltProposal(decoded.proposal, {
          token: deposit.hathorTokenAddress,
          amount: deposit.hathorAmount,
        });
      },
    };
  }

  /**
   * Converts a Hathor amount into the bridge's internal unit - 18 decimals, always, regardless of
   * what the token itself uses.
   *
   * Both things this feeds speak that unit: the AllowTokens limits are stored in it, and the
   * release path divides a voted amount by `10^(18 - tokenDecimals)` to get back to the token's
   * own scale. Using the token's decimals here instead would vote 10^(18-decimals) too little -
   * a factor of a million for USDC - and would compare every amount against a limit a million
   * times larger, so nothing would ever clear the minimum.
   */
  private async toEvmAmount(hathorAmount: bigint, _mapping: TokenMapping): Promise<bigint> {
    return toEvmAmount(hathorAmount, BRIDGE_NORMALISED_DECIMALS);
  }
}
