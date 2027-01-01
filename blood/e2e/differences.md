# Where the Blood server may differ from the Bun server

Run the suite: `bun run blood/e2e/run.ts` (add `--slow` for the 30 second timeout). Set `W_SHARE_E2E_SERVER` to judge another server. The command is split on spaces and gets `--domain`, `--port` and `W_SHARE_TOKEN`.
For the Blood server, run `blood build w.main --release -o w` in `blood/`, then set the variable to `<absolute path>/w serve`.

While `W_SHARE_E2E_SERVER` is unset the Bun server is judged: tests marked "required" are skipped and tests marked "Bun only" run. The suite assumes that the server trusts `X-Forwarded-For` from a loopback peer.

## Differences and surprises

| Point | Bun today | Blood | Suite |
|---|---|---|---|
| WebSocket data and close | Any `/ws` socket that knows the id is obeyed | Only the owning tunnel | required |
| Client IP | `CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, then `X-Forwarded-For` from the left | `X-Forwarded-For` only, from the right | required |
| Empty `Origin` | Accepted | Refused with 403 | required |
| Malformed HTTP | Partly refused | Refused more strictly | survival only, plus 400 for cases Bun also refuses |
| Tunnel response with a bad header name or value, or status 100 to 199 | The whole server process exits | Must survive | required: the server must survive |
| Status line and headers of the server's own answers, the 404 page among them | A reason phrase (`404 Not Found`), a `Date` header | No reason phrase, no `Date`. Header names are written differently. The bodies are the same, byte for byte | not tested |
| Several `set-cookie` headers | Only the last one reaches the browser (the client and the protocol hold one value per name) | All of them, when the client sends the `setCookies` field. The Bun client does not, so through it only the last one | asserts the last one, with the Bun client |
| Reader of the server log goes away | The server ends with `EPIPE` | The server goes on serving, the log lines are lost |
| Requests that wait for an answer | At most 1,000 in total | At most 1,000 in total and 250 per tunnel, then 503 | not tested here, unit tests |
| A `/ws` socket that has not registered | No limit of its own | Closed after 10 seconds (1008) or a message above 64 KiB (1009) | not tested here, unit tests |
| Limits per client address over IPv6 (upgrade, login, password) | Per full address | Per /64 network. The log keeps the full address | required |
| Limits over many /64 networks of one /48 | None | The /48 counts too, with a limit 16 times higher (320 upgrades, 160 logins or passwords). Both must allow. A right token gives its own attempt back to both. A right password frees the /64 only, and only wrong passwords count | not tested here, unit tests |
| IPv4 address behind NAT64 (`64:ff9b::/96`) | Counted as IPv6 | Counted as its IPv4 address, never trusted as a proxy | not tested here, unit tests |
| More clients than a limit table holds (10,000) | The table has no limit | The oldest entry is given up for the new one, no client is refused | not tested here, unit tests |
| Which proxies are trusted to name the visitor | Loopback and private networks | The same, or only what `--trusted-proxy` lists, or nobody with `none` | `--trusted-proxy`: required |
| A port that another program holds for IPv4 only | Not checked here | Refused at start | not tested here, unit tests |
| A client in the first moment of the start | Not affected | The test bind for IPv4 can take the connection and then reset it. Connect again | not tested |
| A machine without IPv6 | Not checked here | Listens on 0.0.0.0 and logs `ipv6_unavailable` | not tested here, unit tests |
| Message from a visitor WebSocket | No limit of its own | At most 11 MiB, then 1009 | not tested here, unit tests |
| Request body that stalls | No limit of its own | 408 after 60 seconds without a byte or 10 minutes in total. While the answer before it still drains, that counts as progress | not tested here, unit tests |
| Unfinished bodies and WebSocket messages | No limit of its own | 256 MiB over all connections, then 503 or 1013 | not tested here, unit tests |
| Visitor WebSockets per tunnel | No limit of its own | At most 1,000, then 503 | not tested here, unit tests |
| Connections | No limit of its own | At most 10,000. A new one then replaces the oldest that has completed no request and no login, else the HTTP connection that has been between two requests the longest, else it is closed | not tested here, unit tests |
| Pipelined requests | No limit of its own | One answer per turn of one connection. The next one waits while 1 MiB or more waits for the visitor | 1,000 at once, read slowly, all answered in order |
| Open files | Not looked at | The soft limit is raised up to the hard limit. If that is too low, the connection limit is the limit minus 64, with one log line | not tested here, unit tests |
| Output that a peer does not take | Kept | A connection that takes no byte for 30 seconds is closed | not tested here, unit tests |
| Output waiting for one connection | No limit of its own | 16 MiB for a visitor (a WebSocket is closed with 1013), 64 MiB for a tunnel | not tested here, unit tests |
| Output that a visitor takes too slowly | Kept | What waits for an HTTP visitor must be empty at some moment within 10 minutes, else the connection is closed. WebSockets are not concerned | not tested here, unit tests |
| Output waiting in total | No limit of its own | 512 MiB, then the visitor that has been still the longest is dropped, tunnels last | not tested here, unit tests |
| Wrong basic-auth passwords | Not limited | 10 per client IP and site in 5 minutes, then 429 with `Retry-After` | not tested here, unit tests |
| `--domain` with `/`, `:`, spaces or control characters, or equal to the token | Accepted | Refused, exit code 1 | not tested here, unit tests |
| Local path that starts with `//` | The client fetches that other host and returns its answer | Not decided | server passes the path unchanged, client bug not tested |
| Close code and reason from the browser | Dropped, the upstream does not get them | Not decided | only that the upstream socket closes |
| `ws-proxy-close` with no code | Browser gets 1000 | Not decided | not tested |
| `ws-proxy-close` with code 999, 1015 or 70000 | 999 and 1015 are sent as given, 70000 becomes 4464 | Not decided | not tested |
| Subprotocol | The first offered one is accepted before the upstream chooses | Not decided | Bun only |
| `Origin` on a browser WebSocket to a tunnel | Not checked, passed to the upstream | Not decided | not tested |
| Path with `.` or `..` segments | Normalised before the upstream sees it | Not decided | not tested |
| `GET` with a body | The body is dropped | Not decided | not tested |
| Host with a trailing dot | Treated as the root domain | Not decided | not tested |
| `x-forwarded-port` | Taken from the `Host` header, 80 when it has none | Not decided | asserts the 80 case |
| Headers named in `Connection` | Still forwarded | Not decided | not tested |
| Tunnel response headers such as `Connection` or `Content-Encoding` | Passed to the browser unchecked | Not decided | only `Content-Length` |
| `ws-proxy-data` with bad base64 or bad UTF-8 text | An empty frame, or U+FFFD | Not decided | not tested |
| Unknown method such as `BREW` | 501 from Bun itself | Not decided | not tested |
| Bare LF line ends | 505 | Not decided | not tested |
| `path` in `request_forwarded`, `request_completed` and `ws_proxy_upgraded` | With the query string | Without it, a query can hold a secret | the suite asks for paths without a query |
| Log value above 2,048 bytes | Written whole | Cut, then `[cut]` | not tested here, unit tests |
| DEL, C1 controls, U+2028, U+2029 and marks that reorder text in a log value | Written as they are | Escaped as `\u....`, the value read back is the same | not tested here, unit tests |
| Log lines of the server itself | None, the runtime prints errors as plain text | `system_error`, `log_lines_dropped`, `connection_limit_reached`, `connection_limit_cleared`, `open_files_limited` | not tested here, unit tests |
| Stdout that takes nothing | Not looked at | Up to 1 MiB waits, then lines are dropped and counted. The server goes on | not tested here, unit tests |
| A write to stdout that fails inside a line | Not looked at | The rest of that line is dropped and counted, the next line starts on a new line | not tested here, unit tests |
| Log lines that wait at the stop | Not looked at | At most 1 second to go out, then one line on stderr says how many are left, if stderr takes it | not tested here, unit tests |
| Unknown `LOG_LEVEL` | Stack trace, exit code 1 | One line on stderr, exit code 1 | not tested here, unit tests |

