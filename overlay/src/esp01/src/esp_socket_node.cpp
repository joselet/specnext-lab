// specnext-lab: the esp_socket_platform.h primitives for JNext's NODE build
// (Emscripten, -sENVIRONMENT=node).
//
// Third twin next to esp_socket_posix.cpp / esp_socket_win.cpp, compiled with
// content only under __EMSCRIPTEN__. Every primitive is one synchronous call
// into globalThis.JNextNet (esp_socket_node.js, linked with --pre-js), whose
// worker thread owns the real Node sockets. The browser build (jnext_web) links
// the same library but never turns the ESP on, so these are never called there.
#ifdef __EMSCRIPTEN__

#include "esp01/esp_socket_platform.h"

#include <emscripten.h>

#include <arpa/inet.h>
#include <netinet/in.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

// req: UTF-8 JSON request. in: optional payload. out: reply bytes (up to out_cap).
// res[0] = result, res[1] = extra, res[2] = bytes written to out.
EM_JS(void, jn_call, (const char* req, int req_len, const unsigned char* inp, int in_len,
                      unsigned char* out, int out_cap, int* res, int timeout_ms), {
    var text = new TextDecoder().decode(HEAPU8.slice(req, req + req_len));
    var payload = in_len > 0 ? HEAPU8.slice(inp, inp + in_len) : null;
    var r;
    if (typeof globalThis.JNextNet === 'undefined') {
        r = { result: -9999, extra: 0, bytes: new TextEncoder().encode('JNextNet missing (not the node build?)') };
    } else {
        r = globalThis.JNextNet.call(JSON.parse(text), payload, timeout_ms);
    }
    var n = Math.min(r.bytes ? r.bytes.length : 0, out_cap);
    if (n > 0) HEAPU8.set(r.bytes.subarray(0, n), out);
    HEAP32[res >> 2] = r.result;
    HEAP32[(res >> 2) + 1] = r.extra;
    HEAP32[(res >> 2) + 2] = n;
});

