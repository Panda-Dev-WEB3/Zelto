// Confirming an operation the API built: check it here, sign its hash with the passkey, submit it.
import {checkOp, opFromWire, signWithPasskey} from '@zelto/client';
import {mutate} from './api';
import {CONFIG} from './config';

const hexToBytes = h => Uint8Array.from(h.slice(2).match(/../g), b => parseInt(b, 16));

/**
 * `built` is what a *.build procedure returned. Throws before any prompt if the operation does not match what the
 * screen shows (OpCheckError), or with the reason if it did not go through.
 */
export async function confirmOp(built, {account, cardRef, payee, newPasskey}) {
  const hash = checkOp(opFromWire(built.op), built.summary, {
    chainId: CONFIG.chainId,
    account,
    contracts: CONFIG.contracts,
    cardRef,
    testnet: CONFIG.testnet,
    payee,
    newPasskey,
  });
  const assertion = await signWithPasskey({rpId: location.hostname, challenge: hexToBytes(hash), credentialIds: [built.credentialId]});
  const r = await mutate('ops.submit', {id: built.id, assertion});
  if (r.status !== 'done') throw Error(r.error ? `It did not go through: ${r.error}` : 'It did not go through. Nothing was taken.');
  return r;
}
