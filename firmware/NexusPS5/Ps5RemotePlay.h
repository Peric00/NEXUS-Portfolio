#pragma once
#include <WiFi.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <mbedtls/aes.h>
#include <mbedtls/md.h>
#include <mbedtls/base64.h>
#include <mbedtls/platform_util.h>
#include "Ps5RemotePlayKeys.h"

// Control-only implementation of Playactor's PS5 session/codec/login protocol.
// No streaming sockets, wake packets or Govee calls are made here.
namespace NexusRemotePlay {
struct Credentials {
  uint8_t key[16];
  uint8_t registration[16];
  char registrationHex[33];
  char passcode[5];
};
struct Result { char id[37]; bool sent; uint32_t freeHeap; uint32_t minHeap; uint32_t stackHeadroom; };
static QueueHandle_t results = nullptr;
static TaskHandle_t worker = nullptr;
static char requestId[37];
static bool provisioned = false;
static bool busy = false;
static char serialBuffer[512];
static size_t serialLength = 0;
static bool serialOverflow = false;
static uint32_t lastCapability = 0;
static bool capabilitySent = false;

inline void wipe(void* value, size_t size) { mbedtls_platform_zeroize(value, size); }
inline int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
inline bool decodeHex(const char* text, uint8_t* bytes, size_t length) {
  if (!text || strlen(text) != length * 2) return false;
  for (size_t i = 0; i < length; i++) {
    int a = hexDigit(text[i * 2]), b = hexDigit(text[i * 2 + 1]);
    if (a < 0 || b < 0) return false;
    bytes[i] = uint8_t(a * 16 + b);
  }
  return true;
}
inline bool loadCredentials(Credentials& value) {
  Preferences store;
  if (!store.begin("nexus-rp", true)) return false;
  bool ok = store.getBytesLength("paired") == sizeof(value) &&
    store.getBytes("paired", &value, sizeof(value)) == sizeof(value);
  store.end();
  return ok;
}

struct Crypto {
  uint8_t seed[16], nonce[16];
  uint64_t tx = 0, rx = 0;
  ~Crypto() { wipe(seed, sizeof(seed)); wipe(nonce, sizeof(nonce)); }
  void initialize(const uint8_t* key, const uint8_t* server) {
    size_t a = (server[0] >> 3) * 0x70;
    size_t b = (server[7] >> 3) * 0x70;
    for (size_t i = 0; i < 16; i++) {
      nonce[i] = uint8_t(server[i] - 0x2d - i) ^ AUTH_NONCE_KEYS[a + i];
      seed[i] = uint8_t(key[i] + 0x18 + i) ^ server[i] ^ AUTH_SEED_KEYS[b + i];
    }
  }
  bool crypt(uint8_t* data, size_t size, bool encrypt) {
    // This public protocol HMAC constant is not an account/console credential.
    // hmacKey supplied by the private header
    uint8_t input[24], digest[32], iv[16];
    memcpy(input, nonce, 16);
    uint64_t counter = encrypt ? tx++ : rx++;
    for (int i = 0; i < 8; i++) input[23 - i] = uint8_t(counter >> (i * 8));
    int code = mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), hmacKey, 16, input, 24, digest);
    memcpy(iv, digest, 16);
    mbedtls_aes_context aes;
    mbedtls_aes_init(&aes);
    size_t offset = 0;
    if (!code) code = mbedtls_aes_setkey_enc(&aes, seed, 128);
    if (!code) code = mbedtls_aes_crypt_cfb128(&aes, encrypt ? MBEDTLS_AES_ENCRYPT : MBEDTLS_AES_DECRYPT, size, &offset, iv, data, data);
    mbedtls_aes_free(&aes);
    wipe(input, sizeof(input)); wipe(digest, sizeof(digest)); wipe(iv, sizeof(iv));
    return code == 0;
  }
};