namespace esp {
namespace net {
namespace {

struct Reply {
    int         result = 0;
    int         extra  = 0;
    std::string text;   // reply bytes as text (error messages, addresses)
};

std::string json_escape(const std::string& s) {
    std::string o;
    for (char c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if (static_cast<unsigned char>(c) < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
        else o += c;
    }
    return o;
}

// Call returning its reply bytes into a caller buffer (recv).
void call_into(const std::string& req, const std::uint8_t* in, std::size_t in_len,
               std::uint8_t* out, std::size_t out_cap, int res[3], int timeout_ms = 5000) {
    jn_call(req.c_str(), static_cast<int>(req.size()), in, static_cast<int>(in_len),
            out, static_cast<int>(out_cap), res, timeout_ms);
}

// Call whose reply bytes are text.
Reply call(const std::string& req, const std::uint8_t* in = nullptr, std::size_t in_len = 0,
           int timeout_ms = 5000) {
    std::vector<std::uint8_t> buf(4096);
    int res[3] = {0, 0, 0};
    call_into(req, in, in_len, buf.data(), buf.size(), res, timeout_ms);
    Reply r;
    r.result = res[0];
    r.extra  = res[1];
    r.text.assign(reinterpret_cast<const char*>(buf.data()), static_cast<std::size_t>(res[2]));
    return r;
}

std::string ip_text(const IpAddress& ip) {
    char b[INET6_ADDRSTRLEN] = {};
    if (ip.family == IpFamily::V4) inet_ntop(AF_INET, ip.bytes.data(), b, sizeof b);
    else inet_ntop(AF_INET6, ip.bytes.data(), b, sizeof b);
    return b;
}

bool parse_numeric(const std::string& text, IpAddress& out) {
    IpAddress ip;
    unsigned char b[16] = {};
    if (inet_pton(AF_INET, text.c_str(), b) == 1) {
        ip.family = IpFamily::V4;
        std::memcpy(ip.bytes.data(), b, 4);
        out = ip;
        return true;
    }
    if (inet_pton(AF_INET6, text.c_str(), b) == 1) {
        ip.family = IpFamily::V6;
        std::memcpy(ip.bytes.data(), b, 16);
        out = ip;
        return true;
    }
    return false;
}

}  // namespace

bool init(std::string& err) {
    Reply r = call("{\"op\":\"init\"}");
    if (r.result != 0) { err = r.text; return false; }
    return true;
}

bool resolve(const std::string& host, bool numeric_only,
             std::vector<IpAddress>& out, std::string& err) {
    out.clear();
    IpAddress ip;
    if (parse_numeric(host, ip)) { out.push_back(ip); return true; }
    if (numeric_only) { err = "'" + host + "' is not a numeric address"; return false; }
    Reply r = call("{\"op\":\"resolve\",\"host\":\"" + json_escape(host) + "\"}", nullptr, 0, 15000);
    if (r.result <= 0) { err = r.text.empty() ? "cannot resolve '" + host + "'" : r.text; return false; }
    std::size_t pos = 0;
    while (pos <= r.text.size()) {
        std::size_t nl = r.text.find('\n', pos);
        std::string one = r.text.substr(pos, nl == std::string::npos ? std::string::npos : nl - pos);
        if (parse_numeric(one, ip)) out.push_back(ip);
        if (nl == std::string::npos) break;
        pos = nl + 1;
    }
    if (out.empty()) { err = "no usable address for '" + host + "'"; return false; }
    return true;
}

NativeSocket open_nonblocking(IpFamily family, Protocol proto,
                              std::uint16_t local_port, std::string& err) {
    Reply r = call(std::string("{\"op\":\"open\",\"proto\":\"") + (proto == Protocol::Tcp ? "tcp" : "udp") +
                   "\",\"family\":" + (family == IpFamily::V6 ? "6" : "4") +
                   ",\"localPort\":" + std::to_string(local_port) + "}");
    if (r.result <= 0) { err = r.text; return kInvalidSocket; }
    return r.result;
}

ConnectProgress begin_connect(NativeSocket s, const IpAddress& ip,
                              std::uint16_t port, std::string& err) {
    Reply r = call("{\"op\":\"connect\",\"h\":" + std::to_string(s) + ",\"ip\":\"" + ip_text(ip) +
                   "\",\"port\":" + std::to_string(port) + "}");
    if (r.result == 2 || r.result < 0) { err = r.text; return ConnectProgress::Failed; }
    return ConnectProgress::Pending;
}

ConnectProgress poll_connect(NativeSocket s, std::string& err) {
    Reply r = call("{\"op\":\"pollConnect\",\"h\":" + std::to_string(s) + "}");
    if (r.result == 1) return ConnectProgress::Connected;
    if (r.result == 0) return ConnectProgress::Pending;
    err = r.text;
    return ConnectProgress::Failed;
}

std::size_t send(NativeSocket s, const std::uint8_t* data, std::size_t len,
                 bool& failed, std::string& err) {
    failed = false;
    if (len == 0) return 0;
    Reply r = call("{\"op\":\"send\",\"h\":" + std::to_string(s) + "}", data, len);
    if (r.result < 0) { failed = true; err = r.text; return 0; }
    return static_cast<std::size_t>(r.result);
}

std::size_t recv(NativeSocket s, std::uint8_t* buf, std::size_t cap, bool /*stream*/,
                 bool& eof, bool& failed, bool& reset, std::string& err) {
    eof = failed = reset = false;
    if (cap == 0) return 0;
    int res[3] = {0, 0, 0};
    call_into("{\"op\":\"recv\",\"h\":" + std::to_string(s) + ",\"cap\":" + std::to_string(cap) + "}",
              nullptr, 0, buf, cap, res);
    if (res[0] >= 0) return static_cast<std::size_t>(res[2]);
    if (res[0] == -1) { eof = true; return 0; }
    failed = true;
    reset  = res[1] == 1;
    err.assign(reinterpret_cast<const char*>(buf), static_cast<std::size_t>(res[2]));
    if (err.empty()) err = "socket error";
    return 0;
}

bool tcp_ack_after_recv(NativeSocket) { return false; }
bool tcp_ack_frequency(NativeSocket, std::string&) { return false; }
unsigned tcp_ack_applied() { return 0; }

NativeSocket open_listener(const IpAddress& ip, std::uint16_t port,
                           std::uint16_t& bound_port, std::string& hardening_warning,
                           std::string& err) {
    hardening_warning.clear();
    Reply r = call("{\"op\":\"listen\",\"ip\":\"" + ip_text(ip) + "\",\"port\":" + std::to_string(port) + "}");
    if (r.result <= 0) { err = r.text; return kInvalidSocket; }
    bound_port = static_cast<std::uint16_t>(r.extra);
    return r.result;
}

NativeSocket accept_nonblocking(NativeSocket listener, IpAddress& peer,
                                std::uint16_t& peer_port, bool& failed,
                                std::string& err) {
    failed = false;
    Reply r = call("{\"op\":\"accept\",\"h\":" + std::to_string(listener) + "}");
    if (r.result == -1) return kInvalidSocket;
    if (r.result <= 0) { failed = true; err = r.text; return kInvalidSocket; }
    if (!parse_numeric(r.text, peer)) peer = IpAddress{};
    peer_port = static_cast<std::uint16_t>(r.extra);
    return r.result;
}

void close(NativeSocket s) {
    if (s == kInvalidSocket) return;
    call("{\"op\":\"close\",\"h\":" + std::to_string(s) + "}");
}

// No threads in this build: run the body now. Its callers (hostname DNS for
// AT+CIPSTART, ping, SNTP) publish their result through an atomic flag the
// engine polls, so finishing before start_detached returns is just "fast".
void start_detached(std::function<void()> body) { body(); }

bool udp_exchange(const IpAddress& ip, std::uint16_t port, const std::uint8_t* req, std::size_t req_len,
                  std::uint8_t* resp, std::size_t cap, std::size_t& got, unsigned timeout_ms,
                  std::string& err) {
    got = 0;
    int res[3] = {0, 0, 0};
    call_into("{\"op\":\"udpExchange\",\"ip\":\"" + ip_text(ip) + "\",\"port\":" + std::to_string(port) +
                  ",\"family\":" + (ip.family == IpFamily::V6 ? "6" : "4") +
                  ",\"timeoutMs\":" + std::to_string(timeout_ms) + "}",
              req, req_len, resp, cap, res, static_cast<int>(timeout_ms) + 2000);
    if (res[0] < 0) {
        err.assign(reinterpret_cast<const char*>(resp), static_cast<std::size_t>(res[2]));
        if (err.empty()) err = "no reply";
        return false;
    }
    got = static_cast<std::size_t>(res[2]);
    return true;
}

}  // namespace net
}  // namespace esp

#endif  // __EMSCRIPTEN__
