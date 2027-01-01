/* Minimal C11 memory-BIO shim for pkg/tls/awslc (AWS-LC, TLS 1.3 client and server).
 *
 * Isolation and ownership properties:
 * - AWS-LC has no implicit config-file loading (no OPENSSL_CONF / openssl.cnf) and no OSSL_LIB_CTX
 *   or provider registry. Never calls SSL_CTX_set_default_verify_paths or
 *   X509_STORE_set_default_paths*.
 * - Creates one SSL_CTX per connection with an explicit X509_STORE populated solely by add_anchor.
 * - Returns opaque heap pointers owned exclusively by live.blood's mutex-guarded SlotMap, which
 *   enforces handle generations, single-caller exclusion per connection, deferred close, and
 *   context teardown only after every connection and in-flight open finishes.
 * - Never retains borrowed caller slice pointers past return, never prints, and never aborts/exits.
 * - Clears the thread-local AWS-LC error queue (ERR_clear_error) on entry and every exit path.
 */

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <limits.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <openssl/asn1.h>
#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/crypto.h>
#include <openssl/ec.h>
#include <openssl/ec_key.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/objects.h>
#include <openssl/rsa.h>
#include <openssl/base.h>
#include <openssl/mem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509_vfy.h>
#include <openssl/x509v3.h>

#define blood_tls_ctx_new localtls_ctx_new
#define blood_tls_ctx_free localtls_ctx_free
#define blood_tls_conn_new localtls_conn_new
#define blood_tls_conn_add_anchor localtls_conn_add_anchor
#define blood_tls_conn_step localtls_conn_step
#define blood_tls_conn_chain_cert localtls_conn_chain_cert
#define blood_tls_conn_open_record localtls_conn_open_record
#define blood_tls_conn_seal_pair localtls_conn_seal_pair
#define blood_tls_conn_update_keys localtls_conn_update_keys
#define blood_tls_conn_take_tx localtls_conn_take_tx
#define blood_tls_conn_shutdown localtls_conn_shutdown
#define blood_tls_conn_free localtls_conn_free
#define blood_tls_server_new localtls_server_new
#define blood_tls_server_add_identity localtls_server_add_identity
#define blood_tls_server_add_chain_cert localtls_server_add_chain_cert
#define blood_tls_server_add_name localtls_server_add_name
#define blood_tls_server_accept localtls_server_accept
#define blood_tls_server_free localtls_server_free

#ifndef OPENSSL_IS_AWSLC
#error "pkg/tls/awslc requires AWS-LC headers"
#endif
#ifdef OPENSSL_NO_THREADS
#error "pkg/tls/awslc requires AWS-LC built with thread support"
#endif

enum {
    STATUS_OK = 0,
    STATUS_NEED_MORE = 1,
    STATUS_ESTABLISHED = 2,
    STATUS_DATA = 3,
    STATUS_HANDLED = 4,
    STATUS_PEER_CLOSED = 5,
    STATUS_SHUTDOWN_SENT = 6,

    STATUS_ERR_INVALID_ARG = -1,
    STATUS_ERR_NOMEM = -2,
    STATUS_ERR_STATE = -5,
    STATUS_ERR_BUF_TOO_SMALL = -6,
    STATUS_ERR_TLS = -7
};

enum {
    NAME_KIND_DNS = 0,
    NAME_KIND_IP4 = 1,
    NAME_KIND_IP6 = 2
};

enum {
    ERR_KIND_NONE = 0,
    ERR_KIND_CERT = 1,
    ERR_KIND_ALERT = 2,
    ERR_KIND_PROTOCOL = 3,
    ERR_KIND_TRUNCATED = 4
};

enum {
    PHASE_CLIENT_HELLO = 0,
    PHASE_SERVER_HELLO = 1,
    PHASE_ENCRYPTED_EXTENSIONS = 2,
    PHASE_CERTIFICATE = 3,
    PHASE_CERTIFICATE_VERIFY = 4,
    PHASE_FINISHED = 5,
    PHASE_CONNECTED = 6
};

enum {
    CERT_BAD_ENCODING = 0,
    CERT_NOT_VERSION3 = 1,
    CERT_UNSUPPORTED_KEY = 2,
    CERT_UNSUPPORTED_SIGNATURE = 3,
    CERT_BAD_SIGNATURE = 4,
    CERT_NOT_YET_VALID = 5,
    CERT_EXPIRED = 6,
    CERT_UNKNOWN_ISSUER = 7,
    CERT_NOT_CA = 8,
    CERT_CA_AS_LEAF = 9,
    CERT_PATH_LEN_EXCEEDED = 10,
    CERT_CHAIN_TOO_DEEP = 11,
    CERT_KEY_USAGE = 12,
    CERT_EXTENDED_KEY_USAGE = 13,
    CERT_UNKNOWN_CRITICAL_EXT = 14,
    CERT_NAME_MISMATCH = 15,
    CERT_NAME_CONSTRAINTS = 16
};

enum {
    RULE_BAD_RECORD = 0,
    RULE_RECORD_OVERFLOW = 1,
    RULE_BAD_RECORD_MAC = 2,
    RULE_SEQ_OVERFLOW = 3,
    RULE_UNEXPECTED_MESSAGE = 4,
    RULE_DECODE = 5,
    RULE_ILLEGAL_PARAMETER = 6,
    RULE_VERSION_DOWNGRADE = 7,
    RULE_UNSUPPORTED_EXTENSION = 8,
    RULE_MISSING_EXTENSION = 9,
    RULE_NO_APPLICATION_PROTOCOL = 10,
    RULE_NO_COMMON_SUITE = 11,
    RULE_NO_COMMON_SIGNATURE = 12,
    RULE_NO_COMMON_GROUP = 13,
    RULE_BAD_KEY_SHARE = 14,
    RULE_BAD_SIGNATURE_SCHEME = 15,
    RULE_BAD_CERTIFICATE_VERIFY = 16,
    RULE_BAD_FINISHED = 17,
    RULE_CHAIN_TOO_LARGE = 18,
    RULE_RENEGOTIATION = 19,
    RULE_BAD_CHANGE_CIPHER_SPEC = 20,
    RULE_INTERNAL_ERROR = 21,
    RULE_UNRECOGNIZED_NAME = 22
};

enum {
    KEY_KIND_ED25519 = 0,
    KEY_KIND_P256 = 1,
    KEY_KIND_P384 = 2,
    KEY_KIND_RSA = 3
};

enum {
    STATE_INIT = 0,
    STATE_HANDSHAKING = 1,
    STATE_ESTABLISHED = 2,
    STATE_CLOSED = 3,
    STATE_FAILED = 4
};

#define MAX_PLAIN_RECORD 16384u
#define MAX_WRITE_CHUNK (MAX_PLAIN_RECORD * 64u)
#define MAX_DNS_LEN 253u
#define MAX_ALPN_PROTO_LEN 255u
#define MAX_CERT_LIST_BYTES 65536L
/* Matches pkg/tls X509_MAX_DEPTH = 8 (1 leaf + up to 7 intermediates below the anchor). */
#define MAX_VERIFY_DEPTH 7
#define MAX_SIG_SCHEMES 6u
#define MAX_SIG_ALG_DER_DEPTH 8u
/* Matches pkg/tls HS_MAX_IDLE = 32 (consecutive zero-data records or messages). */
#define MAX_IDLE_RECORDS 32u

static const char TLS13_CIPHERSUITES[] =
    "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256";
static const char TLS12_CIPHERS[] =
    "ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:"
    "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:"
    "ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305";
static const char TLS13_GROUPS[] = "X25519:P-256:P-384";
/* Matches tls.SIG_CERT_ONLY (RFC 8446 section 4.2.3): offered for certificate signatures only;
 * AWS-LC and map_peer_sig_scheme both reject RSASSA-PKCS1-v1_5 in TLS 1.3 CertificateVerify. */
static const uint16_t CERT_ONLY_SIGALGS[3] = {
    SSL_SIGN_RSA_PKCS1_SHA256,
    SSL_SIGN_RSA_PKCS1_SHA384,
    SSL_SIGN_RSA_PKCS1_SHA512,
};

typedef struct {
    uint32_t kind;
    uint32_t code;
    uint32_t phase;
    uint32_t depth;
} raw_error;

typedef struct {
    uint64_t consumed;
    uint64_t tx_pending;
    int64_t not_after;
    uint32_t verified_count;
    uint32_t chain_len;
    uint16_t suite_code;
    uint16_t group_code;
    uint16_t scheme_code;
    uint16_t alpn_len;
} raw_step_out;

typedef struct {
    uint64_t consumed;
    uint64_t plain_len;
    uint64_t tx_pending;
    uint32_t has_pending;
    uint32_t peer_closed;
} raw_open_out;

_Static_assert(sizeof(void *) <= sizeof(uint64_t), "opaque handle fits in u64");
_Static_assert(sizeof(raw_error) == 16u, "raw_error ABI size");
_Static_assert(sizeof(raw_step_out) == 40u, "raw_step_out ABI size");
_Static_assert(offsetof(raw_step_out, suite_code) == 32u, "raw_step_out suite_code offset");
_Static_assert(sizeof(raw_open_out) == 32u, "raw_open_out ABI size");

typedef struct blood_tls_ctx {
    uint8_t alive;
} blood_tls_ctx;

typedef struct {
    uint8_t *bytes;
    size_t len;
} srv_name;

typedef struct {
    uint32_t key_kind;
    X509 *leaf;
    X509 **chain;
    size_t chain_count;
    EVP_PKEY *pkey;
    srv_name *names;
    size_t name_count;
} srv_identity;

typedef struct blood_tls_server {
    atomic_size_t refs;
    SSL_CTX *ssl_ctx;
    srv_identity *ids;
    size_t id_count;
    size_t fallback;
    uint8_t has_fallback;
    uint8_t *alpn_wire;
    size_t alpn_len;
} blood_tls_server;

static void server_release(blood_tls_server *srv);

typedef struct blood_tls_conn {
    blood_tls_server *server; /* retained ref for server connections; NULL for clients */
    SSL_CTX *ssl_ctx;         /* owned for client connections; NULL for servers */
    SSL *ssl;
    BIO *rbio; /* owned by ssl once SSL_set_bio runs */
    BIO *wbio; /* owned by ssl once SSL_set_bio runs */
    uint8_t *alpn_wire;
    size_t alpn_len;
    int verify_err;
    uint8_t verify_depth;
    uint8_t saw_cert_msg;
    uint8_t bad_cert_der;
    uint8_t bad_cert_depth;
    uint8_t rx_alert_seen;
    uint8_t rx_alert_code;
    uint8_t saw_app_header;
    uint8_t saw_non_app;
    uint8_t saw_rx_record;
    uint8_t hs_phase;
    uint8_t is_server;
    uint8_t has_srv_err;
    uint8_t srv_err_rule;
    uint8_t rx_hs_msgs; /* saturated at MAX_IDLE_RECORDS + 1u */
    uint8_t idle;
    uint8_t peer_closed;
    uint8_t state;
} blood_tls_conn;

static void leave_ssl(void) {
    ERR_clear_error();
}

static void set_proto_err(raw_error *err, uint32_t rule, uint32_t phase) {
    if (err == NULL) return;
    err->kind = ERR_KIND_PROTOCOL;
    err->code = rule;
    err->phase = phase;
    err->depth = 0u;
}

static void set_cert_err(raw_error *err, uint32_t fault, uint32_t depth) {
    if (err == NULL) return;
    err->kind = ERR_KIND_CERT;
    err->code = fault;
    err->phase = PHASE_CERTIFICATE;
    err->depth = depth > 255u ? 255u : depth;
}

static void set_alert_err(raw_error *err, uint8_t code, uint32_t phase) {
    if (err == NULL) return;
    err->kind = ERR_KIND_ALERT;
    err->code = (uint32_t)code;
    err->phase = phase;
    err->depth = 0u;
}

static void clear_err(raw_error *err) {
    if (err != NULL) memset(err, 0, sizeof(*err));
}

static void ctx_destroy(blood_tls_ctx *ctx) {
    if (ctx == NULL) return;
    ERR_clear_error();
    OPENSSL_cleanse(ctx, sizeof(*ctx));
    free(ctx);
}

static void conn_destroy(blood_tls_conn *c) {
    if (c == NULL) return;
    if (c->wbio != NULL) (void)BIO_reset(c->wbio);
    if (c->ssl != NULL) SSL_free(c->ssl);
    if (c->ssl_ctx != NULL) SSL_CTX_free(c->ssl_ctx);
    if (c->server != NULL) server_release(c->server);
    if (c->alpn_wire != NULL) {
        OPENSSL_cleanse(c->alpn_wire, c->alpn_len);
        free(c->alpn_wire);
    }
    OPENSSL_cleanse(c, sizeof(*c));
    free(c);
}

