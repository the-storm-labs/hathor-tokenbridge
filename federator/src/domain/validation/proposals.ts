import { InvalidTransactionError } from '../errors';
import {
  assertNoForeignTokenOutputs,
  balanceOf,
  isAuthority,
  isMeltAuthority,
  isMintAuthority,
  sumByAddressAndToken,
  transactionEffect,
} from '../tokenData';
import type { DecodedTx, TxInput, TxOutput } from '../types';

/**
 * Whether a proposed Hathor transaction faithfully represents the cross-chain transfer it claims
 * to. These are the checks that stand between a federator and signing away the multisig's funds,
 * so they are pure functions over an already-decoded proposal: no network, no contracts, fully
 * enumerable from tests.
 *
 * A result is returned rather than thrown. The previous implementations threw bare `Error`s from
 * the middle of a mixed I/O-and-logic method, which made "invalid proposal" indistinguishable
 * from "the RPC call failed" at the call site - and those two must lead to opposite decisions.
 */
export type ValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason: string;
      /**
       * Set when the refusal is expected to lift on its own - a transaction not seen or not
       * confirmed deeply enough yet. Absent means the proposal is wrong and will stay wrong.
       */
      readonly retryable?: boolean;
    };

const ok: ValidationResult = { valid: true };
const fail = (reason: string): ValidationResult => ({ valid: false, reason });

/** Hathor's native token, which every transaction may carry alongside the bridged one. */
const HTR_UID = '00';

export interface MintExpectation {
  /** The token as it is known on Hathor. */
  readonly token: string;
  /** The amount, already converted to Hathor's precision. */
  readonly amount: bigint;
  /** The Hathor address that must receive the minted tokens. */
  readonly receiver: string;
}

export interface MeltExpectation {
  readonly token: string;
  readonly amount: bigint;
}

export interface TransferExpectation {
  readonly token: string;
  readonly amount: bigint;
  /** The Hathor address that must receive the funds. */
  readonly receiver: string;
}

/**
 * Most authority outputs a mint or melt may carry: the one it recreates, plus the one the
 * authority pool (HATHOR_AUTHORITY_POOL_TARGET) adds.
 */
export const MAX_AUTHORITY_OUTPUTS = 2;

/**
 * Every authority output of a mint or melt proposal must stay with the multisig, for the token
 * being operated on, of the kind the proposal spends. `transactionEffect` skips authority outputs
 * entirely, so without this a proposal could hand the recreated authority - the power to mint or
 * melt that token forever - to any address, and every federator would sign it.
 *
 * Deliberately independent of this federator's own pool setting: a proposer that grows the pool
 * and one that does not must both be signable, or the setting could not be rolled out one
 * federator at a time. Zero is refused because the authority would be destroyed; more than
 * MAX_AUTHORITY_OUTPUTS because it would be inflating the pool past what any proposer builds.
 */
function validateAuthorityOutputs(
  outputs: readonly TxOutput[],
  token: string,
  kind: 'mint' | 'melt',
  inputs: readonly TxInput[],
): ValidationResult {
  const authorities = outputs.filter((output) => isAuthority(output.tokenData));

  // The authorities a proposal spends are held to the same rule as the ones it creates: only the
  // kind it needs, only for its own token. An authority that is spent and not recreated is gone
  // for good, so the proposal must also hand back at least as many as it takes.
  const spent = inputs.filter((input) => isAuthority(input.tokenData));
  for (const input of spent) {
    if (input.token !== token) {
      return fail(`The proposal spends an authority for token ${input.token}, not ${token}.`);
    }
    const grantsMint = isMintAuthority(input.tokenData, input.value);
    const grantsMelt = isMeltAuthority(input.tokenData, input.value);
    if (kind === 'mint' ? !grantsMint || grantsMelt : !grantsMelt || grantsMint) {
      return fail(`The ${kind} proposal spends an authority other than a ${kind} authority for ${token}.`);
    }
  }

  for (const output of authorities) {
    if (output.token !== token) {
      return fail(`The proposal creates an authority for token ${output.token}, not ${token}.`);
    }
    const grantsMint = isMintAuthority(output.tokenData, output.value);
    const grantsMelt = isMeltAuthority(output.tokenData, output.value);
    if (kind === 'mint' ? !grantsMint || grantsMelt : !grantsMelt || grantsMint) {
      return fail(`The ${kind} proposal creates an authority other than a ${kind} authority for ${token}.`);
    }
    if (output.mine !== true) {
      return fail(
        `The ${kind} proposal sends a ${kind} authority for ${token} to ${
          output.decoded.address ?? 'an unknown address'
        }, ` + 'which is not the multisig.',
      );
    }
  }

  if (authorities.length === 0) {
    return fail(`The ${kind} proposal does not recreate the ${kind} authority for ${token}.`);
  }
  if (authorities.length > MAX_AUTHORITY_OUTPUTS) {
    return fail(
      `The ${kind} proposal creates ${authorities.length} ${kind} authorities for ${token}; at most ` +
        `${MAX_AUTHORITY_OUTPUTS} are allowed.`,
    );
  }
  if (authorities.length < spent.length) {
    return fail(
      `The ${kind} proposal spends ${spent.length} ${kind} authorities for ${token} but recreates only ` +
        `${authorities.length}.`,
    );
  }
  return ok;
}

