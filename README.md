# w

![Image](./art/image.png)

A self-hosted alternative to ngrok to tunnel local HTTP to the web.

## Comparison

| Feature | w-share | ngrok | Cloudflare Tunnel | localhost.run | serveo.net |
| --- | --- | --- | --- | --- | --- |
| Self-hosted | ✅ Yes | ❌ No | ❌ No | ❌ No | ❌ No |
| No account required | ✅ Yes | ❌ No | ❌ No | ✅ Yes | ✅ Yes |
| Own domain control | ✅ Yes | ⚠️ Optional | ✅ Yes | ⚠️ Optional | ⚠️ Optional |
| Custom subdomains | ✅ | ⚠️ Plan-based | ✅ | ⚠️ Limited | ⚠️ Limited |
| Authentication | ✅* | ⚠️ Plan/config | ⚠️ Access config | ❌ | ❌ |
| Session duration | ✅ Unlimited | ✅ No timeout | ✅ Persistent | ⚠️ Not stated | ⚠️ Not stated |
| QR sharing | ✅ | ❌ | ❌ | ❌ | ❌ |
| Server control | ✅ Full | ⚠️ Limited | ⚠️ Cloudflare-managed | ❌ | ❌ |


* `w-share` supports Basic Auth per tunnel.


`w-share` is best when you want a small tunnel server under your own control. Hosted tools are usually easier to start with, but depend on third-party infrastructure and account limits.

## Table of contents