static int fits_time_t(int64_t secs, time_t *out) {
    const int is_unsigned = ((time_t)-1 > (time_t)0);
    if (is_unsigned && secs < 0) return 0;
    if (sizeof(time_t) < sizeof(int64_t)) {
        if (sizeof(time_t) != 4u) return 0;
        if (is_unsigned) {
            if (secs > (int64_t)UINT32_MAX) return 0;
        } else if (secs < (int64_t)INT32_MIN || secs > (int64_t)INT32_MAX) {
            return 0;
        }
    }
    *out = (time_t)secs;
    return 1;
}

static int alpn_wire_contains(const uint8_t *wire, size_t wire_len,
                              const uint8_t *proto, size_t proto_len) {
    size_t off = 0u;
    while (off < wire_len) {
        size_t plen = (size_t)wire[off];
        if (plen > wire_len - off - 1u) return 0;
        if (plen == proto_len && memcmp(wire + off + 1u, proto, plen) == 0) return 1;
        off += 1u + plen;
    }
    return 0;
}

static int sig_code_supported(uint16_t code) {
    switch (code) {
        case SSL_SIGN_ECDSA_SECP256R1_SHA256:
        case SSL_SIGN_ECDSA_SECP384R1_SHA384:
        case SSL_SIGN_ED25519:
        case SSL_SIGN_RSA_PSS_RSAE_SHA256:
        case SSL_SIGN_RSA_PSS_RSAE_SHA384:
        case SSL_SIGN_RSA_PSS_RSAE_SHA512:
            return 1;
        default:
            return 0;
    }
}

static int build_sigalg_prefs(const uint16_t *codes, size_t count,
                              uint16_t *out, size_t cap, size_t *out_len) {
    if (codes == NULL || count == 0u || count > MAX_SIG_SCHEMES || count + 3u > cap) return 0;
    for (size_t i = 0u; i < count; i++) {
        if (!sig_code_supported(codes[i])) return 0;
        for (size_t j = 0u; j < i; j++) {
            if (codes[j] == codes[i]) return 0;
        }
        out[i] = codes[i];
    }
    out[count] = CERT_ONLY_SIGALGS[0];
    out[count + 1u] = CERT_ONLY_SIGALGS[1];
    out[count + 2u] = CERT_ONLY_SIGALGS[2];
    *out_len = count + 3u;
    return 1;
}

/* Universal tag forms in DER matching pkg/tls der_universal_ok (X.690 sections 8.1.2 and 10.2). */
static int der_universal_ok(uint8_t tag) {
    if ((tag & 0xc0u) != 0u) return 1;
    int constructed = (tag & 0x20u) != 0u;
    switch (tag & 0x1fu) {
        case 0u:
        case 15u:
            return 0; /* BER end-of-contents and reserved */
        case 8u:
        case 11u:
        case 16u:
        case 17u:
        case 29u:
            return constructed; /* EXTERNAL, EMBEDDED PDV, SEQUENCE, SET, CHARACTER STRING */
        default:
            return !constructed;
    }
}

/* Reads one strict DER TLV header matching pkg/tls DerReader.next (X.690 sections 8.1.2, 8.1.3,
 * and 10.1): single-octet valid tag, definite shortest-form length of at most 4 octets, and
 * in-bounds body. */
static int der_read_tlv(const uint8_t *buf, size_t end, size_t *at, uint8_t *tag_out,
                        size_t *body_start, size_t *body_end) {
    size_t pos = *at;
    if (pos > end || end - pos < 2u) return 0;
    uint8_t tag = buf[pos];
    if ((tag & 0x1fu) == 0x1fu || !der_universal_ok(tag)) return 0;
    uint8_t first = buf[pos + 1u];
    if (first == 0x80u || first == 0xffu) return 0;
    size_t count = 0u;
    size_t len = (size_t)first;
    if (first > 0x80u) {
        count = (size_t)(first & 0x7fu);
        if (count > 4u || end - (pos + 2u) < count || buf[pos + 2u] == 0x00u) return 0;
        len = 0u;
        for (size_t i = 0u; i < count; i++) {
            len = (len << 8) | (size_t)buf[pos + 2u + i];
        }
        if (len < 0x80u) return 0;
    }
    size_t start = pos + 2u + count;
    if (len > end - start) return 0;
    *tag_out = tag;
    *body_start = start;
    *body_end = start + len;
    *at = start + len;
    return 1;
}

static int der_expect_tlv(const uint8_t *buf, size_t end, size_t *at, uint8_t want_tag,
                          size_t *body_start, size_t *body_end) {
    size_t pos = *at;
    uint8_t tag = 0u;
    if (!der_read_tlv(buf, end, &pos, &tag, body_start, body_end) || tag != want_tag) return 0;
    *at = pos;
    return 1;
}

/* Checks primitive DER BIT STRING contents matching pkg/tls der_bits (X.690 sections 8.6, 11.2). */
static int der_check_bit_string(const uint8_t *body, size_t len) {
    if (len == 0u) return 0;
    uint8_t unused = body[0];
    if (unused > 7u) return 0;
    if (len == 1u) return unused == 0u;
    if (unused > 0u) {
        uint8_t mask = (uint8_t)((1u << unused) - 1u);
        if ((body[len - 1u] & mask) != 0u) return 0;
    }
    return 1;
}

/* Checks one framed TLV inside signatureAlgorithm parameters (at most MAX_SIG_ALG_DER_DEPTH nested
 * constructed levels, covering RSASSA-PSS parameters). */
static int der_check_param_tlv(const uint8_t *buf, uint8_t tag, size_t start, size_t end,
                               unsigned int depth) {
    size_t len = end - start;
    if ((tag & 0x20u) != 0u) {
        if (depth >= MAX_SIG_ALG_DER_DEPTH) return 0;
        size_t pos = start;
        while (pos < end) {
            uint8_t ctag = 0u;
            size_t cs = 0u;
            size_t ce = 0u;
            if (!der_read_tlv(buf, end, &pos, &ctag, &cs, &ce)) return 0;
            if (!der_check_param_tlv(buf, ctag, cs, ce, depth + 1u)) return 0;
        }
        return 1;
    }
    if (tag == 0x03u) return der_check_bit_string(buf + start, len);
    if (tag == 0x05u) return len == 0u;
    if (tag == 0x06u) return len >= 1u;
    return 1;
}

/* Checks RFC 5280 AlgorithmIdentifier ::= SEQUENCE { algorithm OID, parameters ANY OPTIONAL }. */
static int der_check_sig_alg(const uint8_t *buf, size_t start, size_t end) {
    size_t pos = start;
    size_t oid_s = 0u;
    size_t oid_e = 0u;
    if (!der_expect_tlv(buf, end, &pos, 0x06u, &oid_s, &oid_e) || oid_e == oid_s) return 0;
    if (pos == end) return 1;
    uint8_t ptag = 0u;
    size_t ps = 0u;
    size_t pe = 0u;
    if (!der_read_tlv(buf, end, &pos, &ptag, &ps, &pe) || pos != end) return 0;
    return der_check_param_tlv(buf, ptag, ps, pe, 0u);
}

/* Checks strict DER Certificate outer framing (SEQUENCE { SEQUENCE, SEQUENCE, BIT STRING }, no
 * trailing bytes, matching pkg/tls x509_tbs_span), signatureAlgorithm TLVs, and signatureValue
 * BIT STRING unused bits (non-empty with zero unused bits, matching pkg/tls x509_read). Does not
 * check full TBSCertificate DER; OpenSSL preserves raw TBSCertificate bytes in X509_CINF's cached
 * encoding while re-encoding the outer envelope in i2d_X509, keeping TrustStore.is_denied keys
 * consistent between wire bytes and i2d_X509 output. */
static int cert_has_strict_der_envelope(const uint8_t *der, size_t der_len) {
    if (der == NULL || der_len == 0u || (uint64_t)der_len > (uint64_t)UINT32_MAX) return 0;
    size_t top = 0u;
    size_t outer_pos = 0u;
    size_t outer_end = 0u;
    if (!der_expect_tlv(der, der_len, &top, 0x30u, &outer_pos, &outer_end) || top != der_len) {
        return 0;
    }
    size_t tbs_s = 0u;
    size_t tbs_e = 0u;
    size_t alg_s = 0u;
    size_t alg_e = 0u;
    size_t sig_s = 0u;
    size_t sig_e = 0u;
    if (!der_expect_tlv(der, outer_end, &outer_pos, 0x30u, &tbs_s, &tbs_e)) return 0;
    if (!der_expect_tlv(der, outer_end, &outer_pos, 0x30u, &alg_s, &alg_e)) return 0;
    if (!der_check_sig_alg(der, alg_s, alg_e)) return 0;
    if (!der_expect_tlv(der, outer_end, &outer_pos, 0x03u, &sig_s, &sig_e)) return 0;
    if (sig_e - sig_s < 2u || der[sig_s] != 0x00u) return 0;
    return outer_pos == outer_end;
}

static size_t read_be24(const uint8_t *p) {
    return ((size_t)p[0] << 16) | ((size_t)p[1] << 8) | (size_t)p[2];
}

/* Checks strict DER outer framing, signatureAlgorithm TLVs, and BIT STRING unused bits on every
 * entry of a reassembled TLS 1.3 Certificate handshake message (RFC 8446 section 4.4.2). Returns 1
 * when well-formed and every entry passes, or 0 with *bad_idx set to the first failing entry index
 * (clamped to 255). */
static int check_cert_msg(const uint8_t *msg, size_t len, int tls13, uint8_t *bad_idx) {
    *bad_idx = 0u;
    if (msg == NULL || len < 4u || msg[0] != SSL3_MT_CERTIFICATE) return 0;
    if (read_be24(msg + 1u) != len - 4u) return 0;
    size_t pos = 4u;
    if (tls13) {
        if (len - pos < 1u) return 0;
        size_t ctx_len = (size_t)msg[pos++];
        if (ctx_len > len - pos) return 0;
        pos += ctx_len;
    }
    if (len - pos < 3u) return 0;
    size_t list_len = read_be24(msg + pos);
    pos += 3u;
    if (list_len != len - pos || list_len == 0u) return 0;
    uint8_t idx = 0u;
    while (pos < len) {
        *bad_idx = idx;
        if (len - pos < 3u) return 0;
        size_t cert_len = read_be24(msg + pos);
        pos += 3u;
        if (cert_len == 0u || cert_len > len - pos) return 0;
        if (!cert_has_strict_der_envelope(msg + pos, cert_len)) return 0;
        pos += cert_len;
        if (tls13) {
            if (len - pos < 2u) return 0;
            size_t ext_len = ((size_t)msg[pos] << 8) | (size_t)msg[pos + 1u];
            pos += 2u;
            if (ext_len > len - pos) return 0;
            pos += ext_len;
        }
        if (idx < 255u) idx++;
    }
    *bad_idx = 0u;
    return 1;
}

/* Returns X509_V_OK iff cert has valid extensions and basicConstraints CA:TRUE. */
static int check_issuer_ca(X509 *cert) {
    if (cert == NULL) return X509_V_ERR_INVALID_CA;
    int is_ca = X509_check_ca(cert);
    uint32_t ex_flags = X509_get_extension_flags(cert);
    if ((ex_flags & EXFLAG_INVALID) != 0u) return X509_V_ERR_INVALID_EXTENSION;
    if (is_ca != 1 || (ex_flags & EXFLAG_CA) == 0u) return X509_V_ERR_INVALID_CA;
    return X509_V_OK;
}

/* Requires strict DER peer Certificate framing and basicConstraints CA:TRUE on issuers
 * (depth >= 1), recording failure code and depth. Never turns failed preverify_ok into success. */
static int verify_record_cb(int preverify_ok, X509_STORE_CTX *xctx) {
    if (xctx == NULL) return 0;
    int idx = SSL_get_ex_data_X509_STORE_CTX_idx();
    SSL *ssl = (idx >= 0) ? (SSL *)X509_STORE_CTX_get_ex_data(xctx, idx) : NULL;
    blood_tls_conn *c = (ssl != NULL) ? (blood_tls_conn *)SSL_get_app_data(ssl) : NULL;
    if (c == NULL) return 0;
    if (!c->saw_cert_msg || c->bad_cert_der) {
        X509_STORE_CTX_set_error(xctx, X509_V_ERR_INVALID_EXTENSION);
        c->verify_err = X509_V_ERR_INVALID_EXTENSION;
        c->verify_depth = c->bad_cert_depth;
        return 0;
    }
    int depth = X509_STORE_CTX_get_error_depth(xctx);
    if (preverify_ok && depth >= 1) {
        int verr = check_issuer_ca(X509_STORE_CTX_get_current_cert(xctx));
        if (verr != X509_V_OK) {
            X509_STORE_CTX_set_error(xctx, verr);
            preverify_ok = 0;
        }
    }
    return 1;
}

