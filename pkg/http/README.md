# pkg/http: HTTP/1.1, HTTP/2, TLS 1.3 and SSE

Use `http.fetch` for an HTTP/1.1 exchange, `http.Session` for one persistent origin, or
`http.Pool` for a bounded set of idle links. Use `http.H2Socket` to multiplex HTTP/2 requests.
A client chooses its protocol explicitly. On an accepted TLS connection `http.accept_tls`
selects the server path from ALPN.

All protocol and socket code is Blood over `std` and `pkg/tls`. `Conn`, `Reader`, `H2Conn`
and `Hpack` operate on bytes without sockets, clocks or randomness.

## HTTP/1.1 clients reuse links with the same transport policy

`http.fetch` executes one request under a single monotonic I/O deadline (`FETCH_TIMEOUT_MS`,
30 s default), reading replies by their own framing up to `FETCH_MAX_BYTES` (8 MiB default) and
discarding up to 8 interim `1xx` heads (excluding `101`).

```blood
let req = http.FetchRequest {
    url: "https://example.com/api",
    method: http.Method.Get,
}
let reply: http.FetchReply = http.fetch(req, roots)?
```

- **TLS and cleartext:** `https://` speaks TLS 1.3 through `pkg/tls` using the caller's
  `tls.TrustStore`. Cleartext `http://` is refused (`FetchError.Insecure`) unless
  `allow_http: true` is set, and an `https://` redirect never downgrades to `http://`
  (`FetchError.Downgrade`).
- **SSRF protection:** host names resolve through the `http.HostLookup` service (`LiteralLookup`
  for canonical IP literals, `DnsLookup` over `std.sys.Dns`). Every hop checks canonical IP parsing
  (refusing leading zeros, short/hex/integer IPv4 quads, trailing dots, and IPv6 zone IDs) and
  rejects non-global RFC 6890 IPv4 and IPv6 ranges (`http.is_private`) unless
  `allow_private_ips: true`.
- **Redirects:** follows `301`, `302`, `303`, `307`, `308` up to `max_redirects` (5 default),
  optional `redirect_host_suffixes` allowlist, stripping sensitive headers across origins
  (`strip_sensitive`) and body headers when rewriting to `GET` (`strip_body_headers`).
- **Keep-alive:** `Session.send` returns the next session and a reply. `Pool.new(capacity, idle_ms)`
  retains one idle link per origin, evicts the oldest at capacity, and prunes on checkout or
  `pool.prune()`. Either zero disables retention. Use one pool per worker. Close the final owner.
  Both APIs check scheme, host, port, private-IP policy and TLS trust-store fingerprint on reuse.
  A sequential request never inherits buffered response bytes. Surplus bytes, an unread idle
  socket, an incomplete upload or a connection-closing response retire the link.
- **Uploads:** set `headers: "Expect: 100-continue\r\n"` on a nonempty body to wait for `100` or
  a final status. `103` does not release the upload. The wait consumes at most one second or
  half the remaining budget. To frame a streaming upload yourself use `begin_chunked_request`,
  `write_chunk` and `finish_chunks`. `Reply.trailers` and `FetchReply.trailers` keep the
  original CRLF-terminated lines separate from `headers`.
- **Streaming:** `http.HttpStream` (`stream_client.blood`) streams HTTP/1.1 bodies and WHATWG
  §9.2.6 SSE events over either `http.Tls` (TLS) or plain TCP `std.os.Fd` with per-phase
  `ClientTimeout` deadlines, `std.tasks.CancelToken` abort (polling in bounded 50 ms slices
  across TLS handshake via `http.Tls.connect_start`/`handshake_within`, request write, header
  read, and body/SSE reads; synchronous `http.HostLookup.resolve` and single-call
  `std.sys.Net.connect` are checked before and after each call rather than interrupted
  mid-syscall), exact-bounded reads, and eager transport cleanup and buffer discard on EOF,
  abort, cancel, timeout, or error (reusing `parse_reply_head`, `ChunkedDecoder`, and
  `SseParser`; `stream_request_body` and `stream_request_sse` wrap the open/iterate/close loop).
  `http.ResponseStream`, `http.stream_body`, `http.stream_sse`, `http.stream_sse_within`, and
  `http.sse_request_tls` remain for direct descriptor streaming.

