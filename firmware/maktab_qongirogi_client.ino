/*
  ============================================================================
  MAKTAB QO'NG'IROG'I — ESP32 VERCEL CLOUD HTTPS EDITION (2026)
  ============================================================================
  Birlashtirilgan imkoniyatlar:
    - Vercel Cloud (HTTPS 443) orqali to'g'ridan-to'g'ri ishlash
    - WiFi avtomatik ulanish / qayta ulanish
    - DS1302 RTC apparat soati
    - NTP (Toshkent UTC+5) orqali vaqtni davriy tekshirish va RTC'ga yozish
    - Preferences (Flash) orqali jadvalni xotirada saqlash
    - Internet uzilganda ham avtonom (mustaqil) qo'ng'iroq chalish
    - Telegram Bot va Web Paneldan kelgan barcha buyruqlar (Sinov, Dars, Trevoga, Stop, Mute)
    - Dushanba - Shanba to'liq dars jadvallari
    - Bayram / ta'til kunlarida avtomatik bloklash
    - Continuous (uzluksiz) va Pulsed (zarbali) qo'ng'iroq rejimlari
    - Holat LED: WiFi yo'q = QIZIL, WiFi bor = YASHIL
    - Bloklovchi uzun kutishlarsiz, yuqori barqarorlik

  KERAKLI KUTUBXONALAR (Arduino IDE -> Library Manager):
    1. Rtc by Makuna (David Myers)
    2. ArduinoJson (Benoit Blanchon) — 6.x versiyasi tavsiya etiladi

  ULANISHLAR (PINLAR):
    DS1302 CLK     -> GPIO18
    DS1302 DAT/IO  -> GPIO19
    DS1302 RST/CE  -> GPIO23
    DS1302 VCC     -> 3.3V yoki 5V
    DS1302 GND     -> GND

    RELE IN        -> GPIO26
    RELE VCC       -> 5V
    RELE GND       -> GND

    LED QIZIL (RED)   -> 220 Ohm qarshilik -> GPIO25
    LED YASHIL (GREEN)-> 220 Ohm qarshilik -> GPIO33
    LED Katod (-)     -> GND

  Eslatma:
    RELAY_ACTIVE_HIGH = true (Rele HIGH berganda yoqilsa).
    Agar sizdagi rele teskari (Low Trigger) bo'lsa false qiling.
  ============================================================================
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ThreeWire.h>
#include <RtcDS1302.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <vector>
#include <time.h>

// ============================================================================
// SOZLAMALAR (VERCEL CLOUD & APPARAT)
// ============================================================================

const char* WIFI_SSID     = "12";
const char* WIFI_PASSWORD = "12345678";

// Vercel Cloud Server sozlamalari
const char* SERVER_HOST   = "maktab-qongiroq1.vercel.app";
const uint16_t SERVER_PORT = 443;
const bool USE_HTTPS      = true;

// Sizning Maktabingiz Device API Kaliti (Bazada ro'yxatdan o'tgan)
const char* DEVICE_API_KEY = "37a15b0a9e1300c981f7ac568f7045a7b0cbacfd113dbfdb";

// ============================================================================
// PINLAR
// ============================================================================

#define RELAY_PIN 26
#define RELAY_ACTIVE_HIGH true

#define DS1302_CLK_PIN 18
#define DS1302_DAT_PIN 19
#define DS1302_RST_PIN 23

#define LED_RED_PIN 25
#define LED_GREEN_PIN 33

// ============================================================================
// VAQT / TIMERLAR
// ============================================================================

const char* NTP_SERVER_1 = "pool.ntp.org";
const char* NTP_SERVER_2 = "time.google.com";

// Toshkent vaqti: UTC + 5 soat
const long GMT_OFFSET_SEC = 5L * 3600L;
const int DAYLIGHT_OFFSET_SEC = 0;

const unsigned long WIFI_RETRY_INTERVAL_MS      = 15000UL; // 15 soniya
const unsigned long SCHEDULE_FETCH_INTERVAL_MS  = 120000UL; // 2 daqiqa
const unsigned long TEST_RING_CHECK_INTERVAL_MS = 3000UL;  // 3 soniya (Tezkor buyruq tekshiruvi)
const unsigned long NTP_SYNC_INTERVAL_MS        = 12UL * 60UL * 60UL * 1000UL; // 12 soat

const uint16_t DEFAULT_RING_DURATION_SEC = 5;

// ============================================================================
// OBYEKTLAR
// ============================================================================

ThreeWire myWire(DS1302_DAT_PIN, DS1302_CLK_PIN, DS1302_RST_PIN);
RtcDS1302<ThreeWire> rtc(myWire);
Preferences prefs;

// ============================================================================
// MA'LUMOTLAR TUZILMASI
// ============================================================================

struct BellTime {
  uint8_t hour;
  uint8_t minute;
  uint16_t durationSec;
  bool pulsed;
  uint8_t pulseCount;
  uint16_t pulseGapSec;
};

std::vector<BellTime> daySchedule[7];
std::vector<String> holidayDates;

bool bellMuted = false;

// Rele holati va zarbali boshqaruv (State Machine)
bool relayIsOn = false;
bool inGap = false;
bool isManualRing = false;

uint8_t pulsesLeft = 0;
uint16_t currentPulseOnSec = 0;
uint16_t currentPulseGapSec = 1;
unsigned long relayOffAt = 0;

// Taymerlar
unsigned long lastFetchAt = 0;
unsigned long lastTestRingCheckAt = 0;
unsigned long lastNtpSyncAt = 0;
unsigned long lastWiFiRetryAt = 0;

// Bir minutda 2 marta chalishdan himoya
int lastTriggeredYear = -1;
int lastTriggeredMonth = -1;
int lastTriggeredDay = -1;
int lastTriggeredMinute = -1;

// LED holati
bool ledInitialized = false;
bool ledShowingConnected = false;

// ============================================================================
// YORDAMCHI FUNKSIYALAR
// ============================================================================

bool timeReached(unsigned long target) {
  return (long)(millis() - target) >= 0;
}

void setStatusLed(bool redOn, bool greenOn) {
  digitalWrite(LED_RED_PIN, redOn ? HIGH : LOW);
  digitalWrite(LED_GREEN_PIN, greenOn ? HIGH : LOW);
}

void updateStatusLed() {
  bool connected = (WiFi.status() == WL_CONNECTED);

  if (!ledInitialized || connected != ledShowingConnected) {
    setStatusLed(!connected, connected);
    ledShowingConnected = connected;
    ledInitialized = true;

    Serial.println(
      connected
        ? "🟢 LED: YASHIL — WiFi va Vercel bulutiga ulandi"
        : "🔴 LED: QIZIL — WiFi uzilgan (Avtonom RTC rejimida)"
    );
  }
}

// ============================================================================
// RELAY BOSHQARUVI
// ============================================================================

void relayPinOn() {
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? HIGH : LOW);
}

void relayPinOff() {
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? LOW : HIGH);
}

void stopBell() {
  relayPinOff();
  relayIsOn = false;
  inGap = false;
  isManualRing = false;
  pulsesLeft = 0;
  relayOffAt = 0;
  Serial.println("🛑 QO'NG'IROQ TO'XTATILDI");
}

void ringBellDirect(
  uint16_t durationSec,
  const char* pattern,
  uint8_t pulseCount,
  uint16_t pulseGapSec,
  bool manual = false
) {
  isManualRing = manual;

  // Agar jim rejim bo'lsa va bu oddiy avtomatik dars bo'lsa, chalmaymiz
  // Ammo favqulodda / qo'lda bosilgan bo'lsa (manual == true) doim chalinadi
  if (bellMuted && !manual) {
    Serial.println("⚠️ JIM REJIM (MUTED) — avtomatik qo'ng'iroq chalinmadi");
    return;
  }

  if (durationSec == 0) {
    Serial.println("⚠️ durationSec = 0 — qo'ng'iroq bekor qilindi");
    return;
  }

  // Yangi buyruq avvalgi jarayonni ustidan toza boshlaydi
  stopBell();
  isManualRing = manual;

  if (strcmp(pattern, "pulsed") == 0 && pulseCount > 1) {
    if (pulseGapSec == 0) pulseGapSec = 1;

    pulsesLeft = pulseCount;
    currentPulseOnSec = durationSec;
    currentPulseGapSec = pulseGapSec;
    inGap = false;

    relayPinOn();
    relayIsOn = true;
    relayOffAt = millis() + (unsigned long)currentPulseOnSec * 1000UL;

    Serial.printf("🔔 PULSED: %u marta, har biri %u s, tanaffus %u s\n",
                  pulsesLeft, currentPulseOnSec, currentPulseGapSec);
  } else {
    pulsesLeft = 0;
    inGap = false;

    relayPinOn();
    relayIsOn = true;
    relayOffAt = millis() + (unsigned long)durationSec * 1000UL;

    Serial.printf("🔔 CONTINUOUS: %u soniya uzluksiz\n", durationSec);
  }
}

void ringBell(const BellTime& t) {
  ringBellDirect(
    t.durationSec,
    t.pulsed ? "pulsed" : "continuous",
    t.pulseCount,
    t.pulseGapSec,
    false
  );
}

void handleRelayTimer() {
  if (!relayIsOn) return;
  if (!timeReached(relayOffAt)) return;

  // Pulsed rejim: Signal tugadi -> tanaffus (GAP) boshlanadi
  if (pulsesLeft > 1 && !inGap) {
    relayPinOff();
    inGap = true;
    relayOffAt = millis() + (unsigned long)currentPulseGapSec * 1000UL;
    return;
  }

  // Pulsed rejim: Tanaffus tugadi -> keyingi zarba boshlanadi
  if (pulsesLeft > 1 && inGap) {
    pulsesLeft--;
    inGap = false;
    relayPinOn();
    relayOffAt = millis() + (unsigned long)currentPulseOnSec * 1000UL;
    return;
  }

  // Qo'ng'iroq to'liq yakunlandi
  stopBell();
}

// ============================================================================
// FLASH / PREFERENCES (XOTIRADA SAQLASH)
// ============================================================================

String scheduleToJson(const std::vector<BellTime>& sch) {
  DynamicJsonDocument doc(4096);
  JsonArray arr = doc.to<JsonArray>();

  for (const BellTime& t : sch) {
    JsonObject obj = arr.createNestedObject();
    obj["h"] = t.hour;
    obj["m"] = t.minute;
    obj["d"] = t.durationSec;
    obj["p"] = t.pulsed ? 1 : 0;
    obj["pc"] = t.pulseCount;
    obj["pg"] = t.pulseGapSec;
  }

  String out;
  serializeJson(doc, out);
  return out;
}

void jsonToSchedule(const String& jsonStr, std::vector<BellTime>& sch) {
  sch.clear();
  if (jsonStr.length() == 0) return;

  DynamicJsonDocument doc(4096);
  DeserializationError err = deserializeJson(doc, jsonStr);
  if (err) {
    Serial.printf("⚠️ Flash jadval JSON xatosi: %s\n", err.c_str());
    return;
  }

  JsonArray arr = doc.as<JsonArray>();
  for (JsonObject obj : arr) {
    BellTime t;
    t.hour = constrain((int)(obj["h"] | 0), 0, 23);
    t.minute = constrain((int)(obj["m"] | 0), 0, 59);
    t.durationSec = constrain((int)(obj["d"] | 5), 1, 65535);
    t.pulsed = ((obj["p"] | 0) == 1);
    t.pulseCount = constrain((int)(obj["pc"] | 3), 2, 255);
    t.pulseGapSec = constrain((int)(obj["pg"] | 1), 1, 65535);
    sch.push_back(t);
  }
}

String holidaysToJson() {
  DynamicJsonDocument doc(4096);
  JsonArray arr = doc.to<JsonArray>();
  for (const String& h : holidayDates) {
    arr.add(h);
  }
  String out;
  serializeJson(doc, out);
  return out;
}

void jsonToHolidays(const String& jsonStr) {
  holidayDates.clear();
  if (jsonStr.length() == 0) return;

  DynamicJsonDocument doc(4096);
  if (deserializeJson(doc, jsonStr)) {
    Serial.println("⚠️ Flash bayramlar JSON xatosi");
    return;
  }

  JsonArray arr = doc.as<JsonArray>();
  for (JsonVariant v : arr) {
    if (!v.isNull()) {
      holidayDates.push_back(v.as<String>());
    }
  }
}

void saveToFlash() {
  if (!prefs.begin("bellsched", false)) {
    Serial.println("❌ Preferences begin xatosi");
    return;
  }

  for (int d = 0; d <= 6; d++) {
    String key = "d" + String(d);
    prefs.putString(key.c_str(), scheduleToJson(daySchedule[d]));
  }

  prefs.putString("holidays", holidaysToJson());
  prefs.putBool("muted", bellMuted);
  prefs.end();

  Serial.println("💾 Jadval va bayramlar Flash xotiraga saqlandi");
}

void loadFromFlash() {
  if (!prefs.begin("bellsched", true)) {
    Serial.println("❌ Preferences read begin xatosi");
    return;
  }

  for (int d = 0; d <= 6; d++) {
    String key = "d" + String(d);
    String val = prefs.getString(key.c_str(), "");
    jsonToSchedule(val, daySchedule[d]);
  }

  String holVal = prefs.getString("holidays", "");
  jsonToHolidays(holVal);
  bellMuted = prefs.getBool("muted", false);
  prefs.end();

  Serial.println("📂 Flash xotiradagi jadval yuklandi");
}

// ============================================================================
// SERVER JADVALINI QAYTA ISHLASH (PARSER)
// ============================================================================

BellTime parseBellTime(JsonObject obj) {
  BellTime t;
  t.hour = constrain((int)(obj["hour"] | 0), 0, 23);
  t.minute = constrain((int)(obj["minute"] | 0), 0, 59);
  t.durationSec = constrain((int)(obj["duration_sec"] | 5), 1, 65535);

  const char* pattern = obj["ring_pattern"] | "continuous";
  t.pulsed = (strcmp(pattern, "pulsed") == 0);
  t.pulseCount = constrain((int)(obj["pulse_count"] | 3), 2, 255);
  t.pulseGapSec = constrain((int)(obj["pulse_gap_sec"] | 1), 1, 65535);
  return t;
}

void parseAndSaveSchedule(JsonObject root) {
  bool changed = false;

  // 1. Haftalik jadvallar
  if (root.containsKey("days")) {
    JsonObject days = root["days"].as<JsonObject>();

    for (int d = 0; d <= 6; d++) {
      daySchedule[d].clear();
    }

    for (JsonPair p : days) {
      int d = atoi(p.key().c_str());
      if (d < 0 || d > 6) continue;

      JsonObject dayObj = p.value().as<JsonObject>();
      if (!dayObj.containsKey("items")) continue;

      JsonArray items = dayObj["items"].as<JsonArray>();
      for (JsonObject item : items) {
        daySchedule[d].push_back(parseBellTime(item));
      }
    }
    changed = true;
  }

  // 2. Bayramlar
  if (root.containsKey("holidays")) {
    holidayDates.clear();
    JsonArray holidays = root["holidays"].as<JsonArray>();
    for (JsonVariant v : holidays) {
      if (!v.isNull()) {
        if (v.is<JsonObject>()) {
          holidayDates.push_back(v["date"].as<String>());
        } else {
          holidayDates.push_back(v.as<String>());
        }
      }
    }
    changed = true;
  }

  // 3. Jim rejim holati
  if (root.containsKey("muted")) {
    bellMuted = root["muted"].as<bool>();
    changed = true;
  }

  if (changed) {
    saveToFlash();
  }
}

// ============================================================================
// MASOFADAN KELGAN BUYRUQNI BAJARISH (COMMAND EXECUTOR)
// ============================================================================

void executeRemoteCommand(JsonObject cmd) {
  const char* action = cmd["action"] | "";

  if (strcmp(action, "stop") == 0) {
    stopBell();
  } else if (strcmp(action, "ring") == 0) {
    uint16_t duration = constrain((int)(cmd["duration_sec"] | 5), 1, 65535);
    const char* pattern = cmd["ring_pattern"] | "continuous";
    uint8_t pulseCount = constrain((int)(cmd["pulse_count"] | 3), 2, 255);
    uint16_t pulseGap = constrain((int)(cmd["pulse_gap_sec"] | 1), 1, 65535);

    Serial.printf("⚡️ Masofaviy buyruq keldi: %s, davomiyligi: %u s\n", pattern, duration);
    ringBellDirect(duration, pattern, pulseCount, pulseGap, true);
  }
}

// ============================================================================
// HTTP — JADVALNI VERCELDAN YUKLASH (SCHEDULE SYNC)
// ============================================================================

bool fetchScheduleFromServer() {
  if (WiFi.status() != WL_CONNECTED) return false;

  WiFiClientSecure secureClient;
  secureClient.setInsecure(); // Vercel SSL sertifikatini tekshiruvsiz qabul qilish

  HTTPClient http;
  String url = String("https://") + SERVER_HOST + "/api/device/schedule";

  if (!http.begin(secureClient, url)) {
    Serial.println("❌ HTTP schedule begin xatosi");
    return false;
  }

  http.setConnectTimeout(6000);
  http.setTimeout(8000);
  http.addHeader("X-API-KEY", DEVICE_API_KEY);

  int code = http.GET();
  if (code != 200) {
    Serial.printf("⚠️ Schedule HTTP kod: %d\n", code);
    http.end();
    return false;
  }

  String payload = http.getString();
  http.end();

  DynamicJsonDocument doc(16384);
  DeserializationError err = deserializeJson(doc, payload);
  if (err) {
    Serial.printf("❌ Schedule JSON xatosi: %s\n", err.c_str());
    return false;
  }

  JsonObject root = doc.as<JsonObject>();
  parseAndSaveSchedule(root);

  // Agar jadval bilan birga kutilayotgan buyruq bo'lsa, bajaramiz
  if (root.containsKey("command")) {
    executeRemoteCommand(root["command"].as<JsonObject>());
  }

  Serial.println("✅ Dars jadvali Vercel bulutidan muvaffaqiyatli yangilandi");
  return true;
}

// ============================================================================
// HTTP — TEZKOR BUYRUQ VA ONLAYN MONITORING (TEST RING & HEARTBEAT)
// ============================================================================

void checkTestRing() {
  if (WiFi.status() != WL_CONNECTED) return;

  WiFiClientSecure secureClient;
  secureClient.setInsecure();

  HTTPClient http;
  String url = String("https://") + SERVER_HOST + "/api/device/test-ring";

  if (!http.begin(secureClient, url)) return;

  http.setConnectTimeout(3000);
  http.setTimeout(4000);
  http.addHeader("X-API-KEY", DEVICE_API_KEY);

  int code = http.GET();
  if (code != 200) {
    http.end();
    return;
  }

  String payload = http.getString();
  http.end();

  DynamicJsonDocument doc(1024);
  if (deserializeJson(doc, payload)) return;

  // Jim rejim holatini sinxronlash
  if (doc.containsKey("muted")) {
    bellMuted = doc["muted"].as<bool>();
  }

  // Masofaviy buyruq bo'lsa, darhol bajaramiz
  if (doc.containsKey("command")) {
    executeRemoteCommand(doc["command"].as<JsonObject>());
  } else if (doc["ring"] | false) {
    // Oddiy sinov qo'ng'irog'i
    ringBellDirect(DEFAULT_RING_DURATION_SEC, "continuous", 1, 1, true);
    Serial.println("📢 Masofaviy sinov qo'ng'irog'i chalindi");
  }
}

// ============================================================================
// NTP / RTC (VAQTNI TOSHKEN GA SOZLASH)
// ============================================================================

bool syncTimeWithNTP() {
  if (WiFi.status() != WL_CONNECTED) return false;

  Serial.println("🌐 NTP orqali Toshkent vaqti (UTC+5) olinmoqda...");
  configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER_1, NTP_SERVER_2);

  struct tm timeinfo;
  bool gotTime = false;

  for (int i = 0; i < 10; i++) {
    if (getLocalTime(&timeinfo, 500)) {
      gotTime = true;
      break;
    }
    delay(50);
  }

  if (!gotTime) {
    Serial.println("⚠️ NTP vaqtini olib bo'lmadi — RTC apparat vaqtida davom etadi");
    return false;
  }

  RtcDateTime ntpTime(
    timeinfo.tm_year + 1900,
    timeinfo.tm_mon + 1,
    timeinfo.tm_mday,
    timeinfo.tm_hour,
    timeinfo.tm_min,
    timeinfo.tm_sec
  );

  if (rtc.GetIsWriteProtected()) {
    rtc.SetIsWriteProtected(false);
  }

  rtc.SetDateTime(ntpTime);
  lastNtpSyncAt = millis();

  Serial.printf("✅ RTC vaqt aniqlandi: %04d-%02d-%02d %02d:%02d:%02d\n",
                ntpTime.Year(), ntpTime.Month(), ntpTime.Day(),
                ntpTime.Hour(), ntpTime.Minute(), ntpTime.Second());

  return true;
}

// ============================================================================
// BAYRAM / TA'TILNI TEKSHIRISH
// ============================================================================

bool isTodayHoliday(const RtcDateTime& now) {
  char buf[16];
  snprintf(buf, sizeof(buf), "%04d-%02d-%02d", now.Year(), now.Month(), now.Day());
  String today = String(buf);

  for (const String& h : holidayDates) {
    if (h == today) return true;
  }
  return false;
}

// ============================================================================
// JADVAL BO'YICHA QO'NG'IROQ CHALISHNI TEKSHIRISH
// ============================================================================

void resetMinuteTriggerIfNeeded(const RtcDateTime& now) {
  int year = now.Year();
  int month = now.Month();
  int day = now.Day();

  if (year != lastTriggeredYear || month != lastTriggeredMonth || day != lastTriggeredDay) {
    lastTriggeredYear = year;
    lastTriggeredMonth = month;
    lastTriggeredDay = day;
    lastTriggeredMinute = -1;
  }
}

void checkSchedule() {
  RtcDateTime now = rtc.GetDateTime();

  if (!now.IsValid()) {
    Serial.println("⚠️ RTC vaqti valid emas");
    return;
  }

  resetMinuteTriggerIfNeeded(now);

  // Shu daqiqada allaqachon tekshirib bo'lingan bo'lsa, chiqib ketamiz
  if (now.Minute() == lastTriggeredMinute) return;

  // Bayram yoki ta'til kuni bo'lsa
  if (isTodayHoliday(now)) {
    lastTriggeredMinute = now.Minute();
    return;
  }

  int dow = now.DayOfWeek(); // 0 = Yakshanba, 1 = Dushanba, ... 6 = Shanba
  if (dow < 0 || dow > 6) {
    lastTriggeredMinute = now.Minute();
    return;
  }

  std::vector<BellTime>& active = daySchedule[dow];

  for (const BellTime& t : active) {
    if (t.hour == now.Hour() && t.minute == now.Minute()) {
      if (!bellMuted) {
        ringBell(t);
        Serial.printf("⏰ Rejali qo'ng'iroq chalindi: %02d:%02d\n", now.Hour(), now.Minute());
      } else {
        Serial.println("⏰ Jadval vaqti keldi, lekin tizim JIM REJIMDA (Muted)");
      }
      break;
    }
  }

  lastTriggeredMinute = now.Minute();
}

// ============================================================================
// WIFI ULASH
// ============================================================================

bool connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;

  Serial.println("📡 WiFi tarmog'iga ulanmoqda...");
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000UL) {
    updateStatusLed();
    checkSchedule();
    handleRelayTimer();
    delay(100);
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("🟢 WiFi ulandi! IP Manzil: ");
    Serial.println(WiFi.localIP());
    updateStatusLed();
    return true;
  }

  Serial.println("🔴 WiFi ulanish amalga oshmadi — avtonom rejim");
  updateStatusLed();
  return false;
}

// ============================================================================
// SETUP
// ============================================================================

void setup() {
  Serial.begin(115200);
  delay(100);

  Serial.println();
  Serial.println("================================================");
  Serial.println("   MAKTAB QO'NG'IROG'I — VERCEL CLOUD EDITION   ");
  Serial.println("================================================");

  // Relay: Dastlab o'chirilgan holatda
  pinMode(RELAY_PIN, OUTPUT);
  relayPinOff();
  relayIsOn = false;
  inGap = false;
  pulsesLeft = 0;

  // LED holat chiroqlari
  pinMode(LED_RED_PIN, OUTPUT);
  pinMode(LED_GREEN_PIN, OUTPUT);
  setStatusLed(true, false); // Dastlab qizil yonadi

  // RTC apparat soati
  rtc.Begin();
  RtcDateTime compiled = RtcDateTime(__DATE__, __TIME__);
  if (!rtc.IsDateTimeValid()) {
    Serial.println("⚠️ RTC vaqti noto'g'ri — dastur kompilyatsiya vaqtiga o'rnatilmoqda");
    rtc.SetDateTime(compiled);
  }
  if (rtc.GetIsWriteProtected()) rtc.SetIsWriteProtected(false);
  if (!rtc.GetIsRunning()) rtc.SetIsRunning(true);

  // Flash xotiradagi avvalgi jadvalni o'qish (internet bo'lmasa ham ishlaydi)
  loadFromFlash();

  // WiFi'ga ulanish
  if (connectWiFi()) {
    syncTimeWithNTP();
    fetchScheduleFromServer();
  }

  lastFetchAt = millis();
  lastTestRingCheckAt = millis();

  Serial.println("✅ Qurilma tayyor va ishga tushdi!");
}

// ============================================================================
// ASOSIY SIKL (LOOP)
// ============================================================================

void loop() {
  // 1. WiFi aloqasi uzilsa, davriy ravishda qayta ulanishga urinish
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastWiFiRetryAt >= WIFI_RETRY_INTERVAL_MS) {
      lastWiFiRetryAt = millis();
      if (connectWiFi()) {
        syncTimeWithNTP();
        fetchScheduleFromServer();
      }
    }
  }

  // 2. LED holatini yangilash
  updateStatusLed();

  // 3. Tezkor buyruqlarni tekshirish (Sinov qo'ng'irog'i, Trevoga, Stop va h.k.)
  if (WiFi.status() == WL_CONNECTED && millis() - lastTestRingCheckAt >= TEST_RING_CHECK_INTERVAL_MS) {
    lastTestRingCheckAt = millis();
    checkTestRing();
  }

  // 4. Jadvalni davriy ravishda Verceldan yangilash (Har 2 daqiqada)
  if (WiFi.status() == WL_CONNECTED && millis() - lastFetchAt >= SCHEDULE_FETCH_INTERVAL_MS) {
    lastFetchAt = millis();
    fetchScheduleFromServer();
  }

  // 5. Har 12 soatda NTP orqali Toshkent vaqtini aniqlashtirish
  if (WiFi.status() == WL_CONNECTED && millis() - lastNtpSyncAt >= NTP_SYNC_INTERVAL_MS) {
    syncTimeWithNTP();
  }

  // 6. Jim rejim bo'lsa va avtomatik qo'ng'iroq chalinayotgan bo'lsa — to'xtatish
  if (bellMuted && relayIsOn && !isManualRing) {
    stopBell();
  }

  // 7. Jadval bo'yicha daqiqani tekshirish (Offline yoki Online)
  checkSchedule();

  // 8. Rele vaqtini hisoblab borish (Uzluksiz yoki Zarbali)
  handleRelayTimer();

  // ESP32 Watchdog va tizim barqarorligi uchun minimal yield
  delay(1);
}