static void info_alert_cb(const SSL *ssl, int where, int ret) {
    if ((where & SSL_CB_READ_ALERT) != SSL_CB_READ_ALERT || ssl == NULL) return;
    blood_tls_conn *c = (blood_tls_conn *)SSL_get_app_data(ssl);
    if (c == NULL) return;
    int level = (ret >> 8) & 0xff;
    int desc = ret & 0xff;
    if (level == SSL3_AL_FATAL ||
        (SSL_version(ssl) == TLS1_3_VERSION &&
         desc != SSL_AD_CLOSE_NOTIFY && desc != SSL_AD_USER_CANCELLED)) {
        c->rx_alert_seen = 1u;
        c->rx_alert_code = (uint8_t)desc;
    }
}

/* Checks outer framing, signatureAlgorithm TLVs, and BIT STRING unused bits on reassembled inbound
 * handshake Certificate messages, and observes inbound post-handshake TLS 1.3 records (marking
 * application-data records so empty ones report STATUS_DATA) and complete handshake messages. */
static void msg_record_cb(int write_p, int version, int content_type,
                          const void *buf, size_t len, SSL *ssl, void *arg) {
    (void)version;
    (void)arg;
    if (buf == NULL || ssl == NULL || len == 0u) return;
    blood_tls_conn *c = (blood_tls_conn *)SSL_get_app_data(ssl);
    if (c == NULL) return;
    const uint8_t *bytes = (const uint8_t *)buf;
    if (write_p != 0) {
        if (c->state == STATE_HANDSHAKING && content_type == SSL3_RT_HANDSHAKE) {
            if (bytes[0] == SSL3_MT_CLIENT_HELLO) c->hs_phase = PHASE_SERVER_HELLO;
            else if (bytes[0] == SSL3_MT_SERVER_HELLO) c->hs_phase = PHASE_SERVER_HELLO;
            else if (bytes[0] == SSL3_MT_FINISHED) c->hs_phase = PHASE_FINISHED;
        }
        return;
    }
    if (c->state == STATE_HANDSHAKING) {
        if (c->is_server) {
            if (content_type == SSL3_RT_HANDSHAKE) {
                if (bytes[0] == SSL3_MT_CLIENT_HELLO) c->hs_phase = PHASE_CLIENT_HELLO;
                else if (bytes[0] == SSL3_MT_FINISHED) c->hs_phase = PHASE_FINISHED;
            }
            return;
        }
        if (content_type == SSL3_RT_HANDSHAKE) {
            switch (bytes[0]) {
                case SSL3_MT_SERVER_HELLO:
                    c->hs_phase = PHASE_SERVER_HELLO;
                    break;
                case SSL3_MT_ENCRYPTED_EXTENSIONS:
                    c->hs_phase = PHASE_ENCRYPTED_EXTENSIONS;
                    break;
                case SSL3_MT_CERTIFICATE_REQUEST:
                    c->hs_phase = PHASE_CERTIFICATE;
                    break;
                case SSL3_MT_CERTIFICATE: {
                    c->hs_phase = PHASE_CERTIFICATE;
                    c->saw_cert_msg = 1u;
                    if (!c->bad_cert_der) {
                        uint8_t bad_idx = 0u;
                        if (!check_cert_msg(bytes, len, SSL_version(ssl) == TLS1_3_VERSION, &bad_idx)) {
                            c->bad_cert_der = 1u;
                            c->bad_cert_depth = bad_idx;
                        }
                    }
                    break;
                }
                case SSL3_MT_CERTIFICATE_VERIFY:
                    c->hs_phase = PHASE_CERTIFICATE_VERIFY;
                    break;
                case SSL3_MT_FINISHED:
                    c->hs_phase = PHASE_FINISHED;
                    break;
                default:
                    break;
            }
        }
        return;
    }
    if (c->state != STATE_ESTABLISHED) return;
    if (content_type == SSL3_RT_HEADER && len >= 5u) {
        c->saw_rx_record = 1u;
        /* AWS-LC does not emit OpenSSL's SSL3_RT_INNER_CONTENT_TYPE. All three TLS 1.3 suites use
         * a 16-byte AEAD tag and RFC 8446 forbids empty handshake/alert fragments, so an outer
         * application_data record with payload length 17 (1-byte inner content type + 16-byte tag)
         * is unambiguously an unpadded empty application-data record. Padded empty app-data and
         * partial post-handshake fragments both report STATUS_HANDLED and still charge idle. */
        uint16_t rlen = (uint16_t)(((uint16_t)bytes[3] << 8) | (uint16_t)bytes[4]);
        if (bytes[0] == SSL3_RT_APPLICATION_DATA && rlen == 17u) c->saw_app_header = 1u;
        else c->saw_non_app = 1u;
    } else if (content_type == SSL3_RT_HANDSHAKE) {
        c->saw_non_app = 1u;
        if (c->rx_hs_msgs <= MAX_IDLE_RECORDS) c->rx_hs_msgs++;
    } else if (content_type == SSL3_RT_ALERT || content_type == SSL3_RT_CHANGE_CIPHER_SPEC) {
        c->saw_non_app = 1u;
    }
}

static int charge_idle(blood_tls_conn *c, uint32_t count, raw_error *err) {
    if (count > MAX_IDLE_RECORDS || (uint32_t)c->idle > MAX_IDLE_RECORDS - count) {
        (void)BIO_reset(c->wbio);
        c->state = STATE_FAILED;
        set_proto_err(err, RULE_UNEXPECTED_MESSAGE, PHASE_CONNECTED);
        return 0;
    }
    c->idle = (uint8_t)((uint32_t)c->idle + count);
    return 1;
}

static uint32_t current_phase(const blood_tls_conn *c, uint32_t fallback) {
    if (c->state == STATE_ESTABLISHED) return PHASE_CONNECTED;
    if (c->state == STATE_INIT) return PHASE_CLIENT_HELLO;
    if (c->hs_phase <= PHASE_CONNECTED) return (uint32_t)c->hs_phase;
    return fallback;
}

static void map_verify_error(long vr, uint32_t depth, raw_error *err) {
    switch (vr) {
        case X509_V_ERR_CERT_NOT_YET_VALID:
            set_cert_err(err, CERT_NOT_YET_VALID, depth); return;
        case X509_V_ERR_CERT_HAS_EXPIRED:
            set_cert_err(err, CERT_EXPIRED, depth); return;
        case X509_V_ERR_HOSTNAME_MISMATCH:
        case X509_V_ERR_IP_ADDRESS_MISMATCH:
            set_cert_err(err, CERT_NAME_MISMATCH, depth); return;
        case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT:
        case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
        case X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE:
        case X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT:
        case X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN:
        case X509_V_ERR_CERT_UNTRUSTED:
        case X509_V_ERR_CERT_REJECTED:
        case X509_V_ERR_CERT_REVOKED:
        case X509_V_ERR_SUBJECT_ISSUER_MISMATCH:
        case X509_V_ERR_AKID_SKID_MISMATCH:
        case X509_V_ERR_AKID_ISSUER_SERIAL_MISMATCH:
            set_cert_err(err, CERT_UNKNOWN_ISSUER, depth); return;
        case X509_V_ERR_CERT_SIGNATURE_FAILURE:
        case X509_V_ERR_UNABLE_TO_DECRYPT_CERT_SIGNATURE:
            set_cert_err(err, CERT_BAD_SIGNATURE, depth); return;
        case X509_V_ERR_CA_MD_TOO_WEAK:
            set_cert_err(err, CERT_UNSUPPORTED_SIGNATURE, depth); return;
        case X509_V_ERR_UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY:
        case X509_V_ERR_EE_KEY_TOO_SMALL:
        case X509_V_ERR_CA_KEY_TOO_SMALL:
        case X509_V_ERR_EC_KEY_EXPLICIT_PARAMS:
            set_cert_err(err, CERT_UNSUPPORTED_KEY, depth); return;
        case X509_V_ERR_INVALID_CA:
            set_cert_err(err, CERT_NOT_CA, depth); return;
        case X509_V_ERR_INVALID_NON_CA:
            set_cert_err(err, CERT_CA_AS_LEAF, depth); return;
        case X509_V_ERR_PATH_LENGTH_EXCEEDED:
        case X509_V_ERR_PROXY_PATH_LENGTH_EXCEEDED:
            set_cert_err(err, CERT_PATH_LEN_EXCEEDED, depth); return;
        case X509_V_ERR_CERT_CHAIN_TOO_LONG:
            set_cert_err(err, CERT_CHAIN_TOO_DEEP, depth); return;
        case X509_V_ERR_KEYUSAGE_NO_CERTSIGN:
        case X509_V_ERR_KEYUSAGE_NO_DIGITAL_SIGNATURE:
            set_cert_err(err, CERT_KEY_USAGE, depth); return;
        case X509_V_ERR_INVALID_PURPOSE:
            set_cert_err(err, CERT_EXTENDED_KEY_USAGE, depth); return;
        case X509_V_ERR_UNHANDLED_CRITICAL_EXTENSION:
            set_cert_err(err, CERT_UNKNOWN_CRITICAL_EXT, depth); return;
        case X509_V_ERR_PERMITTED_VIOLATION:
        case X509_V_ERR_EXCLUDED_VIOLATION:
        case X509_V_ERR_SUBTREE_MINMAX:
        case X509_V_ERR_UNSUPPORTED_CONSTRAINT_TYPE:
        case X509_V_ERR_UNSUPPORTED_CONSTRAINT_SYNTAX:
        case X509_V_ERR_UNSUPPORTED_NAME_SYNTAX:
        case X509_V_ERR_NAME_CONSTRAINTS_WITHOUT_SANS:
            set_cert_err(err, CERT_NAME_CONSTRAINTS, depth); return;
        case X509_V_ERR_OUT_OF_MEM:
        case X509_V_ERR_INVALID_CALL:
        case X509_V_ERR_STORE_LOOKUP:
            set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CERTIFICATE); return;
        case X509_V_ERR_INVALID_EXTENSION:
        default:
            set_cert_err(err, CERT_BAD_ENCODING, depth); return;
    }
}

static uint32_t map_ssl_reason(int reason, uint32_t phase) {
    switch (reason) {
        case SSL_R_DECRYPTION_FAILED:
        case SSL_R_DECRYPTION_FAILED_OR_BAD_RECORD_MAC:
            return RULE_BAD_RECORD_MAC;
        case SSL_R_RECORD_TOO_LARGE:
        case SSL_R_ENCRYPTED_LENGTH_TOO_LONG:
        case SSL_R_DATA_LENGTH_TOO_LONG:
            return RULE_RECORD_OVERFLOW;
        case SSL_R_RECORD_LENGTH_MISMATCH:
        case SSL_R_UNEXPECTED_RECORD:
        case SSL_R_WRONG_VERSION_NUMBER:
            return RULE_BAD_RECORD;
        case SSL_R_BAD_CHANGE_CIPHER_SPEC:
            return RULE_BAD_CHANGE_CIPHER_SPEC;
        case SSL_R_UNEXPECTED_MESSAGE:
        case SSL_R_TOO_MANY_KEY_UPDATES:
        case SSL_R_TOO_MANY_WARNING_ALERTS:
        case SSL_R_TOO_MANY_EMPTY_FRAGMENTS:
            return RULE_UNEXPECTED_MESSAGE;
        case SSL_R_DECODE_ERROR:
        case SSL_R_BAD_HANDSHAKE_RECORD:
        case SSL_R_BAD_PACKET_LENGTH:
        case SSL_R_BAD_LENGTH:
        case SSL_R_LENGTH_MISMATCH:
        case SSL_R_BAD_DIGEST_LENGTH:
            return RULE_DECODE;
        case SSL_R_UNSUPPORTED_PROTOCOL:
        case SSL_R_VERSION_TOO_LOW:
        case SSL_R_VERSION_TOO_HIGH:
        case SSL_R_WRONG_SSL_VERSION:
        case SSL_R_NO_PROTOCOLS_AVAILABLE:
        case SSL_R_INAPPROPRIATE_FALLBACK:
            return RULE_VERSION_DOWNGRADE;
        case SSL_R_UNEXPECTED_EXTENSION:
            return RULE_UNSUPPORTED_EXTENSION;
        case SSL_R_MISSING_EXTENSION:
        case SSL_R_MISSING_KEY_SHARE:
            return RULE_MISSING_EXTENSION;
        case SSL_R_NO_APPLICATION_PROTOCOL:
            return RULE_NO_APPLICATION_PROTOCOL;
        case SSL_R_NO_SHARED_CIPHER:
        case SSL_R_NO_CIPHERS_AVAILABLE:
            return RULE_NO_COMMON_SUITE;
        case SSL_R_NO_COMMON_SIGNATURE_ALGORITHMS:
            return RULE_NO_COMMON_SIGNATURE;
        case SSL_R_NO_SHARED_GROUP:
        case SSL_R_WRONG_CURVE:
            return RULE_NO_COMMON_GROUP;
        case SSL_R_BAD_ECPOINT:
            return RULE_BAD_KEY_SHARE;
        case SSL_R_WRONG_SIGNATURE_TYPE:
            return RULE_BAD_SIGNATURE_SCHEME;
        case SSL_R_BAD_SIGNATURE:
            return RULE_BAD_CERTIFICATE_VERIFY;
        case SSL_R_DIGEST_CHECK_FAILED:
            return RULE_BAD_FINISHED;
        case SSL_R_EXCESSIVE_MESSAGE_SIZE:
            return (phase == PHASE_CERTIFICATE) ? RULE_CHAIN_TOO_LARGE : RULE_DECODE;
        case SSL_R_ERROR_PARSING_EXTENSION:
        case SSL_R_BAD_ALERT:
        case SSL_R_WRONG_CIPHER_RETURNED:
            return RULE_ILLEGAL_PARAMETER;
        case SSL_R_RENEGOTIATION_ENCODING_ERR:
        case SSL_R_RENEGOTIATION_MISMATCH:
        case SSL_R_RENEGOTIATION_EMS_MISMATCH:
        case SSL_R_NO_RENEGOTIATION:
            return RULE_RENEGOTIATION;
        default:
            return RULE_INTERNAL_ERROR;
    }
}