## HTTP/1.1 handlers can refuse a request before buffering the body

`serve_handler` drives a `Handler` through the poll reactor. `check_head` runs once per request.
A refusal closes the connection. An accepted incomplete request with `Expect: 100-continue`
gets one interim response after the framing and size checks. Its original read deadline holds
across partial writes. `handle` receives a contiguous body, including for chunked input. Use
`header_in(rx, req.trailers, name)` for a trailer and `req.wire_len()` for the pipeline boundary.

The request head limit is 8 KiB and 32 fields. `Config` controls decoded bytes (1 MiB by
default), chunked wire bytes, timeouts and request count. The parser validates origin-form,
HTTP(S) absolute-form and `OPTIONS *`. In absolute-form `header(rx, head, "Host")` uses the
target authority. Only a single chunked transfer coding is decoded. `next_request` is the
read-only, fixed-length helper; use `Conn` for in-place dechunking.

For binary responses use `write_bytes_response`. For a reusable representation construct
`PreparedReply.new(status, content_type, move bytes)` once per worker. It implements `Handler`,
reuses the serialized head only while Date and persistence agree, and omits the body for HEAD.
For incremental output use `begin_chunks` after `begin_response`, then `write_chunk` and
`finish_chunks`. An empty write does nothing. Only the final call emits the zero chunk.

- **`Conn` and `Reactor`:** `conn.blood` models one HTTP/1.1 connection as two buffers and an
  explicit `Phase` with head/body/idle deadlines. `Reactor` serves many connections on one thread
  over `std.sys.Poll` and a dense slab with `std.sys.TimerHeap` (an indexed 4-ary min-heap) for deadlines.
- **Routing and handlers:** `routes.blood` holds a data table of `http.Endpoint` values
  (`get_route`, `post_route`, `put_route`, `patch_route`, `delete_route`), matches paths and
  parameters (`resolve`), generates OpenAPI output (`openapi`), and serves through `app_service.blood`'s
  `serve_service` / `serve_service_at` / `serve_service_on` over an `http.HttpApp` layer. `@derive(http.Route)` (`route.blood`) generates typed request
  handlers from function signatures and maps errors through `impl http.Status`.
- **Responses and SSE:** `response.blood` assembles status lines, `Date` headers, and linear
  `ResponseWriter` / `ResponseBody` headers/bodies in place. `sse_writer.blood` writes `text/event-stream`
  and Datastar `datastar-patch-elements` frames, sanitizing line breaks so field values cannot forge
  new fields.
- **`SafeHtml` (`html.blood`):** `SafeHtml` has a private `text` field constructed only by
  `HtmlBuf.finish` or `SafeHtml.raw_trusted`. `HtmlBuf.text` and `HtmlBuf.attr` escape
  `& < > " '` with SIMD scanning (package-internal `priv fn first_stopped_at`). `attr` rejects non-token attribute names
  and `on*` event handlers; `attr_url` enforces a URL allowlist (relative references with no `:`
  before `/`, `?`, or `#`, and `http:`, `https:`, or `mailto:` schemes with no embedded control
  bytes).
- **Forms and cookies (`form.blood`):** decodes `application/x-www-form-urlencoded` bodies, reads
  `Cookie` headers, formats RFC 6265 `Set-Cookie` lines (defaulting to `HttpOnly; Secure;
  SameSite=Lax; Path=/` and rejecting CR/LF/`;`), and signs/verifies cookies with keyed BLAKE3 and
  constant-time tag comparison (`black_box`).

## HTTP/2 streams share one connection and one compression context

For HTTPS the client verifies the certificate and requires ALPN `h2`. Cleartext uses prior
knowledge and requires `H2Policy { allow_http: true }`. Private addresses require a separate
opt-in. The current socket dialer connects to IPv4 addresses. Host lookup uses the synchronous
`HostLookup` service; the deadline bounds socket waits, not time spent inside a resolver.

