# pkg/tls: TLS 1.3 and X.509 path validation, sans-I/O

> [!WARNING]
> **Pre-1.0 Security Status:** Pre-1.0 unaudited pure-Blood TLS 1.3 implementation. Suitable for
> development, internal tooling, and non-regulated traffic; do not deploy for high-assurance,
> multi-tenant, or regulated (FIPS/PCI/HIPAA) workloads until an independent cryptographic audit
> and remaining constant-time verification complete.

The caller supplies incoming bytes, the verification time and 32 fresh random bytes per handshake.
`step` consumes complete records from `rx` and appends outgoing records to `tx`. The library runs
in Blood over `std` with `caps: []` and no foreign symbols or package C sources (only
`TrustStore.system()` requests the `std.sys.TlsRoots` service from the caller).

Both roles support all three RFC 8446 §B.4 suites, X25519 and P-256, at most one
HelloRetryRequest, and ALPN. The server selects an SNI identity with optional fallback and signs
CertificateVerify with Ed25519, deterministic ECDSA P-256 or P-384 (RFC 6979), or RSA-PSS
(`rsa_pss_rsae_sha256`, `rsa_pss_rsae_sha384`, `rsa_pss_rsae_sha512`) over CRT for
2048–4096-bit two-prime keys using a seed-derived deterministic PSS salt. Signing applies full
mod-`n` base blinding (`m * r^e mod n` before reduction mod `p`/`q`, initial Montgomery entry in
the per-prime `p`/`q` domains, and Garner recombination, unblinded afterward by `r^-1 mod n`
computed via exponent-blinded Fermat CRT inversion and verified with `r * r^-1 == 1 mod n`)
alongside per-half exponent blinding (`d + b * (p - 1)` for a 64-bit `b`), with invertible `r` in
`[2, n - 1]` and each `b` drawn from a PRK over the signing seed, the key and the encoded message.
A failed RSA-CRT post-sign verification check wipes the candidate signature and fails with
`BadSignature` (as do blinding-sampling exhaustion, failed `r * r^-1 == 1 mod n`, malformed packed
RSA key material, and mismatched key/scheme pairs) rather than trapping; in a
server handshake this fails with `Rule.InternalError` (`internal_error`) before emitting
`ServerHello`. The client verifies
Ed25519, ECDSA P-256 and P-384, and RSA-PSS (`rsa_pss_rsae_*` and `rsa_pss_pss_*`). RSA
PKCS#1 v1.5 is for certificate signatures only.

`ServerIdentity.from_pem` accepts a leaf-first chain of up to eight certificates and an
unencrypted PKCS#8 (`PRIVATE KEY`: Ed25519, P-256, P-384, or two-prime RSA), SEC1
(`EC PRIVATE KEY`: P-256 or P-384), or PKCS#1 (`RSA PRIVATE KEY`: two-prime RSA) key. Encrypted
keys are rejected. It checks chain links, CA and usage constraints, RSA CRT relations, and key
correspondence; `ServerKey` holds key material in private fields behind a linear `WipeGuard`
(cleared via `wipe`), and RSA identities require an `rsaEncryption` leaf key. The client
separately checks the chain against its trust store, time and SAN DNS or IP name. Common names
never establish host identity.

This implementation supports TLS 1.3 only. It parses and discards NewSessionTicket messages.
It does not resume sessions, accept 0-RTT data, authenticate clients by certificate, sign with
`rsa_pss_pss_*` leaf keys, or check revocation via OCSP or CRLs.
`pkg/tlsio` adapts the state machines to sockets.

## Using it

`Net` stands for the caller's transport: `read` appends what arrived and answers how many bytes (0
at the end of the stream), `write` sends a buffer and empties it.

```blood
fn connect(cfg: ClientConfig, seed: [u8; 32], now: std.time.Timestamp, mut rx: std.bytes.Bytes, mut tx: std.bytes.Bytes) -> TlsSession needs { Net } fails { TlsError } {
    defer Net.write(mut tx) // a step that fails leaves its alert in `tx`: send it on every way out
    loop (hs: TlsHandshake = TlsHandshake.client(cfg, seed, now)) {
        match hs.step(mut rx, mut tx)? {
            Progress.Established { session, peer } => break session
            Progress.NeedMore { hs: waiting } => {
                Net.write(mut tx)
                if Net.read(mut rx) == 0 { fail TlsError.Truncated { at: waiting.abort() } }
                continue(waiting)
            }
        }
    }
}
```

Record protection needs no service: every suite is plain Blood. Call `tx.reserve(tls.sealed_len(plain.len))` before
`session.seal(plain, mut tx)`. A large write becomes records of at most 16,384 content bytes.
The receiver checks the 16,640-byte ciphertext ceiling before opening, then the 16,385-byte
inner limit **including** the type and padding after authentication.