static void capture_ssl_error(const blood_tls_conn *c, int ssl_err,
                              uint32_t fallback, raw_error *err) {
    uint32_t phase = current_phase(c, fallback);
    int ssl_reason = 0;
    uint32_t code = 0;
    while ((code = ERR_get_error()) != 0u) {
        if (ERR_GET_LIB(code) == ERR_LIB_SSL) {
            int r = ERR_GET_REASON(code);
            if (r == SSL_R_CERTIFICATE_VERIFY_FAILED || ssl_reason == 0) {
                ssl_reason = r;
            }
        }
    }
    if (c->rx_alert_seen) {
        set_alert_err(err, c->rx_alert_code, phase);
        return;
    }
    if (ssl_err == SSL_ERROR_ZERO_RETURN) {
        if ((SSL_get_shutdown(c->ssl) & SSL_RECEIVED_SHUTDOWN) != 0) {
            set_alert_err(err, (uint8_t)SSL_AD_CLOSE_NOTIFY, phase);
        } else if (err != NULL) {
            err->kind = ERR_KIND_TRUNCATED;
            err->code = 0u;
            err->phase = phase;
            err->depth = 0u;
        }
        return;
    }
    if (c->is_server && c->has_srv_err) {
        set_proto_err(err, (uint32_t)c->srv_err_rule, PHASE_CLIENT_HELLO);
        return;
    }
    if (c->state != STATE_ESTABLISHED && c->bad_cert_der) {
        set_cert_err(err, CERT_BAD_ENCODING, (uint32_t)c->bad_cert_depth);
        return;
    }
    long vr = SSL_get_verify_result(c->ssl);
    if (c->state != STATE_ESTABLISHED && vr != X509_V_OK &&
        (ssl_reason == SSL_R_CERTIFICATE_VERIFY_FAILED || c->verify_err != X509_V_OK)) {
        uint32_t depth = (c->verify_err == vr) ? (uint32_t)c->verify_depth : 0u;
        map_verify_error(vr, depth, err);
        return;
    }
    if (ssl_reason >= SSL_AD_REASON_OFFSET && ssl_reason <= SSL_AD_REASON_OFFSET + 255) {
        set_alert_err(err, (uint8_t)(ssl_reason - SSL_AD_REASON_OFFSET), phase);
        return;
    }
    set_proto_err(err, map_ssl_reason(ssl_reason, phase), phase);
}

static int asn1_time_to_unix(const ASN1_TIME *t, int64_t *out) {
    if (t == NULL) return 0;
    ASN1_TIME *epoch = ASN1_TIME_new();
    if (epoch == NULL) return 0;
    int ok = 0;
    int days = 0;
    int secs = 0;
    if (ASN1_TIME_set_string_X509(epoch, "19700101000000Z") == 1 &&
        ASN1_TIME_diff(&days, &secs, epoch, t) == 1) {
        int64_t d = (int64_t)days;
        int64_t s = (int64_t)secs;
        if (d <= INT64_MAX / 86400 && d >= INT64_MIN / 86400) {
            int64_t base = d * 86400;
            if ((s >= 0 && base <= INT64_MAX - s) || (s < 0 && base >= INT64_MIN - s)) {
                *out = base + s;
                ok = 1;
            }
        }
    }
    ASN1_TIME_free(epoch);
    return ok;
}

static uint16_t map_group_id(uint16_t id) {
    if (id == 0x001du || id == 0x0017u || id == 0x0018u) return id;
    return 0u;
}

static uint16_t map_peer_sig_scheme(const SSL *ssl) {
    uint16_t alg = SSL_get_peer_signature_algorithm(ssl);
    return sig_code_supported(alg) ? alg : 0u;
}

static int extract_server_peer_info(blood_tls_conn *c, uint8_t *alpn_out, size_t alpn_cap,
                                    raw_step_out *out, raw_error *err) {
    if (SSL_version(c->ssl) != TLS1_3_VERSION) {
        set_proto_err(err, RULE_VERSION_DOWNGRADE, PHASE_CLIENT_HELLO);
        return 0;
    }
    const SSL_CIPHER *cipher = SSL_get_current_cipher(c->ssl);
    uint16_t suite = (cipher != NULL) ? SSL_CIPHER_get_protocol_id(cipher) : 0u;
    if (suite != 0x1301u && suite != 0x1302u && suite != 0x1303u) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        return 0;
    }
    uint16_t group = map_group_id(SSL_get_group_id(c->ssl));
    if (group == 0u) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        return 0;
    }
    const unsigned char *alpn = NULL;
    unsigned int alpn_len = 0u;
    SSL_get0_alpn_selected(c->ssl, &alpn, &alpn_len);
    if (alpn_len > 0u) {
        if (alpn == NULL || alpn_len > MAX_ALPN_PROTO_LEN ||
            alpn_out == NULL || (size_t)alpn_len > alpn_cap) {
            set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_ENCRYPTED_EXTENSIONS);
            return 0;
        }
        memcpy(alpn_out, alpn, (size_t)alpn_len);
    }
    out->suite_code = suite;
    out->group_code = group;
    out->alpn_len = (uint16_t)alpn_len;
    return 1;
}

static uint16_t suite_for_peer_info(uint16_t id) {
    switch (id) {
        case 0xc02bu:
        case 0xc02fu: return 0x1301u;
        case 0xc02cu:
        case 0xc030u: return 0x1302u;
        case 0xcca8u:
        case 0xcca9u: return 0x1303u;
        default: return id;
    }
}

static int extract_peer_info(blood_tls_conn *c, uint8_t *alpn_out, size_t alpn_cap,
                             raw_step_out *out, raw_error *err) {
    if (SSL_version(c->ssl) != TLS1_3_VERSION && SSL_version(c->ssl) != TLS1_2_VERSION) {
        set_proto_err(err, RULE_VERSION_DOWNGRADE, PHASE_SERVER_HELLO);
        return 0;
    }
    if (!c->saw_cert_msg || c->bad_cert_der) {
        set_cert_err(err, CERT_BAD_ENCODING, (uint32_t)c->bad_cert_depth);
        return 0;
    }
    STACK_OF(X509) *chain = SSL_get_peer_full_cert_chain(c->ssl);
    size_t count = (chain != NULL && sk_X509_num(chain) > 0u) ? 1u : 0u;
    if (count == 0u) {
        set_cert_err(err, CERT_UNKNOWN_ISSUER, 0u);
        return 0;
    }
    /* pkg/tls PeerInfo.chain_len excludes the signing anchor; a pinned leaf has length 1. */
    size_t chain_len = (count == 1u) ? 1u : (count - 1u);
    if (chain_len > 255u || count > 256u) {
        set_cert_err(err, CERT_CHAIN_TOO_DEEP, 255u);
        return 0;
    }
    X509 *leaf = sk_X509_value(chain, 0);
    if (leaf == NULL) {
        set_cert_err(err, CERT_UNKNOWN_ISSUER, 0u);
        return 0;
    }
    /* Match pkg/tls: reject any CA certificate as the leaf, including a pinned anchor.
     * X509_check_ca returns 0 for CA:TRUE when keyUsage omits keyCertSign, so also check
     * EXFLAG_CA (and EXFLAG_INVALID) via X509_get_extension_flags. */
    uint32_t ex_flags = X509_get_extension_flags(leaf);
    if ((ex_flags & EXFLAG_INVALID) != 0u) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        return 0;
    }
    const SSL_CIPHER *cipher = SSL_get_current_cipher(c->ssl);
    uint16_t suite = (cipher != NULL) ? suite_for_peer_info(SSL_CIPHER_get_protocol_id(cipher)) : 0u;
    if (suite != 0x1301u && suite != 0x1302u && suite != 0x1303u) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_SERVER_HELLO);
        return 0;
    }
    uint16_t group = map_group_id(SSL_get_group_id(c->ssl));
    if (group == 0u) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_SERVER_HELLO);
        return 0;
    }
    uint16_t scheme = map_peer_sig_scheme(c->ssl);
    if (scheme == 0u) {
        set_proto_err(err, RULE_BAD_SIGNATURE_SCHEME, PHASE_CERTIFICATE_VERIFY);
        return 0;
    }
    int64_t not_after = 0;
    if (!asn1_time_to_unix(X509_get0_notAfter(leaf), &not_after)) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        return 0;
    }
    const unsigned char *alpn = NULL;
    unsigned int alpn_len = 0u;
    SSL_get0_alpn_selected(c->ssl, &alpn, &alpn_len);
    if (alpn_len > 0u) {
        if (c->alpn_len == 0u) {
            set_proto_err(err, RULE_UNSUPPORTED_EXTENSION, PHASE_ENCRYPTED_EXTENSIONS);
            return 0;
        }
        if (alpn == NULL || alpn_len > MAX_ALPN_PROTO_LEN ||
            !alpn_wire_contains(c->alpn_wire, c->alpn_len, alpn, (size_t)alpn_len)) {
            set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_ENCRYPTED_EXTENSIONS);
            return 0;
        }
        if (alpn_out == NULL || (size_t)alpn_len > alpn_cap) {
            set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_ENCRYPTED_EXTENSIONS);
            return 0;
        }
        memcpy(alpn_out, alpn, (size_t)alpn_len);
    }
    out->not_after = not_after;
    out->verified_count = (uint32_t)count;
    out->chain_len = (uint32_t)chain_len;
    out->suite_code = suite;
    out->group_code = group;
    out->scheme_code = scheme;
    out->alpn_len = (uint16_t)alpn_len;
    return 1;
}

static int ssl_write_all(blood_tls_conn *c, const uint8_t *data, size_t len, raw_error *err) {
    size_t off = 0u;
    while (off < len) {
        size_t chunk = len - off;
        if (chunk > MAX_WRITE_CHUNK) chunk = MAX_WRITE_CHUNK;
        size_t written = 0u;
        ERR_clear_error();
        int wr = SSL_write_ex(c->ssl, data + off, chunk, &written);
        if (wr != 1 || written != chunk) {
            int se = SSL_get_error(c->ssl, wr);
            capture_ssl_error(c, se, PHASE_CONNECTED, err);
            c->state = STATE_FAILED;
            return 0;
        }
        off += written;
    }
    return 1;
}

blood_tls_ctx *blood_tls_ctx_new(void) {
    ERR_clear_error();
    blood_tls_ctx *ctx = calloc(1u, sizeof(*ctx));
    if (ctx == NULL) return NULL;
    ctx->alive = 1u;
    return ctx;
}

void blood_tls_ctx_free(blood_tls_ctx *ctx) {
    if (ctx == NULL) return;
    ctx_destroy(ctx);
}

