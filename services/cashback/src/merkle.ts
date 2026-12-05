/**
 * Merkle tree compatible with OpenZeppelin MerkleProof (sorted-pair keccak) and CashbackDistributor's leaf:
 * keccak256(bytes.concat(keccak256(abi.encode(epoch, account, amount)))).
 * Leaves are sorted, pairs hashed level by level; an odd node is carried up unchanged (no sibling in its proof).
 */
import { type Address, concatHex, encodeAbiParameters, type Hex, keccak256 } from 'viem';

export const leafHash = (epoch: bigint, account: Address, amount: bigint): Hex =>
  keccak256(
    keccak256(
      encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }],
        [epoch, account, amount],
      ),
    ),
  );

const hashPair = (a: Hex, b: Hex): Hex =>
  BigInt(a) < BigInt(b) ? keccak256(concatHex([a, b])) : keccak256(concatHex([b, a]));

export function buildTree(leaves: Hex[]): { root: Hex; proofs: Map<Hex, Hex[]> } {
  if (leaves.length === 0) throw new Error('empty tree');
  const sorted = [...new Set(leaves)].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
  if (sorted.length !== leaves.length) throw new Error('duplicate leaves');
  const proofs = new Map<Hex, Hex[]>(sorted.map((l) => [l, []]));
  // members[i] = the leaves under node i of the current level
  let level = sorted;
  let members = sorted.map((l) => [l]);
  while (level.length > 1) {
    const next: Hex[] = [];
    const nextMembers: Hex[][] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Hex;
      const right = level[i + 1];
      const lm = members[i] as Hex[];
      if (right === undefined) {
        next.push(left);
        nextMembers.push(lm);
        continue;
      }
      const rm = members[i + 1] as Hex[];
      for (const l of lm) proofs.get(l)?.push(right);
      for (const l of rm) proofs.get(l)?.push(left);
      next.push(hashPair(left, right));
      nextMembers.push([...lm, ...rm]);
    }
    level = next;
    members = nextMembers;
  }
  return { root: level[0] as Hex, proofs };
}

/** Same algorithm as OpenZeppelin MerkleProof.verify. */
export const verifyProof = (proof: Hex[], root: Hex, leaf: Hex) =>
  proof.reduce((h, p) => hashPair(h, p), leaf).toLowerCase() === root.toLowerCase();