- [From version 1 to version 2](#from-version-1-to-version-2)
- [Client](#client)
  - [Install](#install)
  - [Expose a local target](#expose-a-local-target)
  - [Shell completions](#shell-completions)
- [Comparison](#comparison)
- [Server](#server)
  - [Run directly](#run-directly)
  - [Proxies and client addresses](#proxies-and-client-addresses)
  - [Docker Compose](#docker-compose)
  - [Kubernetes](#kubernetes)
- [License](#license)

## From version 1 to version 2

Read this before you upgrade a server or a client.

Server:

- Version 1 read `CF-Connecting-IP`, `True-Client-IP` and `X-Real-IP` without an option. Version 2 reads only `X-Forwarded-For`, from the right. To read another header, name it with `--client-ip-header`.
- Both versions trust loopback and private network proxies by default. Version 2 can change that list with `--trusted-proxy`. See [Proxies and client addresses](#proxies-and-client-addresses).
- `--domain` is refused if it holds `/`, `:`, spaces or control characters, or if it equals the token.
- The log shows request paths without the query string.

Client:

- An `https` server must offer TLS 1.3. A public `https` target must offer it too.
- A wrong token stops the client. Version 1 tried again.
- With `--auth`, your local site no longer gets the `Authorization` header.
- Your local site now gets the visitor's headers on a WebSocket, `Cookie` and `Origin` included. With the default `--host-header rewrite`, an `Origin` of the public address is changed to the local one. With `preserve`, allow the public address.
- `w-share update` without a tag never installs an older version.
- Each request opens a new connection to your local site. More than about 16,000 requests within 30 seconds can use up the free ports of a Mac, and visitors then get 502 until ports are free again. Version 1 reused connections.

Systems:

- macOS 14.4 or newer. Version 1 ran on macOS 13.
- Linux with glibc 2.25 or newer. Version 1 ran on glibc 2.17.
- There is no Windows file yet. On Windows, stay on version 1.

## Client

### Install

The release installer downloads the matching macOS or Linux binary for your machine and verifies it with `checksums-sha256.txt`. It installs to `~/.local/bin/w-share` by default.

The program needs macOS 14.4 or newer, or Linux with glibc 2.25 or newer. Linux with musl, such as Alpine, is not supported. The alpha has no Windows file.

```bash
# macOS and Linux: installs as ~/.local/bin/w-share
curl -fsSL https://raw.githubusercontent.com/eznix86/w-share/main/install.sh | sh
```

Pin a specific release by passing the tag explicitly.

```bash
curl -fsSL https://raw.githubusercontent.com/eznix86/w-share/main/install.sh | sh -s -- v2.0.0-alpha.1
```

A pre-release is installed only when you name its tag.

Override the install directory with `W_INSTALL_DIR` if you want a different target path.

```bash
curl -fsSL https://raw.githubusercontent.com/eznix86/w-share/main/install.sh | W_INSTALL_DIR=/usr/local/bin sh -s -- v2.0.0-alpha.1
```

Override the installed command name with `W_BINARY_NAME` if needed.

```bash
curl -fsSL https://raw.githubusercontent.com/eznix86/w-share/main/install.sh | W_BINARY_NAME=my-w-share sh
```

If `~/.local/bin` is not already in your `PATH`, add it in your shell profile:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

### Expose a local target

```bash
w-share http :8000
w-share http https://awesome-local-website.localhost
w-share share :8000 --name docs
w-share share :8000 --qr
w-share share :8000 --auth
```

The client prompts for the server URL and shared token on first run and stores them in `~/.config/w-share/config.json`.

Use `--qr` to print a terminal QR code for the assigned public URL.
Use `--name` to request a custom public subdomain like `docs.share.domain.tld`.
Use `--auth` to protect the public URL with Basic Auth. Pass `username:password` inline or omit the value to be prompted.

The prompt form is recommended so credentials do not end up in your shell history.

With `--auth`, the `Authorization` header does not reach your local site.

The browser's `Origin` header is passed on with HTTP requests. If your site only accepts its local address, allow the public address too.

The client stops when the server refuses the token. Run `w-share config` to save the right one.

With an `https` server URL, the server must offer TLS 1.3. The TLS library of the client has no public audit.

Each tunnel has limits. At most 250 requests can wait for an answer, and at most 1,000 visitor WebSockets can be open. Above a limit, the visitor gets a 503.

To update the saved client configuration later:

```bash
w-share config
```

Print the installed version for scripts with:

```bash
w-share version --json
w-share version --text
```

Update the installed CLI to a newer release:

```bash
w-share update
```

Install a specific release with:

```bash
w-share update v1.0.4
```

A tag also installs an older version. Without a tag, `w-share update` never does. It installs the latest normal release only if that release is newer than yours.

Uninstall the CLI, installed completions, and legacy `w` binary if it belongs to this project:

```bash
w-share uninstall
```

Also remove saved client configuration with:

```bash
w-share uninstall --purge
```

### Shell completions

The installer adds completions automatically for detected bash, zsh, and fish setups. Disable this with `W_INSTALL_COMPLETIONS=0` if you prefer to manage completions yourself.

Generate completions manually with:

```bash
w-share completion bash
w-share completion zsh
w-share completion fish
```

Install them with:

```bash
# bash
mkdir -p ~/.local/share/bash-completion/completions
w-share completion bash > ~/.local/share/bash-completion/completions/w-share

# zsh
mkdir -p ~/.zsh/completions
w-share completion zsh > ~/.zsh/completions/_w-share

# fish
mkdir -p ~/.config/fish/completions
w-share completion fish > ~/.config/fish/completions/w-share.fish
```

## Server

### Run directly

```bash
W_SHARE_TOKEN=dev-token w-share serve --domain share.domain.tld --port 8080
```

Generate a token with:

```bash
openssl rand -hex 24
```

### Proxies and client addresses

`--client-ip-header` and `--trusted-proxy` exist only in version 2.

The server limits login tries by the address of the visitor. It reads that address from a proxy header only when the proxy is trusted. By default, it trusts loopback and private network addresses, and it reads `X-Forwarded-For`.

Behind Cloudflare, you must name the Cloudflare header.

If `cloudflared` or a local proxy is in front of the server, its address is private and already trusted:

```bash
W_SHARE_TOKEN=dev-token w-share serve --domain share.domain.tld --client-ip-header CF-Connecting-IP
```

If Cloudflare connects to the server directly, its addresses are public. You must trust them too. Set `CLOUDFLARE_RANGES` to all the IPv4 and IPv6 ranges on [Cloudflare's IP ranges page](https://www.cloudflare.com/ips/), separated by commas, without spaces:

```bash
W_SHARE_TOKEN=dev-token w-share serve --domain share.domain.tld --client-ip-header CF-Connecting-IP --trusted-proxy "$CLOUDFLARE_RANGES"
```

Use `--trusted-proxy` to say which proxies to trust. It takes addresses and networks, separated by commas. Your list replaces the default.

A proxy with a public address, IPv4 or IPv6, is not trusted by default. List it:

```bash
W_SHARE_TOKEN=dev-token w-share serve --domain share.domain.tld --trusted-proxy 2001:db8::/48
```

With a published Docker port, visitors can reach the server with a private address. The server would then believe a header that the visitor wrote. If there is no proxy in front, trust nobody:

```bash
W_SHARE_TOKEN=dev-token w-share serve --domain share.domain.tld --trusted-proxy none
```

### Docker Compose

```yaml
services:
  w-share:
    image: ghcr.io/eznix86/w:2.0.0-alpha.1
    restart: unless-stopped
    command:
      - serve
      - --domain
      - share.domain.tld
      - --port
      - "8080"
    environment:
      W_SHARE_TOKEN: your-shared-token
    ports:
      - "8080:8080"
```

Replace:
- `share.domain.tld` with your public tunnel domain
- `your-shared-token` with the token used by your clients

This example publishes a port. Read [Proxies and client addresses](#proxies-and-client-addresses) before you use it.

### Kubernetes

Use `ghcr.io/eznix86/w:<tag>` in your Deployment and pass the server args to the container:

```yaml
containers:
  - name: w-share
    image: ghcr.io/eznix86/w:2.0.0-alpha.1
    imagePullPolicy: IfNotPresent
    args:
      - serve
      - --domain
      - share.domain.tld
      - --port
      - "8080"
    env:
      - name: W_SHARE_TOKEN
        valueFrom:
          secretKeyRef:
            name: w-share-auth
            key: token
```

Your Ingress should route both the root domain and wildcard subdomains to the same service:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: w-share
spec:
  ingressClassName: nginx
  rules:
    - host: share.domain.tld
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: w-share
                port:
                  number: 80
    - host: '*.share.domain.tld'
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: w-share
                port:
                  number: 80
```

Replace:
- `share.domain.tld` with your public tunnel domain
- `w-share` with your Service name if different

If you use cert-manager, request a certificate for both the root domain and wildcard subdomain:

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: w-share-tls
spec:
  secretName: w-share-tls
  issuerRef:
    name: your-cluster-issuer
    kind: ClusterIssuer
  dnsNames:
    - share.domain.tld
    - '*.share.domain.tld'
```

## License

[MIT](./LICENSE)
