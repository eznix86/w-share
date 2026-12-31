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
| Several `set-cookie` headers | Only the last one reaches the browser (the client and the protocol hold one value per name) | All of them, when the client sends the `setCookies` field. The Bun client does not, so through it only the last one | asserts the last one, with the Bun client |
| Requests that wait for an answer | At most 1,000 in total | At most 1,000 in total and 250 per tunnel, then 503 | not tested here, unit tests |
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

## Local commands

The suite above judges the server only. These points are covered by `blood test`.

| Point | Bun today | Blood |
|---|---|---|
| `completion serve` options | `--domain`, `--port` | Also `--client-ip-header` |
| zsh completion of the options after `version`, `serve`, `uninstall`, `completion` | Offers nothing | Offers them |
| Unknown shell | `Unsupported shell. Expected one of: bash, zsh, fish` | `error: unsupported shell, expected one of: bash, zsh, fish` |
| `uninstall` output | Decorated, warnings on stdout | Plain lines, warnings on stderr |
| `HOME` empty or relative | The home of the user account is used | Refused, nothing is removed |
| Relative `PATH` entries | Searched | Skipped |
| `--help` check of a program | No time limit | 10 seconds |
| Environment of the program under the `--help` check | Inherited, with `W_SHARE_TOKEN` | Inherited, without `W_SHARE_TOKEN` |
| Old `w` that is a link to `w-share` | Left as a broken link | Removed |
| zsh block markers | Found anywhere in a line, first start to last end | Whole lines, one block at a time |
| zsh block with no end marker | Left, no message | Left, with a warning |
| `.zshrc` that cannot be read or is not UTF-8 | No message, other bytes may be rewritten | Left, with a warning |
| `.zshrc` write | In place | Atomic replace, the rights and a link are kept |
| Settings write | In place, rights set after the write | Atomic replace, the new file is 0600 before it holds the token |
| Settings read | Broken and missing look the same | Both mean nothing saved, the result tells them apart |
| Settings file over 64 KiB | Read | Not usable |

## Linux

Run `blood/e2e/linux/run.sh` (needs Docker). It builds with the pinned Blood release, runs the gates, this suite, checks of the native process and a stop as process 1. The last line starts with `LINUX OK` or `LINUX FAILED`.

The Bun suite runs for comparison only, on the Bun version of the repository `Dockerfile` (1.4.5). That version accepts two `Host` headers with 200, so one test fails there. Bun 1.5.0 refuses them with 400. It is not a Linux difference.
