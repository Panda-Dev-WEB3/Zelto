import {
  type Address,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import type { Call } from './bundler';

/** Kernel v3 `execute(bytes32 mode, bytes executionCalldata)`: the selector a non-root validator must be granted. */
export const KERNEL_EXECUTE_SELECTOR = toFunctionSelector('execute(bytes32,bytes)');
export const MODULE_TYPE_VALIDATOR = 1n;
const VALIDATION_TYPE_VALIDATOR: Hex = '0x01';

/** The Kernel v3.3 functions Zelto uses to manage validators (ValidationId = bytes21, IHook = address). */
export const kernelAdminAbi = parseAbi([
  'function installModule(uint256 moduleType, address module, bytes initData)',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData)',
  'function changeRootValidator(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData)',
  'function rootValidator() view returns (bytes21)',
  'function currentNonce() view returns (uint32)',
  'function validationConfig(bytes21 vId) view returns ((uint32 nonce, address hook))',
  'function isAllowedSelector(bytes21 vId, bytes4 selector) view returns (bool)',
]);

/**
 * Kernel ValidationId for a plain validator module: type byte 0x01 followed by the module address.
 * Lowercase, to compare equal with bytes21 values read back from chain.
 */
export const validatorId = (validator: Address): Hex =>
  concatHex([VALIDATION_TYPE_VALIDATOR, validator]).toLowerCase() as Hex;

/**
 * Self-call that installs `validator` with no hook and grants it `execute`, so it can sign any UserOp.
 * installModule picks the right Kernel nonce itself (installValidations would need it passed in).
 */
export function installValidatorCall(account: Address, validator: Address, validatorData: Hex): Call {
  const initData = concatHex([
    zeroAddress, // hook: none (Kernel stores address(1))
    encodeAbiParameters(parseAbiParameters('bytes validatorData, bytes hookData, bytes selectorData'), [
      validatorData,
      '0x',
      KERNEL_EXECUTE_SELECTOR,
    ]),
  ]);
  return {
    to: account,
    data: encodeFunctionData({
      abi: kernelAdminAbi,
      functionName: 'installModule',
      args: [MODULE_TYPE_VALIDATOR, validator, initData],
    }),
  };
}

/**
 * Replaces the root validator's key (e.g. a lost passkey) in one batch signed by another installed validator.
 * The root cannot be uninstalled, so `interim` (already installed) becomes root first. The old root is
 * uninstalled, then reinstalled with `newRootData` through installModule. changeRootValidator's own install
 * path would revert with InvalidNonce on a previously used validator id. Finally the root moves back.
 */
export function replaceRootValidatorCalls(
  account: Address,
  p: { root: Address; interim: Address; newRootData: Hex },
): Call[] {
  const changeRoot = (v: Address): Call => ({
    to: account,
    data: encodeFunctionData({
      abi: kernelAdminAbi,
      functionName: 'changeRootValidator',
      args: [validatorId(v), zeroAddress, '0x', '0x'],
    }),
  });
  return [
    changeRoot(p.interim),
    {
      to: account,
      data: encodeFunctionData({
        abi: kernelAdminAbi,
        functionName: 'uninstallValidation',
        args: [validatorId(p.root), '0x', '0x'],
      }),
    },
    installValidatorCall(account, p.root, p.newRootData),
    changeRoot(p.root),
  ];
}