static int configure_server_name(SSL *ssl, X509_VERIFY_PARAM *param,
                                 uint32_t name_kind, const uint8_t *name, size_t name_len) {
    if (name == NULL) return 0;
    X509_VERIFY_PARAM_set_hostflags(
        param, X509_CHECK_FLAG_NEVER_CHECK_SUBJECT | X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
    if (name_kind == NAME_KIND_DNS) {
        if (name_len == 0u || name_len > MAX_DNS_LEN) return 0;
        char host[MAX_DNS_LEN + 1u];
        memcpy(host, name, name_len);
        host[name_len] = '\0';
        int ok = (SSL_set_tlsext_host_name(ssl, host) == 1 &&
                  X509_VERIFY_PARAM_set1_host(param, host, name_len) == 1);
        OPENSSL_cleanse(host, name_len + 1u);
        return ok;
    }
    /* RFC 6066: never send SNI for IP literals. */
    if (name_kind == NAME_KIND_IP4 && name_len == 4u) {
        return X509_VERIFY_PARAM_set1_ip(param, name, 4u) == 1;
    }
    if (name_kind == NAME_KIND_IP6 && name_len == 16u) {
        return X509_VERIFY_PARAM_set1_ip(param, name, 16u) == 1;
    }
    return 0;
}

blood_tls_conn *blood_tls_conn_new(blood_tls_ctx *ctx,
                                   uint32_t name_kind, const uint8_t *name, size_t name_len,
                                   const uint8_t *alpn_wire, size_t alpn_len,
                                   const uint16_t *sig_codes, size_t sig_count,
                                   int64_t now_secs, raw_error *err) {
    clear_err(err);
    if (ctx == NULL || ctx->alive == 0u) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return NULL;
    }
    time_t check_time = 0;
    uint16_t sigalgs[MAX_SIG_SCHEMES + 3u];
    size_t sigalgs_len = 0u;
    if (name == NULL ||
        (alpn_len > 0u && (alpn_wire == NULL || alpn_len > (size_t)UINT_MAX)) ||
        !fits_time_t(now_secs, &check_time) ||
        !build_sigalg_prefs(sig_codes, sig_count, sigalgs, MAX_SIG_SCHEMES + 3u, &sigalgs_len)) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        return NULL;
    }

    ERR_clear_error();
    uint32_t fail_rule = RULE_INTERNAL_ERROR;
    blood_tls_conn *c = calloc(1u, sizeof(*c));
    if (c == NULL) goto fail;
    c->hs_phase = PHASE_CLIENT_HELLO;
    c->verify_err = X509_V_OK;
    c->state = STATE_INIT;

    if (alpn_len > 0u) {
        c->alpn_wire = malloc(alpn_len);
        if (c->alpn_wire == NULL) goto fail;
        memcpy(c->alpn_wire, alpn_wire, alpn_len);
        c->alpn_len = alpn_len;
    }

    c->ssl_ctx = SSL_CTX_new(TLS_client_method());
    if (c->ssl_ctx == NULL) goto fail;
    if (SSL_CTX_set_min_proto_version(c->ssl_ctx, TLS1_2_VERSION) != 1 ||
        SSL_CTX_set_strict_cipher_list(c->ssl_ctx, TLS12_CIPHERS) != 1 ||
        SSL_CTX_set_max_proto_version(c->ssl_ctx, TLS1_3_VERSION) != 1 ||
        SSL_CTX_set_ciphersuites(c->ssl_ctx, TLS13_CIPHERSUITES) != 1 ||
        SSL_CTX_set1_groups_list(c->ssl_ctx, TLS13_GROUPS) != 1) {
        goto fail;
    }
    if (SSL_CTX_set_verify_algorithm_prefs(c->ssl_ctx, sigalgs, sigalgs_len) != 1) {
        fail_rule = RULE_ILLEGAL_PARAMETER;
        goto fail;
    }
    /* No session caching or resumption; TLS 1.3 NewSessionTicket records are discarded. */
    (void)SSL_CTX_set_session_cache_mode(c->ssl_ctx, SSL_SESS_CACHE_OFF);
    (void)SSL_CTX_set_options(c->ssl_ctx, SSL_OP_NO_TICKET);
#ifdef SSL_OP_NO_RX_CERTIFICATE_COMPRESSION
    /* Keep inbound server certificates uncompressed (RFC 8879) so msg_record_cb sees type 11. */
    (void)SSL_CTX_set_options(c->ssl_ctx, SSL_OP_NO_RX_CERTIFICATE_COMPRESSION);
#endif
    (void)SSL_CTX_clear_mode(c->ssl_ctx, SSL_MODE_ENABLE_PARTIAL_WRITE);
    (void)SSL_CTX_set_max_cert_list(c->ssl_ctx, MAX_CERT_LIST_BYTES);
    SSL_CTX_set_verify(c->ssl_ctx, SSL_VERIFY_PEER, verify_record_cb);
    SSL_CTX_set_verify_depth(c->ssl_ctx, MAX_VERIFY_DEPTH);

    c->ssl = SSL_new(c->ssl_ctx);
    if (c->ssl == NULL || SSL_set_app_data(c->ssl, c) != 1) goto fail;
    SSL_set_info_callback(c->ssl, info_alert_cb);
    SSL_set_msg_callback(c->ssl, msg_record_cb);
    SSL_set_connect_state(c->ssl);

    X509_VERIFY_PARAM *param = SSL_get0_param(c->ssl);
    if (param == NULL || !configure_server_name(c->ssl, param, name_kind, name, name_len)) {
        fail_rule = RULE_ILLEGAL_PARAMETER;
        goto fail;
    }
    X509_VERIFY_PARAM_set_time(param, check_time);
    if (X509_VERIFY_PARAM_set_flags(
            param, X509_V_FLAG_USE_CHECK_TIME | X509_V_FLAG_PARTIAL_CHAIN |
                   X509_V_FLAG_TRUSTED_FIRST) != 1) {
        goto fail;
    }
    if (alpn_len > 0u && SSL_set_alpn_protos(c->ssl, alpn_wire, (unsigned int)alpn_len) != 0) {
        fail_rule = RULE_ILLEGAL_PARAMETER;
        goto fail;
    }

    BIO *rbio = BIO_new(BIO_s_mem());
    BIO *wbio = BIO_new(BIO_s_mem());
    if (rbio == NULL || wbio == NULL) {
        BIO_free(rbio);
        BIO_free(wbio);
        goto fail;
    }
    (void)BIO_set_mem_eof_return(rbio, -1);
    SSL_set_bio(c->ssl, rbio, wbio);
    c->rbio = rbio;
    c->wbio = wbio;

    leave_ssl();
    return c;

fail:
    set_proto_err(err, fail_rule, PHASE_CLIENT_HELLO);
    conn_destroy(c);
    leave_ssl();
    return NULL;
}

int32_t blood_tls_conn_add_anchor(blood_tls_conn *c,
                                  const uint8_t *der, size_t der_len, raw_error *err) {
    clear_err(err);
    if (c == NULL) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_INVALID_ARG;
    }
    if (der == NULL || der_len == 0u || der_len > (size_t)LONG_MAX) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        return STATUS_ERR_INVALID_ARG;
    }
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->is_server || c->state != STATE_INIT) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        rc = STATUS_ERR_STATE;
        goto done;
    }
    if (!cert_has_strict_der_envelope(der, der_len)) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        rc = STATUS_ERR_TLS;
        goto done;
    }
    X509 *cert = X509_new();
    if (cert == NULL) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        rc = STATUS_ERR_NOMEM;
        goto done;
    }
    const unsigned char *p = der;
    if (d2i_X509(&cert, &p, (long)der_len) == NULL || p != der + der_len) {
        X509_free(cert);
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        rc = STATUS_ERR_TLS;
        goto done;
    }
    X509_STORE *store = SSL_CTX_get_cert_store(c->ssl_ctx);
    if (store == NULL) {
        X509_free(cert);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        rc = STATUS_ERR_TLS;
        goto done;
    }
    if (X509_STORE_add_cert(store, cert) != 1) {
        uint32_t e = ERR_peek_last_error();
        if (ERR_GET_LIB(e) != ERR_LIB_X509 ||
            ERR_GET_REASON(e) != X509_R_CERT_ALREADY_IN_HASH_TABLE) {
            X509_free(cert);
            set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
            rc = STATUS_ERR_TLS;
            goto done;
        }
    }
    X509_free(cert);

done:
    leave_ssl();
    return rc;
}

/* Feeds at most one caller-framed record (or offending 5-byte header) and runs SSL_do_handshake. */
int32_t blood_tls_conn_step(blood_tls_conn *c,
                            const uint8_t *rec, size_t rec_len,
                            uint8_t *alpn_out, size_t alpn_cap,
                            raw_step_out *out, raw_error *err) {
    clear_err(err);
    if (c == NULL || out == NULL || (rec_len > 0u && rec == NULL) ||
        (alpn_cap > 0u && alpn_out == NULL)) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_INVALID_ARG;
    }
    memset(out, 0, sizeof(*out));
    ERR_clear_error();
    int32_t rc = STATUS_NEED_MORE;
    if (c->state == STATE_INIT) {
        c->state = STATE_HANDSHAKING;
    } else if (c->state != STATE_HANDSHAKING) {
        set_proto_err(err, RULE_INTERNAL_ERROR,
                      c->state == STATE_ESTABLISHED ? PHASE_CONNECTED : PHASE_CLIENT_HELLO);
        rc = STATUS_ERR_STATE;
        goto done;
    }

    if (rec_len > 0u) {
        size_t written = 0u;
        if (BIO_write_ex(c->rbio, rec, rec_len, &written) != 1 || written != rec_len) {
            out->consumed = (uint64_t)written;
            set_proto_err(err, RULE_INTERNAL_ERROR, current_phase(c, PHASE_SERVER_HELLO));
            c->state = STATE_FAILED;
            rc = STATUS_ERR_TLS;
            goto finish;
        }
        out->consumed = (uint64_t)written;
    }

    ERR_clear_error();
    int hr = SSL_do_handshake(c->ssl);
    if (hr == 1) {
        int info_ok = c->is_server
            ? extract_server_peer_info(c, alpn_out, alpn_cap, out, err)
            : extract_peer_info(c, alpn_out, alpn_cap, out, err);
        if (!info_ok) {
            (void)BIO_reset(c->wbio);
            c->state = STATE_FAILED;
            rc = STATUS_ERR_TLS;
        } else {
            if (c->alpn_wire != NULL) {
                OPENSSL_cleanse(c->alpn_wire, c->alpn_len);
                free(c->alpn_wire);
                c->alpn_wire = NULL;
                c->alpn_len = 0u;
            }
            c->state = STATE_ESTABLISHED;
            /* Leave wbio buffered so the caller checks the deny set before draining. */
            rc = STATUS_ESTABLISHED;
        }
    } else {
        int se = SSL_get_error(c->ssl, hr);
        if (se == SSL_ERROR_WANT_READ) {
            if (err != NULL) err->phase = current_phase(c, PHASE_SERVER_HELLO);
            rc = STATUS_NEED_MORE;
        } else if (se == SSL_ERROR_WANT_WRITE) {
            (void)BIO_reset(c->wbio);
            c->state = STATE_FAILED;
            set_proto_err(err, RULE_INTERNAL_ERROR, current_phase(c, PHASE_FINISHED));
            rc = STATUS_ERR_TLS;
        } else {
            capture_ssl_error(c, se, PHASE_SERVER_HELLO, err);
            c->state = STATE_FAILED;
            rc = STATUS_ERR_TLS;
        }
    }

finish:
    out->tx_pending = (uint64_t)BIO_ctrl_pending(c->wbio);

done:
    leave_ssl();
    return rc;
}

int32_t blood_tls_conn_chain_cert(blood_tls_conn *c, uint32_t index,
                                  uint8_t *out, size_t out_cap, uint64_t *need_len) {
    if (c == NULL || need_len == NULL || (out_cap > 0u && out == NULL)) {
        return STATUS_ERR_INVALID_ARG;
    }
    *need_len = 0u;
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->state != STATE_ESTABLISHED) { rc = STATUS_ERR_STATE; goto done; }
    STACK_OF(X509) *chain = SSL_get_peer_full_cert_chain(c->ssl);
    size_t count = (chain != NULL) ? sk_X509_num(chain) : 0u;
    if (count == 0u || (size_t)index >= count) { rc = STATUS_ERR_INVALID_ARG; goto done; }
    X509 *cert = sk_X509_value(chain, (size_t)index);
    if (cert == NULL) { rc = STATUS_ERR_TLS; goto done; }
    int n = i2d_X509(cert, NULL);
    if (n <= 0) { rc = STATUS_ERR_TLS; goto done; }
    *need_len = (uint64_t)n;
    if (out_cap < (size_t)n) { rc = STATUS_ERR_BUF_TOO_SMALL; goto done; }
    unsigned char *p = out;
    int w = i2d_X509(cert, &p);
    rc = (w == n) ? STATUS_OK : STATUS_ERR_TLS;