// All waits run on a separate short-lived task, never in the WebSocket loop.
inline bool readExact(WiFiClient& client, uint8_t* out, size_t size, uint32_t deadline) {
  size_t used = 0;
  while (used < size && int32_t(deadline - millis()) > 0) {
    int count = client.available();
    if (count > 0) {
      int got = client.read(out + used, min(size - used, size_t(count)));
      if (got <= 0) return false;
      used += got;
    } else if (!client.connected()) return false;
    else vTaskDelay(pdMS_TO_TICKS(5));
  }
  return used == size;
}
inline bool writeAll(WiFiClient& client, const uint8_t* data, size_t size) {
  return client.write(data, size) == size;
}
inline bool readHeaders(WiFiClient& client, char* buffer, size_t capacity) {
  size_t used = 0;
  uint32_t deadline = millis() + 5000;
  while (used + 1 < capacity) {
    if (!readExact(client, reinterpret_cast<uint8_t*>(buffer + used), 1, deadline)) return false;
    buffer[++used] = 0;
    if (used >= 4 && !memcmp(buffer + used - 4, "\r\n\r\n", 4))
      return !strncmp(buffer, "HTTP/1.1 200 ", 13);
  }
  return false;
}
inline const char* header(char* buffer, const char* name) {
  char* line = strstr(buffer, "\r\n");
  while (line && line[2]) {
    line += 2;
    if (!strncasecmp(line, name, strlen(name)) && line[strlen(name)] == ':') {
      char* value = line + strlen(name) + 1;
      while (*value == ' ') value++;
      char* end = strstr(value, "\r\n");
      if (!end) return nullptr;
      *end = 0;
      return value;
    }
    line = strstr(line, "\r\n");
  }
  return nullptr;
}
inline bool encryptedHeader(Crypto& crypto, const uint8_t* value, size_t size, char* out, size_t capacity) {
  uint8_t bytes[64];
  if (size > sizeof(bytes)) return false;
  memcpy(bytes, value, size);
  size_t encoded = 0;
  bool ok = crypto.crypt(bytes, size, true) &&
    mbedtls_base64_encode(reinterpret_cast<uint8_t*>(out), capacity - 1, &encoded, bytes, size) == 0;
  if (ok) out[encoded] = 0;
  wipe(bytes, sizeof(bytes));
  return ok;
}
inline bool sendFrame(WiFiClient& socket, Crypto& crypto, uint16_t type, const char* payload = nullptr) {
  uint8_t frame[16] = {};
  size_t size = payload ? strlen(payload) : 0;
  if (size > 8) return false;
  frame[3] = size; frame[4] = type >> 8; frame[5] = type & 255;
  if (size) {
    memcpy(frame + 8, payload, size);
    if (!crypto.crypt(frame + 8, size, true)) return false;
  }
  bool ok = writeAll(socket, frame, 8 + size);
  wipe(frame, sizeof(frame));
  return ok;
}
inline bool standby(Credentials& creds) {
  WiFiClient client;
  client.setTimeout(5000);
  if (!client.connect(IPAddress(192,168,68,106), 9295, 3000)) return false;
  char request[1024], response[2048];
  snprintf(request, sizeof(request), "GET /sie/ps5/rp/sess/init HTTP/1.1\r\nHost: example.invalid:9295\r\nUser-Agent: remoteplay Windows\r\nContent-Length: 0\r\nRP-Version: 1.0\r\nRP-RegistKey: %s\r\nConnection: close\r\n\r\n", creds.registrationHex);
  bool ok = writeAll(client, reinterpret_cast<uint8_t*>(request), strlen(request)) && readHeaders(client, response, sizeof(response));
  wipe(request, sizeof(request));
  if (!ok) return false;
  const char* encodedNonce = header(response, "rp-nonce");
  uint8_t nonce[16]; size_t decoded = 0;
  if (!encodedNonce || mbedtls_base64_decode(nonce, sizeof(nonce), &decoded, reinterpret_cast<const uint8_t*>(encodedNonce), strlen(encodedNonce)) || decoded != 16) return false;
  Crypto crypto; crypto.initialize(creds.key, nonce);
  wipe(nonce, sizeof(nonce)); wipe(response, sizeof(response));
  client.stop();
  if (!client.connect(IPAddress(192,168,68,106), 9295, 3000)) return false;
  char auth[64], did[64], os[64], bitrate[64], streaming[64];
  uint8_t device[32] = {0,0x18,0,0,0,7,0,0x40,0,0x80};
  uint8_t zeros[4] = {}, streamType[4] = {1,0,0,0};
  ok = encryptedHeader(crypto, creds.registration, 16, auth, sizeof(auth)) &&
    encryptedHeader(crypto, device, 32, did, sizeof(did)) &&
    encryptedHeader(crypto, reinterpret_cast<const uint8_t*>("Win10.0.0"), 9, os, sizeof(os)) &&
    encryptedHeader(crypto, zeros, 4, bitrate, sizeof(bitrate)) &&
    encryptedHeader(crypto, streamType, 4, streaming, sizeof(streaming));
  if (!ok) return false;
  snprintf(request, sizeof(request), "GET /sie/ps5/rp/sess/ctrl HTTP/1.1\r\nHost: example.invalid:9295\r\nUser-Agent: remoteplay Windows\r\nContent-Length: 0\r\nRP-Auth: %s\r\nRP-Version: 1.0\r\nRP-Did: %s\r\nRP-ControllerType: 3\r\nRP-ClientType: 11\r\nRP-OSType: %s\r\nRP-ConPath: 1\r\nRP-StartBitrate: %s\r\nRP-StreamingType: %s\r\nConnection: keep-alive\r\n\r\n", auth, did, os, bitrate, streaming);
  ok = writeAll(client, reinterpret_cast<uint8_t*>(request), strlen(request)) && readHeaders(client, response, sizeof(response));
  wipe(request, sizeof(request));
  if (!ok) return false;
  const char* serverType = header(response, "rp-server-type");
  uint8_t typeBytes[64]; decoded = 0;
  if (!serverType || mbedtls_base64_decode(typeBytes, sizeof(typeBytes), &decoded, reinterpret_cast<const uint8_t*>(serverType), strlen(serverType)) || !decoded || !crypto.crypt(typeBytes, decoded, false)) return false;
  wipe(typeBytes, sizeof(typeBytes)); wipe(response, sizeof(response));
  if (!sendFrame(client, crypto, 0x05)) return false;
  uint32_t deadline = millis() + 10000;
  bool passcodeSent = false;
  for (int frames = 0; frames < 32 && int32_t(deadline - millis()) > 0; frames++) {
    uint8_t frame[1032];
    if (!readExact(client, frame, 8, deadline)) return false;
    uint32_t length = (uint32_t(frame[0]) << 24) | (uint32_t(frame[1]) << 16) | (uint32_t(frame[2]) << 8) | frame[3];
    uint16_t type = (uint16_t(frame[4]) << 8) | frame[5];
    if (length > 1024 || !readExact(client, frame + 8, length, deadline)) return false;
    if (length && !crypto.crypt(frame + 8, length, false)) return false;
    if (type == 0xfe) { if (!sendFrame(client, crypto, 0x1fe)) return false; }
    else if (type == 4) {
      if (passcodeSent || strlen(creds.passcode) != 4) return false;
      passcodeSent = true;
      if (!sendFrame(client, crypto, 0x8004, creds.passcode)) return false;
    } else if (type == 5) {
      if (!length || frame[8] != 0) return false;
      // Socket transmission is not physical confirmation; discovery verifies REST.
      if (!sendFrame(client, crypto, 0x50)) return false;
      // Playactor keeps the control socket open until the server closes it.
      // Bound that wait here; discovery, not socket closure, confirms Rest Mode.
      uint32_t closeDeadline = millis() + 5000;
      while (client.connected() && int32_t(closeDeadline - millis()) > 0) {
        uint8_t discard[64];
        if (client.available()) client.read(discard, sizeof(discard));
        vTaskDelay(pdMS_TO_TICKS(10));
      }
      return true;
    }
  }
  return false;
}

