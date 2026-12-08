import { toBridgeUnit, toEvmAmount, toHathorAmount } from '../domain/amounts';
import { UnknownTokenError } from '../domain/errors';
import { DEFAULT_HARD_STOP, describeHardStop, hardStopLimitFor } from '../domain/hardStop';
import type { HardStopConfig } from '../domain/hardStop';
import { TransactionType } from '../domain/transactionTypes';
import { validateMintProposal, validateTransferProposal } from '../domain/validation/proposals';
import type { ValidationResult } from '../domain/validation/proposals';
import type { AllowTokensPort, BridgePort, CrossEvent, TokenMapping } from '../ports/BridgePort';
import type { EvmChainPort } from '../ports/EvmChainPort';
import type { ProposalIdentity } from '../ports/HathorFederationPort';
import type { HathorWalletPort } from '../ports/HathorWalletPort';
import type { LoggerPort } from '../ports/LoggerPort';
import { shouldGrowAuthorityPool } from './authorityPool';
import { decodeProposal } from './decodeProposal';
import type { ProposalCoordinator, ProposalStrategy } from './ProposalCoordinator';

/**
 * Moves a transfer that started on the EVM side over to Hathor.
 *
 * Which Hathor operation settles it depends on where the token is native. A token native to the
 * EVM chain has no supply on Hathor, so it is minted there; a token native to Hathor was locked in
 * the multisig on its way out and is transferred back.
 *
 * Replaces EvmBroker, which inherited half of this from an abstract Broker that also owned the
 * wallet HTTP calls, the contract factories and the metrics.
 */
export interface EvmToHathorFlowDeps {
  readonly wallet: HathorWalletPort;
  readonly bridge: BridgePort;
  readonly allowTokens: AllowTokensPort;
  /** The chain the Bridge is on, for how deep a `Cross` event sits. */
  readonly chain: EvmChainPort;
  readonly coordinator: ProposalCoordinator;
  readonly logger: LoggerPort;
  readonly evmChainId: number;
  /** The chain id a `Cross` event must name as its destination to be meant for Hathor. */
  readonly hathorChainId: number;
  /** Whether a string is an address on this federation's Hathor network. */
  readonly isValidReceiver: (address: string) => boolean;
  readonly inputLockTtlMs: number;
  /** HATHOR_AUTHORITY_POOL_TARGET: mint authorities to grow the multisig's pool to; 0 = off. */
  readonly authorityPoolTarget?: number | undefined;
  /** Per-token ceilings above which nothing is processed. Defaults to mainnet's. */
  readonly hardStop?: HardStopConfig | undefined;
}

export class EvmToHathorFlow {
  private readonly wallet: HathorWalletPort;
  private readonly bridge: BridgePort;
  private readonly allowTokens: AllowTokensPort;
  private readonly chain: EvmChainPort;
  private readonly coordinator: ProposalCoordinator;
  private readonly logger: LoggerPort;
  private readonly evmChainId: number;
  private readonly hathorChainId: number;
  private readonly isValidReceiver: (address: string) => boolean;
  private readonly inputLockTtlMs: number;
  private readonly authorityPoolTarget: number;
  private readonly hardStop: HardStopConfig;

  constructor(deps: EvmToHathorFlowDeps) {
    this.wallet = deps.wallet;
    this.bridge = deps.bridge;
    this.allowTokens = deps.allowTokens;
    this.chain = deps.chain;
    this.coordinator = deps.coordinator;
    this.logger = deps.logger;
    this.evmChainId = deps.evmChainId;
    this.hathorChainId = deps.hathorChainId;
    this.isValidReceiver = deps.isValidReceiver;
    this.inputLockTtlMs = deps.inputLockTtlMs;
    this.authorityPoolTarget = deps.authorityPoolTarget ?? 0;
    this.hardStop = deps.hardStop ?? DEFAULT_HARD_STOP;
  }