## Local commands

The suite above judges the server only. These points are covered by `blood test`.

| Point | Bun today | Blood |
|---|---|---|
| `completion serve` options | `--domain`, `--port` | Also `--client-ip-header`, `--trusted-proxy` |
| zsh completion of the options after `version`, `serve`, `uninstall`, `completion` | Offers nothing | Offers them |
| Unknown shell | `Unsupported shell. Expected one of: bash, zsh, fish` | `error: unsupported shell, expected one of: bash, zsh, fish` |
| `uninstall` output | Decorated, warnings on stdout | Plain lines, warnings on stderr |
| `HOME` empty or relative | The home of the user account is used | Refused, nothing is removed |
| Relative `PATH` entries | Searched | Skipped |
| `--help` check of a program | No time limit | 10 seconds |
| Environment of the program under the `--help` check | Inherited, with `W_SHARE_TOKEN` | Inherited, without `W_SHARE_TOKEN` |
| Old `w` that is a link to `w-share` | Left as a broken link | Removed |
| `w` or `w-share` that is not a native program (ELF, 64 bit or universal Mach-O), such as a script with or without `#!` | Started for the `--help` check, removed when the help matches | Never started, never removed |
| `.zshrc` under `sudo` (`SUDO_USER` set) | Edited | Left, with a warning |
| `.zshrc` with more than one hard link | Edited | Left, with a warning |
| zsh block with other lines than `install.sh` writes | Cut | Left, with a warning |
| `.zshrc` changed by another program during the edit | Overwritten | Left, with a warning |
| zsh block markers | Found anywhere in a line, first start to last end | Whole lines, one block at a time |
| zsh block with no end marker | Left, no message | Left, with a warning |
| `.zshrc` that cannot be read or is not UTF-8 | No message, other bytes may be rewritten | Left, with a warning |
| `.zshrc` write | In place | Atomic replace, the rights and a link are kept |
| Settings write | In place, rights set after the write | Atomic replace, the new file is 0600 before it holds the token |
| Settings read | Broken and missing look the same | Both mean nothing saved, the result tells them apart |
| Settings file over 64 KiB | Read | Not usable |
| `update` when the latest version cannot be read | Runs the installer without a word | An error, nothing is run |
| `update` without a tag when the installed version is newer than the latest release | Installs the latest release, which is older | Says so and changes nothing, exit code 0 |
| `update` with a tag that is not a version | Given to the installer | Refused before anything is fetched |
| `update` download of the installer | Bun's own HTTPS | `curl`, at most 256 KiB |
| Environment of the installer and of `w-share version --text` | Inherited, with `W_SHARE_TOKEN` | Inherited, without `W_SHARE_TOKEN` |
| `w-share version --text` during `update` | No time limit | 10 seconds |
| `update` on another system than macOS or Linux | Refused | Not checked, the program is built for these two only |
| `config` server check | `fetch` of the typed address, so a `ws` or `wss` address is refused ("protocol must be http:, https: or s3:") and so is an `http` address with a path (404) | `GET /` on the host and port, over TLS unless `http` or `ws` was typed. Both are accepted, as `http` can use them |
| `config` token check | Always on `/ws` | On the address that `http` uses. A `ws` or `wss` address without `/ws` fails and says to check the server address |
| `config` check of a certificate that is refused, or of a server without TLS 1.3 | The message of the runtime | Says which of the two it is. Nothing is sent to that server |
| `config` check over a proxy | `fetch` reads `HTTP_PROXY` and `HTTPS_PROXY` | Connects directly, as the tunnel does |
| `config` certificate authorities | The list of Bun | The list of the system |
| `config` when the certificate authorities of the computer cannot be loaded | Not a separate case | Says "The certificates of this computer could not be loaded" and connects to nothing |
| `config` time limit | None for the server check, 10 seconds for the token | 10 seconds for each |
| `config` answer of the server check | Read as a whole | The head only, at most 64 KiB |
| Ctrl-C during a check of `config` | The process ends | `Cancelled`, exit code 1 |
| `config` questions | Decorated prompts and spinners | Plain lines on stderr |
| `config` without a terminal | Waits for input | Says to run it in a terminal |
| `config` server without a scheme, such as `share.example.com` | Refused | Accepted, saved as typed |
| `config` with a rejected token | Shows the text that the server sent | A fixed text |
| `config`, Enter at the server question with a saved server | Says that the URL is required | Keeps the saved server |
| `config`, Escape at a question | Cancels | Does not cancel. Ctrl-C and Ctrl-D cancel |
| `config` typing between the server answer and the end of the token question | Shown until the token question opens | Hidden, and what was typed early may be dropped |
| `config` token with a control character, such as Escape or an arrow key | Sent to the server | Refused and asked again |
| `config </dev/tty` on macOS, Ctrl-C at the server question | Cancelled, exit 1 | Ended by the signal, exit 130, because the poller refuses `/dev/tty` |
| Intro and update notice | Decorated by the prompt library | Plain lines on stdout |