inline void task(void*) {
  Result result = {}; memcpy(result.id, requestId, sizeof(result.id));
  Credentials creds = {};
  result.sent = loadCredentials(creds) && standby(creds);
  wipe(&creds, sizeof(creds));
  result.freeHeap = ESP.getFreeHeap(); result.minHeap = ESP.getMinFreeHeap();
  result.stackHeadroom = uxTaskGetStackHighWaterMark(nullptr);
  xQueueSend(results, &result, 0);
  vTaskDelete(nullptr);
}
inline bool beginRequest(const char* id) {
  if (!provisioned || busy || strlen(id) != 36 || ESP.getFreeHeap() < 60000 ||
      ESP.getMaxAllocHeap() < 16000) return false;
  if (!results) results = xQueueCreate(1, sizeof(Result));
  if (!results) return false;
  memcpy(requestId, id, 37);
  busy = true;
  if (xTaskCreate(task, "ps5-rest", 12288, nullptr, 1, &worker) != pdPASS) {
    busy = false; return false;
  }
  return true;
}
inline void initialize() {
  Credentials creds = {}; provisioned = loadCredentials(creds); wipe(&creds, sizeof(creds));
}
// Explicit local USB provisioning only. No network provisioning or credential echo.
inline void pollProvisioning() {
  for (int count = 0; count < 64 && Serial.available(); count++) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (serialLength + 1 < sizeof(serialBuffer) && !serialOverflow) serialBuffer[serialLength++] = c;
      else serialOverflow = true;
      continue;
    }
    serialBuffer[serialLength] = 0;
    if (!serialOverflow && !busy && serialLength) {
      JsonDocument json;
      if (!deserializeJson(json, serialBuffer) && json["action"] == "NEXUS_PAIR_RP" &&
          json["hostId"] == "B41F4D94E4B5") {
        Credentials creds = {};
        const char* registration = json["registration"] | "";
        const char* key = json["key"] | "";
        const char* passcode = json["passcode"] | "";
        size_t size = strlen(registration);
        bool ok = size > 0 && size <= 32 && size % 2 == 0 && decodeHex(registration, creds.registration, size / 2) && decodeHex(key, creds.key, 16);
        if (*passcode) {
          ok = ok && strlen(passcode) == 4;
          for (size_t i = 0; i < strlen(passcode); i++) if (passcode[i] < '0' || passcode[i] > '9') ok = false;
        }
        if (ok) {
          strlcpy(creds.registrationHex, registration, sizeof(creds.registrationHex));
          strlcpy(creds.passcode, passcode, sizeof(creds.passcode));
          Preferences store;
          ok = store.begin("nexus-rp", false);
          if (ok) { ok = store.putBytes("paired", &creds, sizeof(creds)) == sizeof(creds); store.end(); }
          if (ok) { provisioned = true; capabilitySent = false; }
        }
        wipe(&creds, sizeof(creds));
        Serial.println(ok ? "NEXUS_RP_PAIR_OK" : "NEXUS_RP_PAIR_FAILED");
      }
    }
    wipe(serialBuffer, sizeof(serialBuffer)); serialLength = 0; serialOverflow = false;
  }
}
} // namespace NexusRemotePlay