```blood
let url = http.parse_url("https://example.com/items")?
let deadline = http.read_deadline(std.sys.Clock.now(), 5000)
let socket = http.H2Socket.connect(url, http.H2Policy {}, roots, http.H2Config {}, deadline)?
defer socket.close()
let get = socket.request(http.H2Message.request(.Get, url))?
let head = socket.request(http.H2Message.request(.Head, url))?
socket.flush(deadline)?
```

Call `socket.next(deadline)` until both stream IDs complete. `Message` carries headers, body
and trailers; match on the ID because replies can arrive out of order. `Informational` is not
a final reply. `Reset` ends one exchange. `GoAway` reports the last stream the peer might
have processed. A nonzero `H2Error.stream` is local to that stream. Close after a connection
error, transport error or EOF. To shut down gracefully, `drain`, finish active streams, then
`flush` before `close`. An `H2Field` preserves opaque values and repeated names; `h2_text`
reads the first matching value as UTF-8.

On a clear HTTP/2 listener use `H2Socket.accept(move fd, cfg)`. For TLS configure
`tls.TlsServer` with `alpn: ["h2", "http/1.1"]` and call
`http.accept_tls(move fd, server, cfg, deadline)`. `Negotiated.Http1` owns an `H1Server`:
`serve(mut handler, config)` runs the existing HTTP/1.1 state machine and closes the peer.
`Negotiated.Http2` owns an `H2Socket`: for each request `Message`, call
`socket.respond(stream, move reply)` and flush. The caller schedules peers. Neither socket
adapter starts a thread or an accept loop.

### Incremental full-duplex streaming is opt-in

Set `H2Config { mode: .Streaming }` (or `H2Config.streaming()`, which uses a 4 MiB + 64 KiB
stream window and a 16 MiB connection window; `initial_stream_window` and
`connection_window` are configurable). The default `H2Mode.Buffered` keeps the existing
`request`/`respond`/`receive`/`next` behavior and wire bytes.

```blood
let id = socket.open_stream(headers, false)?
// server, before the request completes:
socket.send_headers(id, response_headers, false)?
socket.send_data(id, chunk, false)?
socket.send_trailers(id, trailers)?
// client:
while socket.next_stream(deadline)? is .Some(event) { ... }
socket.send_data(id, request_chunk, true)?   // half-close (zero-byte DATA END_STREAM)
socket.release_stream_capacity(id, consumed)?
```

`H2Conn.receive_stream`/`H2Socket.next_stream` surface `H2StreamEvent.Headers`,
`Data`, `Trailers`, `Informational`, `Reset` and `GoAway` as frames arrive. `H2Event` is
unchanged for buffered callers. `H2Conn.open_stream`/`send_headers`/`send_data`/`send_trailers`/
`release_stream_capacity`/`reset` have `H2Socket` mirrors. Connection receive credit returns
automatically on frame acceptance; stream receive credit stays withheld until
`release_stream_capacity` emits WINDOW_UPDATE. Outbound queues are bounded by
`max_send_body`/`max_send_buffered`; `queued_out` and `send_credit` expose backpressure.

`H2Socket.poll_stream(deadline)` is the bounded one-step receive: it flushes queued output and
returns `H2Poll.Event(event)`, `.Progress` (a control frame or partial frame consumed input, even
when no event was produced), `.Timeout` or `.Eof`. Drive a pending send queue with
`while socket.queued_out(id) > 0 { poll_stream(deadline)? ... }` so WINDOW_UPDATE-only reads
can finish large DATA before `send_trailers`. A read `.Timeout` is non-terminal: buffered bytes,
partial frames, sibling streams and TLS state survive, so a stream deadline can cancel one stream
without closing the socket. Write failures, including a partial write timeout, remain terminal.

For your own event loop start `H2Conn.open(role, cfg, mut out)` and send the preface in `out`.
Feed `receive(src, mut at, mut out)` until it returns `None`; retain `at` across events on
the same slice and reset it for the next slice. Send queued bytes even after a stream error:
the decoder retains HPACK state and queues RST_STREAM. Feed EOF to `finish()`.

### Bounds and protocol choices