  /**
   * @param evmAmount the amount locked on the EVM side, in that token's own precision.
   */
  async transfer(params: {
    senderAddress: string;
    receiverAddress: string;
    evmAmount: bigint;
    evmTokenAddress: string;
    transactionHash: string;
  }): Promise<boolean> {
    let mapping: TokenMapping;
    try {
      mapping = await this.bridge.mappingByEvmToken(params.evmTokenAddress);
    } catch (error) {
      if (error instanceof UnknownTokenError) {
        this.logger.error(
          `Transfer ${params.transactionHash} names ${params.evmTokenAddress}, a token the bridge does not list. ` +
            'Not processing it.',
        );
        return true;
      }
      throw error;
    }
    const isEvmNative = mapping.originChainId === this.evmChainId;

    // Before anything else, so a transfer above the ceiling is never proposed, signed or pushed.
    // Compared in the token's own precision: converting the amount down could throw on dust.
    const limit = hardStopLimitFor(mapping, this.hardStop);
    if (limit) {
      const decimals = await this.bridge.getEvmTokenDecimals(mapping.evmTokenContract);
      if (params.evmAmount > toEvmAmount(limit.maxHathorAmount, decimals)) {
        this.logger.error(
          `HARD STOP: transfer ${params.transactionHash} moves ${params.evmAmount} of ${params.evmTokenAddress}, ` +
            `above the ${describeHardStop(limit)} ceiling. Not processing it; it needs manual review.`,
        );
        return true;
      }
    }

    // The EVM side takes any string as the destination. One that is not an address can never be
    // paid, so it is set aside here rather than failing inside the wallet on every round.
    if (!this.isValidReceiver(params.receiverAddress)) {
      this.logger.error(
        `Transfer ${params.transactionHash} names "${params.receiverAddress}" as its Hathor destination, which is ` +
          'not an address on this network. Not processing it; it needs manual review.',
      );
      return true;
    }

    const identity: ProposalIdentity = {
      originalTokenAddress: params.evmTokenAddress,
      transactionHash: params.transactionHash,
      value: params.evmAmount,
      sender: params.senderAddress,
      receiver: params.receiverAddress,
      transactionType: isEvmNative ? TransactionType.MINT : TransactionType.TRANSFER,
    };

    this.logger.info(
      `EVM -> Hathor: ${params.evmAmount} of ${params.evmTokenAddress} to ${params.receiverAddress} ` +
        `as a ${isEvmNative ? 'mint' : 'transfer'} of ${mapping.hathorToken}.`,
    );

    return this.coordinator.coordinate(identity, this.strategy(mapping, isEvmNative));
  }

  private strategy(mapping: TokenMapping, isEvmNative: boolean): ProposalStrategy {
    return {
      build: async (identity) => this.build(identity, mapping, isEvmNative),
      validate: async (txHex, identity) => this.validate(txHex, identity, mapping, isEvmNative),
    };
  }

  private async build(identity: ProposalIdentity, mapping: TokenMapping, isEvmNative: boolean): Promise<string> {
    const hathorAmount = await this.toHathorAmount(identity.value, mapping);

    // Every change, deposit and authority output goes to the wallet's index-0 address, so
    // proposals stop growing the set of addresses the wallet has to track and re-sync.
    const fixedAddress = await this.wallet.getAddressAtIndex(0);
    const common = { markInputsAsUsed: true, inputLockTtlMs: this.inputLockTtlMs, fixedAddress };

    if (isEvmNative) {
      return this.wallet.createMintProposal({
        ...common,
        token: mapping.hathorToken,
        amount: hathorAmount,
        receiverAddress: identity.receiver,
        extraAuthority: await shouldGrowAuthorityPool(
          this.wallet,
          this.logger,
          mapping.hathorToken,
          'mint',
          this.authorityPoolTarget,
        ),
      });
    }

    return this.wallet.createTransferProposal({
      ...common,
      outputs: [{ address: identity.receiver, value: hathorAmount, token: mapping.hathorToken }],
    });
  }