done:
    leave_ssl();
    return rc;
}

/* Feeds at most one caller-framed record (or offending 5-byte header) unless data is buffered. */
int32_t blood_tls_conn_open_record(blood_tls_conn *c,
                                   const uint8_t *rec, size_t rec_len,
                                   uint8_t *plain_out, size_t plain_cap,
                                   raw_open_out *out, raw_error *err) {
    clear_err(err);
    if (c == NULL || out == NULL || plain_out == NULL || plain_cap == 0u ||
        (rec_len > 0u && rec == NULL)) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
        return STATUS_ERR_INVALID_ARG;
    }
    memset(out, 0, sizeof(*out));
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->state != STATE_ESTABLISHED) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
        rc = STATUS_ERR_STATE;
        goto done;
    }

    size_t wbio_before = BIO_ctrl_pending(c->wbio);
    int had_buffered = (SSL_has_pending(c->ssl) != 0) || (BIO_ctrl_pending(c->rbio) > 0u);
    size_t fed = 0u;
    if (!had_buffered) {
        if (c->peer_closed) {
            rc = STATUS_PEER_CLOSED;
            goto finish;
        }
        if (rec_len == 0u) {
            rc = STATUS_NEED_MORE;
            goto finish;
        }
        size_t written = 0u;
        if (BIO_write_ex(c->rbio, rec, rec_len, &written) != 1 || written != rec_len) {
            out->consumed = (uint64_t)written;
            set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
            c->state = STATE_FAILED;
            rc = STATUS_ERR_TLS;
            goto finish;
        }
        fed = written;
        out->consumed = (uint64_t)fed;
    }

    size_t read_cap = (plain_cap < MAX_PLAIN_RECORD) ? plain_cap : MAX_PLAIN_RECORD;
    size_t read_n = 0u;
    c->saw_app_header = 0u;
    c->saw_non_app = 0u;
    c->saw_rx_record = 0u;
    c->rx_hs_msgs = 0u;
    ERR_clear_error();
    int rr = SSL_read_ex(c->ssl, plain_out, read_cap, &read_n);
    if (rr == 1) {
        if (c->rx_hs_msgs > 0u && !charge_idle(c, (uint32_t)c->rx_hs_msgs, err)) {
            OPENSSL_cleanse(plain_out, read_cap);
            rc = STATUS_ERR_TLS;
        } else if (read_n > 0u) {
            c->idle = 0u;
            out->plain_len = (uint64_t)read_n;
            rc = STATUS_DATA;
        } else if (!charge_idle(c, 1u, err)) {
            OPENSSL_cleanse(plain_out, read_cap);
            rc = STATUS_ERR_TLS;
        } else {
            out->plain_len = 0u;
            rc = STATUS_DATA;
        }
    } else {
        int se = SSL_get_error(c->ssl, rr);
        OPENSSL_cleanse(plain_out, read_cap);
        if (se == SSL_ERROR_ZERO_RETURN) {
            c->peer_closed = 1u;
            rc = STATUS_PEER_CLOSED;
        } else if (se == SSL_ERROR_WANT_READ || se == SSL_ERROR_WANT_WRITE) {
            if (c->saw_rx_record) {
                uint32_t charge = (c->rx_hs_msgs > 0u) ? (uint32_t)c->rx_hs_msgs : 1u;
                if (!charge_idle(c, charge, err)) rc = STATUS_ERR_TLS;
            }
            int kut = (rc == STATUS_OK) ? SSL_get_key_update_type(c->ssl) : SSL_KEY_UPDATE_NONE;
            if (kut != SSL_KEY_UPDATE_NONE) {
                /* AWS-LC queues a peer-requested KeyUpdate until SSL_write; flush with len 0. */
                ERR_clear_error();
                int wr = SSL_write(c->ssl, NULL, 0);
                if (wr < 0 || SSL_get_key_update_type(c->ssl) != SSL_KEY_UPDATE_NONE) {
                    int ke = SSL_get_error(c->ssl, wr);
                    capture_ssl_error(c, ke, PHASE_CONNECTED, err);
                    c->state = STATE_FAILED;
                    rc = STATUS_ERR_TLS;
                }
            }
            if (rc == STATUS_OK) {
                int rbio_empty = (BIO_ctrl_pending(c->rbio) == 0u);
                int drained_buf = had_buffered && SSL_has_pending(c->ssl) == 0 && rbio_empty;
                int saw_empty_app = c->saw_app_header && !c->saw_non_app && c->rx_hs_msgs == 0u;
                if (se == SSL_ERROR_WANT_READ && read_n == 0u && saw_empty_app && rbio_empty) {
                    out->plain_len = 0u;
                    rc = STATUS_DATA;
                } else if (fed > 0u || BIO_ctrl_pending(c->wbio) > wbio_before || drained_buf) {
                    rc = STATUS_HANDLED;
                } else {
                    rc = STATUS_NEED_MORE;
                }
            }
        } else {
            capture_ssl_error(c, se, PHASE_CONNECTED, err);
            c->state = STATE_FAILED;
            rc = STATUS_ERR_TLS;
        }
    }

finish:
    out->tx_pending = (uint64_t)BIO_ctrl_pending(c->wbio);
    out->has_pending = (SSL_has_pending(c->ssl) != 0 || BIO_ctrl_pending(c->rbio) > 0u) ? 1u : 0u;
    out->peer_closed = c->peer_closed;

done:
    leave_ssl();
    return rc;
}

int32_t blood_tls_conn_seal_pair(blood_tls_conn *c,
                                 const uint8_t *head, size_t head_len,
                                 const uint8_t *body, size_t body_len,
                                 uint64_t *tx_pending, raw_error *err) {
    clear_err(err);
    if (c == NULL || tx_pending == NULL || (head_len > 0u && head == NULL) ||
        (body_len > 0u && body == NULL)) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
        return STATUS_ERR_INVALID_ARG;
    }
    *tx_pending = 0u;
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->state != STATE_ESTABLISHED) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
        rc = STATUS_ERR_STATE;
        goto done;
    }
    int ok = 1;
    if (head_len > 0u && body_len > 0u &&
        head_len <= MAX_PLAIN_RECORD && body_len <= MAX_PLAIN_RECORD - head_len) {
        uint8_t combined[MAX_PLAIN_RECORD];
        size_t total = head_len + body_len;
        memcpy(combined, head, head_len);
        memcpy(combined + head_len, body, body_len);
        ok = ssl_write_all(c, combined, total, err);
        OPENSSL_cleanse(combined, total);
    } else {
        if (head_len > 0u) ok = ssl_write_all(c, head, head_len, err);
        if (ok && body_len > 0u) ok = ssl_write_all(c, body, body_len, err);
    }
    if (ok && (head_len > 0u || body_len > 0u)) c->idle = 0u;
    *tx_pending = (uint64_t)BIO_ctrl_pending(c->wbio);
    rc = ok ? STATUS_OK : STATUS_ERR_TLS;

done:
    leave_ssl();
    return rc;
}

int32_t blood_tls_conn_update_keys(blood_tls_conn *c, uint32_t request,
                                   uint64_t *tx_pending, raw_error *err) {
    clear_err(err);
    if (c == NULL || tx_pending == NULL || request > 1u) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CONNECTED);
        return STATUS_ERR_INVALID_ARG;
    }
    *tx_pending = 0u;
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->state != STATE_ESTABLISHED) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CONNECTED);
        rc = STATUS_ERR_STATE;
        goto done;
    }
    if (SSL_version(c->ssl) != TLS1_3_VERSION) {
        rc = STATUS_ERR_STATE;
        goto done;
    }
    int mode = (request == 1u) ? SSL_KEY_UPDATE_REQUESTED : SSL_KEY_UPDATE_NOT_REQUESTED;
    int kr = SSL_key_update(c->ssl, mode);
    int wr = (kr == 1) ? SSL_write(c->ssl, NULL, 0) : -1;
    if (kr != 1 || wr < 0 || SSL_get_key_update_type(c->ssl) != SSL_KEY_UPDATE_NONE) {
        int se = SSL_get_error(c->ssl, kr == 1 ? wr : kr);
        capture_ssl_error(c, se, PHASE_CONNECTED, err);
        c->state = STATE_FAILED;
        rc = STATUS_ERR_TLS;
    }
    *tx_pending = (uint64_t)BIO_ctrl_pending(c->wbio);

done:
    leave_ssl();
    return rc;
}

int32_t blood_tls_conn_take_tx(blood_tls_conn *c,
                               uint8_t *out, size_t out_cap,
                               uint64_t *read_out, uint64_t *rem_out) {
    if (c == NULL || read_out == NULL || rem_out == NULL || (out_cap > 0u && out == NULL)) {
        return STATUS_ERR_INVALID_ARG;
    }
    *read_out = 0u;
    *rem_out = 0u;
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    size_t pending = BIO_ctrl_pending(c->wbio);
    if (pending > 0u && out_cap > 0u) {
        size_t want = (pending < out_cap) ? pending : out_cap;
        size_t got = 0u;
        if (BIO_read_ex(c->wbio, out, want, &got) != 1) {
            rc = STATUS_ERR_TLS;
            goto done;
        }
        *read_out = (uint64_t)got;
    }
    *rem_out = (uint64_t)BIO_ctrl_pending(c->wbio);

done:
    leave_ssl();
    return rc;
}

int32_t blood_tls_conn_shutdown(blood_tls_conn *c, uint64_t *tx_pending) {
    if (c == NULL || tx_pending == NULL) return STATUS_ERR_INVALID_ARG;
    *tx_pending = 0u;
    ERR_clear_error();
    int32_t rc = STATUS_OK;
    if (c->state != STATE_ESTABLISHED) goto done;
    int sr = SSL_shutdown(c->ssl);
    if (sr >= 0 && (SSL_get_shutdown(c->ssl) & SSL_SENT_SHUTDOWN) != 0) {
        c->state = STATE_CLOSED;
        *tx_pending = (uint64_t)BIO_ctrl_pending(c->wbio);
        rc = STATUS_SHUTDOWN_SENT;
    } else {
        c->state = STATE_FAILED;
    }

done:
    leave_ssl();
    return rc;
}

void blood_tls_conn_free(blood_tls_conn *c) {
    if (c == NULL) return;
    ERR_clear_error();
    conn_destroy(c);
    leave_ssl();
}

/* ---- Server-side TLS 1.3 (one SSL_CTX per blood_tls_server, SSL_new per accept) ---- */

static uint8_t ascii_lower(uint8_t b) {
    return (b >= 'A' && b <= 'Z') ? (uint8_t)(b + ('a' - 'A')) : b;
}

static int ascii_eq_ci(const uint8_t *a, size_t alen, const uint8_t *b, size_t blen) {
    if (alen != blen) return 0;
    for (size_t i = 0u; i < alen; i++) {
        if (ascii_lower(a[i]) != ascii_lower(b[i])) return 0;
    }
    return 1;
}

static int looks_like_ipv4_ascii(const uint8_t *s, size_t len) {
    if (len == 0u) return 0;
    size_t dots = 0u;
    size_t part_len = 0u;
    unsigned part = 0u;
    for (size_t i = 0u; i <= len; i++) {
        if (i == len || s[i] == '.') {
            if (part_len == 0u || part_len > 3u || part > 255u) return 0;
            if (i < len) dots++;
            part_len = 0u;
            part = 0u;
        } else if (s[i] >= '0' && s[i] <= '9') {
            part = part * 10u + (unsigned)(s[i] - '0');
            part_len++;
        } else {
            return 0;
        }
    }
    return dots == 3u;
}