const hasTimelock = (output: TxOutput): boolean =>
  output.decoded.timelock !== null && output.decoded.timelock !== undefined;

/**
 * Where a proposal may take funds from and send them to.
 *
 * A proposal is signed by every federator that finds it valid, so validity has to be a closed
 * list rather than a set of things to look out for:
 *
 *  - every input is one of the multisig's own outputs;
 *  - nothing but the bridged token and HTR is involved, on either side;
 *  - every output either stays with the multisig or - for a mint or a transfer - pays the bridged
 *    token to the transfer's receiver;
 *  - no output is timelocked.
 *
 * An output whose owner cannot be read (`mine` undefined: a script that is not an address script)
 * is neither of the allowed two, and is refused like any other.
 *
 * Authority outputs are left to `validateAuthorityOutputs`, which holds them to a stricter rule;
 * a transfer has no business carrying any, which its own validator enforces.
 */
function validateFundsDestination(proposal: DecodedTx, token: string, receiver: string | undefined): ValidationResult {
  for (const [index, input] of proposal.inputs.entries()) {
    if (input.mine !== true) {
      return fail(`Input ${index} of the proposal does not spend an output of the multisig.`);
    }
    if (input.token !== token && input.token !== HTR_UID) {
      return fail(`Input ${index} of the proposal spends token ${input.token}, which is not part of this transfer.`);
    }
  }

  for (const [index, output] of proposal.outputs.entries()) {
    if (output.token !== token && output.token !== HTR_UID) {
      return fail(`Output ${index} of the proposal carries token ${output.token}, which is not part of this transfer.`);
    }
    if (hasTimelock(output)) {
      return fail(`Output ${index} of the proposal is timelocked.`);
    }
    if (isAuthority(output.tokenData)) {
      continue;
    }

    const staysWithMultisig = output.mine === true;
    const paysReceiver = receiver !== undefined && output.token === token && output.decoded.address === receiver;
    if (!staysWithMultisig && !paysReceiver) {
      return fail(
        `Output ${index} of the proposal sends ${output.value} of ${output.token} to ` +
          `${output.decoded.address ?? 'a script that is not an address'}, which is neither the multisig nor ` +
          'the receiver of this transfer.',
      );
    }
  }

  return ok;
}

/**
 * A mint proposal must hold the mint authority, keep every mint authority it creates with the
 * multisig, create tokens rather than move or destroy them, and create exactly the amount that
 * was locked on the EVM side.
 */