`session.update_keys(.Requested, mut tx)` appends a KeyUpdate under the current write key,
then switches to the next key at sequence zero. `.NotRequested` rotates just the sending
direction. `open` processes the peer's update and appends any reply to `tx`; flush `tx` even
when there was no application data. Writes also rotate automatically at 2²³ records; on the read
side, `open` requests a `KeyUpdate(update_requested)` once per key epoch at 2²³ records and fails
`SeqOverflow` (`internal_error`) before decrypting a record at 2²⁴ (§5.5).

A peer's `KeyUpdate(update_requested)` is answered once, not once per request. While the answer
this session appended still sits at the tail of `tx` (callers normally drain prefixes of `tx`, so
`0 < tx.len() <= saved.len` keeps its final tag bytes untransmitted), further requests ratchet the
read key but append no reply (§4.6.3), so slow-drain backpressure cannot grow `tx` without bound.
Each `open` verifies the trailing 16-byte AEAD tag of the saved answer (or the remaining
`tx.len()` suffix when fewer than 16 bytes remain): partial prefix drains tighten `saved.len` to
`tx.len()`, and the note clears when `tx` is fully drained (`tx.len() == 0`), grows past
`saved.len`, is replaced with an unrelated buffer whose tail does not match the saved tag, or
when the session appends a trailing record (`.Requested`, `seal`, `seal_pair`, `seal_empty`, or
teardown).

A session ends with `close_notify` or `abort`. Treat transport EOF before an authenticated
`close_notify` as truncation: `fail` ends the session in place, wiping both directions' keys and
exhausting both sequence numbers, so a later `seal` or `open` fails `SeqOverflow` instead of
writing under keys the cut peer will never read. On `open` failure, send the pending alert and
abort the session.

## Files

Each layer has tests beside it (`x_tests.blood`).

| File | Holds | Helper prefix | Calls |
|---|---|---|---|
| `types.blood` | Code points, failures, configuration, the handshake and session shells | | |
| `bytes.blood` | Big-endian reads and writes, bridges between arrays and slices | | |
| `ct.blood` | Linear `WipeGuard` (`new`, `disarm`), volatile zeroize (`std.mem.volatile_zero` / `Bytes.zeroize`) | | |
| `mont/mont.blood` | Shared constant-time 64-bit-limb CIOS Montgomery and bignum slice helpers | `mont_` | |
| `sha2.blood` | Flat-struct `Sha2` and `Hmac` (inline `std.crypto.{Sha256,Sha384,Sha512,HmacSha256,HmacSha384,HmacSha512}` behind `WipeGuard`) | `sha_` | |
| `hkdf.blood` | HKDF adapters (delegating to `std.crypto.hkdf_sha*`), HKDF-Expand-Label, Derive-Secret | `hk_` | |
| `aes_gcm.blood` | Thin `tls.aes_gcm_seal` / `tls.aes_gcm_open` wrappers delegating to `std.crypto` under `GCM_MAX_LEN` | | `std.crypto` |
| `aead.blood` | Inline `AeadKey` (`std.crypto.AesGcmKey` + ChaCha20-Poly1305) behind a linear wipe guard | `aead_` | `std.crypto` |
| `der.blood` | A strict DER reader | `der_` | |
| `ecdsa.blood` | ECDSA verification on P-256 and P-384, ECDHE on P-256 | `ec_` | ct, mont, der |
| `rsa.blood` | RSA-PSS and PKCS#1 v1.5 verification | `rsa_` | `std.crypto`, mont, sha2 |
| `x509.blood`, `x509_verify.blood`, `x509_name.blood`, `trust.blood` | Certificates, path validation, names; trust anchors, PEM | `x509_`, `pem_` | der, sha2, ecdsa, rsa, `std.crypto.ed25519_verify_bytes` |
| `record.blood` | Record framing, each direction's key, IV and sequence number | `rec_` | hkdf, aead |
| `handshake.blood` | Shared parsing, key schedule, traffic labels and Finished | `hs_` | all of the above |
| `handshake_client.blood`, `handshake/wire.blood` | Client state machine, server-flight reader and `TlsSession` | `hs_` | handshake |
| `sign.blood` | RFC 6979 deterministic ECDSA P-256 and P-384 and canonical DER | `sign_` | ecdsa, sha2, ct |
| `rsa_sign.blood` | RSA-PSS CRT signing (2048–4096-bit), CRT validation, cached Montgomery params, post-sign fault check | `rsa_` | ct, mont, sha2, hkdf, rsa |
| `server_config.blood` | Strict identity PEM/DER loading, chain and key checks | `cfg_` | der, x509, trust, sign |
| `x509_write.blood` | P-256 CA/leaf issuance, SKI/AKI, strict CA checks, single-buffer PKCS#8 and byte-vector PEM | `xw_` | der, x509, sign |
| `handshake_server.blood`, `handshake/server_wire.blood` | Server state machine, ClientHello reader and server-flight writers | `srv_` | handshake, server_config |