  private async validate(
    txHex: string,
    identity: ProposalIdentity,
    mapping: TokenMapping,
    isEvmNative: boolean,
  ): Promise<ValidationResult> {
    // The originating event is the source of truth, not the identity handed to us: the identity
    // may have come off a contract event another federator wrote. So the identity is only accepted
    // if it restates one of the transaction's own Cross events field for field - and from there on
    // every number and address comes from that event.
    const events = await this.bridge.findCrossEvents(identity.transactionHash);
    if (events.length === 0) {
      return {
        valid: false,
        reason: `No Cross event found for transaction ${identity.transactionHash}.`,
        retryable: true,
      };
    }

    const event = events.find((candidate) => this.settles(identity, candidate));
    if (!event) {
      return {
        valid: false,
        reason:
          `Transaction ${identity.transactionHash} emitted no Cross event to Hathor with the token, amount, ` +
          'sender and receiver this proposal claims.',
      };
    }

    const depth = await this.confirmedDeeplyEnough(event, mapping);
    if (!depth.valid) {
      return depth;
    }

    const expectedAmount = await this.toHathorAmount(event.amount, mapping);
    const decoded = await decodeProposal(this.wallet, txHex);
    if ('refusal' in decoded) {
      return decoded.refusal;
    }

    const expected = { token: mapping.hathorToken, amount: expectedAmount, receiver: event.receiver };
    return isEvmNative
      ? validateMintProposal(decoded.proposal, expected)
      : validateTransferProposal(decoded.proposal, expected);
  }

  /**
   * Whether an identity is exactly this Cross event, restated.
   *
   * Exact on purpose, strings included: the coordination contract derives a transfer's id from
   * these fields, so two identities that differ in a single character are two transfers to it.
   * Accepting a near match would let one lock be settled once per spelling.
   */
  private settles(identity: ProposalIdentity, event: CrossEvent): boolean {
    return (
      event.destinationChainId === this.hathorChainId &&
      event.tokenAddress.toLowerCase() === identity.originalTokenAddress.toLowerCase() &&
      event.amount === identity.value &&
      event.sender === identity.sender &&
      event.receiver === identity.receiver
    );
  }

  /**
   * Whether the event sits as deep as its amount requires - checked by every federator for
   * itself, since the proposer having waited is not something a signature should rest on.
   *
   * The depths are the contract's own, unscaled: the per-federator scaling exists to stagger who
   * proposes first, not to make a later signer wait longer than the proposer did.
   */
  private async confirmedDeeplyEnough(event: CrossEvent, mapping: TokenMapping): Promise<ValidationResult> {
    const limits = await this.allowTokens.getLimits(mapping.evmTokenContract);
    if (!limits.allowed) {
      return { valid: false, reason: `Token ${event.tokenAddress} is not allowed on the bridge.` };
    }

    const decimals = await this.bridge.getEvmTokenDecimals(mapping.evmTokenContract);
    const normalisedAmount = toBridgeUnit(event.amount, decimals);
    const confirmations = await this.allowTokens.getBaseConfirmations();

    let required = confirmations.smallAmountConfirmations;
    if (normalisedAmount > limits.largeAmount) {
      required = confirmations.largeAmountConfirmations;
    } else if (normalisedAmount > limits.mediumAmount) {
      required = confirmations.mediumAmountConfirmations;
    }

    const depth = (await this.chain.getBlockNumber()) - event.blockNumber;
    if (depth < required) {
      return {
        valid: false,
        reason: `Transaction ${event.transactionHash} has ${depth} of the ${required} confirmations its amount requires.`,
        retryable: true,
      };
    }
    return { valid: true };
  }

  /**
   * The previous code multiplied by a hardcoded 10^16 in one direction and sliced decimal strings
   * in the other, both of which assume an 18-decimal token. The scale now comes from the token
   * itself, which is identical for 18-decimal tokens and correct for the rest.
   */
  private async toHathorAmount(evmAmount: bigint, mapping: TokenMapping): Promise<bigint> {
    const decimals = await this.bridge.getEvmTokenDecimals(mapping.evmTokenContract);
    return toHathorAmount(evmAmount, decimals);
  }
}
