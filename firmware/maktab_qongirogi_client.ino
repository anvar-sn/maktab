/*
  Maktab Qo'ng'irog'i — ESP32 Mijoz Dasturi v2.0 (Real-Time WebSocket + Offline RTC Resilient)
  ==========================================================================================
  Imkoniyatlari:
    1. WebSocket orqali Real-Time 0-kechikish (Instant Trevoga & Sinov)
    2. DS1302 RTC va Flash orqali internet uzilsa ham mustaqil ishlash
    3. NTP orqali DS1302 vaqtini har 12 soatda avtomatik to'g'rilash (UTC+5)
    4. HTTP zaxira sinxronizatsiyasi + command_id duplikat himoyasi
    5. 49 kunlik millis() overflow himoyasi va jim rejimda ham favqulodda trevoga ishlashi

  Pinlar ulanishi:
    DS1302 CLK -> GPIO18, DAT (I/O) -> GPIO19, RST (CE) -> GPIO23, VCC -> 3.3V/5V, GND -> GND
    RELE   IN  -> GPIO26, VCC -> 5V, GND -> GND
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebSocketsClient.h>
#include <ThreeWire.h>
#include <RtcDS1302.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <time.h>
#include <vector>

// ==================== SOZLAMALAR ====================
const char* WIFI_SSID     = "MAKTAB_WIFI_NOMI";
const char* WIFI_PASSWORD = "MAKTAB_WIFI_PAROLI";

const char* SERVER_HOST   = "YOUR_SERVER_HOST"; // http:// yoki https:// YOZMANG!
const int   SERVER_PORT   = 3000;               // Port (masalan 3000 yoki HTTPS uchun 443)
const bool  USE_HTTPS     = false;              // HTTPS bo'lsa true

const char* DEVICE_API_KEY = "DEVICE_API_KEY_HERE";
// ====================================================

const char* NTP_SERVER_1     = "pool.ntp.org";
const char* NTP_SERVER_2     = "time.google.com";
const long  GMT_OFFSET_SEC   = 5 * 3600;
const int   DAYLIGHT_OFFSET_SEC = 0;
const unsigned long NTP_SYNC_INTERVAL_MS = 12UL * 60UL * 60UL * 1000UL;
const unsigned long WS_PING_INTERVAL_MS  = 45UL * 1000UL;
const unsigned long SCHEDULE_FETCH_INTERVAL_MS = 2UL * 60UL * 1000UL;

#define RELAY_PIN 26
#define RELAY_ACTIVE_HIGH true

#define DS1302_CLK_PIN 18
#define DS1302_DAT_PIN 19
#define DS1302_RST_PIN 23

ThreeWire myWire(DS1302_DAT_PIN, DS1302_CLK_PIN, DS1302_RST_PIN);
RtcDS1302<ThreeWire> rtc(myWire);
Preferences prefs;
WebSocketsClient webSocket;

struct BellTime {
  uint8_t hour; uint8_t minute; uint16_t durationSec;
  bool pulsed;
  uint8_t pulseCount;
  uint16_t pulseGapSec;
};

std::vector<BellTime> daySchedule[7];
std::vector<String> holidayDates;

bool bellMuted = false;
int lastTriggeredMinute = -1;
unsigned long relayPhaseStartMs = 0;
unsigned long relayPhaseDurationMs = 0;
bool relayIsOn = false;
bool isManualRing = false;
unsigned long lastFetchAt = 0;
unsigned long lastNtpSyncAt = 0;
unsigned long lastWsPingAt = 0;
String lastProcessedCommandId = "";

uint8_t pulsesLeft = 0;
uint16_t currentPulseOnSec = 0;
uint16_t currentPulseGapSec = 1;
bool inGap = false;

void relayPinOn()  { digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? HIGH : LOW); }
void relayPinOff() { digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? LOW  : HIGH); }

void stopBellImmediate() {
  relayPinOff();
  relayIsOn = false;
  isManualRing = false;
  pulsesLeft = 0;
  inGap = false;
}

void ringBellDirect(uint16_t durationSec, const char* pattern, uint8_t pulseCount, uint16_t pulseGapSec, bool manual = true) {
  isManualRing = manual;
  if (strcmp(pattern, "pulsed") == 0 && pulseCount > 1) {
    pulsesLeft = pulseCount;
    currentPulseOnSec = durationSec;
    currentPulseGapSec = pulseGapSec;
    inGap = false;
    relayPinOn();
    relayIsOn = true;
    relayPhaseStartMs = millis();
    relayPhaseDurationMs = (unsigned long)durationSec * 1000UL;
  } else {
    pulsesLeft = 0;
    inGap = false;
    relayPinOn();
    relayIsOn = true;
    relayPhaseStartMs = millis();
    relayPhaseDurationMs = (unsigned long)durationSec * 1000UL;
  }
}

void ringBell(const BellTime &t) {
  ringBellDirect(t.durationSec, t.pulsed ? "pulsed" : "continuous", t.pulseCount, t.pulseGapSec, false);
}

void handleRelayTimer() {
  if (!relayIsOn) return;
  if (millis() - relayPhaseStartMs < relayPhaseDurationMs) return;

  if (pulsesLeft > 1 && !inGap) {
    relayPinOff();
    inGap = true;
    relayPhaseStartMs = millis();
    relayPhaseDurationMs = (unsigned long)currentPulseGapSec * 1000UL;
    return;
  }
  if (pulsesLeft > 1 && inGap) {
    pulsesLeft--;
    inGap = false;
    relayPinOn();
    relayPhaseStartMs = millis();
    relayPhaseDurationMs = (unsigned long)currentPulseOnSec * 1000UL;
    return;
  }
  stopBellImmediate();
}

String scheduleToJson(std::vector<BellTime>& sch) {
  DynamicJsonDocument doc(2048);
  JsonArray arr = doc.to<JsonArray>();
  for (auto &t : sch) {
    JsonObject obj = arr.createNestedObject();
    obj["h"] = t.hour; obj["m"] = t.minute; obj["d"] = t.durationSec;
    obj["p"] = t.pulsed ? 1 : 0; obj["pc"] = t.pulseCount; obj["pg"] = t.pulseGapSec;
  }
  String out;
  serializeJson(doc, out);
  return out;
}

void jsonToSchedule(const String &jsonStr, std::vector<BellTime>& sch) {
  sch.clear();
  if (jsonStr.length() == 0) return;
  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, jsonStr)) return;
  for (JsonObject obj : doc.as<JsonArray>()) {
    BellTime t;
    t.hour = obj["h"] | 8; t.minute = obj["m"] | 0; t.durationSec = obj["d"] | 5;
    t.pulsed = (obj["p"] | 0) == 1; t.pulseCount = obj["pc"] | 3; t.pulseGapSec = obj["pg"] | 1;
    sch.push_back(t);
  }
}

String holidaysToJson() {
  DynamicJsonDocument doc(2048);
  JsonArray arr = doc.to<JsonArray>();
  for (const auto &h : holidayDates) arr.add(h);
  String out;
  serializeJson(doc, out);
  return out;
}

void jsonToHolidays(const String &jsonStr) {
  holidayDates.clear();
  if (jsonStr.length() == 0) return;
  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, jsonStr)) return;
  for (const char* h : doc.as<JsonArray>()) {
    if (h) holidayDates.push_back(String(h));
  }
}

void saveToFlash() {
  prefs.begin("bellsched", false);
  for (int d = 0; d <= 6; d++) {
    prefs.putString(("d" + String(d)).c_str(), scheduleToJson(daySchedule[d]));
  }
  prefs.putString("holidays", holidaysToJson());
  prefs.putBool("muted", bellMuted);
  prefs.end();
}

void loadFromFlash() {
  prefs.begin("bellsched", true);
  for (int d = 0; d <= 6; d++) {
    jsonToSchedule(prefs.getString(("d" + String(d)).c_str(), ""), daySchedule[d]);
  }
  jsonToHolidays(prefs.getString("holidays", ""));
  bellMuted = prefs.getBool("muted", false);
  prefs.end();
}

void parseAndSaveSchedule(JsonObject root) {
  for (int d = 0; d <= 6; d++) daySchedule[d].clear();
  if (root.containsKey("days")) {
    for (JsonPair p : root["days"].as<JsonObject>()) {
      int d = atoi(p.key().c_str());
      if (d < 0 || d > 6) continue;
      JsonObject dInfo = p.value().as<JsonObject>();
      if (dInfo.containsKey("items")) {
        for (JsonObject it : dInfo["items"].as<JsonArray>()) {
          BellTime t;
          t.hour = it["hour"] | 8; t.minute = it["minute"] | 0; t.durationSec = it["duration_sec"] | 5;
          t.pulsed = (strcmp(it["ring_pattern"] | "continuous", "pulsed") == 0);
          t.pulseCount = it["pulse_count"] | 3; t.pulseGapSec = it["pulse_gap_sec"] | 1;
          daySchedule[d].push_back(t);
        }
      }
    }
  }
  holidayDates.clear();
  if (root.containsKey("holidays")) {
    for (const char* h : root["holidays"].as<JsonArray>()) {
      if (h) holidayDates.push_back(String(h));
    }
  }
  if (root.containsKey("muted")) bellMuted = root["muted"].as<bool>();
  saveToFlash();
}

void executeRemoteCommand(JsonObject cmd) {
  const char* cmdId = cmd["command_id"] | "";
  if (strlen(cmdId) > 0 && lastProcessedCommandId == String(cmdId)) return;
  if (strlen(cmdId) > 0) lastProcessedCommandId = String(cmdId);

  const char* action = cmd["action"] | "";
  if (strcmp(action, "stop") == 0) {
    stopBellImmediate();
  } else if (strcmp(action, "ring") == 0) {
    ringBellDirect(cmd["duration_sec"] | 5, cmd["ring_pattern"] | "continuous", cmd["pulse_count"] | 3, cmd["pulse_gap_sec"] | 1, true);
  }
}

void webSocketEvent(WStype_t type, uint8_t * payload, size_t length) {
  if (type == WStype_CONNECTED) {
    lastWsPingAt = millis();
  } else if (type == WStype_TEXT) {
    DynamicJsonDocument doc(8192);
    if (deserializeJson(doc, payload)) return;
    const char* msgType = doc["type"] | "";
    if (strcmp(msgType, "command") == 0) {
      executeRemoteCommand(doc.as<JsonObject>());
    } else if ((strcmp(msgType, "schedule_updated") == 0 || strcmp(msgType, "init") == 0) && doc.containsKey("schedule")) {
      parseAndSaveSchedule(doc["schedule"].as<JsonObject>());
    }
  }
}

void setupWebSocket() {
  String path = "/ws/device?key=" + String(DEVICE_API_KEY);
  if (USE_HTTPS) webSocket.beginSSL(SERVER_HOST, SERVER_PORT, path.c_str());
  else webSocket.begin(SERVER_HOST, SERVER_PORT, path.c_str());
  webSocket.onEvent(webSocketEvent);
  webSocket.setReconnectInterval(5000);
  webSocket.enableHeartbeat(15000, 3000, 2);
}

void fetchScheduleFromServer() {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClient client;
  WiFiClientSecure secureClient;
  if (USE_HTTPS) secureClient.setInsecure();

  HTTPClient http;
  String url = String(USE_HTTPS ? "https://" : "http://") + SERVER_HOST + ":" + String(SERVER_PORT) + "/api/device/schedule";
  if (!(USE_HTTPS ? http.begin(secureClient, url) : http.begin(client, url))) return;

  http.addHeader("X-API-KEY", DEVICE_API_KEY);
  if (http.GET() == 200) {
    DynamicJsonDocument doc(8192);
    if (!deserializeJson(doc, http.getString())) {
      JsonObject root = doc.as<JsonObject>();
      parseAndSaveSchedule(root);
      if (root.containsKey("command")) executeRemoteCommand(root["command"].as<JsonObject>());
    }
  }
  http.end();
}

bool isTodayHoliday(const RtcDateTime &now) {
  char buf[16];
  snprintf(buf, sizeof(buf), "%04d-%02d-%02d", now.Year(), now.Month(), now.Day());
  String todayStr = String(buf);
  for (const auto &h : holidayDates) if (h == todayStr) return true;
  return false;
}

void checkSchedule() {
  RtcDateTime now = rtc.GetDateTime();
  if (now.Minute() == lastTriggeredMinute) return;
  if (isTodayHoliday(now)) { lastTriggeredMinute = now.Minute(); return; }
  for (auto &t : daySchedule[now.DayOfWeek()]) {
    if (t.hour == now.Hour() && t.minute == now.Minute()) {
      if (!bellMuted) ringBell(t);
      break;
    }
  }
  lastTriggeredMinute = now.Minute();
}

bool syncTimeWithNTP() {
  if (WiFi.status() != WL_CONNECTED) return false;
  configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER_1, NTP_SERVER_2);
  struct tm timeinfo;
  int attempts = 0;
  while (!getLocalTime(&timeinfo) && attempts < 10) { delay(300); attempts++; }
  if (attempts >= 10) return false;
  rtc.SetDateTime(RtcDateTime(timeinfo.tm_year + 1900, timeinfo.tm_mon + 1, timeinfo.tm_mday, timeinfo.tm_hour, timeinfo.tm_min, timeinfo.tm_sec));
  lastNtpSyncAt = millis();
  return true;
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    checkSchedule(); handleRelayTimer(); delay(250);
  }
  if (WiFi.status() == WL_CONNECTED) {
    syncTimeWithNTP();
    setupWebSocket();
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? LOW : HIGH);
  rtc.Begin();
  if (!rtc.IsDateTimeValid()) rtc.SetDateTime(RtcDateTime(__DATE__, __TIME__));
  if (rtc.GetIsWriteProtected()) rtc.SetIsWriteProtected(false);
  if (!rtc.GetIsRunning()) rtc.SetIsRunning(true);
  loadFromFlash();
  connectWiFi();
  if (WiFi.status() == WL_CONNECTED) fetchScheduleFromServer();
  lastFetchAt = millis();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    static unsigned long lastRetry = 0;
    if (millis() - lastRetry > 15000) { lastRetry = millis(); connectWiFi(); }
  } else {
    webSocket.loop();
    if (millis() - lastWsPingAt > WS_PING_INTERVAL_MS) {
      lastWsPingAt = millis();
      webSocket.sendTXT("{\"type\":\"ping\"}");
    }
  }
  if (millis() - lastFetchAt > SCHEDULE_FETCH_INTERVAL_MS) {
    lastFetchAt = millis();
    fetchScheduleFromServer();
  }
  if (WiFi.status() == WL_CONNECTED && (millis() - lastNtpSyncAt > NTP_SYNC_INTERVAL_MS)) {
    syncTimeWithNTP();
  }
  if (bellMuted && relayIsOn && !isManualRing) stopBellImmediate();
  checkSchedule();
  handleRelayTimer();
}
