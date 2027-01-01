# localtls

A copy of Blood's `tls.awslc` for HTTPS sites on the user's own machine or network.
It does not check the certificate. The connection that carries the user's token must use `tls.awslc`.

```blood
let .Some(local) = localtls.parse_local_name(host) else { return }
let .Some(near) = local_address.near(address) else { return }
provide { localtls.Sys, localtls.Live(local) } {
    let opened = line.start_local(near, local, std.sys.Clock.wall())?
}
```

A local name is `localhost` or a name that ends in `.test`, `.localhost` or `.local`.
IP addresses are not local names, as in the Bun client.
The name does not prove where the connection goes, so `line.start_local` also needs a `local_address.Near`.
That is a loopback address, a private one (10/8, 172.16/12, 192.168/16, fc00::/7), a link-local one (169.254/16, fe80::/10) or one in 100.64/10, also in the IPv4-mapped form.
With `connect`, the caller opens the socket to the host it named.

## Differences from `tls.awslc`

- No check of the certificate chain, dates, name or CA flag. The handshake signature and the record checks stay.
- TLS 1.2 is allowed, with ECDHE and AEAD ciphers only. A server must sign with ECDSA, Ed25519 or RSA-PSS.
- On a TLS 1.2 session `update_keys` returns `tls.Error.Disabled` and the session stays open.
- On TLS 1.2 a warning alert is not reported as the reason of a later error.
- `connect` takes a timeout of at most one day.
- Under TLS 1.2, `PeerInfo.suite` shows the 1.3 suite with the same AEAD and hash.
- `Live` takes a `LocalName` and refuses every other server name.
- `Live` implements `localtls.UncheckedTls`, not `tls.Tls`. Only `line` turns it into TLS, around its local connections.
- `UncheckedTls.Refusing` refuses every opening. Use it when the target is not local.
- C symbols start with `localtls_`.

The copied code keeps its comments. Where they say that only TLS 1.3 is used or that names are checked, this list wins.

## Tests

From `blood/`:

```sh
blood test localtls
bun test ./localtls/archives.e2e.ts ./localtls/network.e2e.ts
```

The network tests need `bun`, `node` and `openssl`.

## Update to a new Blood version

1. Change `toolchain` in `blood/workspace.blood` and run `blood pkg lock`.
2. `localtls/upstream.sh apply <blood checkout>`. It stops if the copy has an edit that `upstream.patch` does not hold.
3. `localtls/upstream.sh diff <blood checkout>` writes the new `upstream.patch` and `upstream.tag`.
4. Read `git diff localtls/upstream.patch`. `diff` writes the patch from whatever the copy holds, so `check` passes even when a change of ours was lost or a new check of upstream was removed. Only reading the patch shows it.
5. `localtls/upstream.sh check <blood checkout>` shows that upstream plus the patch gives this copy.
6. Run both test commands.

A new C function upstream needs a `#define blood_tls_... localtls_...` line in `tls_shim.c`.