static int host_label_ok(const uint8_t *s, size_t len) {
    if (len == 0u || len > 63u) return 0;
    if (s[0] == '-' || s[len - 1u] == '-') return 0;
    for (size_t i = 0u; i < len; i++) {
        uint8_t b = s[i];
        int ok = (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') ||
                 (b >= '0' && b <= '9') || b == '-';
        if (!ok) return 0;
    }
    return 1;
}

/* Matches pkg/tls dns_name_matches for validated ServerIdentity.names patterns (exact or `*.`). */
static int srv_dns_matches(const uint8_t *pat, size_t plen, const uint8_t *host, size_t hlen) {
    if (plen == 0u || plen > MAX_DNS_LEN || hlen == 0u || hlen > MAX_DNS_LEN) return 0;
    int wild = (plen >= 2u && pat[0] == '*' && pat[1] == '.');
    if (!wild) {
        return ascii_eq_ci(pat, plen, host, hlen);
    }
    if (looks_like_ipv4_ascii(host, hlen)) return 0;
    size_t dot = 0u;
    while (dot < hlen && host[dot] != '.') dot++;
    if (dot == 0u || dot >= hlen) return 0;
    if (!host_label_ok(host, dot)) return 0;
    return ascii_eq_ci(host + dot + 1u, hlen - dot - 1u, pat + 2u, plen - 2u);
}

static int srv_key_matches_sigalgs(uint32_t key_kind, const uint16_t *sigs, size_t n) {
    for (size_t i = 0u; i < n; i++) {
        uint16_t s = sigs[i];
        if (key_kind == KEY_KIND_ED25519 && s == SSL_SIGN_ED25519) return 1;
        if (key_kind == KEY_KIND_P256 && s == SSL_SIGN_ECDSA_SECP256R1_SHA256) return 1;
        if (key_kind == KEY_KIND_P384 && s == SSL_SIGN_ECDSA_SECP384R1_SHA384) return 1;
        if (key_kind == KEY_KIND_RSA &&
            (s == SSL_SIGN_RSA_PSS_RSAE_SHA256 ||
             s == SSL_SIGN_RSA_PSS_RSAE_SHA384 ||
             s == SSL_SIGN_RSA_PSS_RSAE_SHA512)) {
            return 1;
        }
    }
    return 0;
}

static int srv_any_name_matches(const blood_tls_server *srv, const uint8_t *host, size_t hlen) {
    for (size_t i = 0u; i < srv->id_count; i++) {
        const srv_identity *id = &srv->ids[i];
        for (size_t j = 0u; j < id->name_count; j++) {
            if (srv_dns_matches(id->names[j].bytes, id->names[j].len, host, hlen)) return 1;
        }
    }
    return 0;
}

static int srv_sni_cb(SSL *ssl, int *out_alert, void *arg) {
    const blood_tls_server *srv = (const blood_tls_server *)arg;
    blood_tls_conn *c = (ssl != NULL) ? (blood_tls_conn *)SSL_get_app_data(ssl) : NULL;
    if (srv == NULL || ssl == NULL) {
        if (out_alert != NULL) *out_alert = SSL_AD_INTERNAL_ERROR;
        return SSL_TLSEXT_ERR_ALERT_FATAL;
    }
    const char *sni = SSL_get_servername(ssl, TLSEXT_NAMETYPE_host_name);
    if (sni == NULL) return SSL_TLSEXT_ERR_NOACK;
    size_t slen = strlen(sni);
    if (srv_any_name_matches(srv, (const uint8_t *)sni, slen)) {
        return SSL_TLSEXT_ERR_OK;
    }
    if (srv->has_fallback) {
        return SSL_TLSEXT_ERR_NOACK;
    }
    if (c != NULL) {
        c->has_srv_err = 1u;
        c->srv_err_rule = RULE_UNRECOGNIZED_NAME;
    }
    if (out_alert != NULL) *out_alert = SSL_AD_UNRECOGNIZED_NAME;
    return SSL_TLSEXT_ERR_ALERT_FATAL;
}

static int srv_install_identity(SSL *ssl, const srv_identity *id) {
    if (id->leaf == NULL || id->pkey == NULL) return 0;
    if (SSL_use_certificate(ssl, id->leaf) != 1) return 0;
    for (size_t i = 0u; i < id->chain_count; i++) {
        if (SSL_add1_chain_cert(ssl, id->chain[i]) != 1) return 0;
    }
    if (SSL_use_PrivateKey(ssl, id->pkey) != 1) return 0;
    return 1;
}

static int srv_cert_cb(SSL *ssl, void *arg) {
    const blood_tls_server *srv = (const blood_tls_server *)arg;
    blood_tls_conn *c = (ssl != NULL) ? (blood_tls_conn *)SSL_get_app_data(ssl) : NULL;
    if (srv == NULL || ssl == NULL || srv->id_count == 0u) return 0;
    const uint16_t *peer_sigs = NULL;
    size_t peer_sig_count = SSL_get0_peer_verify_algorithms(ssl, &peer_sigs);
    const char *sni = SSL_get_servername(ssl, TLSEXT_NAMETYPE_host_name);
    if (sni != NULL) {
        const uint8_t *host = (const uint8_t *)sni;
        size_t hlen = strlen(sni);
        size_t first_matched = srv->id_count;
        for (int wild = 0; wild <= 1; wild++) {
            for (size_t i = 0u; i < srv->id_count; i++) {
                const srv_identity *id = &srv->ids[i];
                for (size_t j = 0u; j < id->name_count; j++) {
                    const srv_name *nm = &id->names[j];
                    int is_wild = (nm->len >= 2u && nm->bytes[0] == '*' && nm->bytes[1] == '.');
                    if (is_wild != wild) continue;
                    if (!srv_dns_matches(nm->bytes, nm->len, host, hlen)) continue;
                    if (first_matched == srv->id_count) first_matched = i;
                    if (srv_key_matches_sigalgs(id->key_kind, peer_sigs, peer_sig_count)) {
                        return srv_install_identity(ssl, id);
                    }
                }
            }
        }
        if (first_matched < srv->id_count) {
            /* Install the matched identity so AWS-LC emits handshake_failure for no common sigalg. */
            if (c != NULL) {
                c->has_srv_err = 1u;
                c->srv_err_rule = RULE_NO_COMMON_SIGNATURE;
            }
            return srv_install_identity(ssl, &srv->ids[first_matched]);
        }
        if (!srv->has_fallback || srv->fallback >= srv->id_count) {
            if (c != NULL) {
                c->has_srv_err = 1u;
                c->srv_err_rule = RULE_UNRECOGNIZED_NAME;
            }
            return 0;
        }
        return srv_install_identity(ssl, &srv->ids[srv->fallback]);
    }
    size_t idx = (srv->has_fallback && srv->fallback < srv->id_count) ? srv->fallback : 0u;
    return srv_install_identity(ssl, &srv->ids[idx]);
}

/* RFC 7301 server-preference ALPN selection; no overlap is fatal (no_application_protocol). */
static int srv_alpn_cb(SSL *ssl, const uint8_t **out, uint8_t *out_len,
                       const uint8_t *in, unsigned in_len, void *arg) {
    const blood_tls_server *srv = (const blood_tls_server *)arg;
    blood_tls_conn *c = (ssl != NULL) ? (blood_tls_conn *)SSL_get_app_data(ssl) : NULL;
    if (srv == NULL || srv->alpn_len == 0u) return SSL_TLSEXT_ERR_NOACK;
    size_t soff = 0u;
    while (soff < srv->alpn_len) {
        size_t slen = (size_t)srv->alpn_wire[soff];
        if (slen == 0u || slen > srv->alpn_len - soff - 1u) break;
        const uint8_t *sproto = srv->alpn_wire + soff + 1u;
        size_t coff = 0u;
        while (coff < (size_t)in_len) {
            size_t clen = (size_t)in[coff];
            if (clen > (size_t)in_len - coff - 1u) break;
            if (clen == slen && memcmp(in + coff + 1u, sproto, slen) == 0) {
                *out = in + coff + 1u;
                *out_len = (uint8_t)clen;
                return SSL_TLSEXT_ERR_OK;
            }
            coff += 1u + clen;
        }
        soff += 1u + slen;
    }
    if (c != NULL) {
        c->has_srv_err = 1u;
        c->srv_err_rule = RULE_NO_APPLICATION_PROTOCOL;
    }
    return SSL_TLSEXT_ERR_ALERT_FATAL;
}

static const char *suite_code_name(uint16_t code) {
    switch (code) {
        case 0x1301u: return "TLS_AES_128_GCM_SHA256";
        case 0x1302u: return "TLS_AES_256_GCM_SHA384";
        case 0x1303u: return "TLS_CHACHA20_POLY1305_SHA256";
        default: return NULL;
    }
}

static int format_ciphersuites(const uint16_t *codes, size_t count, char *buf, size_t cap) {
    if (count == 0u) {
        size_t n = sizeof(TLS13_CIPHERSUITES);
        if (n > cap) return 0;
        memcpy(buf, TLS13_CIPHERSUITES, n);
        return 1;
    }
    if (codes == NULL || count > 3u) return 0;
    size_t pos = 0u;
    for (size_t i = 0u; i < count; i++) {
        const char *name = suite_code_name(codes[i]);
        if (name == NULL) return 0;
        for (size_t j = 0u; j < i; j++) {
            if (codes[j] == codes[i]) return 0;
        }
        size_t nlen = strlen(name);
        size_t need = nlen + (i > 0u ? 1u : 0u);
        if (need >= cap - pos) return 0;
        if (i > 0u) buf[pos++] = ':';
        memcpy(buf + pos, name, nlen);
        pos += nlen;
    }
    buf[pos] = '\0';
    return 1;
}

static EVP_PKEY *build_ec_pkey(int nid, const uint8_t *scalar, size_t scalar_len) {
    EC_KEY *ec = EC_KEY_new_by_curve_name(nid);
    BIGNUM *priv = BN_bin2bn(scalar, scalar_len, NULL);
    EC_POINT *pub = NULL;
    EVP_PKEY *pkey = NULL;
    if (ec == NULL || priv == NULL) goto done;
    const EC_GROUP *group = EC_KEY_get0_group(ec);
    if (group == NULL) goto done;
    pub = EC_POINT_new(group);
    if (pub == NULL) goto done;
    if (EC_KEY_set_private_key(ec, priv) != 1 ||
        EC_POINT_mul(group, pub, priv, NULL, NULL, NULL) != 1 ||
        EC_KEY_set_public_key(ec, pub) != 1 ||
        EC_KEY_check_key(ec) != 1) {
        goto done;
    }
    pkey = EVP_PKEY_new();
    if (pkey == NULL || EVP_PKEY_assign_EC_KEY(pkey, ec) != 1) {
        EVP_PKEY_free(pkey);
        pkey = NULL;
        goto done;
    }
    ec = NULL; /* owned by pkey */

done:
    EC_POINT_free(pub);
    BN_clear_free(priv);
    EC_KEY_free(ec);
    return pkey;
}

static EVP_PKEY *build_rsa_pkey(const uint8_t *secret, size_t secret_len) {
    /* Layout from tls.ServerKey.expose_secret: u16_be(k) || n(k) || e(8) || d,p,q,dp,dq,q_inv(k each) || cache. */
    if (secret_len < 10u) return NULL;
    size_t k = ((size_t)secret[0] << 8) | (size_t)secret[1];
    if (k == 0u || k > (SIZE_MAX - 10u) / 7u || secret_len < 10u + 7u * k) return NULL;
    size_t off = 2u;
    BIGNUM *n = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *e = BN_bin2bn(secret + off, 8u, NULL); off += 8u;
    BIGNUM *d = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *p = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *q = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *dp = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *dq = BN_bin2bn(secret + off, k, NULL); off += k;
    BIGNUM *qi = BN_bin2bn(secret + off, k, NULL);
    RSA *rsa = NULL;
    EVP_PKEY *pkey = NULL;
    if (n == NULL || e == NULL || d == NULL || p == NULL ||
        q == NULL || dp == NULL || dq == NULL || qi == NULL) {
        goto done;
    }
    rsa = RSA_new_private_key(n, e, d, p, q, dp, dq, qi);
    if (rsa == NULL || RSA_check_key(rsa) != 1) goto done;
    pkey = EVP_PKEY_new();
    if (pkey == NULL || EVP_PKEY_assign_RSA(pkey, rsa) != 1) {
        EVP_PKEY_free(pkey);
        pkey = NULL;
        goto done;
    }
    rsa = NULL; /* owned by pkey */

done:
    RSA_free(rsa);
    BN_clear_free(qi);
    BN_clear_free(dq);
    BN_clear_free(dp);
    BN_clear_free(q);
    BN_clear_free(p);
    BN_clear_free(d);
    BN_free(e);
    BN_free(n);
    return pkey;
}

static EVP_PKEY *build_server_pkey(uint32_t key_kind, const uint8_t *secret, size_t secret_len) {
    if (secret == NULL) return NULL;
    switch (key_kind) {
        case KEY_KIND_ED25519:
            if (secret_len != 32u) return NULL;
            return EVP_PKEY_new_raw_private_key(EVP_PKEY_ED25519, NULL, secret, 32u);
        case KEY_KIND_P256:
            if (secret_len != 32u) return NULL;
            return build_ec_pkey(NID_X9_62_prime256v1, secret, 32u);
        case KEY_KIND_P384:
            if (secret_len != 48u) return NULL;
            return build_ec_pkey(NID_secp384r1, secret, 48u);
        case KEY_KIND_RSA:
            return build_rsa_pkey(secret, secret_len);
        default:
            return NULL;
    }
}

static X509 *parse_strict_x509(const uint8_t *der, size_t der_len) {
    if (der == NULL || der_len == 0u || der_len > (size_t)LONG_MAX) return NULL;
    if (!cert_has_strict_der_envelope(der, der_len)) return NULL;
    const unsigned char *p = der;
    X509 *cert = d2i_X509(NULL, &p, (long)der_len);
    if (cert == NULL || p != der + der_len) {
        X509_free(cert);
        return NULL;
    }
    return cert;
}

static void server_destroy(blood_tls_server *srv) {
    if (srv == NULL) return;
    if (srv->ssl_ctx != NULL) SSL_CTX_free(srv->ssl_ctx);
    for (size_t i = 0u; i < srv->id_count; i++) {
        srv_identity *id = &srv->ids[i];
        X509_free(id->leaf);
        for (size_t j = 0u; j < id->chain_count; j++) X509_free(id->chain[j]);
        free(id->chain);
        EVP_PKEY_free(id->pkey);
        for (size_t j = 0u; j < id->name_count; j++) {
            if (id->names[j].bytes != NULL) {
                OPENSSL_cleanse(id->names[j].bytes, id->names[j].len);
                free(id->names[j].bytes);
            }
        }
        free(id->names);
    }
    free(srv->ids);
    if (srv->alpn_wire != NULL) {
        OPENSSL_cleanse(srv->alpn_wire, srv->alpn_len);
        free(srv->alpn_wire);
    }
    OPENSSL_cleanse(srv, sizeof(*srv));
    free(srv);
}

static void server_release(blood_tls_server *srv) {
    if (srv == NULL) return;
    if (atomic_fetch_sub_explicit(&srv->refs, 1u, memory_order_acq_rel) == 1u) {
        server_destroy(srv);
    }
}

blood_tls_server *blood_tls_server_new(blood_tls_ctx *ctx,
                                       const uint8_t *alpn_wire, size_t alpn_len,
                                       const uint16_t *suite_codes, size_t suite_count,
                                       const uint16_t *group_codes, size_t group_count,
                                       uint64_t fallback_idx, uint32_t has_fallback,
                                       raw_error *err) {
    clear_err(err);
    if (ctx == NULL || ctx->alive == 0u) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return NULL;
    }
    char suites_str[128];
    uint16_t groups[3] = { 0x001du, 0x0017u, 0x0018u };
    size_t groups_len = 3u;
    if ((alpn_len > 0u && alpn_wire == NULL) ||
        has_fallback > 1u ||
        (has_fallback == 1u && fallback_idx > (uint64_t)SIZE_MAX) ||
        !format_ciphersuites(suite_codes, suite_count, suites_str, sizeof(suites_str))) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        return NULL;
    }
    if (group_count > 0u) {
        if (group_codes == NULL || group_count > 3u) {
            set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
            return NULL;
        }
        for (size_t i = 0u; i < group_count; i++) {
            if (map_group_id(group_codes[i]) == 0u) {
                set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
                return NULL;
            }
            for (size_t j = 0u; j < i; j++) {
                if (group_codes[j] == group_codes[i]) {
                    set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
                    return NULL;
                }
            }
            groups[i] = group_codes[i];
        }
        groups_len = group_count;
    }

    static const uint16_t SIGN_PREFS[6] = {
        SSL_SIGN_ECDSA_SECP256R1_SHA256,
        SSL_SIGN_ECDSA_SECP384R1_SHA384,
        SSL_SIGN_ED25519,
        SSL_SIGN_RSA_PSS_RSAE_SHA256,
        SSL_SIGN_RSA_PSS_RSAE_SHA384,
        SSL_SIGN_RSA_PSS_RSAE_SHA512,
    };

    ERR_clear_error();
    blood_tls_server *srv = calloc(1u, sizeof(*srv));
    if (srv == NULL) goto fail;
    atomic_init(&srv->refs, 1u);
    srv->has_fallback = (uint8_t)has_fallback;
    srv->fallback = (size_t)fallback_idx;

    if (alpn_len > 0u) {
        srv->alpn_wire = malloc(alpn_len);
        if (srv->alpn_wire == NULL) goto fail;
        memcpy(srv->alpn_wire, alpn_wire, alpn_len);
        srv->alpn_len = alpn_len;
    }

    srv->ssl_ctx = SSL_CTX_new(TLS_server_method());
    if (srv->ssl_ctx == NULL) goto fail;
    if (SSL_CTX_set_min_proto_version(srv->ssl_ctx, TLS1_3_VERSION) != 1 ||
        SSL_CTX_set_max_proto_version(srv->ssl_ctx, TLS1_3_VERSION) != 1 ||
        SSL_CTX_set_ciphersuites(srv->ssl_ctx, suites_str) != 1 ||
        SSL_CTX_set1_group_ids(srv->ssl_ctx, groups, groups_len) != 1 ||
        SSL_CTX_set_signing_algorithm_prefs(srv->ssl_ctx, SIGN_PREFS, 6u) != 1) {
        goto fail;
    }
    (void)SSL_CTX_set_session_cache_mode(srv->ssl_ctx, SSL_SESS_CACHE_OFF);
    (void)SSL_CTX_set_options(srv->ssl_ctx, SSL_OP_NO_TICKET | SSL_OP_CIPHER_SERVER_PREFERENCE);
    (void)SSL_CTX_set_num_tickets(srv->ssl_ctx, 0u);
    (void)SSL_CTX_clear_mode(srv->ssl_ctx, SSL_MODE_ENABLE_PARTIAL_WRITE);
    (void)SSL_CTX_set_tlsext_servername_callback(srv->ssl_ctx, srv_sni_cb);
    (void)SSL_CTX_set_tlsext_servername_arg(srv->ssl_ctx, srv);
    SSL_CTX_set_cert_cb(srv->ssl_ctx, srv_cert_cb, srv);
    if (alpn_len > 0u) {
        SSL_CTX_set_alpn_select_cb(srv->ssl_ctx, srv_alpn_cb, srv);
    }

    leave_ssl();
    return srv;