## Client

What the Blood client's request, answer and address packages do differently from the Bun client. No suite judges these points yet: the unit tests do.

| Point | Bun today | Blood |
|---|---|---|
| `Accept-Encoding` to the local site | The browser's value, else `gzip, deflate, br, zstd`. The body is decoded and `content-encoding` is dropped | `identity`. If an encoded body comes anyway, it keeps its `content-encoding` |
| Headers added to the local request | `User-Agent: Bun/x`, `Accept: */*` and `Connection: keep-alive` when missing | None |
| Hop-by-hop headers from the tunnel, and headers named in `Connection` | Given to `fetch` | Not sent on |
| `Proxy-Connection` and headers named in `Connection` in the answer of the local site | Sent to the server | Dropped by the client |
| `GET` or `HEAD` with a body | `fetch` refuses, the browser gets 502 | Sent with its `Content-Length` |
| Path with `.` or `..`, `\`, a tab or a line break | Rewritten by the URL parser | Sent as it is. A byte that cannot stand on the request line is percent encoded |
| `#` in a path | The rest is dropped | Sent as `%23` |
| Header from the tunnel with a bad name or value | No answer | The request cannot be written, so it can be answered with 502 |
| `preserve` with a forwarded host that is not a host | Sent as it is | The target host |
| `--host-header` with port 0, a port above 65535 or a bad IPv6 literal | Accepted | Refused |
| Failure text in the 502 | The message of the runtime | A fixed text that names at most the target address |
| User name or password in the target or the server | Accepted | Refused |
| Scheme such as `ftp://` in the target or the server | Read as a host name | Refused |
| Host with non-ASCII letters or `%` | Converted | Refused |
| Short IPv4 forms such as `8000` or `127.1`, long IPv6 forms | Rewritten to the full or short form | Kept as typed, in lower case |
| Server path of a `ws` or `wss` URL with `.` or `..` | Normalised | Kept as typed |
| Headers of the visitor on a local WebSocket | None: only the target `Host` and the subprotocols. `--host-header` does not apply | `Cookie`, `Origin` and the other end to end headers, as for a request, without `Sec-WebSocket-*`. The `Host` follows `--host-header` |
| `Authorization` when the tunnel has `--auth`, for requests and WebSockets | Sent to the local site with requests. It holds the tunnel password | Not sent. Without `--auth` it passes on |
| `Origin` of the public host on a local WebSocket whose `Host` is replaced | Not sent | Rewritten to the scheme of the target and the new `Host`. A foreign `Origin` or `null` stays. Normal requests keep theirs |
| Subprotocols offered to the local site | All of the visitor | Only the first, which the server already accepted. The socket is closed when the local site does not take it |
| Control characters and escape sequences in a request method or path | Sent to the terminal as they are | Shown escaped, such as `\x1b` or `\u{202e}`. Marks that reorder or break a line too |
| Long request method | Shown whole | Cut and marked above 7 columns |
| Cut of a long path | Can split a character of two UTF-16 units | Never splits a character or a shown escape |
| When colour is off | `chalk` decides: terminal, `FORCE_COLOR`, `--no-color`, `TERM`, CI variables. `NO_COLOR` is not read | Off when `NO_COLOR` has a value or the output is not a terminal. Nothing else is read |
| QR code of a text with only digits, or only capitals and ` $%*+-./:` | The shorter numeric or alphanumeric mode | Byte mode. A public URL has small letters, so it is drawn the same |
| QR code of an empty text or of more than 200 bytes | Drawn | Refused |
| Name the server gave, still in use after 3 minutes | Not kept at all | The client connects at once without a name and gets a new one. A name chosen with `--name` is never dropped: the client stops |
| Delay before the next try | Always 2 seconds | 2 seconds, doubled for each failure in a row up to 30. Back to 2 after a registered session |
| Refused token | Tries again | Stops |
| Refused server certificate | Tries again | Stops on a first session. After a registered session it waits 30 seconds |
| Server that opens no secure connection, such as only TLS 1.2 or no TLS at all | Tries again | Stops on a first session with a message that names TLS 1.3. After a registered session it waits 30 seconds |
| Certificate or TLS failure on some addresses of the server, another failure on the rest | Tries again | Tries again if an address refused, cut or timed out. Stops if the others have no route |
| Limits of one connection to the server | Left to the runtime | At most 8 addresses, IPv4 and IPv6 in turn, each in the order of the lookup. 10 seconds in total to connect, 3 for one address while others are left. Then 10 seconds for TLS, 10 for the upgrade and 10 for the login. 60 seconds from the start to the registration |
| HTTP answer to the WebSocket upgrade other than a switch | Left to the runtime | Ends the connection with its message. The other addresses are not tried |
| Name in use | Tries again | Tries again for 3 minutes from the first refusal. Then it stops for a `--name`, and asks for a new name when the server gave the old one |
| Name the server calls invalid | Tries again | Stops |
| Upgrade refused with 429 | Tries again after 2 seconds | Waits at least 60 seconds |
| `RATE_LIMITED` after wrong tokens | Tries again after 2 seconds | Waits at least 300 seconds |
| Upgrade refused with 403 (origin) | Tries again | Stops on a first session. After a registered session it waits 30 seconds |
| Redirect on the upgrade | Not verified whether it is followed | Not followed. Says to check the server address. Stops on a first session, else tries again |
| Upgrade answered with 200, 404 or another answer of a wrong address | Tries again | Stops on a first session with a message to check the server address, else tries again |
| Server address with `#` | Cannot connect and tries again | Refused |
| Lines when a tunnel opens | Drawn by the prompt library, with its marks and gutter | The same text and colours, one item per line |
| Escapes in the assigned URL | Sent to the terminal as they are | Shown escaped |
| URL that does not fit in a QR code | Drawn up to the limit of the library | A line says that it does not fit |
| Text for a lost or refused session | The text of the server or of the runtime | A fixed text of the client. It never holds text from the server |
| `https` site with a name that is not local and only TLS 1.2 | Accepted | Refused. The checked rule needs TLS 1.3 and there is no other rule |
| Local `https` site with a trusted certificate and only TLS 1.2 | Reached and checked | Reached with the local rule, which does not check the certificate |
| Server that speaks only TLS 1.2 | Accepted | Refused. The checked rule needs TLS 1.3 |
| Local `https` or server connection that stops without a TLS end | Not verified | A cut connection, reported as reset |
| Time limit of a local request | None of its own, the runtime decides | 30 seconds in total from the start. The time also runs while the answer comes in, and while the client does not read the local site because the server takes the answers slowly. Then the visitor gets a 502 |
| Body limit of the local answer | Checked after the whole body is in memory | Checked while it is read |
| Head of the local answer, interim answers included | The limit of the runtime | At most 64 KiB, else 502 |
| Time limit to open a local WebSocket | None of its own | 10 seconds |
| `Sec-WebSocket-Extensions` to the local site | `permessage-deflate` is offered | None is offered |
| Visitor messages before the local WebSocket is open | Kept without limit | At most 1 MiB, then the socket is closed with 1009 |
| Visitor closes before the local WebSocket is open | The local socket is not closed | The waiting messages go out, then the close |
| Local WebSocket that does not read | Kept without limit | At most 16 MiB, then the socket is closed with 1009 |
| Local WebSocket message too large for the tunnel | Sent to the server | That socket is closed with 1009 on both sides, the tunnel stays |
| Local WebSocket that is lost without a close | Two `ws-proxy-close`: one without a code, one with 1006 | One, without a code |
| Local close without a status | Sent to the server as 1005 | Sent without a code |
| Visitor close code that may not be sent, such as 1006 | `close()` is called again without arguments | A close without a status, and none back to the server |
| Empty WebSocket message | The server answers an empty `ws-proxy-data` from the client with `Invalid message`, and the client then drops the tunnel and connects again. The client ignores an empty one from the server, so the message is lost | Passed on in both directions. With a Bun server, an empty message of the local site still gets `Invalid message` from that server |
| Data still queued for a local WebSocket 5 seconds into its closing | The runtime decides | Lost |
| Connections for local requests | Reused: three requests in a row used one connection on Bun 1.5.0 | A new one for each request |
| `error` message from the server after the login | Ends the session and connects again | One fixed line is shown once per link, the tunnel stays. Before and during the login it ends the link |
| Name the server gave, after a reconnect | Not kept, a new name is given unless `--name` was used | Kept and asked for again. A given name that cannot be asked for (such as one with `_`, which the Bun server makes) is not kept |
| Ping to the server | An application ping every 15 seconds | An application ping after 30 quiet seconds |
| Silent server | No check of its own | The link ends after 120 quiet seconds. After a jump of the clock, a gap of more than 5 seconds between two ticks, a ping goes first. An open link asks for a tick every 2.5 seconds |
| Upgrade and login of the tunnel | No time limit of its own | 10 seconds each |
| Extensions on the tunnel | `permessage-deflate` is offered | None is offered, an answer with one is refused |
| Server message before the registration | Handled | Skipped |
| Requests and WebSockets at once | No limit | 250 requests, then 503. 1,000 WebSockets, then close 1013 |
| Request bodies of the open requests | No limit | At most 256 MiB together, above it 503 |
| Output that the server does not take | Kept without limit | At most 128 MiB wait for the tunnel. The answers of local requests wait in the client while 32 MiB or more wait. An answer whose request is 30 seconds old is dropped with a 504 line, because the server gave up on it. An answer that still has no room is replaced by a small 503, a WebSocket is closed with 1013. The last 1 MiB is kept for pings, pongs, closes and these 503. The tunnel stays. The request line shows what the visitor got, and there is no line when nothing could be queued |
| Message from the server | No limit of its own | At most 24 MiB, so that a visitor message of 16 MiB from an old Bun server fits as base64. Messages to the server stay at 16 MiB |
| Tunnel message while there is no registered link | Handled | Starts nothing |
| `close` of the link | Not applicable | Every end after it is a stop, never a reason to connect again |
| A second message with an id in use | A second request is forwarded too, a second WebSocket replaces the first | Skipped |
| Ctrl-C | The process ends | Close 1000 to the server, at most 5 seconds for the answer |
| Local calls when the tunnel is lost | Finish, their answers are thrown away | Ended |
| Local `https` name that leads to a public address, with a certificate the checked rule refuses | Reached without the check | Refused with the certificate or version failure of the first try. The local rule needs a loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16, fe80::/10) or 100.64/10 address, also IPv4-mapped |
| Local `https` site that answers early, such as 413, and resets during an upload | Not verified | The visitor gets a 502, the early answer is lost. Over plain `http` it arrives |
| Local address that takes a connection and ends it before a byte went either way | Not verified | The next address of the name is tried |
| Local connection that takes no more bytes after the answer | The runtime decides | Closed after at most 5 seconds |
| Connecting to a local address | The runtime decides | 10 seconds for all addresses of a name, at most 3 for one while others are left. TLS is not counted and has 10 seconds of its own for each connection |
| Local site that resets after it got a part of the request | Not verified | Not tried again on another address |
| Memory held for requests and WebSockets | No total | 128 MiB of bytes that wait for the local site on all WebSockets, and 512 MiB of partly received answers and messages. Above it the one that holds most is ended: a WebSocket with close code 1013, a request with the 502 of an answer that is too large |
| WebSockets to the local site when the tunnel is lost | Left open | Closed with code 1001 |
| Addresses of the site host | Asked by the runtime | Kept for 10 seconds. A question without an answer in 10 seconds counts as no answer |
| Number of requests and WebSockets at once | No limit of its own | The 250 requests and 1,000 WebSockets above are the limit. The client raises its soft limit of open files for them. Where the hard limit does not allow that, there are fewer places (32 files stay free, 64 places are kept for requests). Above it a request gets 503 `Too many requests at once` and a WebSocket is closed with 1013 |

