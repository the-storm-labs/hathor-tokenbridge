import type { DecodedTx, TxInput, TxOutput } from '../../domain/types';
import type {
  AuthorityKind,
  HathorWalletPort,
  HistoryEntry,
  MeltProposalRequest,
  MintProposalRequest,
  TransferProposalRequest,
  WalletStatus,
} from '../HathorWalletPort';
import { WalletOperationError } from '../HathorWalletPort';

const AUTHORITY_TOKEN_DATA = 0b1000_0001;
const MINT_AUTHORITY = 0b0000_0001n;
const MELT_AUTHORITY = 0b0000_0010n;

const authorityInput = (token: string, value: bigint): TxInput => ({
  value,
  tokenData: AUTHORITY_TOKEN_DATA,
  script: '',
  token,
  decoded: { type: 'MultiSig', address: 'HFakeMultisigAddress0', timelock: null },
  mine: true,
});

/**
 * An authority output as the wallet-lib builds it: to the given address, bit field as value. It
 * always goes to the proposal's fixedAddress, one of this wallet's own, so it decodes as `mine`.
 */
const authorityOutput = (token: string, value: bigint, address: string): TxOutput => ({
  value,
  tokenData: AUTHORITY_TOKEN_DATA,
  script: '',
  token,
  decoded: { type: 'MultiSig', address, timelock: null },
  spentBy: null,
  mine: true,
});

/** The recreated authority, plus one more when the request asks for it. */
const authorityOutputs = (token: string, value: bigint, address: string, extra: boolean | undefined) =>
  Array.from({ length: extra === true ? 2 : 1 }, () => authorityOutput(token, value, address));

const addressInput = (token: string, value: bigint, address: string): TxInput => ({
  value,
  tokenData: 1,
  script: '',
  token,
  decoded: { type: 'MultiSig', address, timelock: null },
  mine: true,
});

const addressOutput = (token: string, value: bigint, address: string): TxOutput => ({
  value,
  tokenData: 1,
  script: '',
  token,
  decoded: { type: 'P2PKH', address, timelock: null },
  spentBy: null,
});

/**
 * An in-memory HathorWalletPort for testing everything above the port.
 *
 * It is a real implementation, not a mock: it satisfies the same contract suite the HTTP and
 * wallet-lib adapters do, so a use-case test written against it is testing against behaviour the
 * production adapters are also held to - rather than against whatever a `jest.fn()` was told to
 * return that day.
 */
export class FakeHathorWallet implements HathorWalletPort {
  private started = false;
  private stopped = false;
  private state: WalletStatus['state'] = 'closed';

  /** Addresses this wallet owns, by derivation index. */
  public readonly addresses: string[] = ['HFakeMultisigAddress0', 'HFakeMultisigAddress1'];
  public history: HistoryEntry[] = [];
  public confirmations = new Map<string, number>();
  /**
   * Decode results keyed by txHex. Proposals this wallet builds register their own, modelling a
   * real wallet that hands back a transaction which actually decodes to what was asked for; a hex
   * with no entry decodes to an empty transaction.
   */
  public decoded = new Map<string, DecodedTx>();
  /** Signature this wallet produces, keyed by txHex. */
  public signatures = new Map<string, string>();
  /** Set to make signAndPush fail with a specific wallet message. */
  public pushFailure?: string;
  /** Set to make signAndPush throw this exact error, e.g. wallet-lib's own SendTxError. */
  public pushError?: Error;
  public readonly lockedInputs: Array<{ txHex: string; ttlMs: number }> = [];
  public pushed: Array<{ txHex: string; signatures: readonly string[] }> = [];
  /** Authorities held, keyed by `token:kind`. Unset means one - what a freshly bridged token has. */
  public readonly authorityCounts = new Map<string, number>();
  public readonly proposals: Array<
    | ({ kind: 'mint' } & MintProposalRequest)
    | ({ kind: 'melt' } & MeltProposalRequest)
    | ({ kind: 'transfer' } & TransferProposalRequest)
  > = [];

  private readonly handlers: Array<(tx: HistoryEntry) => void | Promise<void>> = [];
  private nextProposalId = 0;

  async start(): Promise<void> {
    this.started = true;
    this.stopped = false;
    this.state = 'ready';
  }

  async status(): Promise<WalletStatus> {
    return { state: this.state, raw: this.state };
  }

  private assertReady(): void {
    if (!this.started || this.stopped) {
      throw new WalletOperationError('Wallet is not started.');
    }
  }