fail:
    set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
    server_destroy(srv);
    leave_ssl();
    return NULL;
}

int32_t blood_tls_server_add_identity(blood_tls_server *srv,
                                      uint32_t key_kind,
                                      const uint8_t *secret, size_t secret_len,
                                      const uint8_t *leaf_der, size_t leaf_len,
                                      uint64_t *out_idx, raw_error *err) {
    clear_err(err);
    if (srv == NULL || out_idx == NULL || secret == NULL || leaf_der == NULL) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_INVALID_ARG;
    }
    ERR_clear_error();
    X509 *leaf = parse_strict_x509(leaf_der, leaf_len);
    if (leaf == NULL) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        leave_ssl();
        return STATUS_ERR_TLS;
    }
    EVP_PKEY *pkey = build_server_pkey(key_kind, secret, secret_len);
    if (pkey == NULL || X509_check_private_key(leaf, pkey) != 1) {
        EVP_PKEY_free(pkey);
        X509_free(leaf);
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        leave_ssl();
        return STATUS_ERR_TLS;
    }
    if (srv->id_count == SIZE_MAX / sizeof(srv_identity)) {
        EVP_PKEY_free(pkey);
        X509_free(leaf);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        leave_ssl();
        return STATUS_ERR_NOMEM;
    }
    srv_identity *grown = realloc(srv->ids, (srv->id_count + 1u) * sizeof(srv_identity));
    if (grown == NULL) {
        EVP_PKEY_free(pkey);
        X509_free(leaf);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        leave_ssl();
        return STATUS_ERR_NOMEM;
    }
    srv->ids = grown;
    srv_identity *slot = &srv->ids[srv->id_count];
    memset(slot, 0, sizeof(*slot));
    slot->key_kind = key_kind;
    slot->leaf = leaf;
    slot->pkey = pkey;
    *out_idx = (uint64_t)srv->id_count;
    srv->id_count++;
    leave_ssl();
    return STATUS_OK;
}

int32_t blood_tls_server_add_chain_cert(blood_tls_server *srv, uint64_t id_idx,
                                        const uint8_t *der, size_t der_len,
                                        raw_error *err) {
    clear_err(err);
    if (srv == NULL || id_idx >= (uint64_t)srv->id_count || der == NULL) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_INVALID_ARG;
    }
    ERR_clear_error();
    X509 *cert = parse_strict_x509(der, der_len);
    if (cert == NULL) {
        set_cert_err(err, CERT_BAD_ENCODING, 0u);
        leave_ssl();
        return STATUS_ERR_TLS;
    }
    srv_identity *id = &srv->ids[(size_t)id_idx];
    if (id->chain_count == SIZE_MAX / sizeof(X509 *)) {
        X509_free(cert);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        leave_ssl();
        return STATUS_ERR_NOMEM;
    }
    X509 **grown = realloc(id->chain, (id->chain_count + 1u) * sizeof(X509 *));
    if (grown == NULL) {
        X509_free(cert);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        leave_ssl();
        return STATUS_ERR_NOMEM;
    }
    id->chain = grown;
    id->chain[id->chain_count++] = cert;
    leave_ssl();
    return STATUS_OK;
}

int32_t blood_tls_server_add_name(blood_tls_server *srv, uint64_t id_idx,
                                  const uint8_t *name, size_t name_len,
                                  raw_error *err) {
    clear_err(err);
    if (srv == NULL || id_idx >= (uint64_t)srv->id_count ||
        name == NULL || name_len == 0u || name_len > MAX_DNS_LEN) {
        set_proto_err(err, RULE_ILLEGAL_PARAMETER, PHASE_CLIENT_HELLO);
        return STATUS_ERR_INVALID_ARG;
    }
    uint8_t *copy = malloc(name_len);
    if (copy == NULL) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_NOMEM;
    }
    for (size_t i = 0u; i < name_len; i++) copy[i] = ascii_lower(name[i]);
    srv_identity *id = &srv->ids[(size_t)id_idx];
    if (id->name_count == SIZE_MAX / sizeof(srv_name)) {
        free(copy);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_NOMEM;
    }
    srv_name *grown = realloc(id->names, (id->name_count + 1u) * sizeof(srv_name));
    if (grown == NULL) {
        free(copy);
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return STATUS_ERR_NOMEM;
    }
    id->names = grown;
    id->names[id->name_count].bytes = copy;
    id->names[id->name_count].len = name_len;
    id->name_count++;
    return STATUS_OK;
}

blood_tls_conn *blood_tls_server_accept(blood_tls_server *srv, raw_error *err) {
    clear_err(err);
    if (srv == NULL || srv->ssl_ctx == NULL || srv->id_count == 0u) {
        set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
        return NULL;
    }
    ERR_clear_error();
    blood_tls_conn *c = calloc(1u, sizeof(*c));
    if (c == NULL) goto fail;
    (void)atomic_fetch_add_explicit(&srv->refs, 1u, memory_order_relaxed);
    c->server = srv;
    c->is_server = 1u;
    c->verify_err = X509_V_OK;
    c->hs_phase = PHASE_CLIENT_HELLO;
    c->state = STATE_INIT;

    c->ssl = SSL_new(srv->ssl_ctx);
    if (c->ssl == NULL || SSL_set_app_data(c->ssl, c) != 1) goto fail;
    SSL_set_info_callback(c->ssl, info_alert_cb);
    SSL_set_msg_callback(c->ssl, msg_record_cb);
    SSL_set_accept_state(c->ssl);

    BIO *rbio = BIO_new(BIO_s_mem());
    BIO *wbio = BIO_new(BIO_s_mem());
    if (rbio == NULL || wbio == NULL) {
        BIO_free(rbio);
        BIO_free(wbio);
        goto fail;
    }
    (void)BIO_set_mem_eof_return(rbio, -1);
    SSL_set_bio(c->ssl, rbio, wbio);
    c->rbio = rbio;
    c->wbio = wbio;

    leave_ssl();
    return c;

fail:
    set_proto_err(err, RULE_INTERNAL_ERROR, PHASE_CLIENT_HELLO);
    conn_destroy(c);
    leave_ssl();
    return NULL;
}

void blood_tls_server_free(blood_tls_server *srv) {
    if (srv == NULL) return;
    ERR_clear_error();
    server_release(srv);
    leave_ssl();
}
