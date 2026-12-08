import type { EvmToHathorFlow } from '../application/EvmToHathorFlow';
import type { HathorToEvmFlow } from '../application/HathorToEvmFlow';
import { TransferNotReadyError } from '../domain/errors';
import type { FederationEvent } from '../domain/federationEvents';
import { TransactionType } from '../domain/transactionTypes';
import type { CursorStorePort } from '../ports/CursorStorePort';
import type { EvmChainPort } from '../ports/EvmChainPort';
import type { HathorFederationPort } from '../ports/HathorFederationPort';
import type { HathorWalletPort } from '../ports/HathorWalletPort';
import type { LoggerPort } from '../ports/LoggerPort';
import type { MetricsPort } from '../ports/MetricsPort';
import type { SchedulerJob } from './Scheduler';

/**
 * Reads the HathorFederation contract - where federators coordinate - and reacts to what the
 * others have done.
 *
 * The chain is the coordination medium: one federator proposes, the rest see the proposal here and
 * sign it, and whoever sees enough signatures pushes. So every event is an invitation to redo the
 * step that is now outstanding, and the flows are re-entered rather than resumed. Nothing is held
 * in memory between runs.
 */
export const HATHOR_FEDERATION_READER = 'hathor-federation';

const BLOCKS_PER_PAGE = 450;

/**
 * The most pages one run reads. Each run reads its range twice before it records any progress, so
 * a range without a bound - a federator coming back after days away - would be read in full every
 * run, and a single failed request near its end would throw the whole run's work away. Bounded,
 * a long gap is closed one window per run instead. In normal operation a run covers a few hundred
 * blocks and never reaches the bound. Kept small because a window costs two requests per page in a
 * burst, and a rate-limited node refuses a large burst every time.
 */
const DEFAULT_MAX_PAGES_PER_RUN = 10;

/** How long an event that cannot be acted on yet is kept open before it is given up on. */
const DEFAULT_NOT_READY_BUDGET_MS = 30 * 60 * 1000;

export interface HathorFederationReaderDeps {
  readonly chain: EvmChainPort;
  readonly federation: HathorFederationPort;
  readonly wallet: HathorWalletPort;
  readonly evmToHathor: EvmToHathorFlow;
  readonly hathorToEvm: HathorToEvmFlow;
  readonly cursors: CursorStorePort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly fromBlock: number;
  /** How far behind the head to stay before treating a block as settled. */
  readonly confirmationBlocks: number;
  readonly inputLockTtlMs: number;
  /**
   * How long an event whose transfer is not ready - a transaction this wallet has not seen, or one
   * not confirmed deeply enough - holds the cursor back. Past it the event is given up on, loudly.
   */
  readonly notReadyBudgetMs?: number;
  /** The most pages of blocks one run reads; the rest is left to the runs after it. */
  readonly maxPagesPerRun?: number;
  /** Milliseconds now; injectable for tests. */
  readonly now?: () => number;
}

export class HathorFederationReader implements SchedulerJob {
  public readonly name = 'Hathor federation reader';
  private readonly deps: HathorFederationReaderDeps;
  /** When each event that is not ready yet was first found so, by event. */
  private readonly notReadySince = new Map<string, number>();

