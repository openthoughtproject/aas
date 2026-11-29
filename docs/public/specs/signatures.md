# Signatures, keys and roles

## The signature object
```ts
type Signature = {
  alg: 'ed25519' | 'webauthn-es256' | 'sshsig-ed25519-sk';
  role: SigningRole;        // what the signer is vouching for, in this record
  keyId: KeyId;             // SHA-256 of the public key's canonical encoding, lowercase hex
  value: string;            // lowercase hex (ed25519), base64url WebAuthn assertion, or armoured sshsig
};
```
A signature is stored **beside** the object it signs, never inside the signed bytes.

## Roles, keys, algorithms and domains
Every role has exactly one domain, so two signatures by the same key over the same object for different
roles are different bytes. **The verifier supplies the domain from its own call site**; it is never read
from the object or the signature.

| Role | Key | Algorithm | Domain | Signs |
| --- | --- | --- | --- | --- |
| `contract.award` | Sentinel contract key (for the Sentinel or a supervisor, whose awards it signs) | `ed25519` | `contract/award` | `{contract, termsHash}` |
| `contract.ack` | Sentinel contract key | `ed25519` | `contract/ack` | `{contractId, termsHash}` |
| `contract.countersign` | Sentinel contract key | `ed25519` | `contract/countersign` | `{contractId, termsHash, attempt}` |
| `revocation` | (reserved) | `ed25519` | `record/revocation` | Not used: revocations are audited records |
| `token` | Sentinel token key | `ed25519` | `token` | Token claims: project, contract, attempt, tool, scope hash, nonce and expiry |
| `approval.decision` | Sentinel decision key, recording a decision your passkey proved | `ed25519` | `approval/decision` | `{requestId, requestHash, decision, decidedAt, credentialId, signCount}` |
| `approval.presence` | Touch ID or a FIDO2 key | `webauthn-es256` | `approval/presence` | A WebAuthn assertion whose challenge is the SHA-256 of the domain message for `{requestId, requestHash, decision}` |
| `audit.checkpoint` | Sentinel audit key | `ed25519` | `audit/checkpoint` | `{sequence, headSeq, headHash, entryCount, issuedAt}` |
| `library.integrity` | Sentinel library key | `ed25519` | `library/integrity` | The library file's canonical content |
| `library.endorsement` | Your own signing key (`ssh-keygen -Y sign`) | `sshsig` | namespace `aas-library` | The release text: the release version and the library body |
| `library.endorsement` (passkey) | Touch ID or a FIDO2 key, from the console | `webauthn-es256` | `library/endorsement` | A WebAuthn assertion (rpId `localhost`, origin `http://localhost:<port>`, user verified) whose challenge is the SHA-256 of the domain message for `{passkey: true, textSha256}`, the SHA-256 of the release text. Stored as key `webauthn-es256 <SPKI, base64>` and signature the assertion as canonical JSON in base64url |
| `ui.listener` | Sentinel interface key | `ed25519` | `ui/listener-challenge` | `{challenge, origin}`: the CLI's nonce and the interface's origin, proving the listener is the Sentinel |
| `keyset` | The offline root key | `sshsig` | namespace `aas-keyset` | A release key set |
| `release` | A release key | `sshsig` | namespace `aas-manifest` | The release manifest |

Keys are separated by purpose: the Sentinel holds distinct contract, token, audit, decision, interface and library
keys, so compromise or misuse of one role's key cannot produce another role's signature.

## Verification rules
- **Ed25519** is RFC 8032 pure Ed25519 with strict verification: reject non-canonical `S` (S ≥ L),
  non-canonical point encodings, and small-order public keys and `R` values. Tested against the RFC 8032
  and Wycheproof vectors.
- **WebAuthn**: verify origin, RP id, the user-presence flag (and user verification where configured),
  the challenge, and a strictly increasing signature counter where the authenticator provides one.
- **sshsig**: verified with `ssh-keygen -Y verify` semantics against the current key set, in its own namespace,
  over the raw text it signs.
- A signature whose `role` is not allowed for its `alg` and key, per this table, is refused before any
  cryptography runs (`integrity.signature_invalid`).