  async getAddressAtIndex(index: number): Promise<string> {
    this.assertReady();
    const address = this.addresses[index];
    if (address === undefined) {
      throw new WalletOperationError(`No address at index ${index}.`);
    }
    return address;
  }

  async isOwnAddress(address: string): Promise<boolean> {
    this.assertReady();
    return this.addresses.includes(address);
  }

  async getHistory(): Promise<HistoryEntry[]> {
    this.assertReady();
    return [...this.history].sort((a, b) => b.timestamp - a.timestamp);
  }

  async getTransaction(txId: string): Promise<DecodedTx | undefined> {
    this.assertReady();
    const found = this.history.find((entry) => entry.txId === txId);
    if (!found || found.isVoided === true) {
      return undefined;
    }
    return found;
  }

  async getConfirmationCount(txId: string): Promise<number> {
    this.assertReady();
    return this.confirmations.get(txId) ?? 0;
  }

  async decodeTxHex(txHex: string): Promise<DecodedTx> {
    this.assertReady();
    return this.decoded.get(txHex) ?? { inputs: [], outputs: [] };
  }

  async countAuthorities(token: string, kind: AuthorityKind): Promise<number> {
    this.assertReady();
    return this.authorityCounts.get(`${token}:${kind}`) ?? 1;
  }

  async createMintProposal(request: MintProposalRequest): Promise<string> {
    this.assertReady();
    this.proposals.push({ kind: 'mint', ...request });
    const txHex = `mint-proposal-${this.nextProposalId++}`;
    this.decoded.set(txHex, {
      inputs: [authorityInput(request.token, MINT_AUTHORITY)],
      outputs: [
        addressOutput(request.token, request.amount, request.receiverAddress),
        ...authorityOutputs(request.token, MINT_AUTHORITY, request.fixedAddress, request.extraAuthority),
      ],
    });
    return txHex;
  }

  async createMeltProposal(request: MeltProposalRequest): Promise<string> {
    this.assertReady();
    this.proposals.push({ kind: 'melt', ...request });
    const txHex = `melt-proposal-${this.nextProposalId++}`;
    this.decoded.set(txHex, {
      inputs: [
        authorityInput(request.token, MELT_AUTHORITY),
        addressInput(request.token, request.amount, request.fixedAddress),
      ],
      outputs: authorityOutputs(request.token, MELT_AUTHORITY, request.fixedAddress, request.extraAuthority),
    });
    return txHex;
  }

  async createTransferProposal(request: TransferProposalRequest): Promise<string> {
    this.assertReady();
    this.proposals.push({ kind: 'transfer', ...request });
    const txHex = `transfer-proposal-${this.nextProposalId++}`;
    const total = request.outputs.reduce((sum, output) => sum + output.value, 0n);
    const token = request.outputs[0]?.token ?? '';
    this.decoded.set(txHex, {
      inputs: [addressInput(token, total, request.fixedAddress)],
      outputs: request.outputs.map((output) => addressOutput(output.token, output.value, output.address)),
    });
    return txHex;
  }

  async getMySignatures(txHex: string): Promise<string> {
    this.assertReady();
    const signature = this.signatures.get(txHex);
    if (signature === undefined) {
      throw new WalletOperationError(`No signature configured for ${txHex}.`);
    }
    return signature;
  }

  async signAndPush(txHex: string, signatures: readonly string[]): Promise<string> {
    this.assertReady();
    if (this.pushError !== undefined) {
      throw this.pushError;
    }
    if (this.pushFailure !== undefined) {
      throw new WalletOperationError(`Push failed: ${this.pushFailure}`, this.pushFailure);
    }
    this.pushed.push({ txHex, signatures: [...signatures] });
    return `pushed-${txHex}`;
  }

  async lockProposalInputs(txHex: string, ttlMs: number): Promise<void> {
    this.assertReady();
    this.lockedInputs.push({ txHex, ttlMs });
  }

  onNewTransaction(handler: (tx: HistoryEntry) => void | Promise<void>): void {
    this.handlers.push(handler);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.state = 'closed';
  }

  // ---- test controls -------------------------------------------------------------------------

  /** Delivers a transaction as if it had just arrived, and records it in the history. */
  async emitNewTransaction(tx: HistoryEntry): Promise<void> {
    this.history.push(tx);
    for (const handler of this.handlers) {
      await handler(tx);
    }
  }

  setState(state: WalletStatus['state']): void {
    this.state = state;
  }
}