## Tests

Known answers come from FIPS 180-4, FIPS 197, RFCs 4231, 5869, 6979, 7748 and 8439,
RFC 8448 §3, the GCM specification and selected Wycheproof vectors. These include
low-order X25519 inputs and invalid P-256 ECDH points.

- `x509_tests.blood` exercises signed chains, path search, rollover, path length, usage,
  name constraints, both validity boundaries, non-canonical DER and signature binding.
  Explicit trust anchors have their own policy: their self-signature, `cA`, key usage and
  notBefore do not establish trust. Expiry, path length, name constraints and EKU restrictions
  still apply. The validator can backtrack to another issuer with the same name.
- `protocol_tests.blood` covers the authenticated inner record limit, every single tag-bit
  change for all three suites, ticket extensions, fragmentation and explicit key updates.
- `sign_tests.blood` checks every RFC 6979 A.2.5 signature byte for byte, independent
  verification, deterministic replay, CertificateVerify hashing and key redaction.
- `rsa_p384_sign_tests.blood` covers RSA-PSS and ECDSA P-384 signing, strict PEM loading, scheme
  negotiation, and RSA-CRT fault-check `BadSignature` handling.
- `server_config_tests.blood` covers strict PEM and chain loading, key/SPKI mismatch, encrypted
  and SEC1 keys, size caps, SNI wildcard/fallback selection and ALPN preference/refusal.
- `handshake_server_tests.blood` drives the Blood client and server together, including one-byte
  fragmentation, byte-exact fixed-seed replay, all suite/group combinations, HelloRetryRequest
  transcript rewriting and second-hello drift, and application data in both directions. The
  `tlsprobe` app exposes the same sans-I/O server to external TLS clients for interoperability.
- `handshake_tests.blood` replays five exchanges recorded against `openssl s_server`: one per
  suite, one HelloRetryRequest, one declined client certificate. The server's bytes are the
  recording, and the client must produce the recorded client bytes from the same seed. The refusals
  are those flights with one thing changed and sealed again.
- `vectors_tests.blood` holds what every test file shares (`hex`, `is_hex`, `holds_hex`).
  A ChaCha20-Poly1305 `AeadKey` must leave its AES round keys and GHASH `H` unset (`aead_tests.blood`).
- `aes_tests.blood` checks 1/4/8-way GHASH boundary lengths and counter-batch tails against
  the scalar reference (white-box S-box, 16-lane, and GHASH basis-pair checks live in
  `std/crypto/aes_gcm_tests.blood`). `aes_gcm_tests.blood` runs the record vectors through
  `aes_gcm_seal`/`aes_gcm_open`. The independent scalar `soft_gcm_seal`/`soft_gcm_open`
  reference is test-only: its S-box lookup depends on the key.

```sh
blood check pkg/tls/
blood lint pkg/tls/
BLOOD_RT_SCRUB=1 BLOOD_RT_NOCACHE=1 blood test pkg/tls/
blood test -k 'RFC 8448' pkg/tls/record_tests.blood
blood build tlsprobe.main --emit-ir --target x86_64-pc-windows-msvc -o out/tls-win-ir
```

## Rules

- The package is one namespace, and a `priv fn` still takes its name in it. A helper carries its
  file's prefix, in the test file too; `blood map --names 'tls.rec_*'` lists the names already taken.
- A test's title is its name: one that equals a definition's (`test "be16"`) is
  `duplicate_definition`.
- Anything that compares, selects or copies on a secret goes through `std.crypto`
  constant-time helpers, never a bare `==`, an `if` or a memory table index. Verification of
  public values may take any time.
- A doc comment states the contract and cites the section it comes from; the tests quote the same
  section. Where the two disagree, the RFC decides and both are fixed in one commit.

## Record protection

The AES-GCM circuit processes sixteen blocks per batch. The same Boolean circuit substitutes bytes
in the key schedule and in encryption. With the GHASH subkey `H = E_K(0^128)` precomputed on key
installation, the first batch supplies the tag mask `E_K(J0)` and fifteen counter blocks
(`2..=16`), followed by sixteen counter blocks per batch. GHASH runs in SP 800-38D §6.3 big-endian
bit order using 4-bit nibble tables indexed via SIMD `swizzle` (`u8x16`/`u8x32`) with 1/4/8-way
aggregation selected by input length. Neither primitive performs a secret-indexed memory table
lookup. The package has no C sources.

ChaCha20 uses eight parallel blocks followed by a scalar tail. Poly1305 uses the low
two bits cleared by clamping to fold high terms modulo 2¹³⁰ − 5. Both AES-GCM and
ChaCha20-Poly1305 check the whole tag with `std.crypto.ct_eq` before appending any plaintext.

