package app.carauto.dash

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Drawable
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * JavaScript interface exposed to the dashboard as `window.CarAutoNative`.
 * Methods are called on a WebView background thread; UI work is posted to main.
 */
class DashBridge(private val activity: MainActivity, private val web: WebView) {

    private val main = Handler(Looper.getMainLooper())
    private val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private var recognizer: SpeechRecognizer? = null

    /** A media session so steering-wheel buttons reach the dashboard even when another app is in front. */
    private val session = MediaSession(activity, "CarAutoDash").apply {
        @Suppress("DEPRECATION")
        setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
        setCallback(object : MediaSession.Callback() {
            override fun onPlay() = emitMedia("play")
            override fun onPause() = emitMedia("pause")
            override fun onStop() = emitMedia("pause")
            override fun onSkipToNext() = emitMedia("next")
            override fun onSkipToPrevious() = emitMedia("prev")
        })
    }

    fun emit(event: JSONObject) {
        main.post { web.evaluateJavascript("window.carautoNative&&window.carautoNative.onEvent($event)", null) }
    }

    private fun emitMedia(cmd: String) = emit(JSONObject().put("type", "media").put("cmd", cmd))

    fun emitVoice(key: String, value: String) = emit(JSONObject().put("type", "voice").put(key, value))

    /** Direct local-network link to Car-Auto Link on the phone (no internet needed). */
    private val lan = LanServer(activity) { event -> emit(event) }
    /** Same link over Bluetooth, for stereos whose Bluetooth apps can use. */
    private val bt = BtServer(activity) { event -> emit(event) }

    @JavascriptInterface
    fun lanStart(code: String) {
        lan.start(code)
        bt.start(code)
    }

    @JavascriptInterface
    fun lanSend(id: Int, text: String) = if (bt.owns(id)) bt.send(id, text) else lan.send(id, text)

    @JavascriptInterface
    fun lanClose(id: Int) = if (bt.owns(id)) bt.close(id) else lan.close(id)

    @JavascriptInterface
    fun lanStop() {
        lan.stop()
        bt.stop()
    }

    /** Whether this stereo lets apps use Bluetooth (shown in Settings). */
    @JavascriptInterface
    fun bluetoothLinkAvailable(): Boolean = bt.available()

    init {
        DashMedia.emit = { event -> emit(event) }
        DashMedia.start(activity)
    }

    @JavascriptInterface
    fun version(): Int = 1

    // ---- Bluetooth audio from the phone (through the stereo's Bluetooth app) ----

    @JavascriptInterface
    fun getBtMedia(): String = DashMedia.json(true)?.toString() ?: "null"

    @JavascriptInterface
    fun btCmd(cmd: String) {
        main.post { DashMedia.cmd(activity, cmd) }
    }