- The buffered endpoint buffers complete messages. Defaults: 100 active streams, 1 MiB per
  body, 8 MiB total queued body bytes in each direction. Streaming mode delivers chunks, with
  explicit `release_stream_capacity` stream credit and bounded outbound queues. The caller owns
  delivered events and queued wire output. Flush regularly and set absolute deadlines.
- Frames are at most 16 KiB. Each field block permits 64 KiB compressed, 64 KiB decoded
  including HPACK overhead, 128 fields and 64 continuations. The decoder handles a 4 KiB
  dynamic table and RFC 7541 Huffman codes. The encoder uses static indices and uncompressed
  never-indexed literals with a zero-sized dynamic table.
- Push is disabled. There is no HTTP/1.1 Upgrade to h2c, CONNECT tunnel, HTTP/2 priority
  tree or automatic fallback. Incremental streaming is opt-in with `H2Config.mode = .Streaming`;
  gRPC framing/metadata/compression live outside `pkg/http`. No transparent content decompression.

## Files

| File | Role |
|---|---|
| `http.blood` | `Method` (`@derive(MethodCases)`), SIMD scanners, request head/framing parser, `Connection` token scanner |
| `response.blood` | Status lines, reason phrases, RFC 9110 `Date` formatting, in-place response builder |
| `date.blood` | RFC 9110 §5.6.7 HTTP-date parsing (`parse_http_date`, `parse_http_date_at`) across IMF-fixdate, RFC 850, and `asctime()` |
| `conn.blood` | Sans-I/O HTTP/1.1 server connection state machine (`Conn`, `Phase`, `Config`, `Handler`) |
| `reactor.blood` | Single-threaded `std.sys.Poll` reactor, `Transport`, dense slab, `std.sys.TimerHeap` deadlines |
| `routes.blood` | `Endpoint` table, `resolve`, `Response`, `Status`, `openapi`, `serve_handler` / `serve_sharded_until` |
| `route.blood` | `@derive(http.Route)` handler deriver |
| `error_response.blood` | JSON `ErrorEnvelope`, `IntoResponse`, and `response_as_json_error` helpers |
| `problem.blood` | RFC 9457 `ProblemDetails`, `Problem` trait, and `application/problem+json` helpers |
| `html.blood` | `SafeHtml`, `HtmlBuf`, SIMD HTML escaping, URL allowlist (`attr_url`), `html_response` |
| `form.blood` | Form decoding, RFC 6265 cookies, keyed-BLAKE3 signed cookies |
| `client.blood` | URL parser, CRLF-checked request writer, response head/body framing (`parse_reply_head`, `parse_reply_bounded`) |
| `fetch.blood` | `fetch`, `Session`, `Reader`, TLS 1.3 integration, redirect policy, SSRF/IP checks, `HostLookup` |
| `pool.blood` | Bounded pool of sequential HTTP/1.1 links |
| `socket.blood`, `h2_socket.blood` | Shared socket and TLS transport, negotiated server, HTTP/2 client and server sockets |
| `h2.blood`, `h2_recv.blood`, `h2_send.blood` | HTTP/2 stream state, incremental frames, settings, flow control and scheduling |
| `h2_fields.blood`, `hpack.blood` | HTTP/2 message validation and compression |
| `chunked.blood` | Incremental RFC 9112 §7.1 `ChunkedDecoder` and fail-closed snapshot pack/unpack |
| `sse.blood` | Server-Sent Events (WHATWG §9.2.6) parser, shared framing decoder helpers, and `ResponseStream` |
| `stream_client.blood` | TLS- and TCP-backed `HttpStream` streaming HTTP/1.1 client with deadlines and `CancelToken` abort |
| `sse_writer.blood` | Server-side SSE and Datastar `datastar-patch-elements` frame writers |

Tests live beside the sources (`*_tests.blood`, `tests.blood`) plus compile-fail checks under
`refusals/`.

## Tests

```sh
blood check pkg/http/
blood lint pkg/http/
BLOOD_TEST_VM=0 BLOOD_RT_SCRUB=1 BLOOD_RT_NOCACHE=1 blood test pkg/http/
```