## CI verification coverage

The automated cryptography workflows cover `std.crypto` and `pkg/tls` together (repo-wide counts,
not `pkg/tls`-only):

- **`tools/binsec`** (`.github/workflows/crypto-binsec.yml` and `.github/workflows/compiler-release.yml`):
  58 `secure` targets (10 in `pkg/tls`, 48 in `std.crypto`) plus 10 `insecure` negative controls
  (68 total), run with BINSEC/Rel on the Linux baseline `x86-64` (SSE2) software path with
  `BLOOD_LTO=off` in automated CI (`thin`/`full` are manual `workflow_dispatch` only). CPUID
  latches pin off AES-NI, PCLMULQDQ, and SHA-NI, and proofs are bounded to fixed public lengths.
  `x86-64-v3` (AVX2/BMI2) is outside `tools/binsec`.
- **`tools/ctgrind`** (`.github/workflows/crypto-ctgrind.yml` and `.github/workflows/compiler-release.yml`):
  13 fail-closed Valgrind Memcheck suites (4 in `pkg/tls`: `tls_aead`, `tls_hkdf_sha2`,
  `tls_record`, `tls_ec_basic`; 9 in `std.crypto`), 2 negative controls (branch and address taint),
  and a fail-closed zero-`div`/`idiv` `objdump` gate on Linux `x86-64`. Push and PR runs execute
  `x86-64-v3` with `BLOOD_LTO=off` (`generic` and `thin`/`full` LTO are manual `workflow_dispatch`
  only); automated `generic` coverage and `BLOOD_LTO=full` run in the release workflow's
  `x86-64-v3`/`generic` × `off`/`full` matrix. `tools/ctgrind` does not latch `__blood_cpuid_*`,
  so it executes whichever AES-NI, PCLMULQDQ, or SHA-NI path Valgrind and the runner CPU expose
  (`x86-64-v3` itself does not statically enable those instructions). It is dynamic taint analysis
  over executed inputs for secret-dependent branches and memory addresses, not an exhaustive proof.
  Both workflows also pass `--include-known-leaks` to run 4 tracked `pkg/tls` known-leak audit
  suites (`tls-ec-mul`, `tls-ecdsa-sign`, `tls-rsa-pss` — which exercises `rsa_pss_sign` /
  `rsa_pss_sign_message` and therefore `rsa_crt_sign` — and `tls-record-open`; see `tools/ctgrind/`
  for per-suite caps and baseline sites). Findings within their documented sites and error/context
  caps emit warnings and do not block; exceeding a cap, introducing an unexpected error, missing
  the completion marker, or crashing still fails the run.
- **`tools/wycheproof`** (`.github/workflows/crypto-wycheproof.yml`): 38 pinned C2SP Wycheproof
  files (26 calling `pkg/tls` verification/ECDH entry points directly — 7,590 executed, 152
  skipped, 7,742 total — and 12 calling `std.crypto` directly; 9,738 executed, 359 skipped for
  unsupported parameters, 10,097 total).
- **Outside automated CI constant-time coverage:** hardware-accelerated `x86-64` paths are latched
  off in `tools/binsec` (and not guaranteed to execute in `tools/ctgrind`), `arm64` (including
  ARMv8 AES/PMULL) is not exercised by either constant-time gate, `x86-64-v3` is outside
  `tools/binsec`, `generic` in `tools/ctgrind` is release-only, and unexercised LTO modes
  (`thin`/`full` in `tools/binsec`, `thin` in `tools/ctgrind`, plus `full` in `tools/ctgrind` on
  non-release runs) are not run continuously.

## Check the server against OpenSSL

`apps/tlsprobe` (in the private repository) serves one connection at a time on loopback and sends `close_notify` after
each handshake. Supply a chain for `example.test` and its matching key. Run the bounded
listener in one terminal, then the client in another (Linux, OpenSSL 3).

```sh
blood build tlsprobe.main -o out/tlsprobe
timeout 60s out/tlsprobe 8443 chain.pem leaf-key.pem
```

```sh
for suite in TLS_AES_128_GCM_SHA256 TLS_AES_256_GCM_SHA384 TLS_CHACHA20_POLY1305_SHA256; do
  for group in X25519 P-256 P-384:P-256; do
    timeout 5s openssl s_client -connect 127.0.0.1:8443 -tls1_3 \
      -ciphersuites "$suite" -groups "$group" -alpn http/1.1 \
      -servername example.test -verify_hostname example.test \
      -CAfile root.pem -verify_return_error -brief -ign_eof </dev/null || exit 1
  done
done
```

`P-384:P-256` offers a first share the server cannot use, so it must request P-256.