    /** True once notification access is granted on the stereo (needed for song info). */
    /** True when Car-Auto is the stereo's default home screen (the Home button opens it). */
    @JavascriptInterface
    fun isDefaultHome(): Boolean = runCatching {
        val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        activity.packageManager.resolveActivity(home, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo?.packageName == activity.packageName
    }.getOrDefault(false)

    // Phone battery/signal reported by the stereo's Bluetooth phone connection (HFP).
    private val agReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val x = intent.extras ?: return
            val o = JSONObject().put("type", "phoneStatus").put("from", "bluetooth")
            if (intent.action == "android.bluetooth.headsetclient.profile.action.AG_CALL_CHANGED") {
                @Suppress("DEPRECATION")
                val call = x.get("android.bluetooth.headsetclient.extra.CALL") ?: return
                val st = runCatching { call.javaClass.getMethod("getState").invoke(call) as Int }.getOrNull() ?: return
                val number = runCatching { call.javaClass.getMethod("getNumber").invoke(call) as? String }.getOrNull().orEmpty()
                // BluetoothHeadsetClientCall: 0 active, 1 held, 2 dialing, 3 alerting, 4 incoming, 5 waiting, 7 terminated
                val state = when (st) { 4, 5 -> "ringing"; 0, 1 -> "active"; 2, 3 -> "dialing"; else -> "idle" }
                emit(JSONObject().put("type", "stereoCall").put("state", state).put("number", number).put("name", "")
                    .put("since", System.currentTimeMillis()).put("from", "hfp"))
                return
            }
            if (intent.action == "android.bluetooth.device.action.BATTERY_LEVEL_CHANGED") {
                val b = x.getInt("android.bluetooth.device.extra.BATTERY_LEVEL", -1)
                if (b < 0) return
                o.put("battery", b)
            } else {
                // HFP indicators: signal 0..5, battery 0..5
                val sig = x.getInt("android.bluetooth.headsetclient.extra.NETWORK_SIGNAL_STRENGTH", -1)
                val bat = x.getInt("android.bluetooth.headsetclient.extra.BATTERY_LEVEL", -1)
                val net = x.getInt("android.bluetooth.headsetclient.extra.NETWORK_STATUS", -1)
                x.getString("android.bluetooth.headsetclient.extra.OPERATOR_NAME")?.takeIf { it.isNotBlank() }?.let { o.put("carrier", it) }
                if (sig >= 0) o.put("signal", (sig * 4 + 2) / 5)
                if (bat >= 0) o.put("battery", bat * 20)
                if (net == 0) o.put("signal", 0)
                if (o.length() <= 2) return
            }
            emit(o)
        }
    }

    init {
        runCatching {
            val f = android.content.IntentFilter().apply {
                addAction("android.bluetooth.headsetclient.profile.action.AG_EVENT")
                addAction("android.bluetooth.device.action.BATTERY_LEVEL_CHANGED")
                addAction("android.bluetooth.headsetclient.profile.action.AG_CALL_CHANGED")
            }
            CallOverlay.onAction = { a ->
                if (a == "open") StereoCalls.bringToFront(activity)
                else emit(JSONObject().put("type", "callOverlay").put("action", a))
            }
            if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(agReceiver, f, Context.RECEIVER_EXPORTED)
            else activity.registerReceiver(agReceiver, f)
        }
    }

    /** Car-Auto's floating call card over other apps (the stereo's own call screen). */
    @JavascriptInterface
    fun callOverlay(json: String) {
        runCatching { CallOverlay.update(activity, JSONObject(json)) }
    }

    @JavascriptInterface
    fun overlayAllowed(): Boolean = CallOverlay.allowed(activity)

    @JavascriptInterface
    fun btInfoAllowed(): Boolean = DashMedia.hasAccess(activity)

    @JavascriptInterface
    fun allowBtInfo() {
        main.post {
            val detail = if (Build.VERSION.SDK_INT >= 30) {
                Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                    .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, DashMedia.listenerComponent(activity).flattenToString())
            } else {
                null
            }
            val ok = detail != null && runCatching { activity.startActivity(detail.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.isSuccess
            if (!ok) runCatching { activity.startActivity(Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        }
    }

    /** Name of the stereo's Bluetooth music app, or "" if none was found. */
    @JavascriptInterface
    fun bluetoothAppName(): String = DashMedia.findBluetoothApp(activity)?.second ?: ""

    /**
     * Many stereos only route Bluetooth sound once their own Bluetooth music
     * app has been opened: open it, then come straight back to Car-Auto.
     */
    @Volatile var pendingBtSwitch = false

    @JavascriptInterface
    fun switchToBluetooth(): Boolean {
        val app = DashMedia.findBluetoothApp(activity) ?: return false
        val launch = activity.packageManager.getLaunchIntentForPackage(app.first) ?: return false
        main.post {
            // While another app is on screen, don't pull you out of it: switch
            // the next time Car-Auto comes to the front.
            if (!activity.foreground) { pendingBtSwitch = true; return@post }
            pendingBtSwitch = false
            runCatching { activity.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            main.postDelayed({
                runCatching {
                    activity.startActivity(
                        Intent(activity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                }
                DashMedia.start(activity)
            }, 1800)
            // Some stereos open their Bluetooth page slowly: make sure we're back.
            main.postDelayed({
                if (!activity.foreground) runCatching {
                    activity.startActivity(
                        Intent(activity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                }
            }, 3800)
        }
        return true
    }

    // ---- Apps on the stereo ----

    @JavascriptInterface
    fun listApps(): String {
        val pm = activity.packageManager
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val result = JSONArray()
        pm.queryIntentActivities(launcher, 0)
            .filter { it.activityInfo.packageName != activity.packageName }
            .distinctBy { it.activityInfo.packageName }
            .map { it to it.loadLabel(pm).toString() }
            .sortedBy { it.second.lowercase() }
            .forEach { (info, label) ->
                result.put(
                    JSONObject()
                        .put("pkg", info.activityInfo.packageName)
                        .put("label", label)
                        .put("icon", iconData(info.loadIcon(pm))),
                )
            }
        return result.toString()
    }

    private fun iconData(drawable: Drawable): String {
        val size = 112
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(Canvas(bitmap))
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        bitmap.recycle()
        return "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    @JavascriptInterface
    fun launchApp(pkg: String): Boolean {
        val intent = activity.packageManager.getLaunchIntentForPackage(pkg) ?: return false
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        main.post { runCatching { activity.startActivity(intent) } }
        return true
    }

    @JavascriptInterface
    fun openUrl(url: String) {
        main.post { openExternal(activity, url) }
    }

    // ---- Calls through the stereo's own Bluetooth dialer ----

    @JavascriptInterface
    fun dial(number: String) {
        main.post {
            val uri = Uri.fromParts("tel", number, null)
            val canCall = Build.VERSION.SDK_INT < 23 ||
                activity.checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
            val call = Intent(if (canCall) Intent.ACTION_CALL else Intent.ACTION_DIAL, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                activity.startActivity(call)
            } catch (e: Exception) {
                runCatching { activity.startActivity(Intent(Intent.ACTION_DIAL, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
        }
    }

    // ---- Voice ----

    @JavascriptInterface
    fun startVoice(lang: String) {
        main.post {
            if (Build.VERSION.SDK_INT >= 23 &&
                activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
            ) {
                activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 3)
                emitVoice("error", "not-allowed")
                return@post
            }
            // Offline engine when chosen (or when Google's isn't on this stereo and the model is there).
            val engine = prefs.getString(KEY_VOICE_ENGINE, "auto")
            val google = SpeechRecognizer.isRecognitionAvailable(activity)
            if (engine == "offline" || (engine == "auto" && !google && OfflineVoice.ready(activity))) {
                if (OfflineVoice.ready(activity)) OfflineVoice.start(activity) { k, v -> emitVoice(k, v) }
                else emitVoice("error", "offline-model")
                return@post
            }
            if (!google) {
                // No built-in speech service: try the stereo's own voice input screen.
                if (!activity.startVoiceInput(lang)) emitVoice("error", "unavailable")
                return@post
            }
            if (Build.VERSION.SDK_INT >= 23 &&
                activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
            ) {
                activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 3)
                emitVoice("error", "not-allowed")
                return@post
            }
            recognizer?.destroy()
            val r = SpeechRecognizer.createSpeechRecognizer(activity)
            recognizer = r
            r.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = emitVoice("ready", "google")
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}

                override fun onError(error: Int) {
                    val code = when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-match"
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed"
                        else -> "error-$error"
                    }
                    emitVoice("error", code)
                }

                override fun onResults(results: Bundle?) {
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: ""
                    emitVoice("final", text)
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (!text.isNullOrBlank()) emitVoice("partial", text)
                }
            })
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang)
                .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            r.startListening(intent)
        }
    }

    @JavascriptInterface
    fun stopVoice() {
        main.post {
            recognizer?.cancel()
            OfflineVoice.stop()
        }
    }

    /** {google: speech service present, offline: model downloaded, engine, downloading} */
    @JavascriptInterface
    fun voiceStatus(): String = JSONObject()
        .put("google", SpeechRecognizer.isRecognitionAvailable(activity))
        .put("offline", OfflineVoice.ready(activity))
        .put("downloading", OfflineVoice.isDownloading())
        .put("engine", prefs.getString(KEY_VOICE_ENGINE, "auto"))
        .toString()

    @JavascriptInterface
    fun setVoiceEngine(engine: String) {
        prefs.edit().putString(KEY_VOICE_ENGINE, engine).apply()
    }

    /** Download the offline voice model (~36 MB); progress as "voiceModel" events. */
    @JavascriptInterface
    fun downloadOfflineVoice() = OfflineVoice.download(activity) { event -> emit(event) }

    // ---- Media state (for steering-wheel buttons) ----

    /**
     * Only claim the stereo's media keys / audio "source" while Car-Auto itself
     * plays (radio, files). When music comes from the phone over Bluetooth,
     * stepping aside lets the stereo play its Bluetooth audio.
     */
    @JavascriptInterface
    fun setMediaSource(local: Boolean) {
        if (!local) DashMedia.localPlaying = false
        main.post { session.isActive = local }
    }

    @JavascriptInterface
    fun bringToFront() = StereoCalls.bringToFront(activity)

    /** Offline map storage: {files, bytes, max}. */
    @JavascriptInterface
    fun offlineMapStats(): String = MapCache.stats().toString()

    @JavascriptInterface
    fun clearOfflineMaps() = MapCache.clear()

    @JavascriptInterface
    fun stereoCallAction(action: String): Boolean = StereoCalls.action(action)

    @JavascriptInterface
    fun getLocalContacts(): String = StereoCalls.localContacts(activity).toString()

    @JavascriptInterface
    fun getLocalRecents(): String = StereoCalls.localRecents(activity).toString()

    @JavascriptInterface
    fun setMediaState(title: String, artist: String, playing: Boolean) {
        DashMedia.localPlaying = playing
        main.post {
            session.setMetadata(
                MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                    .build(),
            )
            session.setPlaybackState(
                PlaybackState.Builder()
                    .setActions(
                        PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
                            PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_STOP,
                    )
                    .setState(
                        if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                        PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                        1f,
                    )
                    .build(),
            )
        }
    }

    // ---- Auto-start / home screen ----

    @JavascriptInterface
    fun getAutoStart(): Boolean = prefs.getBoolean(KEY_AUTOSTART, true)

    @JavascriptInterface
    fun setAutoStart(on: Boolean) {
        prefs.edit().putBoolean(KEY_AUTOSTART, on).apply()
        if (on && needsOverlayPermission()) openSettings("overlay")
    }

    /** Android 10+ only lets apps open themselves at boot with "display over other apps". */
    @JavascriptInterface
    fun needsOverlayPermission(): Boolean = Build.VERSION.SDK_INT >= 29 && !Settings.canDrawOverlays(activity)

    @JavascriptInterface
    fun openSettings(which: String) {
        main.post {
            val intent = when (which) {
                "overlay" -> Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${activity.packageName}"))
                "home" -> Intent(Settings.ACTION_HOME_SETTINGS)
                "hotspot" -> Intent().setClassName("com.android.settings", "com.android.settings.TetherSettings")
                "wifi" -> Intent(Settings.ACTION_WIFI_SETTINGS)
                else -> Intent(Settings.ACTION_SETTINGS)
            }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                activity.startActivity(intent)
            } catch (e: Exception) {
                runCatching { activity.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
        }
    }

    /**
     * The stereo's own Wi-Fi hotspot (name, password, on/off), so a phone that
     * connects over Bluetooth can join it automatically, like wireless Android
     * Auto. Reading it is a system-only API on most Android versions; many head
     * units allow it anyway. Empty name = unknown (type it in Settings instead).
     */
    @JavascriptInterface
    fun hotspotInfo(): String {
        val wm = activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as android.net.wifi.WifiManager
        val on = runCatching { wm.javaClass.getMethod("isWifiApEnabled").invoke(wm) as Boolean }.getOrNull()
        var ssid = ""
        var pass = ""
        if (Build.VERSION.SDK_INT >= 30) runCatching {
            val c = wm.javaClass.getMethod("getSoftApConfiguration").invoke(wm)!!
            ssid = (c.javaClass.getMethod("getSsid").invoke(c) as? String).orEmpty()
            pass = (c.javaClass.getMethod("getPassphrase").invoke(c) as? String).orEmpty()
        }
        if (ssid.isEmpty()) runCatching {
            @Suppress("DEPRECATION")
            val c = wm.javaClass.getMethod("getWifiApConfiguration").invoke(wm) as? android.net.wifi.WifiConfiguration
            @Suppress("DEPRECATION")
            ssid = c?.SSID.orEmpty().trim('"')
            @Suppress("DEPRECATION")
            pass = c?.preSharedKey.orEmpty().trim('"')
        }
        return JSONObject().put("ssid", ssid).put("pass", pass).put("on", on ?: JSONObject.NULL).toString()
    }

    fun release() {
        CallOverlay.hide(activity)
        runCatching { activity.unregisterReceiver(agReceiver) }
        lan.stop()
        bt.stop()
        recognizer?.destroy()
        session.release()
    }

    companion object {
        const val PREFS = "carauto"
        const val KEY_AUTOSTART = "autostart"
        const val KEY_VOICE_ENGINE = "voiceEngine"
    }
}