## Linux

Run `blood/e2e/linux/run.sh` (needs Docker). It builds with the pinned Blood release, runs the gates, this suite, checks of the native process and a stop as process 1. The last line starts with `LINUX OK` or `LINUX FAILED`.

The Bun suite runs for comparison only, on the Bun version of the repository `Dockerfile` (1.4.5). That version accepts two `Host` headers with 200, so one test fails there. Bun 1.5.0 refuses them with 400. It is not a Linux difference.

## Client

| Case | Bun | Blood |
|---|---|---|
| Name lookup that does not answer | The runtime decides how long it waits | No answer after 10 seconds |
| `localhost` and names that end in `.localhost` | The runtime decides | 127.0.0.1, then ::1, without a lookup |
| Ctrl-C while a name lookup hangs | Not verified | The process ends at once and drops the lookup |

### The `http` command

`e2e/command.e2e.ts` judges the built program: help and error lines against the Bun program where the text is the same.

| Case | Bun | Blood |
|---|---|---|
| `http` | Opens the tunnel | Says that it is not available in this version yet, exit code 1 |
| Missing server or token | Runs the `config` flow | The same flow, with the same checks |
| Wrong `--auth`, `--name` or `--host-header` | Reported after the questions for server and token, and after the intro | Reported first: no intro, no question, no network, nothing saved |
| Wrong target | Reported by the URL parser when the tunnel starts | Reported first, with a fixed text |
| `--server` that is not an address | Saved, then fails to connect | Refused, nothing is saved |
| No terminal at a question | The question is shown, then `Cancelled`, exit code 1 | A line says how to go on: `--server`, `w-share config` or `--auth name:password`. Exit code 1 |
| `--name --qr` | `--qr` is the name | `option '--name <name>' argument missing` |
| Missing server or token, intro and update notice | Shown a second time by the `config` flow | Shown once |
| `--server` cannot be saved | The message of the runtime | `error: could not save the server ...` |
| Unknown option, or a word too many | The text of the library, with the word | The position, the word is not repeated |