  constructor(deps: HathorFederationReaderDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  async run(): Promise<void> {
    const { chain, cursors, logger, metrics, fromBlock, confirmationBlocks } = this.deps;

    if (await chain.isSyncing()) {
      logger.warn('The state chain node is still syncing; skipping this run.');
      return;
    }

    const currentBlock = await chain.getBlockNumber();
    const settledHead = currentBlock - confirmationBlocks;
    if (settledHead <= 0) {
      logger.debug(`State chain is only at block ${currentBlock}; nothing is settled yet.`);
      return;
    }

    const cursor = await cursors.getBlockCursor(HATHOR_FEDERATION_READER, fromBlock);
    if (cursor >= settledHead) {
      logger.debug(`Nothing new on the state chain: cursor ${cursor}, settled head ${settledHead}.`);
      return;
    }

    const start = cursor + 1;
    const window = (this.deps.maxPagesPerRun ?? DEFAULT_MAX_PAGES_PER_RUN) * BLOCKS_PER_PAGE;
    const toBlock = Math.min(settledHead, start + window - 1);
    if (toBlock < settledHead) {
      logger.info(
        `Catching up on the state chain: reading blocks ${start}..${toBlock}; ` +
          `${settledHead - toBlock} more are left for the next runs.`,
      );
    }

    // Two passes over the same range, in this order on purpose. Lock events tell this federator
    // which UTXOs another one has already claimed; marking them first means anything proposed in
    // the general pass will not reach for the same inputs.
    //
    // The passes are disjoint: the general one names its kinds rather than reading everything, so
    // a lock event is acted on exactly once. Reading it twice would only reset a TTL, but it would
    // also mean the two passes silently overlap.
    await this.readRange(start, toBlock, ['lock'], false);
    await this.readRange(start, toBlock, ['proposed', 'signed', 'sent', 'failed'], true);

    metrics.hathorRunCompleted();
  }

  private async readRange(
    fromBlock: number,
    toBlock: number,
    kinds: readonly FederationEvent['kind'][] | undefined,
    advanceCursor: boolean,
  ): Promise<void> {
    const { federation, cursors, logger } = this.deps;

    // Once an event has had to be left for later, the cursor stays behind it: the next run starts
    // from there again, and so would a restart. Everything after it is still handled now - each
    // event is acted on from the contract's current state, so handling one twice changes nothing,
    // while waiting on one must not hold up every transfer behind it.
    let cursorHeld = false;

    for (let pageStart = fromBlock; pageStart <= toBlock; pageStart += BLOCKS_PER_PAGE) {
      const pageEnd = Math.min(pageStart + BLOCKS_PER_PAGE - 1, toBlock);

      const events = await federation.getEvents(pageStart, pageEnd, kinds);
      if (events.length > 0) {
        logger.info(`Found ${events.length} federation event(s) in blocks ${pageStart}..${pageEnd}.`);
      }

      for (const event of events) {
        try {
          await this.handle(event);
        } catch (error) {
          if (!(error instanceof TransferNotReadyError)) {
            throw error;
          }
          if (this.leaveForLater(event, error)) {
            cursorHeld = true;
          }
        }
      }

      if (advanceCursor && !cursorHeld) {
        await cursors.setBlockCursor(HATHOR_FEDERATION_READER, pageEnd);
      }
    }
  }

  /**
   * Decides what to do with an event whose transfer is not ready.
   *
   * @returns true while the event is worth coming back to, false once it has been waited on for
   *          the whole budget and is given up on.
   */
  private leaveForLater(event: FederationEvent, reason: TransferNotReadyError): boolean {
    const { logger } = this.deps;
    const budget = this.deps.notReadyBudgetMs ?? DEFAULT_NOT_READY_BUDGET_MS;
    const now = this.now();

    // Forget events that fell out of every range long ago, so the map only ever holds recent ones.
    for (const [key, since] of this.notReadySince) {
      if (now - since > budget * 4) {
        this.notReadySince.delete(key);
      }
    }

    const key = JSON.stringify(event, (_name, value) => (typeof value === 'bigint' ? value.toString() : value));
    const since = this.notReadySince.get(key) ?? now;
    this.notReadySince.set(key, since);

    if (now - since > budget) {
      logger.error(
        `Giving up on a federation event after ${Math.round((now - since) / 1000)}s: ${reason.message} ` +
          'It needs manual review.',
      );
      return false;
    }

    logger.info(`Leaving a federation event for a later run: ${reason.message}`);
    return true;
  }

  private async handle(event: FederationEvent): Promise<void> {
    const { logger } = this.deps;

    switch (event.kind) {
      case 'lock':
        await this.markInputsClaimed(event.txHex);
        return;

      case 'sent':
        await this.onProposalSent(event);
        return;

      case 'proposed':
      case 'signed':
      case 'failed':
        await this.advance(event);
        return;

      default: {
        // Exhaustiveness: a new event kind becomes a compile error here rather than being ignored
        // at runtime, which is what the previous string-switch did with a log line.
        const unhandled: never = event;
        logger.warn(`Unhandled federation event: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  /**
   * Another federator has claimed these UTXOs for a proposal. Marking them locally stops this
   * federator selecting the same ones and producing a competing proposal that can never settle.
   */
  private async markInputsClaimed(txHex: string): Promise<void> {
    const { wallet, logger, inputLockTtlMs } = this.deps;
    try {
      await wallet.lockProposalInputs(txHex, inputLockTtlMs);
    } catch (error) {
      // Worth continuing over: the worst case is this federator building a proposal that loses the
      // race, which the on-chain state resolves anyway.
      logger.warn('Could not mark another federator claimed inputs.', error);
    }
  }

  /**
   * A proposal reached Hathor. For a melt that is only half the transfer - the tokens are burned,
   * but nothing has been released on the EVM side yet, and that vote is what completes it.
   */
  private async onProposalSent(event: Extract<FederationEvent, { kind: 'sent' }>): Promise<void> {
    const { hathorToEvm, logger } = this.deps;

    if (event.transactionType !== TransactionType.MELT) {
      logger.debug(`Proposal ${event.transactionId} settled; nothing further for this federator.`);
      return;
    }

    // processed=false means the push did not reach Hathor, so the melt has not happened and there is
    // nothing to release yet. Such an event leaves the proposal open (isProcessed stays false); the
    // push that does succeed emits its own ProposalSent with processed=true, and that one carries the
    // vote.
    if (!event.processed) {
      logger.warn(
        `Melt ${event.transactionId} was reported unsent (processed=false, hathorTxId ${event.hathorTxId}); ` +
          'not voting on the EVM side.',
      );
      return;
    }

    logger.info(`Melt ${event.transactionId} was reported settled on Hathor; checking it before voting.`);
    await hathorToEvm.settleMeltedTransfer(
      {
        hathorSenderAddress: event.sender,
        evmReceiverAddress: event.receiver,
        hathorAmount: event.value,
        hathorTokenAddress: event.originalTokenAddress,
        hathorTxId: event.transactionHash,
      },
      event.hathorTxId,
    );
  }

  /**
   * Re-enters the flow for a transfer so this federator does whatever step is now outstanding -
   * sign a proposal it has just seen, or push one that has reached quorum.
   */
  private async advance(event: Extract<FederationEvent, { kind: 'proposed' | 'signed' | 'failed' }>): Promise<void> {
    const { evmToHathor, hathorToEvm } = this.deps;

    if (event.transactionType === TransactionType.MELT) {
      await hathorToEvm.advanceMelt({
        hathorSenderAddress: event.sender,
        evmReceiverAddress: event.receiver,
        hathorAmount: event.value,
        hathorTokenAddress: event.originalTokenAddress,
        hathorTxId: event.transactionHash,
      });
      return;
    }

    await evmToHathor.transfer({
      senderAddress: event.sender,
      receiverAddress: event.receiver,
      evmAmount: event.value,
      evmTokenAddress: event.originalTokenAddress,
      transactionHash: event.transactionHash,
    });
  }
}