export function validateMintProposal(proposal: DecodedTx, expected: MintExpectation): ValidationResult {
  try {
    assertNoForeignTokenOutputs(proposal.outputs, expected.token);
  } catch (error) {
    return fail((error as InvalidTransactionError).message);
  }

  const destination = validateFundsDestination(proposal, expected.token, expected.receiver);
  if (!destination.valid) {
    return destination;
  }

  const effect = transactionEffect(proposal);

  if (!effect.canMint.has(expected.token)) {
    return fail(`The multisig does not hold the mint authority for token ${expected.token}.`);
  }

  const authorities = validateAuthorityOutputs(proposal.outputs, expected.token, 'mint', proposal.inputs);
  if (!authorities.valid) {
    return authorities;
  }

  const balance = balanceOf(effect, expected.token);
  if (balance <= 0n) {
    return fail(`Not a mint operation: the proposal's net balance for ${expected.token} is ${balance}.`);
  }
  if (balance !== expected.amount) {
    return fail(
      `Proposal mints ${balance} of ${expected.token} but the original transaction locked ${expected.amount}.`,
    );
  }

  const paidToReceiver = sumByAddressAndToken(proposal.outputs).get(`${expected.receiver}:${expected.token}`) ?? 0n;
  if (paidToReceiver !== expected.amount) {
    return fail(
      `Proposal pays ${paidToReceiver} of ${expected.token} to ${expected.receiver} but the original ` +
        `transaction locked ${expected.amount}.`,
    );
  }

  return ok;
}

/**
 * A melt proposal must hold the melt authority, keep every melt authority it creates with the
 * multisig, and destroy exactly the amount that arrived at the multisig on Hathor.
 *
 * A melt pays nobody: whatever it does not destroy - token change, the HTR deposit it gets back -
 * returns to the multisig, so it has no receiver to allow.
 */
export function validateMeltProposal(proposal: DecodedTx, expected: MeltExpectation): ValidationResult {
  const destination = validateFundsDestination(proposal, expected.token, undefined);
  if (!destination.valid) {
    return destination;
  }

  const effect = transactionEffect(proposal);

  if (!effect.canMelt.has(expected.token)) {
    return fail(`The multisig does not hold the melt authority for token ${expected.token}.`);
  }

  const authorities = validateAuthorityOutputs(proposal.outputs, expected.token, 'melt', proposal.inputs);
  if (!authorities.valid) {
    return authorities;
  }

  const balance = balanceOf(effect, expected.token);
  if (balance >= 0n) {
    return fail(`Not a melt operation: the proposal's net balance for ${expected.token} is ${balance}.`);
  }

  const melted = -balance;
  if (melted !== expected.amount) {
    return fail(`Proposal melts ${melted} of ${expected.token} but the original transaction moved ${expected.amount}.`);
  }

  return ok;
}

/**
 * A transfer proposal must not change the total supply, and must pay the intended receiver the
 * intended amount.
 *
 * Checking the net balance alone is not enough: a proposal can net to zero while paying the wrong
 * address, so the receiver's own total is checked explicitly.
 */
export function validateTransferProposal(proposal: DecodedTx, expected: TransferExpectation): ValidationResult {
  try {
    assertNoForeignTokenOutputs(proposal.outputs, expected.token);
  } catch (error) {
    return fail((error as InvalidTransactionError).message);
  }

  const destination = validateFundsDestination(proposal, expected.token, expected.receiver);
  if (!destination.valid) {
    return destination;
  }

  // A transfer moves balances and nothing else. An authority it spent would not come back.
  if ([...proposal.inputs, ...proposal.outputs].some((io) => isAuthority(io.tokenData))) {
    return fail('A transfer proposal must not spend or create token authorities.');
  }

  const effect = transactionEffect(proposal);
  const balance = balanceOf(effect, expected.token);

  if (balance !== 0n) {
    return fail(`Not a transfer operation: the proposal's net balance for ${expected.token} is ${balance}, not zero.`);
  }

  const paidToReceiver = sumByAddressAndToken(proposal.outputs).get(`${expected.receiver}:${expected.token}`) ?? 0n;
  if (paidToReceiver !== expected.amount) {
    return fail(
      `Proposal pays ${paidToReceiver} of ${expected.token} to ${expected.receiver} but the original ` +
        `transaction locked ${expected.amount}.`,
    );
  }

  return ok;
}

/**
 * Structural checks on the Hathor transaction a melt proposal is meant to be settling. Separate
 * from the proposal itself: this is about the transaction that arrived, not the one being built.
 */
export function validateOriginTransaction(origin: DecodedTx): ValidationResult {
  if (origin.version !== 1) {
    return fail(`Origin transaction ${origin.txId ?? '<unknown>'} has version ${origin.version}, expected 1.`);
  }
  if (origin.isVoided === true) {
    return fail(`Origin transaction ${origin.txId ?? '<unknown>'} is voided.`);
  }
  return ok;
}