An option that is given twice counts with its last value, in all commands, as in Bun. Only that value is checked. An empty value of `--auth`, `--host-header`, `--name` and `--server` is accepted as in Bun. Other options still refuse an empty value.

## Client

Run the suite: `bun test ./e2e/client.e2e.ts` in `blood/`. It builds `w` and judges it against the Blood server and the Bun server.
Set `W_SHARE_BUN_SERVER` to start the Bun server from another place. Set `W_SHARE_E2E_CLIENT` to judge another client, for example `bun run <path>/index.ts`.
With the Bun client against the Blood server, four cases of the shared list fail: the first four rows below marked "seen".

| Point | Bun client | Blood client | Suite |
|---|---|---|---|
| Request lines when stdout is not a terminal | None (seen) | One per request | asserted |
| Empty WebSocket message from the local site | Does not arrive (seen) | Arrives | Blood server only: the Bun server drops it |
| Wrong token | Tries for ever (seen) | Says so and ends with status 1 | asserted |
| Lost connection to the server | Local WebSockets stay open (seen) | Closed with 1001 | asserted |
| Wait before the next try | Always the same | 2 s, doubling up to 30 s | asserted |
| Random address after a lost connection | A new one | The same one, unless the server made a name with `_`, which cannot be asked for | asserted |
| Ctrl-C and SIGTERM | The signal kills it | Closes with 1000, says "Disconnected", status 130 or 143, at most 5 s, a second one ends at once | asserted |
| SIGHUP | The signal kills it | The same | asserted |
| Line while it connects | A spinner | None | not tested |
| Certificates of the system that cannot be loaded, or none | Not applicable | `error: The certificates of this computer could not be loaded`, before any connection | asserted |
| Sleep of the computer | Not checked | A jump of the wall clock past the monotonic clock pings the server at once | unit tests |
| Output that the terminal or pipe does not take | Not checked | The tunnel goes on, above 1 MiB lines are dropped and counted | asserted for a pipe |
| Output to a named pipe (FIFO) that nobody reads | Not checked | On macOS the client stops until the pipe is read | not tested |
| Certificate of the server | Bun's own list of authorities | The certificates of the system. `NODE_EXTRA_CA_CERTS` is not read | refusal asserted |
| Many requests at once for a local site with a short accept queue | 502 for some | 502 for some | not tested |
