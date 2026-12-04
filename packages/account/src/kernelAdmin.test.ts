import { describe, expect, test } from 'bun:test';
import {
  decodeAbiParameters,
  decodeFunctionData,
  type Hex,
  parseAbiParameters,
  size,
  slice,
  zeroAddress,
} from 'viem';
import {
  installValidatorCall,
  KERNEL_EXECUTE_SELECTOR,
  kernelAdminAbi,
  replaceRootValidatorCalls,
  validatorId,
} from './kernelAdmin';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const PASSKEY = '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69';
const ECDSA = '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57';

const decode = (data: Hex | undefined) => {
  if (!data) throw new Error('call has no data');
  return decodeFunctionData({ abi: kernelAdminAbi, data });
};

describe('kernelAdmin', () => {
  test('execute selector is Kernel v3 execute(bytes32,bytes)', () => {
    expect(KERNEL_EXECUTE_SELECTOR).toBe('0xe9ae5c53');
  });

  test('validatorId is 0x01 followed by the validator address (21 bytes)', () => {
    const id = validatorId(ECDSA);
    expect(size(id)).toBe(21);
    expect(slice(id, 0, 1)).toBe('0x01');
    expect(slice(id, 1).toLowerCase()).toBe(ECDSA.toLowerCase());
  });

  test('installValidatorCall: self-call to installModule(1, validator, hook0 ++ abi(data, 0x, execute))', () => {
    const call = installValidatorCall(ACCOUNT, ECDSA, '0xabcdef');
    expect(call.to).toBe(ACCOUNT);
    const { functionName, args } = decode(call.data);
    expect(functionName).toBe('installModule');
    const [moduleType, module, initData] = args as readonly [bigint, string, Hex];
    expect(moduleType).toBe(1n);
    expect(module).toBe(ECDSA);
    expect(slice(initData, 0, 20)).toBe(zeroAddress);
    const [validatorData, hookData, selectorData] = decodeAbiParameters(
      parseAbiParameters('bytes, bytes, bytes'),
      slice(initData, 20),
    );
    expect(validatorData).toBe('0xabcdef');
    expect(hookData).toBe('0x');
    expect(selectorData).toBe(KERNEL_EXECUTE_SELECTOR);
  });

  test('replaceRootValidatorCalls: interim root, uninstall, reinstall, restore root, in that order', () => {
    const calls = replaceRootValidatorCalls(ACCOUNT, {
      root: PASSKEY,
      interim: ECDSA,
      newRootData: '0x1234',
    });
    expect(calls.every((c) => c.to === ACCOUNT)).toBe(true);
    const decoded = calls.map((c) => decode(c.data));
    expect(decoded.map((d) => d.functionName)).toEqual([
      'changeRootValidator',
      'uninstallValidation',
      'installModule',
      'changeRootValidator',
    ]);
    const firstArg = (i: number) => (decoded[i]?.args as readonly unknown[] | undefined)?.[0];
    expect(firstArg(0)).toBe(validatorId(ECDSA));
    expect(firstArg(1)).toBe(validatorId(PASSKEY));
    expect((decoded[2]?.args as readonly unknown[] | undefined)?.[1]).toBe(PASSKEY);
    expect(firstArg(3)).toBe(validatorId(PASSKEY));
  });
});
